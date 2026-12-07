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