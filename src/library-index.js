// 渲染层索引（纯数据、无 DOM）：把整库收敛成侧栏/树/标签/搜索直接可查的结构。
//
// 为什么要单独抽出来：
//   1) 桌面端和 Android 端共用 library.js，索引是它最热的路径，抽成 UMD 才能脱离浏览器单测；
//   2) 单文档变化时必须"增量维护"而不是整库重建，增量与全量的一致性最容易写错，
//      抽出来才能用随机操作对比两者结果（见 test/library-index.test.js）。
//
// 索引结构：
//   byId          docId → doc
//   folderById    folderId → folder
//   childrenOf    (parentId|null) → folder[]（按名称排序）
//   docsByFolder  folderId → doc[]（未分类的文档不在这里，见 unfiledDocs）
//   tagCounts     lowerTag → { name, count }
//   counts        { all, star, recent, unfiled }
//   starDocs / recentDocs / unfiledDocs  四个视图的预分组（顺序不重要，渲染前会排序）
//   haystacks     docId → 预拼好的小写检索串
//   tagsLower     docId → Set(小写标签)
//   scopeCache    folderId → Set(子孙 id)

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LibraryIndex = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function haystackOf(doc) {
    return `${doc.title}\n${doc.url}\n${doc.note}\n${doc.tags.join(' ')}`.toLowerCase();
  }

  function build(lib) {
    const docs = Array.isArray(lib && lib.docs) ? lib.docs : [];
    const folders = Array.isArray(lib && lib.folders) ? lib.folders : [];
    const byId = new Map();
    const folderById = new Map();
    const childrenOf = new Map();
    const docsByFolder = new Map();
    const tagCounts = new Map();
    const counts = { all: docs.length, star: 0, recent: 0, unfiled: 0 };
    const starDocs = [];
    const recentDocs = [];
    const unfiledDocs = [];
    const haystacks = new Map();
    const tagsLower = new Map();

    for (const folder of folders) {
      folderById.set(folder.id, folder);
      const pid = folder.parentId || null;
      let siblings = childrenOf.get(pid);
      if (!siblings) childrenOf.set(pid, (siblings = []));
      siblings.push(folder);
    }
    for (const siblings of childrenOf.values()) {
      siblings.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    }

    for (const doc of docs) {
      byId.set(doc.id, doc);
      if (doc.star) {
        counts.star += 1;
        starDocs.push(doc);
      }
      if (doc.openedAt) {
        counts.recent += 1;
        recentDocs.push(doc);
      }
      if (!doc.folderId) {
        counts.unfiled += 1;
        unfiledDocs.push(doc);
      } else {
        let list = docsByFolder.get(doc.folderId);
        if (!list) docsByFolder.set(doc.folderId, (list = []));
        list.push(doc);
      }
      for (const tag of doc.tags) {
        const key = tag.toLowerCase();
        const entry = tagCounts.get(key) || { name: tag, count: 0 };
        entry.count += 1;
        tagCounts.set(key, entry);
      }
      haystacks.set(doc.id, haystackOf(doc));
      tagsLower.set(doc.id, new Set(doc.tags.map((tag) => tag.toLowerCase())));
    }

    return {
      byId,
      folderById,
      childrenOf,
      docsByFolder,
      tagCounts,
      counts,
      starDocs,
      recentDocs,
      unfiledDocs,
      haystacks,
      tagsLower,
      scopeCache: new Map(),
    };
  }

  // 把一条文档从索引里摘掉（按 id 匹配：列表里可能是同一对象的旧版本）
  function detach(index, doc) {
    const dropById = (list) => {
      const at = list.findIndex((d) => d.id === doc.id);
      if (at !== -1) list.splice(at, 1);
    };
    index.counts.all -= 1;
    if (doc.star) {
      index.counts.star -= 1;
      dropById(index.starDocs);
    }
    if (doc.openedAt) {
      index.counts.recent -= 1;
      dropById(index.recentDocs);
    }
    if (!doc.folderId) {
      index.counts.unfiled -= 1;
      dropById(index.unfiledDocs);
    } else {
      const list = index.docsByFolder.get(doc.folderId);
      if (list) {
        const at = list.findIndex((d) => d.id === doc.id);
        if (at !== -1) list.splice(at, 1);
        if (!list.length) index.docsByFolder.delete(doc.folderId);
      }
    }
    for (const tag of doc.tags) {
      const key = tag.toLowerCase();
      const entry = index.tagCounts.get(key);
      if (!entry) continue;
      entry.count -= 1;
      if (entry.count <= 0) index.tagCounts.delete(key);
    }
    index.byId.delete(doc.id);
    index.haystacks.delete(doc.id);
    index.tagsLower.delete(doc.id);
  }

  // 把一条文档挂进索引（与 build 里的逻辑保持一致）
  function attach(index, doc) {
    index.byId.set(doc.id, doc);
    index.counts.all += 1;
    if (doc.star) {
      index.counts.star += 1;
      index.starDocs.push(doc);
    }
    if (doc.openedAt) {
      index.counts.recent += 1;
      index.recentDocs.push(doc);
    }
    if (!doc.folderId) {
      index.counts.unfiled += 1;
      index.unfiledDocs.push(doc);
    } else {
      let list = index.docsByFolder.get(doc.folderId);
      if (!list) index.docsByFolder.set(doc.folderId, (list = []));
      list.push(doc);
    }
    for (const tag of doc.tags) {
      const key = tag.toLowerCase();
      const entry = index.tagCounts.get(key) || { name: tag, count: 0 };
      entry.count += 1;
      index.tagCounts.set(key, entry);
    }
    index.haystacks.set(doc.id, haystackOf(doc));
    index.tagsLower.set(doc.id, new Set(doc.tags.map((tag) => tag.toLowerCase())));
  }

  // 单文档增量维护：先把旧版本摘掉、再把新版本挂回去。
  // 计数（counts.all/star/recent/unfiled、tagCounts）只在 detach/attach 内部加减，
  // 调用方不要另外调整——这是唯一入口，避免"手工再减一次"导致计数漂移。
  function applyDelta(index, prevDoc, nextDoc) {
    if (prevDoc) detach(index, prevDoc);
    if (nextDoc) attach(index, nextDoc);
  }

  // 文件夹及其所有子孙 id（带缓存；Set 判重，避免旧实现 frontier.includes 的 O(F²)）
  function scopeOf(index, folderId) {
    const cached = index.scopeCache.get(folderId);
    if (cached) return cached;
    const ids = new Set([folderId]);
    let frontier = [folderId];
    while (frontier.length) {
      const next = [];
      for (const id of frontier) {
        for (const child of index.childrenOf.get(id) || []) {
          if (!ids.has(child.id)) {
            ids.add(child.id);
            next.push(child.id);
          }
        }
      }
      frontier = next;
    }
    index.scopeCache.set(folderId, ids);
    return ids;
  }

  // 标签云：按文档数降序、同数按名称
  function sortedTags(index) {
    return [...index.tagCounts.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN')
    );
  }

  return { build, detach, attach, applyDelta, scopeOf, sortedTags, haystackOf };
});