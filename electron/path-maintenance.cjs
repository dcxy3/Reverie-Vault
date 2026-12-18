const crypto = require("node:crypto");
const { inspectLibraryPaths, previewPathMapping } = require("./library-paths.cjs");
const fingerprint = state => crypto.createHash("sha256").update(JSON.stringify({ games: state.games, readingItems: state.readingItems })).digest("hex");
function createPathMaintenance({ store, ensureAllowed }) {
  const previews = new Map();
  return {
    inspect: () => inspectLibraryPaths(store.read()),
    async preview(oldRoot, newRoot) {
      const state = store.read();
      const hash = fingerprint(state);
      const result = await previewPathMapping(state, { oldRoot, newRoot });
      if (hash !== fingerprint(store.read())) throw new Error("检查期间资料已变化，请重新预览路径映射");
      const token = crypto.randomUUID();
      previews.clear();
      previews.set(token, { oldRoot: result.oldRoot, newRoot: result.newRoot, revision: state.revision, hash, createdAt: Date.now() });
      return { ...result, token, revision: state.revision };
    },
    async apply(token, revision) {
      ensureAllowed();
      store.assertRevision(revision);
      const preview = previews.get(token);
      if (!preview || preview.revision !== revision || Date.now() - preview.createdAt > 600000) throw new Error("路径预览已失效，请重新预览后确认");
      const state = store.read();
      if (fingerprint(state) !== preview.hash) throw new Error("资料库已变化，请重新预览路径映射");
      // Never trust paths, existence flags or replacement records from a renderer.
      const result = await previewPathMapping(state, { oldRoot: preview.oldRoot, newRoot: preview.newRoot });
      ensureAllowed();
      store.assertRevision(revision);
      if (fingerprint(store.read()) !== preview.hash) throw new Error("复核路径期间资料已变化，请重新预览");
      const changes = result.changes.filter(change => change.applicable);
      if (!changes.length) throw new Error("没有已确认存在且类型正确的新路径，未修改资料");
      const next = { games: structuredClone(state.games), readingItems: structuredClone(state.readingItems) };
      for (const change of changes) {
        const fields = change.collection === "games" ? ["installPath", "workingDirectory", "executablePath", "coverPath", "backgroundPath"] : ["filePath", "coverPath", "coverUrl"];
        if (!["games", "readingItems"].includes(change.collection) || !fields.includes(change.field)) throw new Error("路径字段无效");
        const item = next[change.collection].find(value => value.id === change.itemId);
        if (!item || item[change.field] !== change.oldPath) throw new Error("原路径已变化，请重新预览");
        item[change.field] = change.newPath;
        if (change.collection === "games") item.updatedAt = new Date().toISOString();
      }
      const saved = store.replace(next, { revision, reason: "批量修复路径前的安全备份" });
      previews.delete(token);
      return saved;
    }
  };
}
module.exports = { createPathMaintenance };
