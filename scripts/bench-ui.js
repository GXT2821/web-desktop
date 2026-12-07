#!/usr/bin/env node
/**
 * 界面性能打点 + 渲染层功能自检（对应优化方案 §5）。
 *
 * 用法：
 *   node scripts/bench-ui.js                 # 默认 2000 条模拟文档
 *   DOCS=5000 node scripts/bench-ui.js       # 换数据规模
 *   DOCVAULT_LAUNCH_ARGS="--no-sandbox --disable-gpu" node scripts/bench-ui.js
 *
 * 做的事：
 *   1. 在 .tmp-bench/data 里生成一份模拟 library.json（不碰真实数据）；
 *   2. 启动 Electron（--remote-debugging-port），通过 CDP 驱动真实界面；
 *   3. 打点并打印 JSON：
 *      - coldStartToShellMs   进程启动 → 侧栏统计出现（首屏可交互）
 *      - firstBatchCards      首屏实际挂载的卡片数（窗口化后应远小于总数）
 *      - nodesAfterFirstPaint 首屏 DOM 节点总数
 *      - appendAfterScrollMs  滚到底部追加下一批的耗时；cardsAfterScroll 追加后的卡片数
 *      - searchMaxFrameGapMs  连续输入 8 个字符期间的最大帧间隔（主线程阻塞）
 *      - searchTotalMs        8 次击键的同步处理总耗时
 *      - searchHits           搜索命中数（功能校验：应 > 0 且与「标题含关键词」一致）
 *      - starClickLatencyMs   点星标 → 卡片状态可见的延迟
 *      - starPersisted        星标是否真的落盘（重启前读一次 library.json 内存快照）
 *   4. 关闭应用，退出码 0 表示全部自检通过。
 *
 * 说明：这是"原应用内实测"的脚本，数字随机器/数据规模变化；与 demo/index.html 的
 * 模拟数字不是同一口径，不要混用。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '.tmp-bench');
const DATA = path.join(ROOT, 'data');
const PORT = 9228;
const DOC_COUNT = Math.max(10, Number(process.env.DOCS) || 2000);
const TAG_POOL = ['性能', '文档', '协作', '设计', '后端', '前端', '运维', '学习', '会议', '规范'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (s) => fs.writeSync(1, `[bench] ${s}\n`);

let electronProc = null;
const sockets = new Set();

function cleanup() {
  for (const ws of sockets) {
    try { ws.close(); } catch { /* 忽略 */ }
  }
  sockets.clear();
  if (electronProc && !electronProc.killed) {
    try { electronProc.kill(); } catch { /* 忽略 */ }
  }
}
function finish(code) {
  cleanup();
  setTimeout(() => process.exit(code), 300);
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

// ---------- 造数据 ----------

function seedLibrary() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  const folders = [];
  for (let i = 0; i < 20; i += 1) {
    folders.push({
      id: `f_seed${i}`,
      name: `分组 ${String(i + 1).padStart(2, '0')}`,
      parentId: i >= 15 ? `f_seed${i - 15}` : null,
      createdAt: Date.now() - i * 1000,
    });
  }
  const docs = [];
  for (let i = 0; i < DOC_COUNT; i += 1) {
    const tag1 = TAG_POOL[i % TAG_POOL.length];
    const tag2 = TAG_POOL[(i * 7) % TAG_POOL.length];
    docs.push({
      id: `d_seed${i}`,
      title: `${i % 3 === 0 ? '性能' : '普通'}文档 ${i} · ${tag1}`,
      url: `https://example.com/doc/${i}`,
      folderId: i % 4 === 0 ? null : folders[i % folders.length].id,
      tags: tag1 === tag2 ? [tag1] : [tag1, tag2],
      note: i % 5 === 0 ? `这是第 ${i} 条文档的备注，用来验证搜索会扫到备注字段` : '',
      star: i % 17 === 0,
      titleAuto: false,
      createdAt: Date.now() - i * 60000,
      updatedAt: Date.now() - i * 60000,
      openedAt: i % 11 === 0 ? Date.now() - i * 1000 : null,
      openCount: i % 11 === 0 ? 1 + (i % 5) : 0,
    });
  }
  fs.writeFileSync(
    path.join(DATA, 'library.json'),
    `${JSON.stringify({ version: 1, folders, docs }, null, 2)}\n`,
    { encoding: 'utf-8', mode: 0o600 }
  );
  return { docs: docs.length, folders: folders.length, starred: docs.filter((d) => d.star).length };
}

// ---------- CDP ----------

async function targets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  return res.json();
}

async function connect(match) {
  const list = await targets();
  const page = list.find((t) => t.type === 'page' && t.url.includes(match));
  if (!page) throw new Error(`no target: ${match} (have: ${list.map((t) => t.url).join(', ')})`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  sockets.add(ws);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const pending = new Map();
  const failAll = (reason) => {
    for (const [, p] of pending) p.reject(new Error(reason));
    pending.clear();
  };
  ws.onclose = () => failAll('target closed');
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) {
        p.reject(new Error(`cdp: ${m.error.message}`));
      } else if (m.result && m.result.exceptionDetails) {
        const d = m.result.exceptionDetails;
        p.reject(new Error(`page: ${(d.exception && d.exception.description) || d.text}`));
      } else {
        p.resolve(m.result ? m.result.result.value : null);
      }
    }
  };
  const evaluate = (expression) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('evaluate timeout'));
    }, 20000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  });
  return { ws, evaluate };
}

async function waitFor(fn, timeout = 30000, step = 100) {
  const end = Date.now() + timeout;
  let lastErr;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(step);
  }
  throw new Error(`waitFor timeout${lastErr ? `: ${lastErr.message}` : ''}`);
}

// 页面内：统计 DOM 规模
const COUNT_DOM = `({
  cards: document.querySelectorAll('.doc-card').length,
  nodes: document.querySelectorAll('#libraryView *').length,
})`;

async function main() {
  const seeded = seedLibrary();
  log(`模拟数据已生成：${seeded.docs} 条文档 / ${seeded.folders} 个文件夹（${ROOT}）`);

  const electronBin = require('electron');
  const env = { ...process.env, DOCVAULT_DATA_DIR: DATA };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.DOCVAULT_LAUNCH_ARGS;
  const args = ['.', `--remote-debugging-port=${PORT}`];
  // 受限环境（容器/无 GUI/沙箱不可用）可追加启动参数，例如 --no-sandbox --disable-gpu
  if (process.env.DOCVAULT_LAUNCH_ARGS) args.push(...process.env.DOCVAULT_LAUNCH_ARGS.split(/\s+/).filter(Boolean));

  const startedAt = Date.now();
  electronProc = spawn(electronBin, args, { cwd: path.join(__dirname, '..'), env, stdio: 'ignore' });
  await waitFor(async () => {
    try { await targets(); return true; } catch { return null; }
  }, 40000);
  const shell = await connect('shell.html');
  await waitFor(() => shell.evaluate(`document.querySelector('.side-foot').textContent.includes('条记录')`), 40000);
  const coldStartToShellMs = Date.now() - startedAt;
  const bootMarks = await shell.evaluate('window.__bootMarks || null');
  log(`首屏就绪：${coldStartToShellMs}ms（页面内打点：${JSON.stringify(bootMarks)}）`);

  // 首屏 DOM 规模（等两个 rAF 让首批渲染落定）
  const firstPaint = await shell.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(${COUNT_DOM}))))`);

  // 滚到底 → 追加下一批
  const scrollResult = await shell.evaluate(`(() => {
    const view = document.getElementById('libraryView');
    const before = document.querySelectorAll('.doc-card').length;
    const t0 = performance.now();
    view.scrollTop = view.scrollHeight;
    return new Promise((resolve) => {
      // 等哨兵回调把下一批追加进来（最多 2s）
      const deadline = t0 + 2000;
      const tick = () => {
        const now = document.querySelectorAll('.doc-card').length;
        if (now > before || performance.now() > deadline) {
          resolve({ before, after: now, ms: Math.round(performance.now() - t0) });
        } else {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    });
  })()`);

  // 搜索：连打 8 个字符，边打边记录帧间隔
  const searchResult = await shell.evaluate(`(async () => {
    const input = document.getElementById('search');
    const view = document.getElementById('libraryView');
    view.scrollTop = 0;
    const text = '性能文档';
    let frames = [];
    let last = performance.now();
    let running = true;
    const loop = () => {
      if (!running) return;
      const now = performance.now();
      frames.push(now - last);
      last = now;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    const sync = [];
    for (const ch of text) {
      input.value += ch;
      const t0 = performance.now();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      sync.push(performance.now() - t0);
      await new Promise((r) => setTimeout(r, 40));
    }
    await new Promise((r) => setTimeout(r, 400));
    running = false;
    // 命中数取列表标题里的「N 条」（窗口化后 DOM 里只有已渲染批次，不能数卡片）
    const sub = document.getElementById('listSub').textContent || '';
    const hits = Number((sub.match(/(\\d+)\\s*条/) || [])[1] || 0);
    return {
      syncTotalMs: Math.round(sync.reduce((a, b) => a + b, 0) * 100) / 100,
      maxFrameGapMs: Math.round(Math.max(...frames) * 10) / 10,
      hits,
      listSub: sub,
      query: input.value,
      cardsInDom: document.querySelectorAll('.doc-card').length,
    };
  })()`);
  // 功能校验：命中数应与"标题或备注含关键词"的真实条数一致（受首屏分批影响，只比总数）
  const expectedHits = await shell.evaluate(`window.api.getLibrary().then((lib) => lib.docs.filter((d) => {
    const hay = (d.title + '\\n' + d.url + '\\n' + d.note + '\\n' + d.tags.join(' ')).toLowerCase();
    return '性能文档'.split(/\\s+/).filter(Boolean).every((w) => hay.includes(w));
  }).length)`);

  // 清空搜索，回到全部视图
  await shell.evaluate(`(() => {
    const input = document.getElementById('search');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(400);

  // 星标点击延迟：点第一张卡片的星标，等 on/off 状态变化
  const starResult = await shell.evaluate(`(() => {
    const card = document.querySelector('.doc-card');
    if (!card) return Promise.resolve(null);
    const id = card.dataset.id;
    const before = card.querySelector('.doc-star').classList.contains('on');
    const target = !before;
    // 侧栏四个计数（全部/星标/最近/未分类）：点星标后"全部"必须不变（M2 计数漂移回归）
    const readCounts = () => [...document.querySelectorAll('#sidenav .side-item .count')]
      .map((n) => Number(n.textContent));
    window.__countsBeforeStar = readCounts();
    const t0 = performance.now();
    card.querySelector('.doc-star').click();
    // 每次轮询重新按 id 找节点：旧实现是全量重绘（节点被整体替换），
    // 增量实现是原地改 class。两种都要能测出来，否则基线会误判成"没有反馈"。
    return new Promise((resolve) => {
      const deadline = t0 + 5000;
      const tick = () => {
        const fresh = document.querySelector('.doc-card[data-id="' + id + '"] .doc-star');
        if (fresh && fresh.classList.contains('on') === target) {
          resolve({
            ms: Math.round((performance.now() - t0) * 10) / 10,
            before,
            after: target,
            countsBefore: window.__countsBeforeStar,
          });
        } else if (performance.now() > deadline) {
          resolve({ ms: -1, timeout: true });
        } else {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    });
  })()`);

  // 星标是否落到主进程（不只是界面上的乐观翻转）
  await sleep(500);
  const starPersisted = await shell.evaluate(`window.api.getLibrary().then((lib) => lib.docs.filter((d) => d.star).length)`);
  // M2：乐观 + 服务端两次应用后，侧栏"全部文档"不得减少（历史缺陷是每点一次 -2）
  const countsAfterStar = await shell.evaluate(`[...document.querySelectorAll('#sidenav .side-item .count')]
    .map((n) => Number(n.textContent))`);

  const result = {
    docs: seeded.docs,
    starSeeded: seeded.starred,
    coldStartToShellMs,
    pageSkeletonAtMs: bootMarks ? Math.round(bootMarks.skeletonAt) : null,
    pageInteractiveAtMs: bootMarks && bootMarks.interactiveAt ? Math.round(bootMarks.interactiveAt) : null,
    firstBatchCards: firstPaint.cards,
    nodesAfterFirstPaint: firstPaint.nodes,
    appendAfterScrollMs: scrollResult.ms,
    cardsAfterScroll: scrollResult.after,
    searchTotalMs: searchResult.syncTotalMs,
    searchMaxFrameGapMs: searchResult.maxFrameGapMs,
    searchHits: searchResult.hits,
    searchDebug: { listSub: searchResult.listSub, query: searchResult.query, cardsInDom: searchResult.cardsInDom },
    searchExpectedHits: expectedHits,
    starClickLatencyMs: starResult ? starResult.ms : null,
    starPersisted,
    countsBeforeStar: starResult ? starResult.countsBefore : null,
    countsAfterStar,
  };
  log(JSON.stringify(result, null, 2));

  const failures = [];
  if (result.firstBatchCards <= 0) failures.push('首屏没有渲染任何卡片');
  if (firstPaint.cards >= seeded.docs) failures.push('首屏把全部文档都挂载了（窗口化未生效）');
  if (!(scrollResult.after > scrollResult.before)) failures.push('滚到底部后没有追加下一批');
  if (result.searchHits <= 0) failures.push('搜索没有命中任何文档');
  if (result.searchHits !== result.searchExpectedHits) {
    failures.push(`搜索命中 ${result.searchHits} 与预期 ${result.searchExpectedHits} 不一致`);
  }
  if (!starResult || starResult.ms < 0) failures.push('点星标后界面没有反馈');
  if (starResult && starResult.countsBefore && Array.isArray(countsAfterStar)) {
    const [allBefore, starBefore] = starResult.countsBefore;
    const [allAfter, starAfter] = countsAfterStar;
    if (allAfter !== allBefore) {
      failures.push(`点星标后「全部文档」计数从 ${allBefore} 漂移到 ${allAfter}（M2 计数漂移）`);
    }
    const delta = starResult.after ? 1 : -1;
    if (starAfter !== starBefore + delta) {
      failures.push(`「星标」计数应从 ${starBefore} 变为 ${starBefore + delta}，实际 ${starAfter}`);
    }
  }
  if (result.starPersisted !== seeded.starred + 1 && result.starPersisted !== seeded.starred - 1) {
    failures.push(`星标没有正确落库（期望 ${seeded.starred}±1，实际 ${result.starPersisted}）`);
  }
  // BENCH_NO_ASSERT=1：只打点不判定（用于在旧版本上取基线数字，旧版本本来就不满足新断言）
  if (process.env.BENCH_NO_ASSERT === '1') {
    log('已跳过自检（BENCH_NO_ASSERT=1）');
    finish(0);
  }
  if (failures.length) {
    log(`自检失败：${failures.join('；')}`);
    finish(1);
  } else {
    log('自检通过 ✅');
    finish(0);
  }
}

main().catch((err) => {
  log(`FAIL: ${err && err.stack ? err.stack : err}`);
  finish(1);
});