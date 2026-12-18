const crypto = require("node:crypto");
const { atomicWriteJson, readJson } = require("./library-store.cjs");
const { validateBackupCollections } = require("./library-backup.cjs");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function createLibraryTrash({ file, store, writeJson = atomicWriteJson }) {
  function read() {
    const entries = readJson(file, []);
    if (!Array.isArray(entries)) throw new Error("回收站数据无效，未覆盖原记录");
    const ids = new Set();
    for (const entry of entries) {
      if (!entry || !UUID.test(entry.id) || ids.has(entry.id) || !["games", "readingItems"].includes(entry.collection)
        || typeof entry.removedAt !== "string" || !Number.isFinite(Date.parse(entry.removedAt))) throw new Error("回收站记录损坏，未覆盖原记录");
      ids.add(entry.id);
      validateBackupCollections(entry.collection === "games" ? [entry.item] : [], entry.collection === "readingItems" ? [entry.item] : []);
    }
    return entries;
  }
  const summary = entry => ({ id: entry.id, originalId: entry.item.id, title: entry.item.title,
    kind: entry.collection === "games" ? "game" : entry.item.kind, removedAt: entry.removedAt });
  function checkedEntry(entries, id) {
    if (typeof id !== "string" || !UUID.test(id)) throw new Error("回收站条目ID无效");
    const entry = entries.find(value => value.id === id);
    if (!entry) throw new Error("该回收站条目不存在或已恢复");
    return entry;
  }
  return {
    list: () => read().map(summary).sort((a, b) => b.removedAt.localeCompare(a.removedAt)),
    move(collection, itemId, revision) {
      store.assertRevision(revision);
      if (!["games", "readingItems"].includes(collection) || typeof itemId !== "string" || !itemId) throw new Error("移除参数无效");
      const current = store.read();
      const item = current[collection].find(value => value.id === itemId);
      if (!item) throw new Error("作品已不在当前资料库，请刷新后重试");
      const entries = read();
      if (entries.length >= 500) throw new Error("回收站已达500项，请先清理不再需要的记录");
      const entry = { id: crypto.randomUUID(), collection, removedAt: new Date().toISOString(), item };
      // Save recoverable metadata BEFORE removing it from the live library.
      // A crash may leave a harmless duplicate, never an unrecorded deletion.
      writeJson(file, [entry, ...entries]);
      let state;
      try {
        state = store.replace({ ...current, [collection]: current[collection].filter(value => value.id !== itemId) }, { revision, reason: "作品移入回收站前的安全备份" });
      } catch (error) {
        try { writeJson(file, entries); } catch { /* Preserve the duplicate as a recovery copy. */ }
        throw error;
      }
      return { ...state, removedEntry: summary(entry) };
    },
    restore(id, revision) {
      store.assertRevision(revision);
      const entries = read();
      const entry = checkedEntry(entries, id);
      const current = store.read();
      if (current[entry.collection].some(item => item.id === entry.item.id)) throw new Error("当前资料库已有同ID作品，已拒绝覆盖；可清理重复的回收站记录");
      const item = entry.collection === "games" ? { ...entry.item, currentSessionId: null, currentSessionStartedAt: null } : entry.item;
      const state = store.replace({ ...current, [entry.collection]: [item, ...current[entry.collection]] }, { revision, reason: "从回收站恢复前的安全备份" });
      try { writeJson(file, entries.filter(value => value.id !== id)); }
      catch { return { ...state, warning: "作品已恢复，但回收站记录未能清理；不会覆盖现有作品" }; }
      return state;
    },
    purge(id) {
      const entries = read();
      checkedEntry(entries, id);
      writeJson(file, entries.filter(entry => entry.id !== id));
      return this.list();
    },
    clear() { writeJson(file, []); return []; }
  };
}
module.exports = { createLibraryTrash };
