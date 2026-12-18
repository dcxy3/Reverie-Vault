const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { loadMainHarness } = require("./main-harness.cjs");
const { gameFixture } = require("./use-library-harness.cjs");
function fixture(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-cleanup-main-test-"));
  const instances = [];
  const root = path.join(directory, "Reverie Vault");
  fs.mkdirSync(root);
  const pointer = path.join(root, "storage-location.json");
  fs.writeFileSync(pointer, JSON.stringify({ format: "reverie-vault-storage-location", version: 1, currentDirectory: root }));
  context.after(() => {
    for (const instance of instances) instance.app.emit("before-quit");
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("reverie-cleanup-main-test-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, root, pointer,
    start() { const main = loadMainHarness(directory, { respectBootstrap: true }); instances.push(main); return main; },
    put(relative, content = "owned cache") { const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; }
  };
}
const cleanGame = extra => gameFixture({ currentSessionId: null, currentSessionStartedAt: null, ...extra });

test("实际IPC与冷启动：清缓存保留资料，重置只删除已知应用数据且不重复执行", async context => {
  const f = fixture(context);
  const main = f.start();
  const state = await main.call("library:loadState");
  const body = path.join(f.directory, "game-source", "game-body.exe");
  fs.mkdirSync(path.dirname(body));
  const book = path.join(f.directory, "book.txt");
  const song = path.join(f.directory, "song.mp3");
  fs.writeFileSync(body, "original game"); fs.writeFileSync(book, "original book"); fs.writeFileSync(song, "original music");
  const game = cleanGame({ installPath: path.dirname(body), workingDirectory: path.dirname(body), executablePath: body });
  const reading = { id: "book-1", title: "读物", kind: "novel", filePath: book, lastReadPage: 19, totalReadingSeconds: 241 };
  await main.call("library:save", [game], state.revision);
  await main.call("reader:save", [reading], state.revision);
  await main.call("backup:create");
  f.put("library/local-music.json", JSON.stringify([{ id: "song-1", title: "音乐", filePath: song, format: "mp3" }]));
  const auth = f.put("library/netease-auth.json", "{\"cookie\":\"private-auth-token\"}");
  const cover = f.put("library/cover-candidates/used-cover.jpg", "cover bytes");
  const cache = f.put("Cache/Cache_Data/cache.bin");
  const index = f.put("library/cover-candidate-cache/index.json", "{\"cached\":true}");
  const localStorage = f.put("Local Storage/leveldb/test.log", "preferences");
  const unknown = f.put("library/user-note.txt", "unknown, preserve");
  const pointerBytes = fs.readFileSync(f.pointer);
  await assert.rejects(main.call("cleanup:request", "cache", "不确认", state.revision), /确认/);
  await assert.rejects(main.call("cleanup:request", "../../", "清理缓存", state.revision), /类型|模式|无效|参数/);
  await assert.rejects(main.call("cleanup:request", "cache", "清理缓存", "stale"), /旧界面/);
  assert.equal((await main.call("cleanup:getInfo")).pendingMode, null);
  const scheduled = await main.call("cleanup:request", "cache", "清理缓存", state.revision);
  assert.equal(scheduled.pendingMode, "cache");
  assert.equal(fs.existsSync(cache), true, "预约时不能清理活动profile");
  await assert.rejects(main.call("cleanup:request", "reset", "清空应用数据", state.revision), /即将重启/);
  await assert.rejects(main.call("storage:relocate", path.join(f.directory, "another"), state.revision), /即将重启/);
  await new Promise(resolve => setTimeout(resolve, 275));
  assert.equal(main.app.relaunchCalls, 1);
  main.app.emit("before-quit");
  const afterCache = f.start();
  assert.equal(fs.existsSync(cache), false);
  assert.equal(fs.existsSync(index), false);
  assert.equal(fs.existsSync(localStorage), true);
  assert.equal(fs.readFileSync(auth, "utf8"), "{\"cookie\":\"private-auth-token\"}");
  assert.equal(fs.readFileSync(cover, "utf8"), "cover bytes");
  const retained = await afterCache.call("library:loadState");
  assert.equal(retained.games[0].title, game.title);
  assert.equal(retained.readingItems[0].lastReadPage, 19);
  assert.equal((await afterCache.call("cleanup:getInfo")).lastResult.success, true);
  await assert.rejects(afterCache.call("cleanup:request", "reset", "清空应用数据 ", retained.revision), /确认/);
  const reset = await afterCache.call("cleanup:request", "reset", "清空应用数据", retained.revision);
  assert.equal(reset.pendingMode, "reset");
  assert.equal(fs.existsSync(auth), true);
  afterCache.app.emit("before-quit");
  const fresh = f.start();
  const empty = await fresh.call("library:loadState");
  assert.equal(empty.games.length, 0); assert.equal(empty.readingItems.length, 0);
  assert.equal((await fresh.call("backup:list")).length, 0);
  assert.equal(fs.existsSync(auth), false); assert.equal(fs.existsSync(cover), false); assert.equal(fs.existsSync(localStorage), false);
  assert.equal(fs.readFileSync(unknown, "utf8"), "unknown, preserve");
  assert.deepEqual(fs.readFileSync(f.pointer), pointerBytes);
  assert.equal((await fresh.call("storage:get")).directory, f.root);
  assert.equal((await fresh.call("cleanup:getInfo")).lastResult.mode, "reset");
  assert.equal(fs.readFileSync(body, "utf8"), "original game");
  assert.equal(fs.readFileSync(book, "utf8"), "original book");
  assert.equal(fs.readFileSync(song, "utf8"), "original music");
  await fresh.call("library:save", [{ ...game, title: "重置后新资料" }], empty.revision);
  const again = f.start();
  assert.equal((await again.call("library:loadState")).games[0].title, "重置后新资料");
});

test("实际IPC：重置前导出只写目录外JSON，拒绝目录联接伪装和内部目标", async context => {
  const f = fixture(context); const main = f.start();
  const state = await main.call("library:loadState");
  await main.call("library:save", [cleanGame()], state.revision);
  main.dialog.showSaveDialog = async () => ({ canceled: true });
  assert.equal(await main.call("cleanup:exportBackup"), "");
  const inside = path.join(f.root, "inside.json");
  main.dialog.showSaveDialog = async () => ({ canceled: false, filePath: inside });
  await assert.rejects(main.call("cleanup:exportBackup"), /目录之外/);
  assert.equal(fs.existsSync(inside), false);
  const alias = path.join(f.directory, "alias-to-profile");
  fs.symlinkSync(f.root, alias, "junction");
  main.dialog.showSaveDialog = async () => ({ canceled: false, filePath: path.join(alias, "alias.json") });
  await assert.rejects(main.call("cleanup:exportBackup"), /实际位于/);
  const outside = path.join(f.directory, "exported.json");
  main.dialog.showSaveDialog = async () => ({ canceled: false, filePath: outside });
  assert.equal(await main.call("cleanup:exportBackup"), outside);
  assert.equal(JSON.parse(fs.readFileSync(outside, "utf8")).games[0].title, cleanGame().title);
  assert.equal((await main.call("cleanup:getInfo")).pendingMode, null);
});

test("实际IPC：作品位于已知缓存目录时拒绝清理，普通关窗不再无条件删缓存", async context => {
  const f = fixture(context); const main = f.start();
  const exe = f.put("Cache/original-game.exe", "original body must remain");
  const index = f.put("library/cover-candidate-cache/keep.json", "keep on ordinary close");
  const state = await main.call("library:loadState");
  await main.call("library:save", [cleanGame({ executablePath: exe, installPath: path.dirname(exe), workingDirectory: path.dirname(exe) })], state.revision);
  await assert.rejects(main.call("cleanup:request", "cache", "清理缓存", state.revision), /作品|原文件|冲突|引用/);
  assert.equal((await main.call("cleanup:getInfo")).pendingMode, null);
  main.app.emit("window-all-closed");
  assert.equal(fs.readFileSync(exe, "utf8"), "original body must remain");
  assert.equal(fs.readFileSync(index, "utf8"), "keep on ordinary close");
});

test("实际IPC：游戏启动尚未完成时不能预约清理", async context => {
  const f = fixture(context); const main = f.start();
  const launchFile = path.join(f.directory, "fixture.lnk"); fs.writeFileSync(launchFile, "fixture shortcut");
  let rejectLaunch;
  main.shell.openPath = () => new Promise((_resolve, reject) => { rejectLaunch = reject; });
  const state = await main.call("library:loadState");
  const launch = main.call("game:launch", cleanGame({ executablePath: launchFile }));
  const expectedFailure = assert.rejects(launch, /受控取消启动/);
  await assert.rejects(main.call("cleanup:request", "cache", "清理缓存", state.revision), /运行的游戏/);
  rejectLaunch(new Error("受控取消启动")); await expectedFailure;
  assert.equal((await main.call("cleanup:getInfo")).pendingMode, null);
});
