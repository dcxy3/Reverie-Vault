const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadMainHarness } = require("./main-harness.cjs");
const { gameFixture } = require("./use-library-harness.cjs");
async function fixture(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-maintenance-test-"));
  const main = loadMainHarness(directory);
  context.after(async () => {
    main.app.emit("before-quit");
    await new Promise(setImmediate);
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("reverie-maintenance-test-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { ...main, directory, state: await main.call("library:loadState") };
}
test("实际IPC：手动检查和映射按预览修复路径，保留统计且拒绝陈旧预览", async context => {
  const main = await fixture(context);
  const oldRoot = path.join(main.directory, "old-drive");
  const newRoot = path.join(main.directory, "new-drive");
  fs.mkdirSync(newRoot);
  fs.writeFileSync(path.join(newRoot, "game.exe"), "not executable, test only");
  const game = gameFixture({ installPath: oldRoot, workingDirectory: oldRoot, executablePath: path.join(oldRoot, "game.exe"), currentSessionId: null, currentSessionStartedAt: null });
  await main.call("library:save", [game], main.state.revision);
  const report = await main.call("paths:inspect");
  assert.equal(report.missing, 3);
  const preview = await main.call("paths:preview", oldRoot, newRoot);
  assert.equal(preview.applicable, 3);
  const fixed = await main.call("paths:apply", preview.token, preview.revision);
  assert.equal(fixed.games[0].executablePath, path.join(newRoot, "game.exe"));
  assert.equal(fixed.games[0].totalPlaySeconds, game.totalPlaySeconds);
  assert.ok((await main.call("backup:list")).some(item => item.reason.includes("修复路径前")));
  await assert.rejects(main.call("paths:apply", "fake-token", fixed.revision), /预览已失效/);
  const nextPreview = await main.call("paths:preview", newRoot, oldRoot);
  await main.call("library:save", [{ ...fixed.games[0], title: "并发的新修改" }], fixed.revision);
  await assert.rejects(main.call("paths:apply", nextPreview.token, fixed.revision), /已变化/);
  assert.equal((await main.call("library:loadState")).games[0].title, "并发的新修改");
  assert.equal(fs.readFileSync(path.join(newRoot, "game.exe"), "utf8"), "not executable, test only");
});

test("实际IPC：游戏及书架回收、撤销与永久清理只处理元数据", async context => {
  const main = await fixture(context);
  const game = gameFixture({ currentSessionId: null, currentSessionStartedAt: null });
  await main.call("library:save", [game], main.state.revision);
  const removed = await main.call("trash:move", "games", game.id, main.state.revision);
  assert.equal(removed.games.length, 0);
  assert.equal((await main.call("trash:list")).length, 1);
  const restored = await main.call("trash:restore", removed.removedEntry.id, removed.revision);
  assert.equal(restored.games[0].title, game.title);
  const bookPath = path.join(main.directory, "original.txt");
  fs.writeFileSync(bookPath, "本体必须保留");
  const book = { id: "book-1", title: "小说", kind: "novel", filePath: bookPath, lastReadPage: 7 };
  await main.call("reader:save", [book], restored.revision);
  const removedBook = await main.call("trash:move", "readingItems", book.id, restored.revision);
  await main.call("trash:purge", removedBook.removedEntry.id);
  assert.equal(fs.readFileSync(bookPath, "utf8"), "本体必须保留");
  assert.equal((await main.call("trash:list")).length, 0);
});

test("实际IPC：设置校验、自动与手动版本备份、预览和恢复，以及旧保存隔离", async context => {
  const main = await fixture(context);
  const game = gameFixture({ currentSessionId: null, currentSessionStartedAt: null });
  const settings = await main.call("settings:get");
  assert.equal(settings.autoBackupEnabled, true);
  assert.equal(settings.backupRetention, 10);
  await assert.rejects(main.call("settings:save", { backupRetention: 2 }), /整数/);
  await assert.rejects(main.call("settings:save", { arbitraryPath: "C:/bad" }), /无效/);
  await main.call("library:save", [game], main.state.revision);
  assert.equal((await main.call("backup:list")).length, 1);
  const manual = await main.call("backup:create");
  const preview = await main.call("backup:preview", manual.id);
  assert.equal(preview.games[0].title, game.title);
  await main.call("library:save", [{ ...game, title: "后来修改" }], main.state.revision);
  const restored = await main.call("backup:restore", manual.id, main.state.revision);
  assert.equal(restored.games[0].title, game.title);
  assert.notEqual(restored.revision, main.state.revision);
  assert.ok((await main.call("backup:list")).some(item => item.reason.includes("恢复历史版本前")));
  await assert.rejects(main.call("library:save", [{ ...game, title: "旧界面" }], main.state.revision), /旧界面/);
  await assert.rejects(main.call("reader:save", [], main.state.revision), /旧界面/);
  assert.equal((await main.call("library:loadState")).games[0].title, game.title);
});
test("实际IPC：外部备份导入保留导入前版本，非法导入不覆盖", async context => {
  const main = await fixture(context);
  const game = gameFixture({ currentSessionId: null, currentSessionStartedAt: null });
  await main.call("library:save", [game], main.state.revision);
  const importFile = path.join(main.directory, "external.json");
  main.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [importFile] });
  fs.writeFileSync(importFile, JSON.stringify({ games: [{ ...game, title: "导入资料" }], readingItems: [] }));
  const imported = await main.call("library:import", main.state.revision);
  assert.equal(imported.games[0].title, "导入资料");
  assert.notEqual(imported.revision, main.state.revision);
  assert.ok((await main.call("backup:list")).some(item => item.reason.includes("导入外部备份前")));
  fs.writeFileSync(importFile, JSON.stringify({ games: [{ id: "bad" }] }));
  await assert.rejects(main.call("library:import", imported.revision), /备份/);
  assert.equal((await main.call("library:loadState")).games[0].title, "导入资料");
});
