/**
 * 渲染层索引测试
 *
 * 最重要的是最后那个随机用例：单文档增量维护（detach + attach）的结果必须与
 * "整库重建"完全一致。星标/改备注/打开文档走的是增量路径，一旦漏更新计数或
 * 标签表，侧栏数字就会慢慢漂移——那种 bug 极难靠点界面发现。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const idx = require('../src/library-index');

const tagPool = ['性能', '文档', '协作', '设计'];

function mkDoc(i, over = {}) {
  const tags = [tagPool[i % tagPool.length], tagPool[(i * 3) % tagPool.length]];
  return {
    id: `d${i}`,
    title: `文档 ${i} 性能`,
    url: `https://example.com/${i}`,
    folderId: i % 3 === 0 ? null : `f${i % 4}`,
    tags: tags[0] === tags[1] ? [tags[0]] : tags,
    note: i % 2 === 0 ? `备注 ${i}` : '',
    star: i % 5 === 0,
    createdAt: 1000 + i,
    updatedAt: 1000 + i,
    openedAt: i % 7 === 0 ? 2000 + i : null,
    openCount: 0,
    ...over,
  };
}

function mkLib(docs, folders) {
  return {
    version: 1,
    folders: folders || [
      { id: 'f0', name: '甲', parentId: null },
      { id: 'f1', name: '乙', parentId: 'f0' },
      { id: 'f2', name: '丙', parentId: 'f1' },
      { id: 'f3', name: '丁', parentId: null },
    ],
    docs,
  };
}

// 把索引压成可比较的纯数据（Map/Set 转数组，顺序归一）
function snapshotIndex(index) {
  const byId = [...index.byId.keys()].sort();
  const view = (list) => list.map((d) => d.id).sort();
  return {
    byId,
    ids: byId.map((id) => index.byId.get(id).id),
    counts: { ...index.counts },
    star: view(index.starDocs),
    recent: view(index.recentDocs),
    unfiled: view(index.unfiledDocs),
    folder: [...index.docsByFolder.entries()]
      .map(([fid, list]) => [fid, view(list)])
      .sort((a, b) => a[0].localeCompare(b[0])),
    tags: [...index.tagCounts.entries()]
      .map(([key, entry]) => [key, entry.name, entry.count])
      .sort((a, b) => a[0].localeCompare(b[0])),
    haystacks: [...index.haystacks.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    tagsLower: [...index.tagsLower.entries()]
      .map(([id, set]) => [id, [...set].sort()])
      .sort((a, b) => a[0].localeCompare(b[0])),
  };
}

test('build：四个视图计数、文件夹分组、标签表与检索串', () => {
  const docs = Array.from({ length: 12 }, (_, i) => mkDoc(i));
  const index = idx.build(mkLib(docs));

  assert.equal(index.counts.all, 12);
  assert.equal(index.counts.star, docs.filter((d) => d.star).length);
  assert.equal(index.counts.recent, docs.filter((d) => d.openedAt).length);
  assert.equal(index.counts.unfiled, docs.filter((d) => !d.folderId).length);

  // 文件夹分组里的文档数加起来 = 有文件夹的文档数
  const inFolders = [...index.docsByFolder.values()].reduce((n, list) => n + list.length, 0);
  assert.equal(inFolders, docs.filter((d) => d.folderId).length);

  // 标签计数合计 = 每条文档的标签数之和
  const tagTotal = [...index.tagCounts.values()].reduce((n, e) => n + e.count, 0);
  assert.equal(tagTotal, docs.reduce((n, d) => n + d.tags.length, 0));

  // 检索串是小写且包含标题与备注
  const hay = index.haystacks.get('d1');
  assert.equal(hay, hay.toLowerCase());
  assert.ok(hay.includes('文档 1'));
});

test('build：childrenOf 按名称排序，scopeOf 包含所有子孙', () => {
  const index = idx.build(mkLib([], [
    { id: 'a', name: 'z 组', parentId: null },
    { id: 'b', name: 'a 组', parentId: null },
    { id: 'c', name: '子', parentId: 'a' },
    { id: 'd', name: '孙', parentId: 'c' },
  ]));
  assert.deepEqual(index.childrenOf.get(null).map((f) => f.id), ['b', 'a']);
  assert.deepEqual([...idx.scopeOf(index, 'a')].sort(), ['a', 'c', 'd']);
  // 命中缓存后返回同一个 Set
  assert.equal(idx.scopeOf(index, 'a'), idx.scopeOf(index, 'a'));
});

test('detach + attach：单条变更后与整库重建的结果完全一致', () => {
  const docs = Array.from({ length: 20 }, (_, i) => mkDoc(i));
  const lib = mkLib(docs);
  const index = idx.build(lib);

  const before = index.byId.get('d7');
  const after = { ...before, star: !before.star, tags: ['新标签'], note: '改过备注', folderId: null };
  idx.detach(index, before);
  idx.attach(index, after);

  const lib2 = mkLib(docs.map((d) => (d.id === 'd7' ? after : d)));
  const rebuilt = idx.build(lib2);

  assert.deepEqual(snapshotIndex(index), snapshotIndex(rebuilt));
});

test('detach + attach：删除后计数回落，标签计数归零的键被移除', () => {
  const docs = [mkDoc(0, { tags: ['唯一标签'], star: true })];
  const index = idx.build(mkLib(docs));
  assert.equal(index.tagCounts.get('唯一标签').count, 1);

  idx.detach(index, docs[0]);
  assert.equal(index.counts.all, 0);
  assert.equal(index.counts.star, 0);
  assert.equal(index.tagCounts.has('唯一标签'), false);
  assert.equal(index.byId.has('d0'), false);
  assert.equal(index.haystacks.has('d0'), false);
  assert.equal(index.tagsLower.has('d0'), false);
});

test('随机操作：增量维护与整库重建始终一致（星标/备注/标签/移动/打开/新增/删除）', () => {
  // 固定种子的伪随机，失败可复现
  let seed = 20261207;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const randomTags = () => {
    const out = [];
    for (const tag of tagPool) if (rand() < 0.3) out.push(tag);
    return out.slice(0, 3);
  };

  const docs = Array.from({ length: 30 }, (_, i) => mkDoc(i));
  const lib = mkLib(docs);
  const index = idx.build(lib);
  const live = new Map(docs.map((d) => [d.id, d]));

  for (let step = 0; step < 200; step += 1) {
    const roll = rand();
    const ids = [...live.keys()];

    if (roll < 0.15 && ids.length) {
      // 删除
      const id = pick(ids);
      const doc = live.get(id);
      idx.detach(index, doc);
      live.delete(id);
      const at = lib.docs.findIndex((d) => d.id === id);
      if (at !== -1) lib.docs.splice(at, 1);
    } else if (roll < 0.3) {
      // 新增
      const doc = mkDoc(1000 + step, { tags: randomTags() });
      idx.attach(index, doc);
      live.set(doc.id, doc);
      lib.docs.push(doc);
    } else if (ids.length) {
      // 修改一条：可能同时动 star / tags / folder / openedAt / note
      const id = pick(ids);
      const prev = live.get(id);
      const next = {
        ...prev,
        star: rand() < 0.5 ? !prev.star : prev.star,
        tags: rand() < 0.5 ? randomTags() : prev.tags,
        folderId: rand() < 0.4 ? (rand() < 0.5 ? null : `f${Math.floor(rand() * 4)}`) : prev.folderId,
        openedAt: rand() < 0.4 ? (prev.openedAt ? null : 3000 + step) : prev.openedAt,
        note: rand() < 0.3 ? `备注改 ${step}` : prev.note,
      };
      idx.detach(index, prev);
      idx.attach(index, next);
      live.set(id, next);
      const at = lib.docs.findIndex((d) => d.id === id);
      lib.docs[at] = next;
    }

    const rebuilt = idx.build(lib);
    assert.deepEqual(
      snapshotIndex(index),
      snapshotIndex(rebuilt),
      `第 ${step} 步增量索引与重建结果不一致`
    );
  }
});

test('sortedTags：按文档数降序，同数按名称', () => {
  const docs = [
    mkDoc(0, { tags: ['热门', '冷门'] }),
    mkDoc(1, { tags: ['热门'] }),
    mkDoc(2, { tags: ['热门'] }),
    mkDoc(3, { tags: ['乙'] }),
    mkDoc(4, { tags: ['丙'] }),
  ];
  const tags = idx.sortedTags(idx.build(mkLib(docs)));
  assert.equal(tags[0].name, '热门');
  assert.equal(tags[0].count, 3);
  const same = tags.filter((t) => t.count === 1).map((t) => t.name);
  assert.deepEqual(same, [...same].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')));
});
// ---------- M2 回归：单文档增量不得让计数漂移 ----------
//
// 复核发现的缺陷：library.js 的 applyDocDelta 在调用 detach/attach 之外又手工
// `counts.all -= 1`，而 attach 只加 1 → 每次增量净少 1；星标是"乐观 + 服务端各 apply
// 一次"，所以每点一次星标固定少 2，侧栏"全部文档"数字会一路掉。
//
// 现在计数只能由 applyDelta（内部 detach/attach）维护，下面这些用例把
// "attach/detach 组合、乐观+服务端双 apply、updateDoc/autoTitle 路径"都覆盖住。

function assertCountsConsistent(index) {
  assert.equal(index.counts.all, index.byId.size, 'counts.all 必须等于索引里的文档数');
  assert.equal(index.counts.star, index.starDocs.length, 'counts.star 必须等于星标列表长度');
  assert.equal(index.counts.recent, index.recentDocs.length);
  assert.equal(index.counts.unfiled, index.unfiledDocs.length);
  const inFolders = [...index.docsByFolder.values()].reduce((n, list) => n + list.length, 0);
  assert.equal(inFolders + index.counts.unfiled, index.counts.all, '文件夹内 + 未分类 = 总数');
  for (const doc of index.starDocs) {
    assert.equal(index.byId.get(doc.id), doc, 'starDocs 里的对象必须就是 byId 里的当前版本');
    assert.equal(doc.star, true);
  }
  const tagTotal = [...index.tagCounts.values()].reduce((n, e) => n + e.count, 0);
  const expected = [...index.byId.values()].reduce((n, d) => n + d.tags.length, 0);
  assert.equal(tagTotal, expected, '标签计数合计必须等于所有文档的标签数');
}

test('M2：applyDelta 幂等性与计数不变量（星标乐观 + 服务端双 apply）', () => {
  const docs = Array.from({ length: 12 }, (_, i) => mkDoc(i));
  const index = idx.build(mkLib(docs));
  assertCountsConsistent(index);
  const beforeAll = index.counts.all;
  const beforeStar = index.counts.star;

  const doc = index.byId.get('d1'); // mkDoc 里 star = i % 5 === 0，d1 不是星标
  assert.equal(doc.star, false);

  // 1) 乐观更新：本地先翻一次
  const optimistic = { ...doc, star: true };
  idx.applyDelta(index, doc, optimistic);
  assertCountsConsistent(index);
  assert.equal(index.counts.all, beforeAll, '乐观更新不能改变总数');
  assert.equal(index.counts.star, beforeStar + 1);

  // 2) 服务端返回同一条数据，再 apply 一次：计数不能再变
  idx.applyDelta(index, optimistic, { ...optimistic });
  assertCountsConsistent(index);
  assert.equal(index.counts.all, beforeAll, '服务端确认不能二次改变总数');
  assert.equal(index.counts.star, beforeStar + 1, '服务端确认不能二次加星标数');

  // 3) 再点一次取消星标（乐观 + 服务端同样各一次）
  const off = { ...optimistic, star: false };
  idx.applyDelta(index, optimistic, off);
  idx.applyDelta(index, off, { ...off });
  assertCountsConsistent(index);
  assert.equal(index.counts.all, beforeAll);
  assert.equal(index.counts.star, beforeStar);
});

test('M2：updateDoc / autoTitle 路径（改标题、备注、标签、文件夹）计数不漂移', () => {
  const docs = Array.from({ length: 10 }, (_, i) => mkDoc(i));
  const lib = mkLib(docs);
  const index = idx.build(lib);
  const beforeAll = index.counts.all;

  // 改标题 + 备注（对应 updateDoc 的 title/note patch）
  const d1 = index.byId.get('d1');
  const afterTitle = { ...d1, title: '新标题', note: '新备注' };
  idx.applyDelta(index, d1, afterTitle);
  assertCountsConsistent(index);
  assert.equal(index.counts.all, beforeAll);
  assert.ok(index.haystacks.get('d1').includes('新标题'));

  // autoTitle（网页标题自动补全）
  const afterAuto = { ...afterTitle, title: '网页真实标题', titleAuto: false };
  idx.applyDelta(index, afterTitle, afterAuto);
  assertCountsConsistent(index);
  assert.equal(index.counts.all, beforeAll);

  // 改标签：标签表跟着增减，总数不变
  const d2 = index.byId.get('d2');
  const afterTags = { ...d2, tags: ['临时标签'] };
  idx.applyDelta(index, d2, afterTags);
  assertCountsConsistent(index);
  assert.equal(index.counts.all, beforeAll);
  assert.equal(index.tagCounts.get('临时标签').count, 1);

  // 移动文件夹：未分类数变化，总数不变
  const d3 = index.byId.get('d3');
  const afterMove = { ...d3, folderId: null };
  idx.applyDelta(index, d3, afterMove);
  assertCountsConsistent(index);
  assert.equal(index.counts.all, beforeAll);
});

test('M2：连续 300 次随机增量后，计数与真实文档集合始终一致', () => {
  let seed = 424242;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = (list) => list[Math.floor(rand() * list.length)];

  const docs = Array.from({ length: 40 }, (_, i) => mkDoc(i));
  const lib = mkLib(docs);
  const index = idx.build(lib);

  for (let step = 0; step < 300; step += 1) {
    const id = pick([...index.byId.keys()]);
    const prev = index.byId.get(id);
    const roll = rand();
    const next =
      roll < 0.45
        ? { ...prev, star: !prev.star }
        : roll < 0.6
          ? { ...prev, openedAt: prev.openedAt ? null : Date.now() }
          : roll < 0.75
            ? { ...prev, folderId: prev.folderId ? null : `f${Math.floor(rand() * 4)}` }
            : { ...prev, tags: rand() < 0.5 ? [] : [tagPool[Math.floor(rand() * tagPool.length)]] };
    // 星标/打开这类操作在真实链路里会经历"乐观 apply + 服务端 apply"，这里照样模拟
    idx.applyDelta(index, prev, next);
    const at = lib.docs.findIndex((d) => d.id === id);
    lib.docs[at] = next;
    idx.applyDelta(index, next, { ...next });
    lib.docs[at] = { ...next };

    if (step % 25 === 0) {
      assertCountsConsistent(index);
      assert.deepEqual(snapshotIndex(index), snapshotIndex(idx.build(lib)), `第 ${step} 步与整库重建不一致`);
    }
  }
  assertCountsConsistent(index);
  assert.deepEqual(snapshotIndex(index), snapshotIndex(idx.build(lib)));
});

test('M2：library.js 不得在 applyDelta 之外手工调整索引计数（防回归）', () => {
  // 这条是源码级守卫：缺陷就是"detach/attach 之外又手工 counts.all -= 1"。
  // 计数只能由 library-index 内部维护，因此渲染层不应出现这类语句。
  const source = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'src', 'library.js'),
    'utf-8'
  );
  assert.equal(
    /index\.counts\.(all|star|recent|unfiled)\s*[-+]=/.test(source),
    false,
    'library.js 不应手工增减 index.counts（只能走 LibIndex.applyDelta）'
  );
  assert.match(source, /LibIndex\.applyDelta\(index, prev, doc\)/);
});
