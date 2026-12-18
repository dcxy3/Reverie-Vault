const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { Module, createRequire } = require("node:module");
const { randomUUID } = require("node:crypto");
const { createBackupHistory } = require("../electron/backup-history.cjs");
const { parseLibraryBackup } = require("../electron/library-backup.cjs");
const { gameFixture } = require("./use-library-harness.cjs");

const PREFIX = "reverie-backup-history-test-";
const readingFixture = (overrides = {}) => ({ id: "book-1", title: "书架标题", kind: "novel",
  filePath: "Z:\\离线书库\\小说.txt", format: "txt", importedAt: "2026-01-01T00:00:00Z", ...overrides });

function fixture(context, options = {}) {
  const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  context.after(() => {
    // Resolve and verify BOTH parent and prefix immediately before recursive deletion.
    const absolute = path.resolve(userDataDirectory);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.ok(path.basename(absolute).startsWith(PREFIX));
    assert.notEqual(absolute, path.resolve(os.tmpdir()));
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const directory = path.join(userDataDirectory, "backup-history");
  const state = { collections: { games: [gameFixture()], readingItems: [readingFixture()] },
    settings: { autoBackupEnabled: true, backupRetention: 10 } };
  const configuration = { directory, userDataDirectory, readCollections: () => state.collections,
    getSettings: () => state.settings, ...options };
  return { directory, userDataDirectory, state, configuration,
    history: createBackupHistory(configuration), snapshotPath: id => path.join(directory, `snapshot-${id}.json`) };
}

function isolatedFactory(overrides = {}) {
  const calls = [];
  const fakeFs = Object.fromEntries(Object.entries(fs).map(([name, value]) => [name,
    typeof value === "function" ? (...args) => {
      calls.push({ name, args });
      return Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name](...args) : value(...args);
    } : value]));
  const filename = path.resolve(__dirname, "../electron/backup-history.cjs");
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const wrapper = vm.runInThisContext(Module.wrap(fs.readFileSync(filename, "utf8")), { filename });
  wrapper(module.exports, name => name === "node:fs" ? fakeFs : localRequire(name), module, filename, path.dirname(filename));
  return { create: module.exports.createBackupHistory, calls };
}

function storedEnvelope(f, id) { return JSON.parse(fs.readFileSync(f.snapshotPath(id), "utf8")); }
function seed(f, template, createdAt, change = value => value) {
  const id = randomUUID();
  const envelope = structuredClone(template);
  envelope.manifest.id = id;
  envelope.manifest.createdAt = createdAt;
  envelope.payload.exportedAt = createdAt;
  fs.writeFileSync(f.snapshotPath(id), JSON.stringify(change(envelope)));
  return id;
}

function folderContents(directory) {
  return fs.existsSync(directory) ? fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name), "utf8")]) : [];
}

test("创建、列表、预览和读取往返；手动不受自动开关限制并允许重复内容", context => {
  const f = fixture(context);
  assert.equal(fs.existsSync(f.directory), false, "factory must not create directories");
  assert.deepEqual(f.history.list(), []);
  assert.equal(fs.existsSync(f.directory), false, "listing an empty history must not create it");
  f.state.settings.autoBackupEnabled = false;
  const first = f.history.create("手动备份");
  const second = f.history.create("手动备份");
  assert.match(first.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(first.id, second.id);
  assert.deepEqual(Object.keys(first).sort(), ["id", "createdAt", "reason", "gameCount", "readingCount", "bytes"].sort());
  assert.equal(first.gameCount, 1);
  assert.equal(first.readingCount, 1);
  assert.equal(first.bytes, fs.statSync(f.snapshotPath(first.id)).size);
  assert.deepEqual(f.history.list().map(item => item.id), [second.id, first.id]);
  assert.deepEqual(f.history.preview(first.id), { ...first, games: [{ id: "game-1", title: "原始标题" }],
    readingItems: [{ id: "book-1", title: "书架标题", kind: "novel" }] });
  const payload = f.history.read(first.id);
  assert.equal(payload.version, 2);
  assert.equal(payload.contentPolicy, "metadata-and-local-paths-only");
  assert.equal(payload.exportedAt, first.createdAt);
  assert.deepEqual(payload.games, f.state.collections.games);
  assert.deepEqual(payload.readingItems, f.state.collections.readingItems);
  assert.equal(payload.games[0].currentSessionId, "session-1", "restorer is responsible for clearing active sessions");
  assert.deepEqual(parseLibraryBackup(payload, []), { games: payload.games, readingItems: payload.readingItems, version: 2 });
  payload.games[0].title = "不影响磁盘";
  assert.equal(f.history.read(first.id).games[0].title, "原始标题");
  const envelope = storedEnvelope(f, first.id);
  assert.deepEqual(envelope.manifest, { id: first.id, createdAt: first.createdAt, reason: "手动备份" });
});

test("禁用自动备份时完全无文件I/O，也不读取资料库", context => {
  const f = fixture(context);
  for (const settings of [{ autoBackupEnabled: false }, {}, null]) {
    const isolated = isolatedFactory();
    const history = isolated.create({ ...f.configuration, getSettings: () => settings,
      readCollections: () => { throw new Error("must not read collections"); } });
    assert.equal(history.create("save", { automatic: true }), null);
    assert.deepEqual(isolated.calls, []);
  }
  assert.equal(fs.existsSync(f.directory), false);
  const automatic = f.history.create("save", { automatic: true });
  assert.equal(automatic.reason, "save");
});

test("只写元数据和本地路径，不读取源文件或保存大型媒体、正文与任意扩展字段", context => {
  const f = fixture(context);
  const media = "data:image/png;base64," + "a".repeat(1024 * 1024);
  const original = { games: [gameFixture({ coverPath: media, backgroundPath: media,
    media: Buffer.alloc(1024 * 1024, 1), content: "正文".repeat(100000),
    sessions: [{ sessionId: "s", startedAt: "2026-01-01", endedAt: "2026-01-02", durationSeconds: 2, thumbnail: media }] })],
    readingItems: [readingFixture({ coverUrl: media, content: "正文".repeat(100000), pages: [media], bytes: Buffer.alloc(10000) })] };
  f.state.collections = original;
  const isolated = isolatedFactory();
  const history = isolated.create(f.configuration);
  const result = history.create("manual");
  const payload = history.read(result.id);
  assert.ok(result.bytes < 6000, `snapshot is unexpectedly large: ${result.bytes}`);
  assert.equal(payload.games[0].coverPath, "");
  assert.equal(payload.games[0].backgroundPath, "");
  assert.equal(payload.games[0].media, undefined);
  assert.equal(payload.games[0].content, undefined);
  assert.equal(payload.games[0].sessions[0].thumbnail, undefined);
  assert.equal(payload.readingItems[0].coverUrl, "");
  assert.equal(payload.readingItems[0].content, undefined);
  assert.equal(payload.readingItems[0].pages, undefined);
  assert.equal(payload.readingItems[0].bytes, undefined);
  assert.equal(payload.readingItems[0].filePath, original.readingItems[0].filePath);
  assert.equal(original.games[0].coverPath, media, "do not mutate source collections");
  assert.equal(original.games[0].sessions[0].thumbnail, media);
  assert.ok(isolated.calls.every(call => call.args.every(arg => typeof arg !== "string" || !arg.startsWith("Z:\\离线书库"))));
});

test("非法原始数据、精简后失效数据和原因在任何写入或创建目录之前拒绝", context => {
  const f = fixture(context);
  const mediaId = "data:image/png;base64," + "x".repeat(2048);
  const invalidCollections = [null, {}, { games: [], readingItems: null },
    { games: [gameFixture({ rating: NaN })], readingItems: [] },
    { games: [gameFixture({ tags: "invalid" })], readingItems: [] },
    { games: [gameFixture(), gameFixture()], readingItems: [] },
    { games: [gameFixture({ id: mediaId })], readingItems: [] },
    { games: [], readingItems: [readingFixture({ filePath: mediaId })] },
    { games: [], readingItems: [readingFixture({ lastReadPage: -1, content: "丢弃字段也不能洗白" })] },
    { games: [], readingItems: [readingFixture({ format: 4 })] }];
  const isolated = isolatedFactory();
  const history = isolated.create(f.configuration);
  for (const collections of invalidCollections) {
    f.state.collections = collections;
    assert.throws(() => history.create("save"), /备份|游戏|书架/);
  }
  f.state.collections = { games: [], readingItems: [] };
  for (const reason of [undefined, null, "", "   ", "x".repeat(129), 123, {}]) {
    assert.throws(() => history.create(reason), /备份原因/);
  }
  assert.deepEqual(isolated.calls, [], "invalid source must trigger zero filesystem calls");
  assert.equal(fs.existsSync(f.directory), false);
  const empty = history.create("empty");
  assert.equal(empty.gameCount, 0);
  assert.equal(empty.readingCount, 0);
});

test("严格UUID阻断路径穿越和任意路径；无效ID在目录I/O之前拒绝", context => {
  const f = fixture(context);
  const isolated = isolatedFactory();
  const history = isolated.create(f.configuration);
  const id = randomUUID();
  for (const invalid of [undefined, null, {}, [], "", "../library.json", "..\\library.json", "/tmp/secret",
    "C:\\Windows\\win.ini", `${id}.json`, `snapshot-${id}.json`, id + "/..", id + "\0", id.toUpperCase(),
    "00000000-0000-0000-0000-000000000000", "11111111-1111-4111-7111-111111111111"]) {
    assert.throws(() => history.read(invalid), /快照 ID 无效/);
    assert.throws(() => history.preview(invalid), /快照 ID 无效/);
  }
  assert.deepEqual(isolated.calls, []);
  assert.throws(() => history.read(id), /快照不存在/);
  assert.equal(fs.existsSync(f.directory), false);
});

test("目录只接受userData严格子目录，拒绝父目录、相邻目录和相对路径", context => {
  const f = fixture(context);
  const isolated = isolatedFactory();
  for (const directory of [f.userDataDirectory, path.dirname(f.userDataDirectory), f.userDataDirectory + "-other",
    path.resolve(f.userDataDirectory, "..", "outside"), "backup-history"]) {
    assert.throws(() => isolated.create({ ...f.configuration, directory }), /目录/);
  }
  assert.throws(() => isolated.create({ ...f.configuration, userDataDirectory: undefined }), /绝对路径/);
  assert.throws(() => isolated.create({ ...f.configuration, userDataDirectory: "relative" }), /绝对路径/);
  assert.throws(() => isolated.create({ ...f.configuration, readCollections: null }), /读取函数/);
  assert.deepEqual(isolated.calls, []);
  const nested = createBackupHistory({ ...f.configuration, directory: path.join(f.directory, "nested") });
  assert.equal(nested.create("nested").gameCount, 1);
});

test("损坏、清单不符、原始字段错误与无关文件不破坏列表且原样保留", context => {
  const f = fixture(context);
  f.state.settings.backupRetention = 3;
  const valid = f.history.create("valid");
  const template = storedEnvelope(f, valid.id);
  const corruptIds = [randomUUID()];
  fs.writeFileSync(f.snapshotPath(corruptIds[0]), "{bad json");
  for (const change of [value => ({ ...value, version: 99 }),
    value => { value.manifest.id = randomUUID(); return value; },
    value => { value.manifest.createdAt = "invalid"; return value; },
    value => { value.payload.games[0].tags = null; return value; },
    value => { delete value.payload.readingItems; return value; },
    value => { value.payload.readingItems[0].lastReadPage = -1; return value; }]) {
    corruptIds.push(seed(f, template, "2026-01-01T00:00:00.000Z", change));
  }
  fs.writeFileSync(path.join(f.directory, "library.json"), "foreign");
  fs.writeFileSync(path.join(f.directory, ".snapshot-unrelated.tmp"), "do not delete");
  fs.writeFileSync(path.join(f.directory, "snapshot-not-a-uuid.json"), "do not parse");
  const before = folderContents(f.directory);
  assert.deepEqual(f.history.list().map(value => value.id), [valid.id]);
  for (const id of corruptIds) {
    assert.throws(() => f.history.read(id), /快照已损坏/);
    assert.throws(() => f.history.preview(id), /快照已损坏/);
  }
  assert.deepEqual(folderContents(f.directory), before);
  for (let i = 0; i < 4; i++) f.history.create("save");
  assert.equal(f.history.list().length, 3);
  for (const id of corruptIds) assert.ok(fs.existsSync(f.snapshotPath(id)), "retention must preserve corrupt files");
  assert.equal(fs.readFileSync(path.join(f.directory, "library.json"), "utf8"), "foreign");
  assert.equal(fs.readFileSync(path.join(f.directory, ".snapshot-unrelated.tmp"), "utf8"), "do not delete");
});

test("成功后按createdAt保留最近N个，而非目录顺序或mtime；范围3..50且默认10", context => {
  for (const [backupRetention, expected] of [[undefined, 10], [2, 3], [99, 50], [3.5, 10], ["3", 10], [3, 3]]) {
    const f = fixture(context);
    f.state.settings.backupRetention = backupRetention;
    const first = f.history.create("template");
    const template = storedEnvelope(f, first.id);
    // Seed more than the upper bound without repeatedly exercising fsync.
    const seeded = [];
    for (let i = 0; i < 53; i++) {
      const createdAt = new Date(Date.UTC(2025, 0, 1, 0, 0, i)).toISOString();
      const id = seed(f, template, createdAt);
      fs.utimesSync(f.snapshotPath(id), new Date(2030, 0, 1), new Date(2030, 0, 1));
      seeded.push(id);
    }
    const latest = f.history.create("latest");
    const remaining = f.history.list();
    assert.equal(remaining.length, expected, String(backupRetention));
    assert.deepEqual(remaining.slice(0, 2).map(item => item.id), [latest.id, first.id]);
    assert.deepEqual(remaining.slice(2).map(item => item.id), seeded.slice(-(expected - 2)).reverse());
  }
});

test("写入、fsync、读回校验及rename失败均保留所有旧快照，且尽力清理自建tmp", async context => {
  for (const operation of ["openSync", "writeFileSync", "fsyncSync", "readback", "corrupt-readback", "renameSync"]) {
    await context.test(operation, subcontext => {
      const f = fixture(subcontext);
      f.state.settings.backupRetention = 3;
      for (let i = 0; i < 3; i++) f.history.create("existing");
      const before = folderContents(f.directory);
      const failure = () => { throw Object.assign(new Error("模拟磁盘失败"), { code: "EIO" }); };
      const overrides = {};
      if (operation === "readback") overrides.readFileSync = failure;
      else if (operation === "corrupt-readback") overrides.writeFileSync = (fd, _data, encoding) => fs.writeFileSync(fd, "{}", encoding);
      else if (operation === "writeFileSync") overrides.writeFileSync = (fd, _data, encoding) => { fs.writeFileSync(fd, "partial", encoding); failure(); };
      else overrides[operation] = failure;
      const isolated = isolatedFactory(overrides);
      const history = isolated.create(f.configuration);
      assert.throws(() => history.create("must-fail"), /创建备份快照失败/);
      assert.deepEqual(folderContents(f.directory), before);
      assert.equal(f.history.list().length, 3);
      assert.equal(isolated.calls.some(call => call.name === "unlinkSync" && !String(call.args[0]).endsWith(".tmp")), false,
        "never prune old snapshots after a failed create");
    });
  }
});

test("目录创建失败不影响已有文件；清理旧备份失败返回warning而非伪装创建失败", context => {
  const f = fixture(context);
  const failedMkdir = isolatedFactory({ mkdirSync: () => { throw new Error("模拟目录失败"); } });
  assert.throws(() => failedMkdir.create(f.configuration).create("manual"), /创建备份快照失败/);
  assert.equal(fs.existsSync(f.directory), false);
  f.state.settings.backupRetention = 3;
  for (let i = 0; i < 3; i++) f.history.create("existing");
  const original = folderContents(f.directory);
  const failedPrune = isolatedFactory({ unlinkSync: () => { throw new Error("模拟占用"); } });
  const created = failedPrune.create(f.configuration).create("new-but-cannot-prune");
  assert.match(created.warning, /备份已创建/);
  assert.ok(fs.existsSync(f.snapshotPath(created.id)));
  assert.equal(f.history.list().length, 4);
  for (const [name, data] of original) assert.equal(fs.readFileSync(path.join(f.directory, name), "utf8"), data);
});

test("备份目录junction/symlink不能逃逸userData，内部命名的目录与硬链接不读取、不删除", context => {
  const f = fixture(context);
  // A second independently verified temp root proves the link leaves userData.
  const outside = fixture(context).userDataDirectory;
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
  fs.symlinkSync(outside, f.directory, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => f.history.create("blocked"), /创建备份快照失败/);
  assert.throws(() => f.history.list(), /无法读取备份历史目录/);
  assert.deepEqual(fs.readdirSync(outside), ["keep.txt"]);
  // This is a specific, verified test-owned junction, not recursive removal.
  assert.equal(path.dirname(path.resolve(f.directory)), path.resolve(f.userDataDirectory));
  assert.ok(path.basename(f.userDataDirectory).startsWith(PREFIX));
  fs.unlinkSync(f.directory);
  const valid = f.history.create("valid");
  const directoryId = randomUUID();
  fs.mkdirSync(f.snapshotPath(directoryId));
  const hardlinkId = randomUUID();
  const externalSnapshot = path.join(outside, "external.json");
  fs.copyFileSync(f.snapshotPath(valid.id), externalSnapshot);
  const envelope = JSON.parse(fs.readFileSync(externalSnapshot, "utf8"));
  envelope.manifest.id = hardlinkId;
  fs.writeFileSync(externalSnapshot, JSON.stringify(envelope));
  fs.linkSync(externalSnapshot, f.snapshotPath(hardlinkId));
  assert.throws(() => f.history.read(directoryId), /快照已损坏/);
  assert.throws(() => f.history.read(hardlinkId), /快照已损坏/);
  assert.deepEqual(f.history.list().map(item => item.id), [valid.id]);
  assert.equal(fs.statSync(externalSnapshot).nlink, 2);
});
