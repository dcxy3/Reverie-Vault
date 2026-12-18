const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { Module, createRequire } = require("node:module");
const { randomUUID } = require("node:crypto");
const { createAppCleanup } = require("../electron/app-cleanup.cjs");
const { createBackupPayload } = require("../electron/library-backup.cjs");

const PREFIX = "reverie-app-cleanup-test-";
const PENDING = ".reverie-vault-cleanup-pending.json";
const RESULT = ".reverie-vault-cleanup-result.json";
const CACHE_DIRS = ["Cache", "Code Cache", "GPUCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache",
  "GrShaderCache", "ShaderCache", "temp", "logs", "crash-dumps", "library/cover-candidate-cache"];
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => write(file, JSON.stringify(value));

function guardedBase(base) {
  assert.ok(path.isAbsolute(base));
  assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(base).startsWith(PREFIX));
  assert.notEqual(path.resolve(base), path.resolve(os.tmpdir()));
  const stat = fs.lstatSync(base);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink());
  return path.resolve(base);
}
function guardedChild(base, file) {
  const parent = guardedBase(base);
  const absolute = path.resolve(file);
  const relative = path.relative(parent, absolute);
  assert.ok(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  return absolute;
}
function remove(base, file) { fs.rmSync(guardedChild(base, file), { recursive: true, force: true }); }
function fixture(context) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  context.after(() => fs.rmSync(guardedBase(base), { recursive: true, force: true }));
  const directory = path.join(base, "data");
  fs.mkdirSync(directory);
  const options = { directory };
  return { base, directory, file: (...parts) => path.join(directory, ...parts),
    manager: createAppCleanup(options), restart: () => createAppCleanup(options), options };
}
function game(overrides = {}) {
  return { id: "game-1", title: "测试游戏", originalTitle: "", description: "", developer: "", releaseDate: "",
    installPath: "", executablePath: "", workingDirectory: "", coverPath: "", backgroundPath: "", status: "未开始",
    tags: [], rating: 0, playCount: 0, lastPlayedAt: null, createdAt: "", updatedAt: "", ...overrides };
}
function history(f, games, readingItems = []) {
  const id = randomUUID();
  const payload = createBackupPayload(games, readingItems);
  const file = f.file("library-backups", `snapshot-${id}.json`);
  writeJson(file, { format: "reverie-vault-backup-history", version: 1,
    manifest: { id, createdAt: payload.exportedAt, reason: "清理测试" }, payload });
  return file;
}
function seed(f) {
  const gameDirectory = path.join(f.base, "works", "game");
  const executable = path.join(gameDirectory, "game.exe");
  const book = path.join(f.base, "works", "novel.txt");
  const song = path.join(f.base, "works", "song.mp3");
  const save = path.join(gameDirectory, "savedata", "slot.sav");
  for (const file of [executable, book, song, save]) write(file, `原始作品 ${path.basename(file)}`);
  const games = [game({ executablePath: executable, installPath: gameDirectory, workingDirectory: gameDirectory,
    coverPath: f.file("library", "cover-candidates", "selected.png") })];
  const reading = [{ id: "novel", title: "小说", kind: "novel", filePath: book }];
  writeJson(f.file("library", "games.json"), games);
  writeJson(f.file("library", "reading-items.json"), reading);
  writeJson(f.file("library", "local-music.json"), [{ id: "song", title: "歌曲", filePath: song }]);
  writeJson(f.file("library", "netease-auth.json"), { cookie: "private-login" });
  writeJson(f.file("library", "play-session-journal.json"), { sessions: [] });
  writeJson(f.file("library", "trash.json"), [{ id: randomUUID(), collection: "games", removedAt: new Date().toISOString(), item: game({ id: "removed" }) }]);
  writeJson(f.file("library", "library-recovery.json"), { games, readingItems: reading });
  writeJson(f.file("app-settings.json"), { theme: "dark" });
  writeJson(f.file("storage-location.json"), { currentDirectory: f.directory });
  const backup = history(f, games, reading);
  const preserved = ["storage-location.json", "unknown-root.txt", "library/unknown.json", "library-backups/manual.json",
    "library-backups/snapshot.json", "library-backups/snapshot-not-a-uuid.json", "migration-old/library/games.json"];
  for (const file of preserved.filter(name => name !== "storage-location.json")) write(f.file(file), `未知/历史副本 ${file}`);
  for (const name of ["cover-candidates", "covers", "backgrounds", "reading-covers"]) write(f.file("library", name, "selected.png"), "图像");
  for (const name of ["Local Storage", "Session Storage", "IndexedDB", "Network"]) write(f.file(name, "chromium.db"), "持久浏览器状态");
  for (const name of ["Cookies", "Cookies-journal", "Preferences", "Local State", "Network Persistent State"]) write(f.file(name), "浏览器状态");
  for (const name of CACHE_DIRS) write(f.file(name, "nested", "cache.bin"), `缓存 ${name}`);
  return { games, reading, backup, preserved, bodies: [executable, book, song, save] };
}

// Scoped fault injection avoids widening the public API to renderer-controlled fs.
function isolatedFactory(f, overrides = {}) {
  const calls = [];
  const fakeFs = Object.fromEntries(Object.entries(fs).map(([name, value]) => [name,
    typeof value === "function" ? (...args) => {
      calls.push({ name, args });
      if (["unlinkSync", "rmdirSync", "rmSync"].includes(name)) guardedChild(f.base, args[0]);
      return Object.hasOwn(overrides, name) ? overrides[name](...args) : value(...args);
    } : value]));
  const filename = path.resolve(__dirname, "../electron/app-cleanup.cjs");
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const wrapper = vm.runInThisContext(Module.wrap(fs.readFileSync(filename, "utf8")), { filename });
  wrapper(module.exports, name => name === "node:fs" ? fakeFs : localRequire(name), module, filename, path.dirname(filename));
  return { create: () => module.exports.createAppCleanup(f.options), calls };
}
function junction(context, f, target, link) {
  try { fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) { context.skip("当前系统不允许创建测试链接"); return false; }
    throw error;
  }
  return true;
}

test("getInfo只读取固定控制文件，无写入、无资料/目录/大小扫描", context => {
  const f = fixture(context);
  seed(f);
  const isolated = isolatedFactory(f, { readdirSync: () => { throw new Error("不应扫描"); } });
  const info = isolated.create().getInfo();
  assert.equal(info.directory, f.directory);
  assert.equal(info.pendingMode, null);
  assert.equal(info.lastResult, null);
  assert.ok(info.cacheItems.length && info.resetItems.length > info.cacheItems.length);
  assert.ok(info.cacheItems.every(label => /[\u4e00-\u9fff]/.test(label)));
  assert.equal(isolated.calls.some(call => ["openSync", "writeFileSync", "unlinkSync", "renameSync", "mkdirSync"].includes(call.name)), false);
  assert.equal(isolated.calls.some(call => call.name === "lstatSync" && String(call.args[0]).includes("games.json")), false);
});

test("cache严格保留资料、登录、所有封面、备份、浏览器状态；stage零删除且新实例才执行", context => {
  const f = fixture(context);
  const data = seed(f);
  const kept = ["library/games.json", "library/reading-items.json", "library/local-music.json", "library/netease-auth.json",
    "library/trash.json", "library/library-recovery.json", "app-settings.json", "library/cover-candidates/selected.png",
    "library/covers/selected.png", "library/backgrounds/selected.png", "library/reading-covers/selected.png", "Cookies",
    "Local Storage/chromium.db", "Session Storage/chromium.db", "IndexedDB/chromium.db", "Network/chromium.db", ...data.preserved];
  const before = new Map([...kept.map(name => f.file(name)), data.backup, ...data.bodies].map(file => [file, fs.readFileSync(file)]));
  const isolated = isolatedFactory(f);
  const manager = isolated.create();
  assert.equal(manager.schedule("cache", "清理缓存").pendingMode, "cache");
  assert.equal(isolated.calls.some(call => ["unlinkSync", "rmdirSync", "rmSync"].includes(call.name)), false);
  assert.equal(manager.runPending(), null, "still-running profile must not be cleaned");
  for (const name of CACHE_DIRS) assert.ok(fs.existsSync(f.file(name, "nested", "cache.bin")));
  assert.throws(() => manager.schedule("cache", "清理缓存"), /已有待清理/);
  const result = f.restart().runPending();
  assert.equal(result.success, true);
  assert.equal(result.mode, "cache");
  assert.equal(result.deletedFiles, CACHE_DIRS.length);
  assert.ok(result.deletedBytes > 0);
  for (const name of CACHE_DIRS) assert.equal(fs.existsSync(f.file(name)), false, name);
  for (const [file, bytes] of before) assert.deepEqual(fs.readFileSync(file), bytes, file);
  assert.equal(fs.existsSync(f.file(PENDING)), false);
  assert.deepEqual(f.restart().getInfo().lastResult, result);
});

test("reset只删已知资料/自有快照/封面/Chromium，保留指针/未知/外部本体/历史迁移；第二次启动不删新数据", context => {
  const f = fixture(context);
  const data = seed(f);
  const before = new Map([...data.preserved.map(name => f.file(name)), ...data.bodies].map(file => [file, fs.readFileSync(file)]));
  f.manager.schedule("reset", "清空应用数据");
  assert.ok(fs.existsSync(f.file("library/games.json")));
  const result = f.restart().runPending();
  assert.equal(result.success, true);
  assert.equal(result.mode, "reset");
  assert.ok(result.deletedFiles > CACHE_DIRS.length);
  for (const name of ["library/games.json", "library/reading-items.json", "library/local-music.json", "library/netease-auth.json",
    "library/play-session-journal.json", "library/trash.json", "library/library-recovery.json", "app-settings.json", "Cookies", "Cookies-journal",
    "Preferences", "Local State", "Local Storage", "Session Storage", "IndexedDB", "Network", "library/cover-candidates", "library/covers"]) {
    assert.equal(fs.existsSync(f.file(name)), false, name);
  }
  assert.equal(fs.existsSync(data.backup), false);
  assert.ok(fs.statSync(f.directory).isDirectory());
  for (const [file, bytes] of before) assert.deepEqual(fs.readFileSync(file), bytes, file);
  write(f.file("library/games.json"), "newly-created-data");
  write(f.file("Cache/new.bin"), "new cache");
  assert.equal(f.restart().runPending(), null);
  assert.equal(fs.readFileSync(f.file("library/games.json"), "utf8"), "newly-created-data");
  assert.equal(fs.readFileSync(f.file("Cache/new.bin"), "utf8"), "new cache");
});

test("模式和中文确认必须严格匹配，恶意路径不能作为mode/确认或根目录", context => {
  const f = fixture(context);
  for (const mode of [undefined, null, {}, ["cache"], "CACHE", " cache", "../reset", "__proto__", "constructor", "toString"]) {
    assert.throws(() => f.manager.schedule(mode, "清理缓存"), /模式/);
  }
  for (const confirmation of [null, {}, "清理缓存 ", "清空应用数据", "cache"]) assert.throws(() => f.manager.schedule("cache", confirmation), /确认文字/);
  for (const directory of [undefined, "relative", path.parse(f.directory).root, `${f.directory}\0evil`]) assert.throws(() => createAppCleanup({ directory }));
  assert.equal(fs.existsSync(f.file(PENDING)), false);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test("篡改pending路径/目标字段或非法mode一律安全消费且不删除资料", context => {
  for (const change of [ticket => { ticket.mode = "../reset"; }, ticket => { ticket.directory = path.join(ticket.directory, ".."); },
    ticket => { ticket.targets = ["../works"]; }, ticket => { ticket.confirmation = "错误确认"; }, ticket => { ticket.rootIdentity.ino = "0"; }]) {
    const f = fixture(context);
    write(f.file("Cache/keep.bin"), "keep");
    f.manager.schedule("cache", "清理缓存");
    const ticket = json(f.file(PENDING));
    change(ticket);
    writeJson(f.file(PENDING), ticket);
    const result = f.restart().runPending();
    assert.equal(result.success, false);
    assert.equal(result.deletedFiles, 0);
    assert.equal(fs.readFileSync(f.file("Cache/keep.bin"), "utf8"), "keep");
    assert.equal(fs.existsSync(f.file(PENDING)), false);
    assert.equal(f.restart().runPending(), null);
  }
});

test("损坏pending JSON只消费固定请求，绝不盲删", context => {
  const f = fixture(context);
  write(f.file("Cache/keep.bin"), "keep");
  write(f.file(PENDING), '{"mode":"reset",');
  const result = f.restart().runPending();
  assert.equal(result.success, false);
  assert.equal(result.deletedFiles, 0);
  assert.equal(fs.readFileSync(f.file("Cache/keep.bin"), "utf8"), "keep");
  assert.equal(fs.existsSync(f.file(PENDING)), false);
});

test("当前关键索引损坏/错误类型全部fail closed；不将null当作空索引", context => {
  for (const [name, value] of [["games.json", "null"], ["games.json", "{}"], ["reading-items.json", "[null]"],
    ["local-music.json", "{}"], ["local-music.json", '[{"id":"x","filePath":32}]'], ["trash.json", "null"],
    ["trash.json", '[{"collection":"unknown","item":{}}]'], ["library-recovery.json", "{}"], ["games.json", "[broken"]]) {
    const f = fixture(context);
    write(f.file("Cache/keep.bin"), "keep");
    write(f.file("library", name), value);
    assert.throws(() => f.manager.schedule("cache", "清理缓存"));
    assert.equal(fs.existsSync(f.file(PENDING)), false);
    assert.ok(fs.existsSync(f.file("Cache/keep.bin")));
  }
});

test("stage检查游戏executable/install/working、阅读、音乐、回收站、历史快照、恢复日志原始路径碰撞", context => {
  for (const source of ["executablePath", "installPath", "workingDirectory", "reading", "music", "trash", "history", "recovery"]) {
    const f = fixture(context);
    const body = f.file("Cache/real-work/body.dat");
    write(body, "真实作品，不是缓存");
    if (["executablePath", "installPath", "workingDirectory"].includes(source)) writeJson(f.file("library/games.json"), [game({ [source]: body })]);
    else if (source === "reading") writeJson(f.file("library/reading-items.json"), [{ id: "r", title: "书", kind: "novel", filePath: body }]);
    else if (source === "music") writeJson(f.file("library/local-music.json"), [{ id: "m", filePath: body }]);
    else if (source === "trash") writeJson(f.file("library/trash.json"), [{ collection: "readingItems", item: { id: "r", title: "书", kind: "novel", filePath: body } }]);
    else if (source === "history") history(f, [game({ workingDirectory: body })]);
    else writeJson(f.file("library/library-recovery.json"), { games: [game({ installPath: body })], readingItems: [] });
    assert.throws(() => f.manager.schedule("cache", "清理缓存"), /作品路径相交/, source);
    assert.equal(fs.existsSync(f.file(PENDING)), false);
    assert.equal(fs.readFileSync(body, "utf8"), "真实作品，不是缓存");
  }
});

test("作品目录包含待删子树同样拒绝；reset封面目录内作品不能递归删除", context => {
  for (const mode of ["cache", "reset"]) {
    const f = fixture(context);
    const source = mode === "cache" ? f.directory : f.file("library/covers");
    const body = path.join(source, "body.dat");
    write(body, "body");
    writeJson(f.file("library/games.json"), [game({ installPath: source })]);
    assert.throws(() => f.manager.schedule(mode, mode === "cache" ? "清理缓存" : "清空应用数据"), /作品路径相交/);
    assert.ok(fs.existsSync(body));
  }
});

test("run重读索引：stage后新增作品碰撞或索引损坏，整体零删除且请求已消费", context => {
  for (const corrupt of [false, true]) {
    const f = fixture(context);
    write(f.file("Cache/body.dat"), "body");
    f.manager.schedule("cache", "清理缓存");
    write(f.file("library/games.json"), corrupt ? "null" : JSON.stringify([game({ executablePath: f.file("Cache/body.dat") })]));
    const result = f.restart().runPending();
    assert.equal(result.success, false);
    assert.equal(result.deletedFiles, 0);
    assert.ok(fs.existsSync(f.file("Cache/body.dat")));
    assert.equal(fs.existsSync(f.file(PENDING)), false);
    assert.equal(f.restart().runPending(), null);
  }
});

test("cache不含cover-candidates，即使已选候选封面也完整保留", context => {
  const f = fixture(context);
  const selected = f.file("library/cover-candidates/selected.png");
  write(selected, "selected cover");
  writeJson(f.file("library/games.json"), [game({ coverPath: selected })]);
  f.manager.schedule("cache", "清理缓存");
  assert.equal(f.restart().runPending().success, true);
  assert.equal(fs.readFileSync(selected, "utf8"), "selected cover");
});

test("有效历史快照按原始路径保护；未知/损坏/伪装快照和历史迁移副本全部保留", context => {
  const f = fixture(context);
  const valid = history(f, []);
  const invalid = f.file("library-backups", `snapshot-${randomUUID()}.json`);
  const foreign = f.file("library-backups", `snapshot-${randomUUID()}.json`);
  write(invalid, "{broken");
  writeJson(foreign, { format: "foreign", payload: [] });
  write(f.file("library-backups", "snapshot-11111111-1111-1111-1111-111111111111.json"), "not our v4 uuid");
  write(f.file("library-backups", ".snapshot-stale.tmp"), "interrupted history copy");
  write(f.file("library-backups", "manual", "body.txt"), "unknown nested data");
  write(f.file("migration-old", "Cache", "copy.bin"), "old migration copy");
  f.manager.schedule("reset", "清空应用数据");
  const result = f.restart().runPending();
  assert.equal(result.success, true);
  assert.equal(fs.existsSync(valid), false);
  for (const file of [invalid, foreign, f.file("library-backups/snapshot-11111111-1111-1111-1111-111111111111.json"),
    f.file("library-backups/.snapshot-stale.tmp"), f.file("library-backups/manual/body.txt"), f.file("migration-old/Cache/copy.bin")]) assert.ok(fs.existsSync(file));
  assert.equal(result.warnings.length, 2);
});

test("无pending的历史linked root/祖先不影响普通启动，仅做只读lstat探测", context => {
  const f = fixture(context);
  const external = path.join(f.base, "external");
  write(path.join(external, "data", "Cache", "body.txt"), "external body");
  const ancestor = path.join(f.base, "linked-ancestor");
  if (!junction(context, f, external, ancestor)) return;
  for (const directory of [ancestor, path.join(ancestor, "data")]) {
    const isolated = isolatedFactory({ ...f, options: { directory } });
    const manager = isolated.create();
    assert.equal(manager.runPending(), null);
    assert.deepEqual(isolated.calls.map(call => call.name), ["lstatSync"]);
    assert.equal(isolated.calls[0].args[0], path.join(directory, PENDING));
    assert.throws(() => manager.getInfo(), /符号链接|联接|重定向/);
    assert.throws(() => manager.schedule("cache", "清理缓存"), /符号链接|联接|重定向/);
  }
  assert.equal(fs.readFileSync(path.join(external, "data/Cache/body.txt"), "utf8"), "external body");
  assert.equal(fs.existsSync(path.join(external, PENDING)), false);
  assert.equal(fs.existsSync(path.join(external, "data", PENDING)), false);
});

test("有pending时root及任意祖先junction仍拒绝，绝不跟随外链读取或删除", context => {
  const f = fixture(context);
  const external = path.join(f.base, "external");
  write(path.join(external, "data", "Cache", "body.txt"), "external body");
  write(path.join(external, PENDING), "pending must not be read");
  write(path.join(external, "data", PENDING), "pending must not be read");
  const ancestor = path.join(f.base, "linked-ancestor");
  if (!junction(context, f, external, ancestor)) return;
  for (const directory of [ancestor, path.join(ancestor, "data")]) {
    const isolated = isolatedFactory({ ...f, options: { directory } });
    const manager = isolated.create();
    assert.throws(() => manager.runPending(), /符号链接|联接|重定向/);
    assert.equal(isolated.calls.some(call => ["openSync", "readFileSync", "writeFileSync", "unlinkSync", "renameSync"].includes(call.name)), false);
    assert.throws(() => manager.schedule("cache", "清理缓存"), /符号链接|联接|重定向/);
  }
  assert.equal(fs.readFileSync(path.join(external, "data/Cache/body.txt"), "utf8"), "external body");
  assert.equal(fs.readFileSync(path.join(external, PENDING), "utf8"), "pending must not be read");
  assert.equal(fs.readFileSync(path.join(external, "data", PENDING), "utf8"), "pending must not be read");
});

test("stage完整预检：待删树深处junction使整个操作零删除", context => {
  const f = fixture(context);
  const external = path.join(f.base, "external");
  write(path.join(external, "body.txt"), "external");
  write(f.file("Cache/first.txt"), "cache");
  fs.mkdirSync(f.file("GPUCache/nested"), { recursive: true });
  if (!junction(context, f, external, f.file("GPUCache/nested/link"))) return;
  assert.throws(() => f.manager.schedule("cache", "清理缓存"), /符号链接|联接/);
  assert.equal(fs.existsSync(f.file(PENDING)), false);
  assert.ok(fs.existsSync(f.file("Cache/first.txt")));
  assert.equal(fs.readFileSync(path.join(external, "body.txt"), "utf8"), "external");
});

test("run重检新增junction：消费请求后失败但其他缓存及外部作品均不删", context => {
  const f = fixture(context);
  write(f.file("Cache/first.txt"), "cache");
  f.manager.schedule("cache", "清理缓存");
  const external = path.join(f.base, "external");
  write(path.join(external, "body.txt"), "external");
  fs.mkdirSync(f.file("GPUCache"));
  if (!junction(context, f, external, f.file("GPUCache/linked"))) return;
  const result = f.restart().runPending();
  assert.equal(result.success, false);
  assert.equal(result.deletedFiles, 0);
  assert.equal(fs.existsSync(f.file(PENDING)), false);
  assert.ok(fs.existsSync(f.file("Cache/first.txt")));
  assert.equal(fs.readFileSync(path.join(external, "body.txt"), "utf8"), "external");
  assert.equal(f.restart().runPending(), null);
});

test("真实作品的外部别名指回缓存也会拒绝（不能只做字符串比较）", context => {
  const f = fixture(context);
  write(f.file("Cache/real/body.txt"), "body");
  const alias = path.join(f.base, "work-alias");
  if (!junction(context, f, f.file("Cache/real"), alias)) return;
  writeJson(f.file("library/reading-items.json"), [{ id: "book", title: "书", kind: "novel", filePath: path.join(alias, "body.txt") }]);
  assert.throws(() => f.manager.schedule("cache", "清理缓存"), /作品路径相交/);
  assert.ok(fs.existsSync(f.file("Cache/real/body.txt")));
});

test("pending/result控制文件不能是链接或目录；无法安全消费时throw阻止启动", context => {
  const f = fixture(context);
  write(f.file("Cache/keep.txt"), "keep");
  fs.mkdirSync(f.file(PENDING));
  assert.throws(() => f.restart().runPending(), /类型异常/);
  assert.ok(fs.existsSync(f.file("Cache/keep.txt")));
  remove(f.base, f.file(PENDING));
  f.manager.schedule("cache", "清理缓存");
  const external = path.join(f.base, "external-control");
  fs.mkdirSync(external);
  if (!junction(context, f, external, f.file(RESULT))) return;
  assert.throws(() => f.restart().runPending(), /符号链接|联接/);
  assert.ok(fs.existsSync(f.file(PENDING)));
  assert.ok(fs.existsSync(f.file("Cache/keep.txt")));
  assert.deepEqual(fs.readdirSync(external), []);
});

test("硬链接缓存或关键资料拒绝；不会改变外部链接本体", context => {
  const f = fixture(context);
  const outside = path.join(f.base, "outside.bin");
  write(outside, "body");
  fs.mkdirSync(f.file("Cache"));
  try { fs.linkSync(outside, f.file("Cache/linked.bin")); }
  catch (error) { if (["EPERM", "ENOTSUP"].includes(error.code)) return context.skip("不支持硬链接"); throw error; }
  assert.throws(() => f.manager.schedule("cache", "清理缓存"), /硬链接/);
  assert.equal(fs.readFileSync(outside, "utf8"), "body");
});

test("首次删除前完整预检，不删除扫描早期通过的缓存后才发现后续危险节点", context => {
  const f = fixture(context);
  write(f.file("Cache/first.txt"), "first");
  f.manager.schedule("cache", "清理缓存");
  write(f.file("GPUCache"), "wrong type instead of directory");
  const isolated = isolatedFactory(f);
  const result = isolated.create().runPending();
  assert.equal(result.success, false);
  assert.equal(result.deletedFiles, 0);
  const dataUnlinks = isolated.calls.filter(call => call.name === "unlinkSync" && call.args[0] !== f.file(PENDING));
  assert.deepEqual(dataUnlinks, []);
  assert.equal(fs.readFileSync(f.file("Cache/first.txt"), "utf8"), "first");
});

test("删除前再次验证每个节点，扫描后替换的文件不会被删", context => {
  const f = fixture(context);
  write(f.file("Cache/a.txt"), "first");
  write(f.file("Cache/b.txt"), "original");
  f.manager.schedule("cache", "清理缓存");
  const isolated = isolatedFactory(f, { unlinkSync(file) {
    if (file === f.file("Cache/a.txt")) write(f.file("Cache/b.txt"), "new user data, do not delete");
    fs.unlinkSync(guardedChild(f.base, file));
  } });
  const result = isolated.create().runPending();
  assert.equal(result.success, false);
  assert.equal(result.deletedFiles, 1);
  assert.match(result.warnings.join(""), /部分清理失败|修改/);
  assert.equal(fs.readFileSync(f.file("Cache/b.txt"), "utf8"), "new user data, do not delete");
  assert.equal(f.restart().runPending(), null);
});

test("部分删除失败准确报告文件/字节；请求不重放，后来新建数据不受影响", context => {
  const f = fixture(context);
  write(f.file("Cache/a.bin"), "123");
  write(f.file("Cache/b.bin"), "4567");
  f.manager.schedule("cache", "清理缓存");
  const isolated = isolatedFactory(f, { unlinkSync(file) {
    if (file === f.file("Cache/b.bin")) throw Object.assign(new Error("injected access denied"), { code: "EACCES" });
    fs.unlinkSync(guardedChild(f.base, file));
  } });
  const result = isolated.create().runPending();
  assert.equal(result.success, false);
  assert.equal(result.deletedFiles, 1);
  assert.equal(result.deletedBytes, 3);
  assert.match(result.warnings.join(""), /部分清理失败.*不会重复执行/);
  assert.equal(fs.existsSync(f.file(PENDING)), false);
  assert.deepEqual(f.restart().getInfo().lastResult, result);
  write(f.file("Cache/a.bin"), "new cache");
  write(f.file("library/games.json"), "new data");
  assert.equal(f.restart().runPending(), null);
  assert.equal(fs.readFileSync(f.file("Cache/a.bin"), "utf8"), "new cache");
  assert.equal(fs.readFileSync(f.file("library/games.json"), "utf8"), "new data");
});

test("无法持久化started时不消费pending、不删资料，必须throw阻止启动", context => {
  const f = fixture(context);
  write(f.file("Cache/keep.bin"), "keep");
  f.manager.schedule("reset", "清空应用数据");
  const isolated = isolatedFactory(f, { renameSync(from, to) {
    if (to === f.file(RESULT)) throw new Error("cannot commit started result");
    fs.renameSync(from, to);
  } });
  assert.throws(() => isolated.create().runPending(), /cannot commit started/);
  assert.ok(fs.existsSync(f.file(PENDING)));
  assert.ok(fs.existsSync(f.file("Cache/keep.bin")));
});

test("无法消费pending时不删并throw；下次只消费started请求，绝不重试reset", context => {
  const f = fixture(context);
  write(f.file("Cache/keep.bin"), "keep");
  f.manager.schedule("reset", "清空应用数据");
  const isolated = isolatedFactory(f, { unlinkSync(file) {
    if (file === f.file(PENDING)) throw new Error("cannot consume pending");
    fs.unlinkSync(guardedChild(f.base, file));
  } });
  assert.throws(() => isolated.create().runPending(), /cannot consume pending/);
  assert.ok(fs.existsSync(f.file(PENDING)));
  assert.equal(json(f.file(RESULT)).state, "started");
  assert.ok(fs.existsSync(f.file("Cache/keep.bin")));
  write(f.file("library/games.json"), "new data after interrupted startup");
  const recovered = f.restart().runPending();
  assert.equal(recovered.success, false);
  assert.match(recovered.warnings.join(""), /中断|部分清理/);
  assert.equal(fs.existsSync(f.file(PENDING)), false);
  assert.equal(fs.readFileSync(f.file("library/games.json"), "utf8"), "new data after interrupted startup");
  assert.ok(fs.existsSync(f.file("Cache/keep.bin")));
});

test("最终结果写失败仍保留started失败记录，旧reset不重复执行", context => {
  const f = fixture(context);
  write(f.file("Cache/old.bin"), "old");
  f.manager.schedule("reset", "清空应用数据");
  let commits = 0;
  const isolated = isolatedFactory(f, { renameSync(from, to) {
    if (to === f.file(RESULT) && ++commits === 2) throw new Error("final result write failed");
    fs.renameSync(from, to);
  } });
  const result = isolated.create().runPending();
  assert.equal(result.success, false);
  assert.equal(result.deletedFiles, 1);
  assert.match(result.warnings.join(""), /最终结果无法持久化/);
  assert.equal(fs.existsSync(f.file(PENDING)), false);
  const info = f.restart().getInfo();
  assert.equal(info.lastResult.success, false);
  assert.match(info.lastResult.warnings.join(""), /可能已部分清理/);
  write(f.file("library/games.json"), "new metadata");
  assert.equal(f.restart().runPending(), null);
  assert.equal(fs.readFileSync(f.file("library/games.json"), "utf8"), "new metadata");
});

test("无请求启动不创建目录/控制文件；缺失root不会偷偷重建", context => {
  const f = fixture(context);
  const isolated = isolatedFactory(f);
  assert.equal(isolated.create().runPending(), null);
  assert.deepEqual(fs.readdirSync(f.directory), []);
  remove(f.base, f.directory);
  const missing = isolated.create();
  assert.equal(missing.getInfo().pendingMode, null);
  assert.equal(missing.runPending(), null);
  assert.throws(() => missing.schedule("cache", "清理缓存"), /不存在/);
  assert.equal(fs.existsSync(f.directory), false);
});
