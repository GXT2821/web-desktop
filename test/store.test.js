/**
 * 数据层测试（不依赖 Electron，直接 node --test 跑）
 *
 * 覆盖两类东西：
 * 1) 功能正确性：URL 归一化、标签去重、打开计数、文件夹 keep/cascade 删除、持久化与备份；
 * 2) 安全不变量：只接受 http/https、字段白名单（不可注入任意字段/污染原型）、长度上限、
 *    文件权限 0600、坏数据不放大成"整个库失效"。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store, normalizeUrl, urlKey, fallbackTitle, LIMITS, sanitizeLibrary } = require('../src/store');

// 每个用例一个独立目录，跑完即删
function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docvault-test-'));
  const file = path.join(dir, 'library.json');
  try {
    return fn({ dir, file, store: new Store(file) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- 相同链接不重复添加 ----------

test('urlKey：同链接不同写法（结尾斜杠、缺协议）归为同一条，但不吞掉路径/查询差异', () => {
  assert.equal(urlKey('https://x.com/a/'), urlKey('https://x.com/a'));
  assert.equal(urlKey('x.com/a'), urlKey('https://x.com/a'));
  assert.notEqual(urlKey('https://x.com/a?x=1'), urlKey('https://x.com/a'));
  assert.notEqual(urlKey('https://x.com/a/b'), urlKey('https://x.com/a'));
});

test('addDoc：同一目录下同链接重复添加报错，不新增记录', () => {
  withStore(({ store }) => {
    const first = store.addDoc({ url: 'https://kdocs.cn/l/abc', title: '需求文档' });
    assert.equal(store.data.docs.length, 1);

    let caught = null;
    try {
      store.addDoc({ url: 'https://kdocs.cn/l/abc', title: '再加一次' });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, '重复添加应当报错');
    assert.match(caught.message, /相同链接/);
    assert.match(caught.message, /需求文档/);
    assert.equal(caught.code, 'DUPLICATE_URL');
    assert.equal(caught.existingId, first.id);
    assert.equal(store.data.docs.length, 1, '重复添加不能产生新记录');
  });
});

test('addDoc：重复判断只看同一目录——不同文件夹允许同链接各存一份', () => {
  withStore(({ store }) => {
    const f1 = store.addFolder('工作', null);
    const f2 = store.addFolder('个人', null);
    store.addDoc({ url: 'https://kdocs.cn/l/abc', title: '工作里的', folderId: f1.id });

    // 同一目录 → 拒绝
    assert.throws(() => store.addDoc({ url: 'https://kdocs.cn/l/abc', folderId: f1.id }), /相同链接/);
    // 另一个目录 → 允许
    const inF2 = store.addDoc({ url: 'https://kdocs.cn/l/abc', title: '个人里的', folderId: f2.id });
    assert.equal(store.data.docs.length, 2);
    // 未分类（folderId 为空）也算一个独立目录
    const unfiled = store.addDoc({ url: 'https://kdocs.cn/l/abc', title: '未分类的' });
    assert.equal(store.data.docs.length, 3);
    assert.equal(store.findDuplicate('https://kdocs.cn/l/abc/', f1.id).title, '工作里的');
    assert.equal(store.findDuplicate('https://kdocs.cn/l/abc', f2.id).id, inF2.id);
    assert.equal(store.findDuplicate('https://kdocs.cn/l/abc', null).id, unfiled.id);
    assert.equal(store.findDuplicate('https://kdocs.cn/l/abc', 'no-such-folder'), null);
  });
});

test('addDoc：同链接的别样写法也算重复；不同链接不受影响', () => {
  withStore(({ store }) => {
    store.addDoc({ url: 'https://kdocs.cn/l/abc', title: '原文档' });
    assert.throws(() => store.addDoc({ url: 'https://kdocs.cn/l/abc/' }), /相同链接/);
    assert.throws(() => store.addDoc({ url: 'kdocs.cn/l/abc' }), /相同链接/);

    const other = store.addDoc({ url: 'https://kdocs.cn/l/xyz', title: '另一篇' });
    assert.equal(store.data.docs.length, 2);
    assert.equal(store.findByUrl('https://kdocs.cn/l/abc/').title, '原文档');
    assert.equal(store.findByUrl('https://kdocs.cn/l/xyz').id, other.id);
    assert.equal(store.findByUrl('https://kdocs.cn/l/none'), null);
  });
});

test('updateDoc：不能把链接改成库里已有文档的链接', () => {
  withStore(({ store }) => {
    const a = store.addDoc({ url: 'https://a.example.com/1', title: 'A' });
    const b = store.addDoc({ url: 'https://b.example.com/2', title: 'B' });

    let caught = null;
    try {
      store.updateDoc(b.id, { url: 'https://a.example.com/1' });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, '同目录下改成已有链接应当被拒');
    assert.equal(caught.code, 'DUPLICATE_URL');
    assert.equal(store.data.docs.length, 2);
    assert.equal(store.data.docs.find((d) => d.id === b.id).url, 'https://b.example.com/2', '改链接失败不能改一半');

    // 自己保持原链接不算冲突
    store.updateDoc(a.id, { url: 'https://a.example.com/1' });
    assert.equal(store.data.docs.length, 2);
  });
});

test('updateDoc：不同目录的同链接不冲突', () => {
  withStore(({ store }) => {
    const f1 = store.addFolder('A', null);
    const f2 = store.addFolder('B', null);
    store.addDoc({ url: 'https://x.example.com/1', title: 'A 里的', folderId: f1.id });
    const b = store.addDoc({ url: 'https://y.example.com/2', title: 'B 里的', folderId: f2.id });
    store.updateDoc(b.id, { url: 'https://x.example.com/1' }); // 跨目录，应当允许
    assert.equal(store.data.docs.length, 2);
  });
});

test('updateDoc：同时改文件夹时按目标目录判重（避免同目录出现两条同链接）', () =>
  withStore(({ store }) => {
    const f1 = store.addFolder('A', null);
    const f2 = store.addFolder('B', null);
    const a = store.addDoc({ url: 'https://x.example.com/1', title: 'A 里的', folderId: f1.id });
    store.addDoc({ url: 'https://x.example.com/1', title: 'B 里的', folderId: f2.id });

    // 只移文件夹：目标目录已有同链接，必须拒绝
    assert.throws(() => store.updateDoc(a.id, { folderId: f2.id }), /该链接已被同目录/);
    // 改链接 + 移文件夹：按目标目录查，同样拒绝
    assert.throws(
      () => store.updateDoc(a.id, { folderId: f2.id, url: 'https://x.example.com/1/' }),
      /该链接已被同目录/
    );
    // 失败不能改一半
    assert.equal(store.data.docs.find((d) => d.id === a.id).folderId, f1.id);

    // 目标目录没有同链接时允许移动
    const c = store.addDoc({ url: 'https://y.example.com/2', title: 'C', folderId: f1.id });
    store.updateDoc(c.id, { folderId: f2.id });
    assert.equal(store.data.docs.find((d) => d.id === c.id).folderId, f2.id);
  }));

// ---------- URL 归一化与协议白名单 ----------

test('normalizeUrl：补全协议、规范化、保留路径与查询', () => {
  assert.equal(normalizeUrl('example.com/x'), 'https://example.com/x');
  assert.equal(normalizeUrl('  https://Example.COM/a/../b?q=1  '), 'https://example.com/b?q=1');
  assert.equal(normalizeUrl('http://example.com'), 'http://example.com/');
});

test('normalizeUrl：拒绝非 http/https 协议与非法输入', () => {
  const bad = [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'ftp://example.com/a',
    'chrome://settings',
    '',
    '   ',
    'https://', // 没有主机名
  ];
  for (const input of bad) {
    assert.throws(() => normalizeUrl(input), /链接|http/, `应拒绝: ${input}`);
  }
});

test('normalizeUrl：超长链接按上限截断', () => {
  const long = `https://example.com/${'a'.repeat(5000)}`;
  assert.equal(normalizeUrl(long).length, LIMITS.url);
});

test('fallbackTitle：域名 + 路径尾段，纯数字尾段丢弃', () => {
  assert.equal(fallbackTitle('https://www.example.com/guide/install'), 'example.com / install');
  assert.equal(fallbackTitle('https://example.com/doc/1'), 'example.com');
  assert.equal(fallbackTitle('https://example.com/'), 'example.com');
});

// ---------- 文档增删改 ----------

test('addDoc：无标题时自动推导并标记 titleAuto', () =>
  withStore(({ store }) => {
    store.load();
    const doc = store.addDoc({ url: 'example.com/a/b' });
    assert.equal(doc.url, 'https://example.com/a/b');
    assert.equal(doc.title, 'example.com / b');
    assert.equal(doc.titleAuto, true);
    assert.equal(doc.openCount, 0);
    assert.equal(doc.openedAt, null);
    assert.equal(store.snapshot().docs.length, 1);
  }));

test('addDoc：拒绝 javascript: 链接（安全不变量）', () =>
  withStore(({ store }) => {
    store.load();
    assert.throws(() => store.addDoc({ url: 'javascript:alert(1)' }));
    assert.equal(store.snapshot().docs.length, 0);
  }));

test('updateDoc：只接受白名单字段，未知字段不会写入', () =>
  withStore(({ store }) => {
    store.load();
    const doc = store.addDoc({ url: 'https://example.com/', title: '原标题' });
    store.updateDoc(doc.id, { title: '新标题', hacked: true, openCount: 999 });
    const after = store.snapshot().docs[0];
    assert.equal(after.title, '新标题');
    assert.equal('hacked' in after, false);
    assert.equal(after.openCount, 0, 'openCount 不该由 patch 随意改写');
  }));

test('updateDoc：清空标题会回退为自动标题', () =>
  withStore(({ store }) => {
    store.load();
    const doc = store.addDoc({ url: 'https://example.com/path', title: '手填' });
    store.updateDoc(doc.id, { title: '' });
    const after = store.snapshot().docs[0];
    assert.equal(after.title, 'example.com / path');
    assert.equal(after.titleAuto, true);
  }));

test('autoTitle：只在自动标题状态下补全一次', () =>
  withStore(({ store }) => {
    store.load();
    const doc = store.addDoc({ url: 'https://example.com/doc' });
    store.updateDoc(doc.id, { autoTitle: '真实网页标题' });
    assert.equal(store.snapshot().docs[0].title, '真实网页标题');
    assert.equal(store.snapshot().docs[0].titleAuto, false);
    // 再来一次不应覆盖
    store.updateDoc(doc.id, { autoTitle: '第二个标题' });
    assert.equal(store.snapshot().docs[0].title, '真实网页标题');
  }));

test('autoTitle：手动改过标题的文档不被网页标题覆盖', () =>
  withStore(({ store }) => {
    store.load();
    const doc = store.addDoc({ url: 'https://example.com/doc', title: '我填的' });
    store.updateDoc(doc.id, { autoTitle: '网页标题' });
    assert.equal(store.snapshot().docs[0].title, '我填的');
  }));

test('touchDoc：累加打开次数并记录时间', () =>
  withStore(({ store }) => {
    store.load();
    const doc = store.addDoc({ url: 'https://example.com/' });
    store.touchDoc(doc.id);
    store.touchDoc(doc.id);
    const after = store.snapshot().docs[0];
    assert.equal(after.openCount, 2);
    assert.ok(after.openedAt > 0);
    assert.equal(store.touchDoc('不存在的 id'), null);
  }));

test('deleteDoc：删除后不可再更新', () =>
  withStore(({ store }) => {
    store.load();
    const doc = store.addDoc({ url: 'https://example.com/' });
    store.deleteDoc(doc.id);
    assert.equal(store.snapshot().docs.length, 0);
    assert.throws(() => store.updateDoc(doc.id, { title: 'x' }), /不存在/);
  }));

// ---------- 标签与长度上限 ----------

test('标签：去 # 前缀、大小写去重、超限截断', () =>
  withStore(({ store }) => {
    store.load();
    const doc = store.addDoc({
      url: 'https://example.com/',
      tags: ['#支付', '支付', 'React', 'react', '', 123, 'x'.repeat(100)],
    });
    const tags = store.snapshot().docs[0].tags;
    assert.deepEqual(tags, ['支付', 'React', 'x'.repeat(LIMITS.tag)]);
    assert.ok(tags.length <= LIMITS.tags);
  }));

test('长度上限：标题、备注按上限截断', () =>
  withStore(({ store }) => {
    store.load();
    const doc = store.addDoc({
      url: 'https://example.com/',
      title: 't'.repeat(500),
      note: 'n'.repeat(5000),
    });
    const after = store.snapshot().docs[0];
    assert.equal(after.title.length, LIMITS.title);
    assert.equal(after.note.length, LIMITS.note);
  }));

test('控制字符被清理（避免写进 JSON 破坏结构）', () =>
  withStore(({ store }) => {
    store.load();
    const doc = store.addDoc({ url: 'https://example.com/', title: 'a\u0000b\u001fc' });
    assert.equal(store.snapshot().docs[0].title, 'a b c');
  }));

// ---------- 文件夹 ----------

test('文件夹：嵌套、非法父级挂回根目录', () =>
  withStore(({ store }) => {
    store.load();
    const parent = store.addFolder('工作', null);
    const child = store.addFolder('项目', parent.id);
    store.addDoc({ url: 'https://example.com/a', folderId: child.id });
    const lib = store.snapshot();
    assert.equal(lib.folders.find((f) => f.id === child.id).parentId, parent.id);
    // 不存在的父级 → null
    store.renameFolder(child.id, '项目2');
    const orphan = store.addFolder('孤儿', 'no-such-id');
    assert.equal(orphan.parentId, null);
  }));

test('deleteFolder(keep)：子文件夹上提、文档移到未分类', () =>
  withStore(({ store }) => {
    store.load();
    const parent = store.addFolder('父', null);
    const child = store.addFolder('子', parent.id);
    const doc = store.addDoc({ url: 'https://example.com/a', folderId: child.id });

    const result = store.deleteFolder(parent.id, 'keep');
    const lib = store.snapshot();
    assert.equal(result.removedFolders, 1);
    assert.equal(result.promotedFolders, 1);
    assert.equal(result.removedDocs, 0);
    assert.equal(lib.folders.find((f) => f.id === child.id).parentId, null);
    assert.equal(lib.docs.find((d) => d.id === doc.id).folderId, null);
  }));

test('deleteFolder(cascade)：整棵子树连同文档一起删', () =>
  withStore(({ store }) => {
    store.load();
    const parent = store.addFolder('父', null);
    const child = store.addFolder('子', parent.id);
    store.addDoc({ url: 'https://example.com/a', folderId: child.id });
    store.addDoc({ url: 'https://example.com/b' }); // 不在该子树

    const result = store.deleteFolder(parent.id, 'cascade');
    const lib = store.snapshot();
    assert.equal(result.removedFolders, 2);
    assert.equal(result.removedDocs, 1);
    assert.equal(lib.folders.length, 0);
    assert.equal(lib.docs.length, 1);
  }));

// ---------- 持久化 / 备份 / 恢复 ----------

test('持久化：重新加载后数据一致，且不留 .tmp 残file', () =>
  withStore(({ file, store }) => {
    store.load();
    const doc = store.addDoc({ url: 'https://example.com/keep', title: '保留' });
    store.addDoc({ url: 'https://example.com/second' });

    const reopened = new Store(file);
    assert.equal(reopened.load().recovered, 'none');
    const docs = reopened.snapshot().docs;
    assert.equal(docs.length, 2);
    assert.equal(docs.find((d) => d.id === doc.id).title, '保留');
    assert.equal(fs.existsSync(`${file}.tmp`), false);
  }));

test('备份：.bak 保存的是上一次写入的内容', () =>
  withStore(({ file, store }) => {
    store.load(); // 首次运行会先落一个空库文件
    store.addDoc({ url: 'https://example.com/1' });
    store.addDoc({ url: 'https://example.com/2' });

    const main = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const bak = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf-8'));
    assert.equal(main.docs.length, 2);
    assert.equal(bak.docs.length, 1, '.bak 应比主文件少最近一次写入');
    assert.equal(bak.docs[0].url, 'https://example.com/1');
  }));

test('文件权限：library.json 与 .bak 均为 0600', { skip: process.platform === 'win32' }, () =>
  withStore(({ file, store }) => {
    store.load();
    store.addDoc({ url: 'https://example.com/1' });
    store.addDoc({ url: 'https://example.com/2' });
    const mode = (p) => fs.statSync(p).mode & 0o777;
    assert.equal(mode(file), 0o600);
    assert.equal(mode(`${file}.bak`), 0o600);
  }));

test('首次运行：没有数据文件时静默建空库，不触发恢复提示', () =>
  withStore(({ file, store }) => {
    assert.equal(store.load().recovered, 'none');
    assert.equal(fs.existsSync(file), true);
    assert.deepEqual(store.snapshot().docs, []);
  }));

test('主文件损坏 + 备份可用 → 从备份恢复并留档坏文件', () =>
  withStore(({ dir, file, store }) => {
    store.load();
    store.addDoc({ url: 'https://example.com/good' });
    store.addDoc({ url: 'https://example.com/good2' }); // 触发 .bak
    const good = store.snapshot().docs.length;

    fs.writeFileSync(file, '{ 这不是 JSON', 'utf-8');
    const reopened = new Store(file);
    assert.equal(reopened.load().recovered, 'backup');
    // .bak 是"上一次保存"的快照，因此恢复后比当前少最近一次写入的那条
    assert.equal(reopened.snapshot().docs.length, good - 1);
    const quarantined = fs.readdirSync(dir).filter((n) => n.includes('.corrupt-'));
    assert.equal(quarantined.length, 1);
  }));

test('主文件与备份都损坏 → 重建空库并留档', () =>
  withStore(({ dir, file, store }) => {
    store.load();
    store.addDoc({ url: 'https://example.com/1' });
    store.addDoc({ url: 'https://example.com/2' });
    fs.writeFileSync(file, 'broken', 'utf-8');
    fs.writeFileSync(`${file}.bak`, 'also broken', 'utf-8');

    const reopened = new Store(file);
    assert.equal(reopened.load().recovered, 'reset');
    assert.deepEqual(reopened.snapshot().docs, []);
    assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.corrupt-')).length, 1);
  }));

// ---------- 坏数据收敛 ----------

test('加载时收敛：丢弃非法链接、修复重复 id、孤儿文件夹挂根、自引用解环', () =>
  withStore(({ file }) => {
    const raw = {
      version: 1,
      folders: [
        { id: 'f1', name: '正常', parentId: null },
        { id: 'f2', name: '自引用', parentId: 'f2' },
        { id: 'f3', name: '孤儿', parentId: '不存在' },
        { id: 'f4', name: '' }, // 无名字 → 丢弃
      ],
      docs: [
        // 非法协议 → 整条丢弃
        { id: 'd_bad', url: 'javascript:alert(1)', title: '坏' },
        { url: 'file:///etc/passwd' },
        // 重复 id → 重新生成
        { id: 'dup', url: 'https://example.com/a', title: 'A' },
        { id: 'dup', url: 'https://example.com/b', title: 'B' },
        // 不存在的文件夹 → null
        { id: 'd_orphan', url: 'https://example.com/c', folderId: 'nope' },
        // 缺标题 → 自动推导
        { id: 'd_notitle', url: 'https://example.com/guide/x' },
      ],
    };
    fs.writeFileSync(file, JSON.stringify(raw), 'utf-8');

    const store = new Store(file);
    assert.equal(store.load().recovered, 'none');
    const lib = store.snapshot();

    assert.deepEqual(lib.docs.map((d) => d.url).sort(), [
      'https://example.com/a',
      'https://example.com/b',
      'https://example.com/c',
      'https://example.com/guide/x',
    ]);
    const ids = lib.docs.map((d) => d.id);
    assert.equal(new Set(ids).size, ids.length, 'id 必须唯一');
    assert.equal(lib.docs.find((d) => d.url === 'https://example.com/c').folderId, null);
    assert.equal(lib.docs.find((d) => d.url === 'https://example.com/guide/x').title, 'example.com / x');

    const byId = Object.fromEntries(lib.folders.map((f) => [f.id, f]));
    assert.equal(byId.f2.parentId, null, '自引用应解环');
    assert.equal(byId.f3.parentId, null, '孤儿应挂根');
    assert.equal(byId.f4, undefined, '无名文件夹应被丢弃');
  }));

test('加载时收敛：文件夹多节点环（A→B→A）被解开，整棵子树不再"消失"', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docvault-cycle-'));
  const file = path.join(dir, 'library.json');
  try {
    const raw = {
      version: 1,
      folders: [
        { id: 'f1', name: '环A', parentId: 'f2' },
        { id: 'f2', name: '环B', parentId: 'f1' },
        { id: 'f3', name: '挂在环上', parentId: 'f1' },
        { id: 'f4', name: '正常', parentId: null },
      ],
      docs: [{ id: 'd1', url: 'https://example.com/a', folderId: 'f3' }],
    };
    fs.writeFileSync(file, JSON.stringify(raw), 'utf-8');
    const store = new Store(file);
    store.load();
    const folders = store.data.folders;
    const byId = new Map(folders.map((f) => [f.id, f]));
    // 每个文件夹沿父链向上走都必须能到达根（null），且途中不重复
    for (const folder of folders) {
      const seen = new Set();
      let cursor = folder;
      while (cursor) {
        assert.ok(!seen.has(cursor.id), `${folder.id} 的父链仍有环`);
        seen.add(cursor.id);
        cursor = cursor.parentId ? byId.get(cursor.parentId) : null;
      }
    }
    // 只切断环成员，挂在环上的 f3 仍留在 f1 下
    assert.equal(byId.get('f3').parentId, 'f1');
    assert.equal(store.data.docs[0].folderId, 'f3');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('加载时收敛：重复的文件夹 id 会被重新生成（否则删除/移动会作用到多个目录）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docvault-folders-'));
  const file = path.join(dir, 'library.json');
  try {
    const raw = {
      version: 1,
      folders: [
        { id: 'dup', name: '第一个', parentId: null },
        { id: 'dup', name: '第二个', parentId: null },
        { id: 'child', name: '子目录', parentId: 'dup' },
      ],
      docs: [],
    };
    fs.writeFileSync(file, JSON.stringify(raw), 'utf-8');
    const store = new Store(file);
    store.load();
    const ids = store.data.folders.map((f) => f.id);
    assert.equal(new Set(ids).size, ids.length, '文件夹 id 必须唯一');
    assert.equal(store.data.folders[0].id, 'dup');
    assert.notEqual(store.data.folders[1].id, 'dup');
    assert.equal(store.data.folders.find((f) => f.id === 'child').parentId, 'dup');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('原型污染：patch 与 JSON 里的 __proto__ 都不会污染 Object.prototype', () =>
  withStore(({ file, store }) => {
    store.load();
    const doc = store.addDoc({ url: 'https://example.com/' });

    // 1) patch 里藏 __proto__
    const patch = JSON.parse('{"__proto__":{"polluted":"yes"}}');
    store.updateDoc(doc.id, patch);
    assert.equal({}.polluted, undefined, 'patch 不应污染原型');

    // 2) 数据文件里的 __proto__
    const raw = JSON.parse(
      '{"version":1,"folders":[],"docs":[{"id":"x","url":"https://example.com/z","title":"z","__proto__":{"polluted2":"yes"}}]}'
    );
    fs.writeFileSync(file, JSON.stringify(raw), 'utf-8');
    const reopened = new Store(file);
    reopened.load();
    assert.equal({}.polluted2, undefined, '加载不应污染原型');
    assert.equal(reopened.snapshot().docs.length, 1);
    assert.equal('polluted2' in reopened.snapshot().docs[0], false);
  }));

test('snapshot 返回副本：外部改动不影响内部状态', () =>
  withStore(({ store }) => {
    store.load();
    store.addDoc({ url: 'https://example.com/', tags: ['a'] });
    const snap = store.snapshot();
    snap.docs[0].title = '被篡改';
    snap.docs[0].tags.push('b');
    const again = store.snapshot();
    assert.notEqual(again.docs[0].title, '被篡改');
    assert.deepEqual(again.docs[0].tags, ['a']);
  }));
test('加载时收紧权限：外部留下的 0644 文件与 0755 目录会被纠正', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docvault-perm-'));
  const file = path.join(dir, 'library.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 1, folders: [], docs: [] }), { mode: 0o644 });
    fs.chmodSync(dir, 0o755);
    const store = new Store(file);
    store.load();
    const mode = (p) => fs.statSync(p).mode & 0o777;
    assert.equal(mode(file), 0o600, '数据文件应被收紧到 0600');
    assert.equal(mode(dir), 0o700, '数据目录应被收紧到 0700');
  } finally {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('超大文件按损坏处理：不解析、原文件留档、从备份恢复', () =>
  withStore(({ dir, file, store }) => {
    store.load();
    store.addDoc({ url: 'https://example.com/ok' });
    store.addDoc({ url: 'https://example.com/ok2' });
    // 生成 .bak

    // 造一个超过上限的文件（内容不重要，重点是它不会被整读解析）
    fs.writeFileSync(file, Buffer.alloc(51 * 1024 * 1024, 0x20));
    const reopened = new Store(file);
    assert.equal(reopened.load().recovered, 'backup');
    assert.ok(reopened.snapshot().docs.length >= 1);

    const kept = fs.readdirSync(dir).filter((n) => n.includes('.corrupt-'));
    assert.equal(kept.length, 1, '超大文件应被留档而不是删除');
    assert.ok(fs.statSync(path.join(dir, kept[0])).size > 50 * 1024 * 1024);
  }));

test('留档文件自动清理：超过 5 个时只保留最新的', () =>
  withStore(({ dir, file }) => {
    const store = new Store(file);
    for (let i = 0; i < 3; i += 1) {
      fs.writeFileSync(file, '{ bad', 'utf-8');
      store.load();
    }
    const before = fs.readdirSync(dir).filter((n) => n.includes('.corrupt-')).length;
    assert.ok(before >= 1);
    assert.ok(before <= 5, `留档数量应被限制在 5 个以内，实际 ${before}`);
  }));

test('exportPayload 只导出可移植的数据，且能被 sanitize 原样读回', () => {
  withStore(({ store }) => {
    const folder = store.addFolder('工作');
    store.addDoc({ url: 'https://example.com/a', title: '文档 A', tags: ['协作', '协作'], folderId: folder.id });
    store.addDoc({ url: 'example.com/b' });

    const payload = store.exportPayload();
    assert.equal(payload.version, 1);
    assert.deepEqual(Object.keys(payload).sort(), ['docs', 'folders', 'version']);
    // 本机路径不能出现在导出文件里
    assert.equal('dataFile' in payload, false);
    assert.equal('backupFile' in payload, false);
    assert.equal(payload.docs.length, 2);
    assert.equal(payload.folders.length, 1);

    // 导出的内容再过一次清洗应当完全等价（Android 端导入走的就是这条路）
    const roundTrip = sanitizeLibrary(JSON.parse(JSON.stringify(payload)));
    assert.deepEqual(roundTrip.docs, payload.docs);
    assert.deepEqual(roundTrip.folders, payload.folders);

    // 导出是只读操作，不应改动库本身
    assert.equal(store.snapshot().docs.length, 2);
    assert.ok(fs.existsSync(store.file));
  });
});

// ---------- 防抖写盘（deferSaves，桌面端主进程使用） ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 防抖窗口 300ms（见 src/store.js SAVE_DEBOUNCE_MS），测试统一等 450ms 让窗口关闭
function withDeferredStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docvault-test-'));
  const file = path.join(dir, 'library.json');
  const store = new Store(file, { deferSaves: true });
  return Promise.resolve(fn({ dir, file, store })).finally(() => {
    store.cancelScheduledSave();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('deferSaves：变更后不立即写盘，flushSave 立刻落盘', async () => {
  await withDeferredStore(({ file, store }) => {
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    assert.equal(fs.existsSync(file), false, '防抖窗口内不应写盘');
    store.flushSave();
    assert.ok(fs.existsSync(file), 'flushSave 后必须落盘');
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.equal(data.docs.length, 1);
  });
});

test('deferSaves：防抖窗口内的多次变更合并为一次写盘', async () => {
  await withDeferredStore(async ({ file, store }) => {
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    store.addDoc({ url: 'https://example.com/b', title: 'B' });
    store.addDoc({ url: 'https://example.com/c', title: 'C' });
    await sleep(450);
    assert.equal(store.saveStats.count, 1, '三次变更应只触发一次写盘');
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.equal(data.docs.length, 3);
  });
});

test('deferSaves：touchDoc persist:false 只标脏，flushSave 时不丢计数', async () => {
  await withDeferredStore(({ file, store }) => {
    const doc = store.addDoc({ url: 'https://example.com/a', title: 'A' });
    store.flushSave();
    store.touchDoc(doc.id, { persist: false });
    store.touchDoc(doc.id, { persist: false });
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.equal(onDisk.docs[0].openCount, 0, '降频窗口内不应写盘');
    store.flushSave();
    const flushed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.equal(flushed.docs[0].openCount, 2, '内存计数必须在 flush 时完整落盘');
  });
});

test('deferSaves：cancelScheduledSave 丢弃未落盘变更（换库/重置语义）', async () => {
  await withDeferredStore(async ({ file, store }) => {
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    store.cancelScheduledSave();
    await sleep(450);
    assert.equal(fs.existsSync(file), false, '取消后不应再写盘');
    assert.equal(store.saveStats.count, 0);
  });
});

// ---------- M1 回归：异步写在「复制备份 → 落盘」之间被 flush 接管 ----------
//
// 复核复现的缺陷：saveAsync 在 copyFile 之后、rename 之前不复查世代号，
// 期间发生 flushSave()（锁定/退出/导入/停用/重置）时，在途的旧载荷会在 rename 时
// 把刚 flush 下去的新数据盖掉（新数据只留在 .bak 里，等于丢一次用户操作）。
//
// 这里注入点选在 copyFile 的回调里：它执行完立刻同步调用 flushSave()，
// 此时异步写的旧载荷已写好 tmp、备份已复制，正好是缺陷窗口。

test('M1：copyFile 与 rename 之间发生 flush，旧载荷不得覆盖 flush 的新数据', async () => {
  await withDeferredStore(async ({ file, store }) => {
    // 先落一份基线：A
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    store.flushSave();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).docs.length, 1, '基线应有 1 条');
    assert.equal(fs.existsSync(store.backupFile), false, '首次落盘不该有备份');

    // 再改一次（A+B）并等异步写开始；
    store.addDoc({ url: 'https://example.com/b', title: 'B' });

    let injected = false;
    const realCopyFile = fs.promises.copyFile;
    fs.promises.copyFile = async (from, to, ...rest) => {
      const result = await realCopyFile(from, to, ...rest);
      // 异步写复制备份（目标是 .bak 的暂存位）之后、提交落盘之前
      if (!injected && String(to).includes('.bak')) {
        injected = true;
        // 模拟锁定/退出前的 flush：这批数据比在途载荷更新
        store.addDoc({ url: 'https://example.com/c', title: 'C' });
        store.flushSave();
      }
      return result;
    };

    try {
      await sleep(500); // 让防抖触发 → 异步写入 → 注入 flush → 提交段被作废
    } finally {
      fs.promises.copyFile = realCopyFile;
    }

    assert.equal(injected, true, '测试注入点必须真的被触发（否则用例没覆盖到竞态）');
    assert.equal(store.saving, false, '异步写应当已结束');

    // 关键断言 1：最终主文件是 flush 写下的数据（A+B+C），不是旧载荷（A+B）
    const main = JSON.parse(fs.readFileSync(file, 'utf-8'));
    // addDoc 是 unshift：最新的排在前面
    assert.deepEqual(
      main.docs.map((d) => d.title),
      ['C', 'B', 'A'],
      '最终主文件必须包含 flush 写入的最新数据'
    );

    // 关键断言 2：.bak 仍是"上一次保存"（即 flush 之前的主文件 A）
    const bak = JSON.parse(fs.readFileSync(store.backupFile, 'utf-8'));
    assert.deepEqual(bak.docs.map((d) => d.title), ['A'], '.bak 应保留 flush 之前那一版');

    // 关键断言 3：不残留 tmp / 暂存备份
    const leftovers = fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.tmp') || n.endsWith('.next'));
    assert.deepEqual(leftovers, [], '不应残留 tmp 或暂存备份文件');
  });
});

test('M1：cancelScheduledSave（重置/换库）后在途异步写也不得重建主文件', async () => {
  await withDeferredStore(async ({ file, store }) => {
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    store.flushSave();

    store.addDoc({ url: 'https://example.com/b', title: 'B' });
    let injected = false;
    const realCopyFile = fs.promises.copyFile;
    fs.promises.copyFile = async (from, to, ...rest) => {
      const result = await realCopyFile(from, to, ...rest);
      if (!injected && String(to).includes('.bak')) {
        injected = true;
        // 模拟"重置/换库"：数据即将整体作废，调度必须被取消
        store.cancelScheduledSave();
      }
      return result;
    };
    try {
      await sleep(500);
    } finally {
      fs.promises.copyFile = realCopyFile;
    }
    // 取消之后主文件应当停在 flush 的那一版（只有 A），不会被在途载荷改成 A+B
    const main = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.deepEqual(main.docs.map((d) => d.title), ['A']);
    assert.equal(store.saving, false);
  });
});

// ---------- M4：写盘失败退避重试 ----------

// 可控失败的编解码器：encode 抛错即模拟"磁盘满/只读"
function failingCodec(state) {
  return {
    encode: (data) => {
      state.attempts += 1;
      if (state.failing) throw new Error('磁盘已满');
      return Buffer.from(JSON.stringify(data), 'utf-8');
    },
    decode: (buf) => JSON.parse(buf.toString('utf-8')),
  };
}

test('M4：写盘失败按退避重试，超限后停止自动重试，flush 仍可兜底', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docvault-test-'));
  const file = path.join(dir, 'library.json');
  const state = { attempts: 0, failing: true };
  // 退避窗口压到 30/60ms，测试才跑得快；生产默认是 1000/3000
  const store = new Store(file, { deferSaves: true, codec: failingCodec(state), retryDelays: [30, 60] });
  try {
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    // 初次（300ms 防抖）+ 2 次退避重试 = 3 次尝试后放弃
    await sleep(700);
    assert.equal(state.attempts, 3, '应当是 1 次首发 + 2 次退避重试');
    assert.equal(store.retryExhausted, true, '超过重试上限后应停止自动重试');
    assert.equal(store.dirty, true, '数据仍未落盘，dirty 必须保持');

    // 放弃后不再自动排期（不会每 300ms 无限重试）
    await sleep(400);
    assert.equal(state.attempts, 3, '放弃后不应再有自动重试');

    // 新的变更也不再自动排期（避免"边写边失败"死循环刷日志）
    store.addDoc({ url: 'https://example.com/b', title: 'B' });
    await sleep(450);
    assert.equal(state.attempts, 3);

    // 显式 flush 兜底：磁盘恢复正常后能完整落盘，并重置重试状态
    state.failing = false;
    store.flushSave();
    assert.equal(store.retryExhausted, false);
    assert.equal(store.dirty, false);
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.deepEqual(data.docs.map((d) => d.title), ['B', 'A']);
  } finally {
    store.cancelScheduledSave();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M4：失败一次后恢复，退避重试成功即可落盘并清零失败计数', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docvault-test-'));
  const file = path.join(dir, 'library.json');
  const state = { attempts: 0, failing: true };
  const store = new Store(file, { deferSaves: true, codec: failingCodec(state), retryDelays: [40] });
  try {
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    // 首发失败后把"磁盘"修好，让退避重试能成功
    await sleep(320);
    state.failing = false;
    await sleep(200);
    assert.equal(store.failCount, 0, '成功后失败计数应清零');
    assert.equal(store.retryExhausted, false);
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.equal(data.docs.length, 1);
    assert.equal(state.attempts, 2, '首发失败 + 一次重试成功');
  } finally {
    store.cancelScheduledSave();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- M1b 回归：flush 不能作废「在途写」里的最新载荷 ----------
//
// 缺陷：saveAsync() 一进来就把 dirty 清成 false，载荷要到之后才提交。在这个窗口里
// （dirty=false、saving=true）若锁定/退出触发 flushSave()，旧实现只推进世代号、
// 不写盘 → 唯一一份最新内存载荷被作废，磁盘停在上一次，.bak 也是旧版（静默丢失）。
// 注入点仍在 copyFile（备份复制完成、提交段尚未执行），断言此时正是 dirty=false+saving=true。

test('M1b：备份复制后、提交前 flush（dirty=false + saving=true）最新数据必须落盘', async () => {
  await withDeferredStore(async ({ file, store }) => {
    // 基线 A 落盘（此时还没有 .bak）
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    store.flushSave();
    // 再改一次：B，等异步写开始
    store.addDoc({ url: 'https://example.com/b', title: 'B' });

    let injected = false;
    let windowState = null;
    const realCopyFile = fs.promises.copyFile;
    fs.promises.copyFile = async (from, to, ...rest) => {
      const result = await realCopyFile(from, to, ...rest);
      if (!injected && String(to).includes('.bak')) {
        injected = true;
        // 记录注入瞬间的状态，确认命中的正是缺陷窗口
        windowState = { dirty: store.dirty, saving: store.saving };
        // 模拟锁定/退出/导入前的 flush
        store.flushSave();
      }
      return result;
    };
    try {
      await sleep(500);
    } finally {
      fs.promises.copyFile = realCopyFile;
    }

    assert.equal(injected, true, '注入点必须被触发');
    assert.deepEqual(
      windowState,
      { dirty: false, saving: true },
      '必须命中「dirty 已清、异步写仍在途」的窗口（否则用例没覆盖到 M1b）'
    );
    assert.equal(store.saving, false, '异步写应当已结束');

    // 主文件必须是最新数据（B+A），不能停在旧版 A
    const main = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.deepEqual(main.docs.map((d) => d.title), ['B', 'A'], 'flush 必须把最新内存数据写下去');
    // .bak 仍是"上一次保存"（A）
    const bak = JSON.parse(fs.readFileSync(store.backupFile, 'utf-8'));
    assert.deepEqual(bak.docs.map((d) => d.title), ['A'], '.bak 应保持 flush 之前那一版');
    // 无 tmp / 暂存备份残留
    const leftovers = fs
      .readdirSync(path.dirname(file))
      .filter((n) => n.endsWith('.tmp') || n.endsWith('.next'));
    assert.deepEqual(leftovers, []);
  });
});

test('M1b 对照：cancelScheduledSave（reset 语义）期间的在途写仍然应当被丢弃', async () => {
  await withDeferredStore(async ({ file, store }) => {
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    store.flushSave();
    store.addDoc({ url: 'https://example.com/b', title: 'B' });

    let injected = false;
    const realCopyFile = fs.promises.copyFile;
    fs.promises.copyFile = async (from, to, ...rest) => {
      const result = await realCopyFile(from, to, ...rest);
      if (!injected && String(to).includes('.bak')) {
        injected = true;
        store.cancelScheduledSave(); // 数据即将整体作废：不写盘是有意为之
      }
      return result;
    };
    try {
      await sleep(500);
    } finally {
      fs.promises.copyFile = realCopyFile;
    }
    assert.equal(injected, true);
    // reset 语义：主文件保持 cancel 之前那一版（A），不会被在途载荷改成 A+B
    const main = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.deepEqual(main.docs.map((d) => d.title), ['A']);
  });
});

test('M1b：retryExhausted 之后 flushSave 仍必须落盘（显式兜底）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docvault-test-'));
  const file = path.join(dir, 'library.json');
  const state = { attempts: 0, failing: true };
  const store = new Store(file, { deferSaves: true, codec: failingCodec(state), retryDelays: [20] });
  try {
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    await sleep(600); // 首发 + 1 次退避 → 放弃
    assert.equal(store.retryExhausted, true);
    assert.equal(fs.existsSync(file), false, '放弃自动重试期间不应有文件');

    state.failing = false;
    store.flushSave(); // 锁定/退出前的显式兜底
    assert.equal(store.retryExhausted, false, '成功落盘后应恢复自动重试状态');
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.deepEqual(data.docs.map((d) => d.title), ['A']);
  } finally {
    store.cancelScheduledSave();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M1b：flushSave 写失败时保留 dirty，后续 flush 仍能落盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docvault-test-'));
  const file = path.join(dir, 'library.json');
  const state = { attempts: 0, failing: true };
  const store = new Store(file, { deferSaves: true, codec: failingCodec(state), retryDelays: [] });
  try {
    store.addDoc({ url: 'https://example.com/a', title: 'A' });
    // 清掉自动排期，只测显式 flush 的行为
    store.cancelScheduledSave();
    store.dirty = true;

    assert.throws(() => store.flushSave(), /磁盘已满/);
    assert.equal(store.dirty, true, '写失败后必须保留 dirty，不能顺带清掉待写状态');
    assert.equal(fs.existsSync(file), false);

    state.failing = false;
    store.flushSave();
    assert.equal(store.dirty, false);
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.equal(data.docs.length, 1);
  } finally {
    store.cancelScheduledSave();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
