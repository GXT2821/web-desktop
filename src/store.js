// 数据层（主进程）：把文档库持久化到 userData/library.json
//
// 设计要点：
// - 只存链接与元数据（标题、备注、标签、文件夹、星标、打开记录），不抓取网页内容；
// - 写入使用「临时文件 + rename」的原子替换，并在替换前留一份 .bak；
// - 文件损坏时优先回退 .bak，两份都坏才重建，且把坏文件改名留档，绝不静默丢数据；
// - 所有从渲染进程进来的字段都在这里做校验，主进程是唯一的数据可信边界。
//
// 校验与增删改逻辑在 src/store-core.js（Android 端共用同一份），这里只负责
// 文件读写、备份、权限与损坏留档。

const fs = require('fs');
const path = require('path');
const core = require('./store-core');

const {
  SCHEMA_VERSION,
  LIMITS,
  normalizeUrl,
  urlKey,
  fallbackTitle,
  sanitizeLibrary,
  emptyLibrary,
  LibraryStore,
} = core;

// 单个库文件的体积上限（超过视为损坏，原文件留档不删）
const MAX_FILE_BYTES = 50 * 1024 * 1024;

// 防抖窗口：一次变更最多等这么久就落盘；连点操作会被合并成一次写。
// 崩溃最多丢失这个窗口内的变更（.bak 与损坏留档机制不变）。
const SAVE_DEBOUNCE_MS = 300;
const DEBUG = process.env.DOCVAULT_DEBUG === '1';

class Store extends LibraryStore {
  // options.codec：可选的编解码器 { encode(data)→Buffer, decode(Buffer)→object }。
  // 启用 U盾保护时由 Vault 提供（AES-256-GCM）；不传则保持明文 JSON，行为与旧版完全一致。
  // options.deferSaves：true 时 mutation 不再逐次同步写盘，改为防抖合并 + 异步写
  // （见 scheduleSave/saveAsync）；调用方必须在锁定/退出/换库前调用 flushSave()。
  constructor(file, options = {}) {
    super(emptyLibrary());
    this.file = file;
    this.backupFile = `${file}.bak`;
    this.codec = options.codec || null;
    this.deferSaves = options.deferSaves === true;
    this.dirty = false; // 有变更尚未落盘
    this.saveTimer = null; // 防抖定时器
    this.saving = false; // 异步写进行中
    this.writeGen = 0; // 写世代：同步 flush 会作废在途异步写的 rename，防旧载荷覆盖新数据
    // 写失败重试：第 1 次失败后 1s 重试、第 2 次后 3s 重试，再失败就放弃自动重试
    // （磁盘满/只读/权限问题不会靠 300ms 一次的死循环解决，只会把日志刷满、白烧 CPU）。
    // 放弃后仍保留显式 flush 兜底：锁定/退出/导入/停用/重置前都会 flush，读写恢复即落盘。
    this.retryDelays = Array.isArray(options.retryDelays)
      ? options.retryDelays.filter((n) => Number.isFinite(n) && n >= 0).slice(0, 5)
      : [1000, 3000];
    this.failCount = 0; // 连续失败次数（成功后清零）
    this.retryExhausted = false; // 是否已放弃自动重试
    this.nextRetryDelay = 0; // 下一次自动重试的等待时间（0 = 用默认防抖窗口）
    this.saveStats = { count: 0, asyncCount: 0, lastMs: 0, totalMs: 0 }; // DOCVAULT_DEBUG=1 打点
  }

  // 读取磁盘数据；返回 { recovered: 'none'|'backup'|'reset' }
  // 'none'   = 正常（含全新安装，没有数据文件）
  // 'backup' = 主文件读不了，已从 .bak 恢复
  // 'reset'  = 主文件存在但读不了且备份也不可用，只能重建（原文件已留档）
  load() {
    const existed = fs.existsSync(this.file);
    const primary = this.#readFile(this.file);
    this.#tighten(); // 旧版本或手动拷贝可能留下 0644，载入时纠正一次
    if (primary.ok) {
      this.data = primary.data;
      return { recovered: 'none' };
    }

    const backup = this.#readFile(this.backupFile);
    if (backup.ok) {
      this.data = backup.data;
      if (existed) this.#quarantine(this.file);
      this.save();
      return { recovered: existed ? 'backup' : 'none' };
    }

    this.data = emptyLibrary();
    if (!existed) {
      this.save(); // 全新安装：直接建一个空库
      return { recovered: 'none' };
    }
    this.#quarantine(this.file);
    this.save();
    return { recovered: 'reset' };
  }

  #readFile(file) {
    try {
      if (!fs.existsSync(file)) return { ok: false };
      // 超大文件先拦下：正常库几 MB 就到头了，超过上限多半是文件被写坏。
      // 按"读不了"处理而不是硬解析，原文件会被留档，不会丢数据。
      const size = fs.statSync(file).size;
      if (size > MAX_FILE_BYTES) {
        console.error(`[store] 文件过大，按损坏处理 ${file} (${size} 字节)`);
        return { ok: false };
      }
      if (this.codec) {
        // 加密库：解密失败（密钥不对/文件被改）按"读不了"处理，走备份/留档流程
        const plain = this.codec.decode(fs.readFileSync(file));
        return { ok: true, data: sanitizeLibrary(plain) };
      }
      const raw = fs.readFileSync(file, 'utf-8');
      if (!raw.trim()) return { ok: false };
      return { ok: true, data: sanitizeLibrary(JSON.parse(raw)) };
    } catch (err) {
      console.error(`[store] 读取失败 ${file}: ${err.message}`);
      return { ok: false };
    }
  }

  // 把目录与数据文件的权限收紧到 0700 / 0600（尽力而为，失败不影响功能）
  #tighten() {
    const targets = [
      [path.dirname(this.file), 0o700],
      [this.file, 0o600],
      [this.backupFile, 0o600],
    ];
    for (const [target, mode] of targets) {
      try {
        if (fs.existsSync(target)) fs.chmodSync(target, mode);
      } catch {
        /* 只读文件系统等场景下忽略 */
      }
    }
  }

  #quarantine(file) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.renameSync(file, `${file}.corrupt-${stamp}`);
      this.#pruneQuarantined();
    } catch (err) {
      console.error(`[store] 留档坏文件失败: ${err.message}`);
    }
  }

  // 留档文件只保留最近 5 个，避免反复损坏时把目录撑大
  #pruneQuarantined(keep = 5) {
    try {
      const dir = path.dirname(this.file);
      const prefix = `${path.basename(this.file)}.corrupt-`;
      const files = fs.readdirSync(dir).filter((name) => name.startsWith(prefix)).sort();
      for (const name of files.slice(0, Math.max(0, files.length - keep))) {
        fs.rmSync(path.join(dir, name), { force: true });
      }
    } catch (err) {
      console.error(`[store] 清理留档文件失败: ${err.message}`);
    }
  }

  // 原子写入：先写 .tmp，再备份旧文件，最后 rename 覆盖
  // 文件权限固定 0600：文档库里的链接/备注可能是内部资料，不给同机其他用户读
  // 同步版保留给三类场景：load() 修复、replaceStoreData（先写盘成功再承认）、
  // flushSave（锁定/退出前）。日常 mutation 走 scheduleSave → saveAsync。
  save() {
    const tmp = `${this.file}.tmp`;
    const started = DEBUG ? Date.now() : 0;
    this.writeGen += 1; // 作废所有在途异步写：同步写永远代表更新的数据
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const payload = this.codec
        ? this.codec.encode(this.data)
        : `${JSON.stringify(this.data, null, 2)}\n`;
      fs.writeFileSync(tmp, payload, {
        encoding: this.codec ? undefined : 'utf-8',
        mode: 0o600,
      });
      try {
        if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.backupFile);
        fs.renameSync(tmp, this.file);
      } catch (err) {
        // rename 在个别文件系统上会失败，退化为直接写（按 Buffer 搬运，密文/文本都安全）
        fs.writeFileSync(this.file, fs.readFileSync(tmp), { mode: 0o600 });
        fs.rmSync(tmp, { force: true });
      }
      // writeFileSync 的 mode 只在新建文件时生效，这里兜底纠正已存在文件的权限（失败不影响功能）
      try {
        fs.chmodSync(this.file, 0o600);
      } catch {
        /* 权限纠正失败可忽略 */
      }
      this.#countSave(started);
    } catch (err) {
      console.error(`[store] 保存失败: ${err.message}`);
      throw new Error(`保存失败：${err.message}`);
    }
  }

  #countSave(started) {
    this.saveStats.count += 1;
    // 任何一次写盘成功（同步 flush 或异步）都恢复正常重试状态
    this.failCount = 0;
    this.nextRetryDelay = 0;
    this.retryExhausted = false;
    if (DEBUG) {
      this.saveStats.lastMs = Date.now() - started;
      this.saveStats.totalMs += this.saveStats.lastMs;
      console.log(
        `[store] save #${this.saveStats.count} 耗时 ${this.saveStats.lastMs}ms 累计 ${this.saveStats.totalMs}ms（async=${this.saveStats.asyncCount}）`
      );
    }
  }

  // ---------- 防抖 + 异步写盘 ----------

  // mutation 统一入口：防抖模式下标记 dirty 并挂一个 300ms 的合并窗口；
  // 非防抖模式（单测、旧行为）直接同步落盘。
  scheduleSave() {
    if (!this.deferSaves) {
      this.save();
      return;
    }
    this.dirty = true;
    // 已放弃自动重试（连续失败）：不再自动排期，等锁定/退出/改库前的显式 flush
    if (this.retryExhausted) return;
    if (this.saveTimer !== null || this.saving) return; // 已有窗口在等/在写，写完后会补一轮
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveAsync();
    }, SAVE_DEBOUNCE_MS);
  }

  markDirty() {
    if (this.deferSaves) this.dirty = true;
  }

  // 异步原子写：与同步 save() 相同的「tmp → 备份 → rename → chmod」语义，
  // 重活（序列化、写 tmp、复制备份）走 fs.promises，不阻塞主进程事件循环。
  //
  // 并发保护（两段式）：
  //   1) 重活阶段先领一个世代号（writeGen），每步之后检查是否已被同步 flush 接管；
  //   2) 真正的落盘放在**同步提交段**里：从"检查世代号"到"两次 renameSync"之间
  //      没有任何 await。JS 是单线程，因此 flushSave()/cancelScheduledSave()
  //      不可能插进这段中间——不会出现"旧载荷在 flush 之后 rename、把新数据盖掉"。
  //      备份也先复制到暂存位、在同一提交段里 rename，保证 .bak 永远是"上一次保存"，
  //      不会出现"in-flight 写把 .bak 刷成和主文件一样"。
  saveAsync() {
    if (!this.deferSaves || !this.dirty || this.saving) return Promise.resolve();
    this.dirty = false;
    this.saving = true;
    const gen = (this.writeGen += 1);
    const tmp = `${this.file}.${gen}.tmp`;
    const stagedBackup = `${this.backupFile}.${gen}.next`;
    const started = DEBUG ? Date.now() : 0;
    const stale = () => gen !== this.writeGen;
    const cleanup = () => {
      fs.promises.rm(tmp, { force: true }).catch(() => {});
      fs.promises.rm(stagedBackup, { force: true }).catch(() => {});
    };
    let failed = false; // 失败时不能走"成功"计数与状态重置
    return (async () => {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const payload = this.codec
        ? this.codec.encode(this.data)
        : `${JSON.stringify(this.data, null, 2)}\n`;
      await fs.promises.writeFile(tmp, payload, {
        encoding: this.codec ? undefined : 'utf-8',
        mode: 0o600,
      });
      if (stale()) return; // 已被同步 flush 接管，丢弃这份载荷
      const hasMain = fs.existsSync(this.file);
      if (hasMain) await fs.promises.copyFile(this.file, stagedBackup);

      // ---- 同步提交段开始 ----
      if (stale()) return; // 复制备份期间被 flush 接管：丢弃，主文件与 .bak 都保持 flush 写入的状态
      try {
        if (hasMain) fs.renameSync(stagedBackup, this.backupFile);
        fs.renameSync(tmp, this.file);
      } catch {
        // 与同步版一致的退化路径：rename 不可用时按 Buffer 直接覆盖
        if (hasMain) {
          try {
            fs.renameSync(stagedBackup, this.backupFile);
          } catch {
            /* 备份替换失败不阻断主文件写入 */
          }
        }
        fs.writeFileSync(this.file, fs.readFileSync(tmp), { mode: 0o600 });
        fs.rmSync(tmp, { force: true });
      }
      try {
        fs.chmodSync(this.file, 0o600); // 已存在的旧文件 mode 不会变，兜底纠正（一次 syscall）
      } catch {
        /* 权限纠正失败可忽略 */
      }
      // ---- 同步提交段结束 ----
    })()
      .catch((err) => {
        failed = true;
        cleanup();
        // 已被同步 flush 接管（世代号前进）：这份旧载荷本来就要作废，
        // 它的失败不该把 dirty 翻回来，也不该占用重试配额。
        if (stale()) return;
        this.dirty = true; // 数据没落盘，保持 dirty 等下一次调度/flush 重试
        this.failCount += 1;
        if (this.failCount > this.retryDelays.length) {
          this.retryExhausted = true;
          this.nextRetryDelay = 0;
          console.error(
            `[store] 异步保存连续失败 ${this.failCount} 次（${err.message}），已停止自动重试；` +
              '锁定/退出/导入前的 flush 仍会再尝试落盘'
          );
          return;
        }
        this.nextRetryDelay = this.retryDelays[this.failCount - 1];
        console.error(
          `[store] 异步保存失败（第 ${this.failCount} 次）：${err.message}，${this.nextRetryDelay}ms 后重试`
        );
      })
      .then(() => {
        this.saving = false;
        cleanup(); // 清理 stale 放弃时留下的 tmp / 暂存备份
        // 失败时不计数、不重置退避状态（否则会被当成"保存成功"进而死循环重试）
        if (!failed) {
          this.saveStats.asyncCount += 1;
          this.#countSave(started);
        }
        // 写入期间又产生变更（或失败重试）：再挂一个窗口。
        // 失败重试用退避延迟，正常变更用默认防抖窗口。
        if (this.dirty && this.saveTimer === null && this.deferSaves && !this.retryExhausted) {
          const delay = this.nextRetryDelay || SAVE_DEBOUNCE_MS;
          this.nextRetryDelay = 0;
          this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.saveAsync();
          }, delay);
        }
      });
  }

  // 锁定 / 退出 / 换库前调用：清掉防抖窗口，把未落盘的变更同步写下去。
  // 同步写会前进 writeGen，在途的异步写随之作废（不会覆盖这里写下的数据）。
  //
  // 判定条件是 `dirty || saving`，不能只看 dirty：
  // saveAsync 一开始就把 dirty 清成 false，而载荷要到之后才真正提交（写 tmp → 备备份 →
  // 提交段 rename）。在这个几毫秒到几十毫秒的窗口里，内存里那份才是最新数据；
  // 若此时锁定/退出触发 flush 只推进世代号，就会把唯一一份最新载荷作废——
  // 磁盘停在上一次，.bak 也是旧版，用户最后一次变更静默丢失。
  flushSave() {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.deferSaves) return; // 非防抖模式下每次变更都已即时落盘
    if (this.dirty || this.saving) {
      this.dirty = false;
      try {
        this.save();
      } catch (err) {
        // 同步写失败（磁盘满/只读）：把 dirty 放回去，后续 flush / 重试仍有机会落盘，
        // 不能让"写失败"顺带把待写状态也清掉。
        this.dirty = true;
        throw err;
      }
    } else {
      this.writeGen += 1; // 没有待写内容也没有在途写：只作废可能存在的旧异步提交
    }
  }

  // 丢弃未落盘的调度（换库/重置前用：数据马上会被替换或清空，旧调度不能再写）。
  // 注意：这会放弃 dirty 变更本身，只应在"内存数据即将整体作废"时调用。
  cancelScheduledSave() {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.dirty = false;
    this.writeGen += 1; // 同样作废在途异步写，防止旧实例在换库后重建旧文件
    this.failCount = 0;
    this.retryExhausted = false;
    this.nextRetryDelay = 0;
  }

  // 暴露给渲染进程的快照（附带数据文件位置，便于用户备份）
  snapshot() {
    return {
      ...super.snapshot(),
      dataFile: this.file,
      backupFile: this.backupFile,
    };
  }
}

module.exports = { Store, normalizeUrl, urlKey, fallbackTitle, LIMITS, SCHEMA_VERSION, sanitizeLibrary };