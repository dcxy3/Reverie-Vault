const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createBackupPayload, parseLibraryBackup, validateBackupCollections } = require("./library-backup.cjs");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SNAPSHOT_NAME = /^snapshot-([0-9a-f-]+)\.json$/;
const GAME_FIELDS = [
  "id", "title", "originalTitle", "description", "developer", "releaseDate", "installPath", "executablePath",
  "workingDirectory", "coverPath", "backgroundPath", "status", "tags", "rating", "bgmScore", "bgmScoreCount",
  "bgmRank", "bgmId", "bgmRatingCheckedAt", "playCount", "totalPlaySeconds", "currentSessionId",
  "currentSessionStartedAt", "lastPlayedAt", "createdAt", "updatedAt", "sessions"
];
const SESSION_FIELDS = ["sessionId", "startedAt", "endedAt", "durationSeconds"];
const pick = (value, fields) => Object.fromEntries(fields.filter(field => value[field] !== undefined).map(field => [field, value[field]]));
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isISODate = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const isReason = value => typeof value === "string" && value.trim().length > 0 && value.length <= 128;

function metadataPayload(games, readingItems) {
  // Validate BEFORE selecting fields, so malformed original data cannot be hidden
  // by a whitelist or JSON coercion. Never read any of the referenced local files.
  validateBackupCollections(games, readingItems);
  const metadataGames = games.map(game => {
    const selected = pick(game, GAME_FIELDS);
    if (game.sessions !== undefined) selected.sessions = game.sessions.map(session => pick(session, SESSION_FIELDS));
    return selected;
  });
  return createBackupPayload(metadataGames, readingItems);
}

function validateEnvelope(envelope, id) {
  if (!isRecord(envelope) || envelope.format !== "reverie-vault-backup-history" || envelope.version !== 1
    || !isRecord(envelope.manifest) || !isRecord(envelope.payload)) throw new Error("快照格式无效");
  const { manifest, payload } = envelope;
  if (manifest.id !== id || !UUID.test(manifest.id) || !isISODate(manifest.createdAt) || !isReason(manifest.reason)) {
    throw new Error("快照清单无效");
  }
  if (payload.app !== "Reverie Vault" || payload.version !== 2 || payload.exportedAt !== manifest.createdAt
    || payload.contentPolicy !== "metadata-and-local-paths-only" || !Array.isArray(payload.readingItems)) {
    throw new Error("快照资料格式无效");
  }
  // Validate the raw on-disk payload, then validate its compacted round trip too.
  validateBackupCollections(payload.games, payload.readingItems);
  const parsed = parseLibraryBackup(payload, []);
  const compacted = metadataPayload(parsed.games, parsed.readingItems);
  return {
    manifest: { id, createdAt: manifest.createdAt, reason: manifest.reason },
    payload: { ...compacted, exportedAt: manifest.createdAt }
  };
}

function retentionOf(settings) {
  const value = settings?.backupRetention;
  return Number.isSafeInteger(value) ? Math.min(50, Math.max(3, value)) : 10;
}

/**
 * Synchronous main-process-only API. Both paths must be absolute; directory MUST
 * be a strict descendant of trusted app.getPath("userData"). The factory has no
 * filesystem side effects. The caller, not an IPC argument, supplies both paths.
 *
 * create(reason, { automatic = false } = {}) -> summary | null (disabled auto)
 * list() -> summary[] newest first; corrupt/foreign/symlink files are preserved.
 * preview(id) -> { ...summary, games: [{id,title}], readingItems: [{id,title,kind}] }
 * read(id) -> full validated v2 library-backup payload (no envelope).
 * A summary is {id,createdAt,reason,gameCount,readingCount,bytes}; create may add
 * warning if the committed snapshot could not be pruned to the retention limit.
 */
function createBackupHistory({ directory, userDataDirectory, readCollections, getSettings } = {}) {
  if (typeof directory !== "string" || !path.isAbsolute(directory)
    || typeof userDataDirectory !== "string" || !path.isAbsolute(userDataDirectory)) {
    throw new Error("备份目录和用户数据目录必须为绝对路径");
  }
  const root = path.resolve(userDataDirectory);
  const target = path.resolve(directory);
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("备份目录必须位于用户数据目录的子目录中");
  }
  if (typeof readCollections !== "function" || typeof getSettings !== "function") {
    throw new Error("备份模块需要资料库和设置读取函数");
  }
  let lastCreatedAt = 0;

  function directoryReady(create = false) {
    // Walk one component at a time: recursive mkdir would follow an existing
    // junction/symlink out of userData. Do not create the trusted root itself.
    let rootStat;
    try { rootStat = fs.lstatSync(root); }
    catch (error) { if (!create && error.code === "ENOENT") return false; throw error; }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("用户数据目录不是安全的普通目录");
    const realRoot = fs.realpathSync(root);
    let current = root;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      let stat;
      try { stat = fs.lstatSync(current); }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
        if (!create) return false;
        fs.mkdirSync(current, { mode: 0o700 });
        stat = fs.lstatSync(current);
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("备份目录不能是符号链接或普通文件");
      const actualRelative = path.relative(realRoot, fs.realpathSync(current));
      if (!actualRelative || actualRelative === ".." || actualRelative.startsWith(`..${path.sep}`) || path.isAbsolute(actualRelative)) {
        throw new Error("备份目录超出用户数据目录");
      }
    }
    return true;
  }

  function checkedId(id) {
    if (typeof id !== "string" || !UUID.test(id)) throw new Error("备份快照 ID 无效");
    return id;
  }
  const snapshotPath = id => path.join(target, `snapshot-${id}.json`);

  function readFile(file, id) {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error("快照不是安全的普通文件");
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const after = fs.fstatSync(fd);
      if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino) {
        throw new Error("快照文件已被替换");
      }
      const bytes = fs.readFileSync(fd);
      return { ...validateEnvelope(JSON.parse(bytes.toString("utf8")), id), bytes: bytes.length };
    } finally { fs.closeSync(fd); }
  }

  function load(id) {
    checkedId(id); // Reject arbitrary paths before even touching the directory.
    try {
      if (!directoryReady()) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return readFile(snapshotPath(id), id);
    } catch (error) {
      if (error.code === "ENOENT") throw new Error("备份快照不存在或已被删除", { cause: error });
      throw new Error("备份快照已损坏或无法读取，未恢复任何内容", { cause: error });
    }
  }

  function summary(snapshot) {
    return { ...snapshot.manifest, gameCount: snapshot.payload.games.length,
      readingCount: snapshot.payload.readingItems.length, bytes: snapshot.bytes };
  }

  function list() {
    try {
      if (!directoryReady()) return [];
      const snapshots = [];
      for (const name of fs.readdirSync(target)) {
        const match = SNAPSHOT_NAME.exec(name);
        if (!match || !UUID.test(match[1])) continue;
        try { snapshots.push(summary(readFile(snapshotPath(match[1]), match[1]))); }
        catch { /* Corrupt/foreign snapshots remain on disk for manual recovery. */ }
      }
      return snapshots.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
    } catch (error) { throw new Error("无法读取备份历史目录", { cause: error }); }
  }

  function prune(retention) {
    let failed = false;
    for (const entry of list().slice(retention)) {
      try {
        directoryReady();
        readFile(snapshotPath(entry.id), entry.id); // Never delete newly damaged or replaced entries.
        fs.unlinkSync(snapshotPath(entry.id));
      } catch { failed = true; }
    }
    return failed;
  }

  function create(reason, { automatic = false } = {}) {
    const settings = getSettings();
    // No filesystem calls, directory creation, or collection reads when disabled.
    if (automatic && settings?.autoBackupEnabled !== true) return null;
    if (!isReason(reason)) throw new Error("备份原因必须是 1 到 128 字的非空字符串");
    const collections = readCollections();
    if (!isRecord(collections)) throw new Error("备份资料库数据无效");
    const payload = metadataPayload(collections.games, collections.readingItems);
    const id = randomUUID();
    const createdAt = new Date(Math.max(Date.now(), lastCreatedAt + 1)).toISOString();
    payload.exportedAt = createdAt;
    const envelope = { format: "reverie-vault-backup-history", version: 1,
      manifest: { id, createdAt, reason }, payload };
    const serialized = JSON.stringify(envelope);
    validateEnvelope(JSON.parse(serialized), id); // Still zero writes on invalid input.
    const temporary = path.join(target, `.snapshot-${id}.${randomUUID()}.tmp`);
    let ownsTemporary = false;
    let snapshot;
    try {
      directoryReady(true);
      const fd = fs.openSync(temporary, "wx", 0o600);
      ownsTemporary = true;
      try {
        fs.writeFileSync(fd, serialized, "utf8");
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      snapshot = readFile(temporary, id); // Validate bytes actually written before publication.
      // lstat also detects dangling symlinks; existsSync would overlook them.
      let destinationExists = false;
      try { fs.lstatSync(snapshotPath(id)); destinationExists = true; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (destinationExists) throw new Error("备份快照 ID 冲突");
      fs.renameSync(temporary, snapshotPath(id));
      ownsTemporary = false;
      lastCreatedAt = Date.parse(createdAt);
    } catch (error) {
      throw new Error("创建备份快照失败，已有快照未被替换", { cause: error });
    } finally {
      if (ownsTemporary) {
        try { fs.unlinkSync(temporary); } catch { /* A failed cleanup must not hide the write error. */ }
      }
    }
    const result = summary(snapshot);
    // The new file is already committed. Cleanup failure is a warning, not a
    // misleading create failure (and never a reason to delete the new backup).
    try { if (prune(retentionOf(settings))) result.warning = "备份已创建，但部分旧快照无法清理"; }
    catch { result.warning = "备份已创建，但无法清理旧快照"; }
    return result;
  }

  function preview(id) {
    const snapshot = load(id);
    return { ...summary(snapshot), games: snapshot.payload.games.map(({ id, title }) => ({ id, title })),
      readingItems: snapshot.payload.readingItems.map(({ id, title, kind }) => ({ id, title, kind })) };
  }

  return { create, list, preview, read: id => load(id).payload };
}

module.exports = { createBackupHistory };
