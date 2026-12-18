const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLibraryStore } = require("../electron/library-store.cjs");
const { createLibraryTrash } = require("../electron/library-trash.cjs");
const { gameFixture } = require("./use-library-harness.cjs");
function fixture(context, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-trash-test-"));
  context.after(() => {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("reverie-trash-test-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const store = createLibraryStore({ directory, ...options });
  const file = path.join(directory, "trash.json");
  return { directory, file, store, trash: createLibraryTrash({ file, store }) };
}
test("游戏移除和撤销保留全部资料及游玩记录，重启后仍可恢复", context => {
  const { store, file, trash } = fixture(context);
  const game = gameFixture();
  store.saveGames([game]);
  const removed = trash.move("games", game.id, store.read().revision);
  assert.deepEqual(removed.games, []);
  assert.equal(trash.list()[0].originalId, game.id);
  const restarted = createLibraryTrash({ file, store });
  const restored = restarted.restore(removed.removedEntry.id, removed.revision);
  assert.equal(restored.games[0].totalPlaySeconds, game.totalPlaySeconds);
  assert.deepEqual(restored.games[0].sessions, game.sessions);
  assert.equal(restored.games[0].currentSessionId, null);
  assert.equal(restarted.list().length, 0);
});
test("小说和漫画均保留阅读位置及名称，清理回收站不删除本体", context => {
  const { directory, store, trash } = fixture(context);
  const original = path.join(directory, "original.cbz");
  fs.writeFileSync(original, "DO NOT DELETE");
  for (const kind of ["novel", "manga"]) {
    const item = { id: `reading-${kind}`, title: "改过的书名", kind, filePath: original, lastReadPage: 12, lastReadChapter: "第六章", lastReadMangaPage: 17, lastReadMangaOffset: 0.8, totalReadingSeconds: 1234 };
    store.saveReadingItems([item]);
    const removed = trash.move("readingItems", item.id, store.read().revision);
    const restored = trash.restore(removed.removedEntry.id, removed.revision);
    assert.deepEqual(restored.readingItems[0], item);
    const again = trash.move("readingItems", item.id, restored.revision);
    trash.purge(again.removedEntry.id);
    assert.equal(fs.readFileSync(original, "utf8"), "DO NOT DELETE");
  }
  assert.deepEqual(trash.clear(), []);
});
test("同ID冲突不覆盖，旧版本及非法参数不移除条目", context => {
  const { store, trash } = fixture(context);
  const game = gameFixture();
  store.saveGames([game]);
  const previousRevision = store.read().revision;
  const removed = trash.move("games", game.id, previousRevision);
  store.replace({ games: [{ ...game, title: "当前的新资料" }], readingItems: [] });
  assert.throws(() => trash.restore(removed.removedEntry.id, store.read().revision), /同ID/);
  assert.equal(store.read().games[0].title, "当前的新资料");
  assert.throws(() => trash.move("games", game.id, previousRevision), /旧界面/);
  assert.throws(() => trash.move("arbitrary", game.id, store.read().revision), /参数/);
  assert.throws(() => trash.purge("../games.json"), /ID/);
});
test("安全备份或库写入失败时不丢失当前作品", context => {
  let reject = false;
  const { store, trash } = fixture(context, { beforeChange: () => { if (reject) throw new Error("备份失败"); } });
  store.saveGames([gameFixture()]);
  reject = true;
  assert.throws(() => trash.move("games", "game-1", store.read().revision), /备份失败/);
  assert.equal(store.read().games.length, 1);
  assert.deepEqual(trash.list(), []);
});
test("损坏回收站不被自动覆盖", context => {
  const { file, store, trash } = fixture(context);
  store.saveGames([gameFixture()]);
  fs.writeFileSync(file, "bad json");
  assert.throws(() => trash.move("games", "game-1", store.read().revision), /保护数据/);
  assert.equal(store.read().games.length, 1);
  assert.equal(fs.readFileSync(file, "utf8"), "bad json");
});
