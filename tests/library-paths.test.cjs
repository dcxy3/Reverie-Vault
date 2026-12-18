"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");
const { inspectLibraryPaths, previewPathMapping } = require("../electron/library-paths.cjs");

const directory = { isFile: () => false, isDirectory: () => true };
const file = { isFile: () => true, isDirectory: () => false };
const special = { isFile: () => false, isDirectory: () => false };
const fail = code => Object.assign(new Error(`mock ${code}`), { code });
const game = (overrides = {}) => ({ id: "game-1", title: "游戏 / 日本語 / 한국어", ...overrides });
const book = (overrides = {}) => ({ id: "book-1", title: "漫画", kind: "manga", ...overrides });
function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}
function mockStat(entries) {
  const calls = [];
  const stat = async value => {
    calls.push(value);
    const result = entries[value];
    if (result instanceof Error) throw result;
    if (!result) throw new Error(`Unexpected stat: ${value}`);
    return result;
  };
  return { stat, calls };
}

test("健康检查按字段类型判断，大小写及尾斜杠去重但保留每个问题引用", async () => {
  const data = deepFreeze({ games: [game({
    installPath: "D:\\游戏 空间\\作品\\", workingDirectory: "d:/游戏 空间/作品", executablePath: "D:\\游戏 空间\\start.exe",
    coverPath: "D:\\媒体\\denied.png", backgroundPath: "D:\\媒体\\missing.png"
  }), game({ id: "game-2", installPath: "D:\\游戏 空间\\start.exe", coverPath: "d:/媒体/DENIED.png" })], readingItems: [book({
    filePath: "D:\\漫画\\本", coverPath: "D:\\游戏 空间\\作品", coverUrl: "D:\\媒体\\cover.png"
  })] });
  const mock = mockStat({
    "D:\\游戏 空间\\作品\\": directory, "D:\\游戏 空间\\start.exe": file,
    "D:\\媒体\\denied.png": fail("EACCES"), "D:\\媒体\\missing.png": fail("ENOENT"),
    "D:\\漫画\\本": directory, "D:\\媒体\\cover.png": file
  });
  const result = await inspectLibraryPaths(data, { stat: mock.stat });
  assert.equal(result.checked, 10);
  assert.equal(result.healthy, 5);
  assert.equal(result.missing, 1);
  assert.equal(result.unavailable, 2);
  assert.equal(result.wrongType, 2);
  assert.equal(result.uniquePaths, 6);
  assert.equal(mock.calls.length, 6);
  assert.deepEqual(result.issues.map(issue => [issue.collection, issue.itemId, issue.field, issue.status]), [
    ["games", "game-1", "coverPath", "unavailable"], ["games", "game-1", "backgroundPath", "missing"],
    ["games", "game-2", "installPath", "wrong-type"], ["games", "game-2", "coverPath", "unavailable"],
    ["readingItems", "book-1", "coverPath", "wrong-type"]
  ]);
  assert.equal(result.issues[3].path, "d:/媒体/DENIED.png");
  assert.equal(result.issues[0].code, "EACCES");
  assert.match(result.issues[0].message, /EACCES/);
  assert.equal(result.issues[0].title, data.games[0].title);
});

test("空路径和所有远程/嵌入URL都跳过且不联网，正常本地coverUrl可检查", async () => {
  const mock = mockStat({ "D:\\封面\\本 地.jpg": file });
  const result = await inspectLibraryPaths({ games: [game({
    installPath: "", workingDirectory: "   ", executablePath: null, coverPath: "HTTPS://image.test/a.png", backgroundPath: "data:image/png;base64,a"
  }), game({ id: "game-2", coverPath: "blob:https://test/123", backgroundPath: "ftp://remote/cover" })], readingItems: [
    book({ filePath: "https://test/book", coverPath: "reverie-reader://media/123", coverUrl: "D:\\封面\\本 地.jpg" })
  ] }, { stat: mock.stat });
  assert.equal(result.checked, 1);
  assert.equal(result.healthy, 1);
  assert.deepEqual(mock.calls, ["D:\\封面\\本 地.jpg"]);
  assert.deepEqual(result.issues, []);
  assert.equal((await inspectLibraryPaths({}, { stat: () => assert.fail("must not stat") })).checked, 0);
});

test("权限/设备/任意stat异常不会误报为缺失，ENOTDIR及ENOENT才计缺失", async () => {
  const codes = ["ENOENT", "ENOTDIR", "EPERM", "EACCES", "EIO", "ENODEV", "EBUSY", undefined];
  const items = codes.map((code, index) => book({ id: `book-${index}`, filePath: `D:\\books\\${index}.txt` }));
  const result = await inspectLibraryPaths({ readingItems: items }, { stat: async value => {
    const index = Number(path.win32.basename(value, ".txt"));
    if (!codes[index]) throw new Error("unexpected I/O error");
    throw fail(codes[index]);
  } });
  assert.equal(result.missing, 2);
  assert.equal(result.unavailable, 6);
  assert.equal(result.healthy, 0);
  assert.equal(result.issues.length, 8);
  assert.ok(result.issues.every(issue => typeof issue.message === "string" && issue.message.length));
});

test("阅读filePath允许文件或目录，封面必须为文件，特殊设备不能误报健康", async () => {
  const data = { readingItems: [book({ filePath: "/books/novel.txt" }), book({ id: "manga", filePath: "/books/manga" }),
    book({ id: "device", filePath: "/books/device", coverPath: "/books/manga" })] };
  const mock = mockStat({ "/books/novel.txt": file, "/books/manga": directory, "/books/device": special });
  const result = await inspectLibraryPaths(data, { stat: mock.stat, pathApi: path.posix });
  assert.equal(result.healthy, 2);
  assert.equal(result.wrongType, 2);
  assert.equal(result.uniquePaths, 3);
});

test("Windows映射忽略大小写并校验目录边界，不替换URL/相邻目录/文本前缀", async () => {
  const data = deepFreeze({ games: [game({ installPath: "d:/GAMES/中日韩 日本語 한국어/", workingDirectory: "D:\\Games", executablePath: "d:\\games\\中日韩 日本語 한국어\\start.exe",
    coverPath: "D:\\Games2\\cover.jpg", backgroundPath: "https://images.test/D:/Games/a.jpg" }),
  game({ id: "text", installPath: "prefix D:\\Games\\A", coverPath: "D:\\Games-old\\cover.jpg", executablePath: "D:Games\\relative.exe" }),
  game({ id: "elsewhere", installPath: "D:\\elsewhere\\Games", executablePath: "D:\\Games\\..\\Games2\\start.exe" })],
  readingItems: [book({ filePath: "D:\\Games\\漫画\\巻一", coverUrl: "data:image/png;D:\\Games\\a", coverPath: "E:\\Games\\cover.jpg" })] });
  const mock = mockStat({ "E:\\迁移 空间\\中日韩 日本語 한국어": directory, "E:\\迁移 空间": directory,
    "E:\\迁移 空间\\中日韩 日本語 한국어\\start.exe": file, "E:\\迁移 空间\\漫画\\巻一": directory });
  const result = await previewPathMapping(data, { oldRoot: "D:\\Games\\", newRoot: "E:\\迁移 空间\\" }, { stat: mock.stat });
  assert.equal(result.changes.length, 4);
  assert.equal(result.applicable, 4);
  assert.equal(mock.calls.length, 4);
  assert.ok(mock.calls.every(value => value.startsWith("E:\\迁移 空间")));
  assert.equal(result.changes[0].oldPath, "d:/GAMES/中日韩 日本語 한국어/");
  assert.equal(result.changes[0].newPath, "E:\\迁移 空间\\中日韩 日本語 한국어");
  assert.equal(result.changes[1].newPath, "E:\\迁移 空间");
  assert.ok(result.changes.every(change => change.exists && change.applicable && change.status === "healthy"));
  assert.equal(data.games[0].installPath, "d:/GAMES/中日韩 日本語 한국어/");
});

test("允许合法盘根跨盘映射，但不匹配其他盘符且可预览根目录本身", async () => {
  const mock = mockStat({ "E:\\": directory, "E:\\作品\\start.exe": file });
  const result = await previewPathMapping({ games: [game({ installPath: "d:\\", executablePath: "D:\\作品\\start.exe", coverPath: "DD:\\作品\\cover.png" })] },
    { oldRoot: "D:\\", newRoot: "E:\\" }, { stat: mock.stat });
  assert.deepEqual(result.changes.map(change => change.newPath), ["E:\\", "E:\\作品\\start.exe"]);
});

test("UNC共享、大小写、正反斜杠和尾斜杠映射及去重", async () => {
  const mock = mockStat({ "\\\\新服务器\\New Share\\作品": directory, "\\\\新服务器\\New Share\\作品\\run.exe": file });
  const result = await previewPathMapping({ games: [game({ installPath: "\\\\SERVER\\Share Name\\目录\\作品\\", workingDirectory: "//server/share name/目录/作品",
    executablePath: "\\\\server\\Share Name\\目录\\作品\\run.exe", backgroundPath: "\\\\server\\Share Name\\目录2\\b.png" })] },
  { oldRoot: "\\\\Server\\Share Name\\目录\\", newRoot: "\\\\新服务器\\New Share\\" }, { stat: mock.stat });
  assert.equal(result.changes.length, 3);
  assert.equal(result.uniquePaths, 2);
  assert.equal(mock.calls.length, 2);
  assert.equal(result.changes[0].newPath, "\\\\新服务器\\New Share\\作品");
});

test("不存在/无权限/类型错误的候选不能自动应用；候选去重仍按字段判型", async () => {
  const mock = mockStat({ "E:\\New\\missing.exe": fail("ENOENT"), "E:\\New\\denied.png": fail("EPERM"),
    "E:\\New\\directory": directory, "E:\\New\\cover.png": file });
  const result = await previewPathMapping({ games: [game({ installPath: "D:\\Old\\directory", executablePath: "D:\\Old\\missing.exe", coverPath: "D:\\Old\\denied.png", backgroundPath: "D:\\Old\\directory" })],
    readingItems: [book({ filePath: "d:/old/directory", coverUrl: "D:\\Old\\cover.png" })] }, { oldRoot: "D:\\Old", newRoot: "E:\\New" }, { stat: mock.stat });
  assert.equal(result.checked, 6);
  assert.equal(result.uniquePaths, 4);
  assert.equal(result.applicable, 3);
  const byField = Object.fromEntries(result.changes.filter(change => change.collection === "games").map(change => [change.field, change]));
  assert.equal(byField.executablePath.exists, false);
  assert.equal(byField.executablePath.status, "missing");
  assert.equal(byField.coverPath.exists, false);
  assert.equal(byField.coverPath.status, "unavailable");
  assert.equal(byField.backgroundPath.exists, true);
  assert.equal(byField.backgroundPath.status, "wrong-type");
  assert.equal(byField.backgroundPath.applicable, false);
  assert.equal(byField.installPath.applicable, true);
  assert.ok(mock.calls.every(value => value.startsWith("E:\\New\\")));
});

test("根目录必须有效且不同，拒绝空值/相对路径/URL/不完整UNC且验证先于stat", async () => {
  const options = { stat: () => assert.fail("invalid mapping must not stat") };
  for (const mapping of [null, {}, { oldRoot: "", newRoot: "E:\\New" }, { oldRoot: "   ", newRoot: "E:\\New" },
    { oldRoot: "D:\\Games", newRoot: "" }, { oldRoot: "D:Games", newRoot: "E:\\New" },
    { oldRoot: "D:\\Games", newRoot: "..\\New" }, { oldRoot: "\\Games", newRoot: "E:\\New" },
    { oldRoot: "\\\\server", newRoot: "E:\\New" }, { oldRoot: "D:\\Games", newRoot: "\\\\server" },
    { oldRoot: "https://server/Games", newRoot: "E:\\New" }, { oldRoot: "D:\\Games", newRoot: "https://server/New" },
    { oldRoot: "file:///D:/Games", newRoot: "E:\\New" }, { oldRoot: "D:\\Games", newRoot: "E:\\bad\0path" },
    { oldRoot: "\\\\?\\D:\\Games", newRoot: "E:\\New" }]) {
    await assert.rejects(previewPathMapping({}, mapping, options), /目录|oldRoot|newRoot/);
  }
  for (const [oldRoot, newRoot] of [["D:\\Games", "d:/GAMES/"], ["D:\\", "d:/"], ["\\\\HOST\\share\\", "//host/SHARE"], ["/tmp/books", "/tmp/books/"]]) {
    await assert.rejects(previewPathMapping({}, { oldRoot, newRoot }, options), /相同/);
  }
});

test("并发默认不超过32且可调低，输出顺序不受stat完成顺序影响", async () => {
  for (const concurrency of [undefined, 3]) {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const items = Array.from({ length: 101 }, (_, index) => book({ id: String(index), filePath: `D:\\book\\${index}.txt` }));
    const result = await inspectLibraryPaths({ readingItems: items }, { concurrency, stat: async () => {
      active++;
      calls++;
      maxActive = Math.max(maxActive, active);
      await new Promise(setImmediate);
      active--;
      throw fail("ENOENT");
    } });
    assert.equal(calls, 101);
    assert.equal(maxActive, concurrency ?? 32);
    assert.equal(active, 0);
    assert.deepEqual(result.issues.map(issue => issue.itemId), items.map(item => item.id));
  }
});

test("输入/选项/引用上限全部在访问磁盘前校验，不能用未知字段触发stat", async () => {
  const noStat = () => assert.fail("must validate before stat");
  for (const input of [null, [], { games: {} }, { readingItems: 1 }, { games: [null] }, { games: [game({ id: "" })] },
    { games: [game(), game()] }, { readingItems: [book({ title: {} })] }, { games: [game({ coverPath: 42 })] }]) {
    await assert.rejects(inspectLibraryPaths(input, { stat: noStat }), /必须/);
  }
  for (const options of [{ stat: 42 }, { concurrency: 0 }, { concurrency: 65 }, { concurrency: 1.5 }, { maxReferences: 0 }, { maxReferences: 20001 }, { pathApi: {} }]) {
    await assert.rejects(inspectLibraryPaths({}, options), /必须/);
  }
  await assert.rejects(inspectLibraryPaths({ games: [game({ installPath: "D:\\A", workingDirectory: "D:\\A", executablePath: "D:\\B" })] },
    { stat: noStat, maxReferences: 2 }), /上限/);
  await assert.rejects(inspectLibraryPaths({ readingItems: Array.from({ length: 20001 }, (_, index) => book({ id: String(index) })) }, { stat: noStat }), /上限/);
  await assert.rejects(previewPathMapping({ games: [game({ installPath: "D:\\A", coverPath: 4 })] }, { oldRoot: "D:\\A", newRoot: "E:\\A" }, { stat: noStat }), /必须/);
  const result = await inspectLibraryPaths({ games: [game({ unknownPath: "D:\\secret", metadata: { executablePath: "D:\\nested" } })],
    unknownCollection: [{ filePath: "D:\\secret" }] }, { stat: noStat });
  assert.equal(result.checked, 0);
});

test("只使用stat、不枚举目录、不修改输入，全部metadata/session/阅读进度保留", async () => {
  const sourcePath = path.resolve(__dirname, "../electron/library-paths.cjs");
  const source = fs.readFileSync(sourcePath, "utf8");
  const localRequire = createRequire(sourcePath);
  const calls = [];
  const onlyStat = new Proxy({}, { get(_target, key) {
    if (key === "stat") return async value => { calls.push(value); return directory; };
    throw new Error(`Directory traversal or write attempted: fs.${String(key)}`);
  } });
  const module = { exports: {} };
  vm.runInNewContext(source, { require: name => name === "node:fs/promises" ? onlyStat : localRequire(name), module, process }, { filename: sourcePath });
  const data = deepFreeze({ games: [game({ installPath: "D:\\Old\\game", description: "metadata", tags: ["标签"], rating: 9,
    totalPlaySeconds: 1234, currentSessionId: "live", currentSessionStartedAt: "2026-01-01T00:00:00Z", sessions: [{ sessionId: "old", durationSeconds: 100 }] })],
  readingItems: [book({ filePath: "D:\\Old\\book", lastReadPage: 14, lastReadMangaPage: 7, lastReadMangaOffset: 0.44,
    lastReadLocation: "epubcfi(/6/2)", lastReadChapter: "第三章", totalReadingSeconds: 55, customMetadata: { all: "preserved" } })] });
  const before = JSON.stringify(data);
  await module.exports.inspectLibraryPaths(data);
  const preview = await module.exports.previewPathMapping(data, { oldRoot: "D:\\Old", newRoot: "E:\\New" });
  assert.equal(JSON.stringify(data), before);
  assert.equal(preview.changes.length, 2);
  assert.deepEqual(calls, ["D:\\Old\\game", "D:\\Old\\book", "E:\\New\\game", "E:\\New\\book"]);
  assert.equal(data.games[0].currentSessionId, "live");
  assert.equal(data.readingItems[0].lastReadMangaOffset, 0.44);
});

test("file URL本地封面解码后stat，映射保留file URL编码且与同一本地路径去重", async () => {
  const original = "file:///D:/Old/%E5%B0%81%E9%9D%A2%20%E6%97%A5%E6%9C%AC%E8%AA%9E.png";
  const mock = mockStat({ "D:\\Old\\封面 日本語.png": file, "E:\\New 空间\\封面 日本語.png": file });
  const data = { readingItems: [book({ coverPath: "D:\\Old\\封面 日本語.png", coverUrl: original })] };
  const health = await inspectLibraryPaths(data, { stat: mock.stat });
  assert.equal(health.checked, 2);
  assert.equal(health.healthy, 2);
  assert.equal(health.uniquePaths, 1);
  const preview = await previewPathMapping(data, { oldRoot: "D:\\Old", newRoot: "E:\\New 空间" }, { stat: mock.stat });
  assert.equal(preview.changes.length, 2);
  assert.equal(preview.uniquePaths, 1);
  assert.equal(preview.changes[1].newPath, pathToFileURL("E:\\New 空间\\封面 日本語.png", { windows: true }).href);
  assert.equal(preview.changes[1].oldPath, original);
  assert.equal(mock.calls.length, 2);
  await assert.rejects(inspectLibraryPaths({ readingItems: [book({ coverUrl: "file:///D:/bad%ZZ" })] }, { stat: () => assert.fail("bad file URL") }), /file URL/);
});

test("真实临时目录fs.stat：检查和预览都只读，自动识别本机路径并兼容显式pathApi", async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-library-paths-"));
  context.after(() => {
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith("reverie-library-paths-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const oldRoot = path.join(root, "旧目录 Space 日本語 한국어");
  const newRoot = path.join(root, "新目录 Space");
  fs.mkdirSync(path.join(oldRoot, "漫画"), { recursive: true });
  fs.mkdirSync(path.join(newRoot, "漫画"), { recursive: true });
  fs.writeFileSync(path.join(oldRoot, "run.exe"), "not executable; stat only");
  fs.writeFileSync(path.join(oldRoot, "封面.png"), "old image bytes");
  fs.writeFileSync(path.join(newRoot, "run.exe"), "new executable bytes");
  const data = deepFreeze({ games: [game({ installPath: oldRoot, workingDirectory: path.join(oldRoot, "run.exe"),
    executablePath: path.join(oldRoot, "run.exe"), coverPath: path.join(oldRoot, "missing.png"), backgroundPath: path.join(oldRoot, "封面.png") })],
  readingItems: [book({ filePath: path.join(oldRoot, "漫画"), coverUrl: pathToFileURL(path.join(oldRoot, "封面.png")).href })] });
  const before = JSON.stringify(data);
  const health = await inspectLibraryPaths(data);
  assert.equal(health.checked, 7);
  assert.equal(health.healthy, 5);
  assert.equal(health.wrongType, 1);
  assert.equal(health.missing, 1);
  const preview = await previewPathMapping(data, { oldRoot, newRoot }, { pathApi: path });
  assert.equal(preview.checked, 7);
  assert.equal(preview.applicable, 3);
  assert.equal(preview.changes.filter(change => change.status === "missing").length, 3);
  assert.equal(preview.changes.filter(change => change.status === "wrong-type").length, 1);
  assert.equal(JSON.stringify(data), before);
  assert.equal(fs.readFileSync(path.join(oldRoot, "run.exe"), "utf8"), "not executable; stat only");
  assert.equal(fs.readFileSync(path.join(newRoot, "run.exe"), "utf8"), "new executable bytes");
  assert.equal(fs.existsSync(path.join(newRoot, "封面.png")), false);
});

test("POSIX路径保持大小写敏感且只映射目录边界，显式pathApi及自动识别一致", async () => {
  for (const pathApi of [undefined, path.posix]) {
    const mock = mockStat({ "/new/漫画/第1巻": directory });
    const result = await previewPathMapping({ readingItems: [book({ filePath: "/old/漫画/第1巻" }),
      book({ id: "other-case", filePath: "/OLD/漫画" }), book({ id: "neighbor", filePath: "/old2/book.txt" }),
      book({ id: "relative", filePath: "old/book.txt" }), book({ id: "windows", filePath: "D:\\old\\book.txt" })] },
    { oldRoot: "/old/", newRoot: "/new" }, { pathApi, stat: mock.stat });
    assert.equal(result.changes.length, 1);
    assert.equal(result.changes[0].newPath, "/new/漫画/第1巻");
    assert.deepEqual(mock.calls, ["/new/漫画/第1巻"]);
  }
});

test("UNC共享根目录可整体映射，近似共享名和纯文件名前缀均不会命中", async () => {
  const mock = mockStat({ "\\\\backup\\新共享\\": directory, "\\\\backup\\新共享\\漫画\\book.cbz": file });
  const result = await previewPathMapping({ readingItems: [book({ filePath: "\\\\SERVER\\Books\\" }),
    book({ id: "inside", filePath: "//server/BOOKS/漫画/book.cbz" }), book({ id: "neighbor", filePath: "\\\\server\\Books2\\novel.txt" })] },
  { oldRoot: "\\\\server\\Books", newRoot: "\\\\backup\\新共享" }, { pathApi: path.win32, stat: mock.stat });
  assert.equal(result.changes.length, 2);
  assert.equal(result.applicable, 2);
  assert.equal(result.changes[0].newPath, "\\\\backup\\新共享\\");
  const noChanges = await previewPathMapping({ games: [game({ executablePath: "D:\\Games.exe", coverPath: "D:\\Games cover.png" })] },
    { oldRoot: "D:\\Games", newRoot: "E:\\Games" }, { stat: () => assert.fail("text prefix is not a descendant") });
  assert.equal(noChanges.changes.length, 0);
});
