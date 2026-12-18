const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { validateBackupCollections } = require("./library-backup.cjs");

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: "utf8", flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return structuredClone(fallback);
    throw new Error(`无法读取资料文件 ${path.basename(file)}，为保护数据已停止写入：${error.message}`);
  }
}

function createLibraryStore({ directory, beforeChange = () => {}, onReadingChanged = () => {}, writeJson = atomicWriteJson }) {
  const gamesFile = path.join(directory, "games.json");
  const readingFile = path.join(directory, "reading-items.json");
  const recoveryFile = path.join(directory, "library-recovery.json");
  let revision = crypto.randomUUID();
  function recover() {
    if (!fs.existsSync(recoveryFile)) return;
    const previous = readJson(recoveryFile, null);
    validateBackupCollections(previous?.games, previous?.readingItems);
    writeJson(gamesFile, previous.games);
    writeJson(readingFile, previous.readingItems);
    fs.unlinkSync(recoveryFile);
    revision = crypto.randomUUID();
  }
  function read() {
    recover();
    const games = readJson(gamesFile, []);
    const readingItems = readJson(readingFile, []);
    validateBackupCollections(games, readingItems);
    return { games, readingItems, revision };
  }
  function assertRevision(expected) {
    if (typeof expected !== "string" || expected !== revision) throw new Error("资料库已更新，请刷新后重试；旧界面的保存已被阻止");
  }
  function commit(next, options = {}, collection) {
    const previous = read();
    if (options.revision !== undefined) assertRevision(options.revision);
    validateBackupCollections(next.games, next.readingItems);
    if (JSON.stringify(previous.games) === JSON.stringify(next.games) && JSON.stringify(previous.readingItems) === JSON.stringify(next.readingItems)) return previous;
    beforeChange({ previous, next, reason: options.reason || "资料修改前", critical: !collection });
    if (collection) {
      writeJson(collection === "games" ? gamesFile : readingFile, next[collection]);
    } else {
      // An interrupted two-file change is rolled back on the next read/start.
      // Keep the old metadata until BOTH replacements have succeeded.
      writeJson(recoveryFile, { games: previous.games, readingItems: previous.readingItems });
      try {
        writeJson(gamesFile, next.games);
        writeJson(readingFile, next.readingItems);
        fs.unlinkSync(recoveryFile);
      } catch (error) {
        try { recover(); } catch { /* Retain the journal for the next safe recovery. */ }
        throw error;
      }
      revision = crypto.randomUUID();
    }
    if (!collection || collection === "readingItems") {
      try { onReadingChanged(next.readingItems); } catch (error) { console.warn("阅读目录监测更新失败", error.message); }
    }
    return { ...structuredClone(next), revision };
  }
  return {
    read, assertRevision,
    saveGames(games, options) { return commit({ ...read(), games }, options, "games").games; },
    saveReadingItems(readingItems, options) { return commit({ ...read(), readingItems }, options, "readingItems").readingItems; },
    replace(collections, options) { return commit({ games: collections.games, readingItems: collections.readingItems }, options); }
  };
}
module.exports = { createLibraryStore, atomicWriteJson, readJson };
