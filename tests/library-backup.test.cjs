const test = require("node:test");
const assert = require("node:assert/strict");
const { createBackupPayload, parseLibraryBackup, restoreLibraryBackup } = require("../electron/library-backup.cjs");
const { gameFixture } = require("./use-library-harness.cjs");

const readingFixture = (overrides = {}) => ({
  id: "book-1", title: "小说", kind: "novel", filePath: "Z:\\离线书库\\小说.txt", format: "txt", importedAt: "2026-01-01T00:00:00Z", ...overrides
});
function memoryStore() {
  let games = [gameFixture({ id: "existing-game" })];
  let readingItems = [readingFixture({ id: "existing-book" })];
  const writes = [];
  return {
    writes, readGames: () => games, readReadingItems: () => readingItems,
    writeGames(value) { writes.push("games"); games = value; },
    writeReadingItems(value) { writes.push("readingItems"); readingItems = value; }
  };
}

test("不完整或错误备份在覆盖任一资料库之前被拒绝", () => {
  for (const data of [null, 42, "backup", {}, { games: [{ id: "x", title: "x" }], readingItems: [] }, { games: [], readingItems: {} }]) {
    const store = memoryStore();
    assert.throws(() => restoreLibraryBackup(data, store), /备份/);
    assert.equal(store.writes.length, 0);
    assert.equal(store.readGames()[0].id, "existing-game");
    assert.equal(store.readReadingItems()[0].id, "existing-book");
  }
});

test("拒绝会使游戏界面崩溃的错误字段、重复ID及非法统计", () => {
  const invalidFields = [
    { tags: undefined }, { tags: "标签" }, { tags: [null] }, { status: "未知状态" }, { description: {} },
    { title: [] }, { id: "" }, { rating: "5" }, { playCount: -1 }, { playCount: 1.5 },
    { playCount: Number.MAX_SAFE_INTEGER + 1 }, { totalPlaySeconds: Infinity }, { totalPlaySeconds: -1 },
    { bgmScore: "9" }, { bgmScoreCount: -1 }, { lastPlayedAt: "invalid date" },
    { currentSessionStartedAt: "invalid date" }, { sessions: {} }, { sessions: [null] },
    { sessions: [{ sessionId: "s", startedAt: "invalid", endedAt: "2026-01-01", durationSeconds: 1 }] },
    { sessions: [{ sessionId: "s", startedAt: "2026-01-01", endedAt: "2026-01-01", durationSeconds: -1 }] }
  ];
  for (const fields of invalidFields) {
    const store = memoryStore();
    assert.throws(() => restoreLibraryBackup({ games: [gameFixture(fields)], readingItems: [] }, store), /游戏/);
    assert.equal(store.writes.length, 0, JSON.stringify(fields));
  }
  assert.throws(() => parseLibraryBackup({ games: [gameFixture(), gameFixture()], readingItems: [] }, []), /id 重复/);
});

test("校验原始书架字段，不能通过字符串转换或丢弃错误进度洗白", () => {
  for (const fields of [
    { id: {} }, { title: [] }, { filePath: {} }, { filePath: "" }, { kind: "other" }, { format: 5 },
    { importedAt: {} }, { lastReadPage: -1 }, { lastReadPage: 0.5 }, { lastReadMangaPage: NaN },
    { lastReadMangaOffset: -0.1 }, { lastReadMangaOffset: 1.1 }, { lastReadLocation: {} },
    { totalReadingSeconds: -1 }, { totalReadingSeconds: "1" }, { lastReadAt: "invalid" }, { coverUrl: [] }
  ]) {
    const store = memoryStore();
    const readingItems = [readingFixture(fields)];
    assert.throws(() => restoreLibraryBackup({ games: [], readingItems }, store), /书架/);
    assert.throws(() => createBackupPayload([], readingItems), /书架/);
    assert.equal(store.writes.length, 0, JSON.stringify(fields));
  }
});

test("兼容旧数组及旧品牌v1备份，缺少书架时保留现有书架", () => {
  const legacyGame = gameFixture({ title: "", status: "未开始", lastPlayedAt: null, executablePath: "", workingDirectory: "", installPath: "" });
  for (const field of ["totalPlaySeconds", "sessions", "currentSessionId", "currentSessionStartedAt", "bgmRatingCheckedAt"]) delete legacyGame[field];
  for (const data of [[legacyGame], { app: "Gal Launcher", version: 1, games: [legacyGame] }, { app: "Reverie Vault", version: 1, games: [legacyGame] }]) {
    const store = memoryStore();
    const restored = restoreLibraryBackup(data, store);
    assert.equal(restored.games[0].title, "");
    assert.equal(restored.readingItems[0].id, "existing-book");
    assert.equal(restored.version, 1);
    assert.deepEqual(store.writes, ["games", "readingItems"]);
  }
});

test("v2备份往返保留章节、文本位置与页内进度，允许外盘路径和边界值", () => {
  for (const offset of [0, 1]) {
    const item = readingFixture({ kind: "manga", lastReadPage: 0, lastReadMangaPage: 0, lastReadMangaOffset: offset,
      lastReadLocation: "epubcfi(/6/2)", lastReadChapter: "第二章", totalReadingSeconds: 0 });
    const payload = createBackupPayload([gameFixture()], [item]);
    const restored = parseLibraryBackup(JSON.parse(JSON.stringify(payload)), []);
    assert.deepEqual(restored.readingItems, [item]);
    assert.equal(restored.version, 2);
  }
  const store = memoryStore();
  restoreLibraryBackup({ games: [], readingItems: [] }, store);
  assert.deepEqual(store.readGames(), []);
  assert.deepEqual(store.readReadingItems(), []);
});

test("第二个资料库写入失败时恢复两个原始资料库", () => {
  const store = memoryStore();
  const oldGames = store.readGames();
  const oldReading = store.readReadingItems();
  const writeReadingItems = store.writeReadingItems.bind(store);
  let failOnce = true;
  store.writeReadingItems = value => {
    if (failOnce) { failOnce = false; throw new Error("模拟写盘失败"); }
    writeReadingItems(value);
  };
  assert.throws(() => restoreLibraryBackup({ games: [gameFixture()], readingItems: [] }, store), /模拟写盘失败/);
  assert.deepEqual(store.readGames(), oldGames);
  assert.deepEqual(store.readReadingItems(), oldReading);
});

test("精简后的备份仍须有效，不能将ID或路径清空后覆盖资料库", () => {
  const dataUrl = "data:image/png;base64," + "a".repeat(2048);
  for (const [games, readingItems] of [
    [[gameFixture({ id: dataUrl })], []],
    [[gameFixture({ id: dataUrl }), gameFixture({ id: dataUrl + "b" })], []],
    [[], [readingFixture({ id: dataUrl })]],
    [[], [readingFixture({ filePath: dataUrl })]]
  ]) {
    const store = memoryStore();
    assert.throws(() => restoreLibraryBackup({ games, readingItems }, store), /备份/);
    assert.equal(store.writes.length, 0);
    assert.throws(() => createBackupPayload(games, readingItems), /备份/);
  }
});

test("导出保持轻量元数据策略且不修改输入对象", () => {
  const game = gameFixture({ coverPath: "data:image/png;base64," + "a".repeat(2048) });
  const item = readingFixture({ content: "不应备份正文" });
  const payload = createBackupPayload([game], [item]);
  assert.equal(payload.games[0].coverPath, "");
  assert.equal(payload.readingItems[0].content, undefined);
  assert.ok(game.coverPath.startsWith("data:image/"));
});
