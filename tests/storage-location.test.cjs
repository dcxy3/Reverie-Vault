const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { Module, createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");
const { randomUUID } = require("node:crypto");
const { createStorageLocation } = require("../electron/storage-location.cjs");
const { createBackupPayload } = require("../electron/library-backup.cjs");
const { gameFixture } = require("./use-library-harness.cjs");

const PREFIX = "reverie-storage-location-test-";
const TICKET = ".reverie-vault-migration-ticket.json";

function write(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); }
function json(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
function fixture(context, { insideConfig = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  context.after(() => {
    const absolute = path.resolve(base);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.ok(path.basename(absolute).startsWith(PREFIX));
    assert.notEqual(absolute, path.resolve(os.tmpdir()));
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const defaultDirectory = path.join(base, "default-data");
  const target = path.join(base, "new-data");
  const configPath = path.join(insideConfig ? defaultDirectory : path.join(base, "bootstrap"), "storage-location.json");
  fs.mkdirSync(defaultDirectory);
  const options = { configPath, defaultDirectory };
  return { base, defaultDirectory, target, configPath, options, manager: createStorageLocation(options),
    restart: () => createStorageLocation(options), file: (...parts) => path.join(defaultDirectory, ...parts),
    targetFile: (...parts) => path.join(target, ...parts) };
}

function isolatedFactory(overrides = {}) {
  const calls = [];
  const fakeFs = Object.fromEntries(Object.entries(fs).map(([name, value]) => [name,
    typeof value === "function" ? (...args) => { calls.push({ name, args });
      return Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name](...args) : value(...args); } : value]));
  const filename = path.resolve(__dirname, "../electron/storage-location.cjs");
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const wrapper = vm.runInThisContext(Module.wrap(fs.readFileSync(filename, "utf8")), { filename });
  wrapper(module.exports, name => name === "node:fs" ? fakeFs : localRequire(name), module, filename, path.dirname(filename));
  return { create: module.exports.createStorageLocation, calls };
}

function seedProfile(f) {
  const cover = f.file("library", "covers", "游戏 封面.png");
  write(cover, Buffer.from([137, 80, 78, 71, 0, 255]));
  write(f.file("library", "games.json"), JSON.stringify([{ id: "g", title: "游戏", coverPath: cover,
    backgroundPath: f.file("library", "backgrounds", "background.jpg"), installPath: "Z:\\游戏本体", executablePath: "Z:\\游戏本体\\game.exe" }]));
  write(f.file("library", "backgrounds", "background.jpg"), Buffer.from([255, 216, 255]));
  write(f.file("library", "reading-items.json"), JSON.stringify([{ id: "r", title: "书籍", kind: "novel",
    filePath: "Z:\\源书籍\\book.epub", coverPath: cover, coverUrl: pathToFileURL(cover).href }]));
  write(f.file("library-backups", "snapshot.json"), "metadata backup");
  write(f.file("library", "trash", "removed.json"), "trash");
  write(f.file("app-settings.json"), '{"theme":"dark"}');
  write(f.file("Default", "Cookies"), Buffer.alloc(300000, 0xab));
  write(f.file("Default", "Cache", "Cache_Data", "data_0"), "cache bytes");
  write(f.file("Session Storage", "000001.log"), "session bytes");
  write(f.file("Default", "LOCK"), "temporary lock");
  write(f.file("SingletonLock"), "temporary lock");
  write(f.file("SingletonCookie"), "temporary lock");
  write(f.file("SingletonSocket"), "temporary lock");
  write(f.file("user-files", "LOCK", "real-data.txt"), "directory called LOCK is data");
  fs.mkdirSync(f.file("empty-directory"));
}

test("启动无指针时选择默认位置且无写入；stage只预约，必须新实例resolve才迁移", context => {
  const f = fixture(context);
  seedProfile(f);
  const isolated = isolatedFactory();
  const manager = isolated.create(f.options);
  assert.deepEqual(manager.resolve(), { directory: f.defaultDirectory, defaultDirectory: f.defaultDirectory });
  assert.deepEqual(manager.getStatus(), { directory: f.defaultDirectory, defaultDirectory: f.defaultDirectory,
    pendingDirectory: null, restartRequired: false });
  assert.equal(fs.existsSync(f.configPath), false);
  assert.equal(isolated.calls.some(call => ["mkdirSync", "writeFileSync", "openSync", "renameSync"].includes(call.name)), false);
  const status = manager.stage(f.target);
  assert.deepEqual(status, { directory: f.defaultDirectory, defaultDirectory: f.defaultDirectory,
    pendingDirectory: f.target, restartRequired: true });
  assert.deepEqual(fs.readdirSync(f.target), [TICKET]);
  assert.equal(manager.resolve().directory, f.defaultDirectory, "never migrate the still-running Electron profile");
  assert.throws(() => manager.stage(path.join(f.base, "third")), /已有待迁移/);
  const migrated = f.restart().resolve();
  assert.deepEqual(migrated, { directory: f.target, defaultDirectory: f.defaultDirectory, migrated: true, previousDirectory: f.defaultDirectory });
  assert.equal(fs.existsSync(f.targetFile(TICKET)), false);
  assert.equal(json(f.configPath).currentDirectory, f.target);
  assert.equal(json(f.configPath).pending, undefined);
  assert.deepEqual(f.restart().resolve(), { directory: f.target, defaultDirectory: f.defaultDirectory });
  assert.equal(f.restart().getStatus().restartRequired, false);
});

test("完整复制userData含Chromium/session/cache/trash/backup和空目录；只跳过锁与固定指针", context => {
  const f = fixture(context, { insideConfig: true });
  seedProfile(f);
  const originalGames = fs.readFileSync(f.file("library", "games.json"));
  const originalReading = fs.readFileSync(f.file("library", "reading-items.json"));
  f.manager.stage(f.target);
  const result = f.restart().resolve();
  assert.equal(result.migrated, true);
  for (const relative of ["Default/Cookies", "Default/Cache/Cache_Data/data_0", "Session Storage/000001.log",
    "library-backups/snapshot.json", "library/trash/removed.json", "app-settings.json", "user-files/LOCK/real-data.txt"]) {
    assert.deepEqual(fs.readFileSync(f.targetFile(relative)), fs.readFileSync(f.file(relative)), relative);
  }
  assert.equal(fs.statSync(f.targetFile("empty-directory")).isDirectory(), true);
  for (const relative of ["SingletonLock", "SingletonCookie", "SingletonSocket", "Default/LOCK", "storage-location.json"]) {
    assert.equal(fs.existsSync(f.targetFile(relative)), false, relative);
    assert.equal(fs.existsSync(f.file(relative)), true, "source is never deleted");
  }
  assert.deepEqual(fs.readFileSync(f.file("library", "games.json")), originalGames);
  assert.deepEqual(fs.readFileSync(f.file("library", "reading-items.json")), originalReading);
  assert.equal(fs.existsSync(f.file("Default", "Cookies")), true);
});

test("仅重映射旧root/library内的封面绝对路径及file URL，不碰游戏/书籍源路径和相似前缀", context => {
  const f = fixture(context);
  const inside = f.file("library", "covers", "cover.png");
  const siblingPrefix = f.file("library-other", "cover.png");
  const outside = path.join(f.base, "external-cover.png");
  const games = [{ coverPath: inside, backgroundPath: inside, executablePath: inside, installPath: inside },
    { coverPath: siblingPrefix, backgroundPath: outside }, { coverPath: "https://example.test/cover", backgroundPath: "" }];
  const reading = [{ coverPath: inside, coverUrl: pathToFileURL(inside).href, filePath: inside },
    { coverPath: outside, coverUrl: inside, filePath: "Z:\\外部书籍.epub" },
    { coverPath: "relative.png", coverUrl: "https://example.test/cover" }, { coverUrl: "data:image/png;base64,abc" }];
  write(f.file("library", "games.json"), JSON.stringify(games));
  write(f.file("library", "reading-items.json"), JSON.stringify(reading));
  const isolated = isolatedFactory();
  isolated.create(f.options).stage(f.target);
  assert.equal(isolated.create(f.options).resolve().migrated, true);
  const newInside = f.targetFile("library", "covers", "cover.png");
  const nextGames = json(f.targetFile("library", "games.json"));
  assert.deepEqual(nextGames[0], { ...games[0], coverPath: newInside, backgroundPath: newInside });
  assert.deepEqual(nextGames.slice(1), games.slice(1));
  const nextReading = json(f.targetFile("library", "reading-items.json"));
  assert.deepEqual(nextReading[0], { ...reading[0], coverPath: newInside, coverUrl: pathToFileURL(newInside).href });
  assert.deepEqual(nextReading[1], { ...reading[1], coverUrl: newInside });
  assert.deepEqual(nextReading.slice(2), reading.slice(2));
  assert.deepEqual(json(f.file("library", "games.json")), games);
  assert.deepEqual(json(f.file("library", "reading-items.json")), reading);
  assert.equal(isolated.calls.some(call => call.name === "openSync" && typeof call.args[0] === "string"
    && (call.args[0].startsWith("Z:") || call.args[0] === outside || call.args[0] === inside)), false,
  "metadata references are not source files and must never be opened");
});

test("回收站和有效历史快照同步重映射封面，损坏历史原字节保留", context => {
  const f = fixture(context);
  const cover = f.file("library", "covers", "cached.png");
  const game = gameFixture({ coverPath: cover, backgroundPath: cover, executablePath: cover });
  const reading = { id: "r", title: "reading", kind: "novel", filePath: cover,
    coverPath: cover, coverUrl: pathToFileURL(cover).href };
  const trash = [{ id: "tg", collection: "games", removedAt: "2026-01-01", item: game },
    { id: "tr", collection: "readingItems", removedAt: "2026-01-01", item: reading }];
  write(f.file("library", "trash.json"), JSON.stringify(trash));
  const id = randomUUID();
  const payload = createBackupPayload([game], [reading]);
  const envelope = { format: "reverie-vault-backup-history", version: 1,
    manifest: { id, createdAt: payload.exportedAt, reason: "manual" }, payload };
  const snapshot = `snapshot-${id}.json`;
  write(f.file("library-backups", snapshot), JSON.stringify(envelope));
  const corruptName = `snapshot-${randomUUID()}.json`;
  write(f.file("library-backups", corruptName), "{corrupt backup");
  const invalidName = `snapshot-${randomUUID()}.json`;
  const invalid = structuredClone(envelope);
  invalid.manifest.id = invalidName.slice(9, -5);
  invalid.payload.games[0].tags = null;
  const invalidBytes = JSON.stringify(invalid);
  write(f.file("library-backups", invalidName), invalidBytes);
  f.manager.stage(f.target);
  assert.equal(f.restart().resolve().migrated, true);
  const nextCover = f.targetFile("library", "covers", "cached.png");
  const nextTrash = json(f.targetFile("library", "trash.json"));
  assert.equal(nextTrash[0].item.coverPath, nextCover);
  assert.equal(nextTrash[0].item.backgroundPath, nextCover);
  assert.equal(nextTrash[0].item.executablePath, cover);
  assert.equal(nextTrash[1].item.coverPath, nextCover);
  assert.equal(nextTrash[1].item.coverUrl, pathToFileURL(nextCover).href);
  assert.equal(nextTrash[1].item.filePath, cover);
  const nextBackup = json(f.targetFile("library-backups", snapshot));
  assert.deepEqual(nextBackup.manifest, envelope.manifest);
  assert.equal(nextBackup.payload.games[0].coverPath, nextCover);
  assert.equal(nextBackup.payload.games[0].backgroundPath, nextCover);
  assert.equal(nextBackup.payload.games[0].executablePath, cover);
  assert.equal(nextBackup.payload.readingItems[0].coverPath, nextCover);
  assert.equal(nextBackup.payload.readingItems[0].coverUrl, pathToFileURL(nextCover).href);
  assert.equal(nextBackup.payload.readingItems[0].filePath, cover);
  assert.equal(fs.readFileSync(f.targetFile("library-backups", corruptName), "utf8"), "{corrupt backup");
  assert.equal(fs.readFileSync(f.targetFile("library-backups", invalidName), "utf8"), invalidBytes);
  assert.deepEqual(json(f.file("library", "trash.json")), trash);
  assert.deepEqual(json(f.file("library-backups", snapshot)), envelope);
});

test("拒绝盘根、相对路径、自身/祖先/后代和配置目录；正确区分相邻路径前缀", context => {
  const f = fixture(context);
  write(f.file("keep.txt"), "source");
  for (const invalid of [undefined, null, {}, "relative", path.parse(f.base).root, f.defaultDirectory,
    path.join(f.defaultDirectory, "nested"), f.base, path.dirname(f.configPath), f.configPath,
    path.join(path.dirname(f.configPath), "new-data")]) {
    assert.throws(() => f.manager.stage(invalid), /目录|绝对路径/);
    assert.equal(fs.existsSync(f.configPath), false);
  }
  const sibling = f.defaultDirectory + "-sibling";
  const status = f.manager.stage(sibling);
  assert.equal(status.pendingDirectory, sibling);
  assert.equal(fs.readFileSync(f.file("keep.txt"), "utf8"), "source");
});

test("已有非空目录、stage后未知内容和上次中断复制不覆盖；失败清pending并稳定回退", context => {
  const f = fixture(context);
  write(f.file("keep.txt"), "source");
  write(f.targetFile("unknown.txt"), "target content");
  assert.throws(() => f.manager.stage(f.target), /必须为空/);
  assert.equal(fs.readFileSync(f.targetFile("unknown.txt"), "utf8"), "target content");
  const empty = path.join(f.base, "empty-target");
  f.manager.stage(empty);
  write(path.join(empty, "partial-copy.txt"), "partial or unknown");
  const result = f.restart().resolve();
  assert.equal(result.directory, f.defaultDirectory);
  assert.match(result.migrationWarning, /不再为空|中断/);
  assert.equal(json(f.configPath).pending, undefined);
  assert.equal(fs.readFileSync(path.join(empty, "partial-copy.txt"), "utf8"), "partial or unknown");
  assert.ok(fs.existsSync(path.join(empty, TICKET)));
  assert.deepEqual(f.restart().resolve(), { directory: f.defaultDirectory, defaultDirectory: f.defaultDirectory });
  assert.equal(fs.readFileSync(f.file("keep.txt"), "utf8"), "source");
});

test("目标junction及祖先junction在stage拒绝；源内部junction不跟随并保留原数据", context => {
  const outside = fixture(context);
  write(outside.file("external.txt"), "do not copy");
  const targetCase = fixture(context);
  fs.symlinkSync(outside.defaultDirectory, targetCase.target, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => targetCase.manager.stage(targetCase.target), /符号链接|联接/);
  assert.throws(() => targetCase.manager.stage(path.join(targetCase.target, "nested")), /符号链接|联接/);
  assert.equal(fs.existsSync(outside.file("nested")), false);
  const sourceCase = fixture(context);
  write(sourceCase.file("keep.txt"), "keep");
  fs.symlinkSync(outside.defaultDirectory, sourceCase.file("external-link"), process.platform === "win32" ? "junction" : "dir");
  sourceCase.manager.stage(sourceCase.target);
  const result = sourceCase.restart().resolve();
  assert.equal(result.directory, sourceCase.defaultDirectory);
  assert.match(result.migrationWarning, /符号链接|联接/);
  assert.deepEqual(fs.readdirSync(sourceCase.target), [TICKET]);
  assert.equal(json(sourceCase.configPath).pending, undefined);
  assert.equal(fs.readFileSync(outside.file("external.txt"), "utf8"), "do not copy");
});

test("target ticket缺失/篡改、源目录消失和非法pending都安全回退并清pending", async context => {
  for (const mode of ["missing-ticket", "wrong-ticket", "missing-source", "invalid-pending"]) {
    await context.test(mode, subcontext => {
      const f = fixture(subcontext);
      write(f.file("keep.txt"), "source");
      f.manager.stage(f.target);
      if (mode === "missing-ticket") {
        const ticket = f.targetFile(TICKET);
        assert.equal(path.dirname(path.resolve(ticket)), path.resolve(f.target));
        assert.ok(path.basename(f.base).startsWith(PREFIX));
        fs.unlinkSync(ticket);
      }
      if (mode === "wrong-ticket") { const ticket = json(f.targetFile(TICKET)); ticket.id = "invalid"; write(f.targetFile(TICKET), JSON.stringify(ticket)); }
      if (mode === "missing-source") {
        const renamed = path.join(f.base, "source-preserved");
        assert.equal(path.dirname(path.resolve(f.defaultDirectory)), path.resolve(f.base));
        assert.ok(path.basename(f.base).startsWith(PREFIX));
        fs.renameSync(f.defaultDirectory, renamed);
      }
      if (mode === "invalid-pending") { const config = json(f.configPath); config.pending.id = "bad"; write(f.configPath, JSON.stringify(config)); }
      const result = f.restart().resolve();
      assert.equal(result.directory, f.defaultDirectory);
      assert.match(result.migrationWarning, /迁移失败/);
      assert.equal(json(f.configPath).pending, undefined);
      assert.equal(f.restart().resolve().migrationWarning, undefined);
    });
  }
});

test("逐文件写失败和同大小SHA256损坏都不切指针，部分目标保留且旧目录完整", async context => {
  for (const mode of ["write-failure", "same-size-corruption", "pointer-switch-failure"]) {
    await context.test(mode, subcontext => {
      const f = fixture(subcontext);
      const original = Buffer.alloc(300000, 0x5a);
      write(f.file("session.bin"), original);
      f.manager.stage(f.target);
      let faulted = false;
      const descriptors = new Map();
      const isolated = isolatedFactory({
        openSync(file, ...args) { const fd = fs.openSync(file, ...args); descriptors.set(fd, file); return fd; },
        closeSync(fd) { descriptors.delete(fd); return fs.closeSync(fd); },
        writeSync(fd, buffer, offset, length) {
          if (!faulted && descriptors.get(fd) === f.targetFile("session.bin")) {
            faulted = true;
            if (mode === "write-failure") { fs.writeSync(fd, buffer, offset, Math.min(5, length)); throw new Error("模拟复制写失败"); }
            if (mode === "same-size-corruption") { const altered = Buffer.from(buffer); altered[offset] ^= 1; return fs.writeSync(fd, altered, offset, length); }
          }
          return fs.writeSync(fd, buffer, offset, length);
        },
        renameSync(from, to) {
          if (mode === "pointer-switch-failure" && to === f.configPath && !json(from).pending && json(from).currentDirectory === f.target) {
            throw new Error("模拟指针切换失败");
          }
          return fs.renameSync(from, to);
        }
      });
      const result = isolated.create(f.options).resolve();
      assert.equal(result.directory, f.defaultDirectory);
      assert.match(result.migrationWarning, /迁移失败/);
      assert.deepEqual(fs.readFileSync(f.file("session.bin")), original);
      assert.ok(fs.existsSync(f.targetFile("session.bin")), "partial or verified target is retained");
      assert.equal(json(f.configPath).currentDirectory, f.defaultDirectory);
      assert.equal(json(f.configPath).pending, undefined);
      assert.equal(f.restart().resolve().directory, f.defaultDirectory);
    });
  }
});

test("封面重映射写入的实际字节也须最终hash验证，不能把损坏的目标当成预期值", context => {
  const f = fixture(context);
  seedProfile(f);
  f.manager.stage(f.target);
  const isolated = isolatedFactory({ renameSync(from, to) {
    fs.renameSync(from, to);
    if (to === f.targetFile("library", "games.json")) fs.appendFileSync(to, "corruption");
  } });
  const result = isolated.create(f.options).resolve();
  assert.equal(result.directory, f.defaultDirectory);
  assert.match(result.migrationWarning, /校验失败/);
  assert.equal(json(f.configPath).pending, undefined);
  assert.equal(json(f.file("library", "games.json"))[0].coverPath, f.file("library", "covers", "游戏 封面.png"));
});

test("迁移后仍保护默认目录，第二次迁移的非法pending不会误退回旧默认root", context => {
  const f = fixture(context);
  write(f.file("keep.txt"), "keep");
  f.manager.stage(f.target);
  assert.equal(f.restart().resolve().migrated, true);
  const manager = f.restart();
  manager.resolve();
  for (const candidate of [f.defaultDirectory, f.file("child"), path.dirname(f.defaultDirectory)]) {
    assert.throws(() => manager.stage(candidate), /相同|包含/);
  }
  const third = path.join(f.base, "third-data");
  manager.stage(third);
  const config = json(f.configPath);
  config.pending.from = f.defaultDirectory;
  write(f.configPath, JSON.stringify(config));
  const result = f.restart().resolve();
  assert.equal(result.directory, f.target);
  assert.match(result.migrationWarning, /不一致/);
  assert.equal(json(f.configPath).currentDirectory, f.target);
  assert.equal(json(f.configPath).pending, undefined);
});

test("损坏位置配置不覆盖且有中文warning，stage失败不能把坏指针洗白", context => {
  const f = fixture(context);
  write(f.configPath, "{bad config");
  const manager = f.restart();
  const result = manager.resolve();
  assert.equal(result.directory, f.defaultDirectory);
  assert.match(result.migrationWarning, /配置无法读取/);
  assert.equal(fs.readFileSync(f.configPath, "utf8"), "{bad config");
  assert.match(manager.getStatus().migrationWarning, /配置无法读取/);
  assert.throws(() => manager.stage(f.target));
  assert.equal(fs.existsSync(f.target), false);
});
