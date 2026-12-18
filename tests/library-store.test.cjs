const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLibraryStore, atomicWriteJson } = require("../electron/library-store.cjs");
const { gameFixture } = require("./use-library-harness.cjs");
function fixture(context, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-store-test-"));
  context.after(() => {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("reverie-store-test-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, store: createLibraryStore({ directory, ...options }) };
}
test("普通保存保持版本，整库维护后旧界面不能覆盖恢复结果", context => {
  const changes = [];
  const { store } = fixture(context, { beforeChange: change => changes.push(change) });
  const revision = store.read().revision;
  store.saveGames([gameFixture()], { revision });
  assert.equal(store.read().revision, revision);
  const result = store.replace({ games: [gameFixture({ title: "恢复的版本" })], readingItems: [] }, { revision });
  assert.notEqual(result.revision, revision);
  assert.throws(() => store.saveGames([gameFixture()], { revision }), /旧界面/);
  assert.equal(store.read().games[0].title, "恢复的版本");
  assert.equal(changes.filter(change => change.critical).length, 1);
});
test("相同内容不重复写入或创建快照，非法内容零写入", context => {
  let changes = 0;
  const { store, directory } = fixture(context, { beforeChange: () => changes++ });
  store.saveGames([gameFixture()]);
  store.saveGames([gameFixture()]);
  assert.equal(changes, 1);
  assert.throws(() => store.saveGames([{ id: "bad" }]), /备份/);
  assert.equal(changes, 1);
  assert.equal(fs.readdirSync(directory).some(name => name.endsWith(".tmp")), false);
});
test("第二份库写入失败时回滚两份原始资料", context => {
  let fail = false;
  const { store } = fixture(context, { writeJson(file, value) {
    if (fail && path.basename(file) === "reading-items.json") { fail = false; throw new Error("模拟写入失败"); }
    atomicWriteJson(file, value);
  } });
  store.saveGames([gameFixture()]);
  fail = true;
  assert.throws(() => store.replace({ games: [], readingItems: [] }), /模拟写入失败/);
  assert.equal(store.read().games[0].id, "game-1");
  assert.deepEqual(store.read().readingItems, []);
});
test("启动时恢复中断事务，损坏库不能被空数组覆盖", context => {
  const { directory } = fixture(context);
  atomicWriteJson(path.join(directory, "games.json"), []);
  atomicWriteJson(path.join(directory, "library-recovery.json"), { games: [gameFixture()], readingItems: [] });
  const store = createLibraryStore({ directory });
  assert.equal(store.read().games.length, 1);
  assert.equal(fs.existsSync(path.join(directory, "library-recovery.json")), false);
  fs.writeFileSync(path.join(directory, "games.json"), "broken json");
  assert.throws(() => store.saveGames([]), /保护数据/);
  assert.equal(fs.readFileSync(path.join(directory, "games.json"), "utf8"), "broken json");
});
test("关键操作的安全快照失败时原数据不变", context => {
  let reject = false;
  const { store } = fixture(context, { beforeChange: () => { if (reject) throw new Error("安全快照失败"); } });
  store.saveGames([gameFixture()]);
  reject = true;
  assert.throws(() => store.replace({ games: [], readingItems: [] }), /安全快照失败/);
  assert.equal(store.read().games.length, 1);
});
