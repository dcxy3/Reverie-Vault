const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { validateBackupCollections } = require("./library-backup.cjs");

const FORMAT = "reverie-vault-storage-location";
const TICKET = ".reverie-vault-migration-ticket.json";
const TICKET_FORMAT = "reverie-vault-storage-migration";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOCKS = new Set(["SingletonLock", "SingletonCookie", "SingletonSocket", "LOCK"]);
const samePath = (a, b) => path.relative(a, b) === "";
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

function absolute(value, label) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") || /^\\\\[?.]\\/.test(value)) {
    throw new Error(`${label}必须为普通绝对路径`);
  }
  const resolved = path.resolve(value);
  if (samePath(resolved, path.parse(resolved).root)) throw new Error(`${label}不能是磁盘或共享根目录`);
  if (process.platform === "win32") {
    const parts = resolved.slice(path.parse(resolved).root.length).split(path.sep);
    if (parts.some(part => /[ .]$|[<>:"|?*]/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw new Error(`${label}包含不安全的路径名称`);
    }
  }
  return resolved;
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function checkedFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("不允许符号链接、硬链接或特殊文件");
  return stat;
}

// Validate every existing ancestor before creating a component. Neither source
// traversal nor target/config writes are allowed through junctions or symlinks.
function directory(directoryPath, create = false) {
  const root = path.parse(directoryPath).root;
  let current = root;
  const parts = path.relative(root, directoryPath).split(path.sep).filter(Boolean);
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (!create) return false;
      fs.mkdirSync(current, { mode: 0o700 });
      stat = fs.lstatSync(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("数据目录及其父目录不能是符号链接、联接或普通文件");
  }
  return true;
}

function readSmallJson(file) {
  const stat = checkedFile(file);
  if (stat.size > 64 * 1024) throw new Error("位置配置文件过大");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function atomicJson(file, value, { exclusive = false } = {}) {
  directory(path.dirname(file), true);
  if (!exclusive) {
    try { checkedFile(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  let ownTemporary = false;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    ownTemporary = true;
    try { fs.writeFileSync(fd, JSON.stringify(value, null, 2), "utf8"); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    if (exclusive) {
      // Tickets are small and created with wx directly: never overwrite a name
      // that appeared between the empty-directory check and ticket creation.
      const data = fs.readFileSync(temporary);
      const ticketFd = fs.openSync(file, "wx", 0o600);
      try { fs.writeFileSync(ticketFd, data); fs.fsyncSync(ticketFd); }
      finally { fs.closeSync(ticketFd); }
    } else fs.renameSync(temporary, file);
  } finally {
    if (ownTemporary) {
      try { fs.unlinkSync(temporary); } catch { /* Best effort; only our exact tmp. */ }
    }
  }
}

function copyVerified(from, to) {
  const before = checkedFile(from);
  const source = fs.openSync(from, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(source);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("复制源文件已被替换");
    const destination = fs.openSync(to, "wx", 0o600);
    const hash = crypto.createHash("sha256");
    let size = 0;
    try {
      const buffer = Buffer.allocUnsafe(128 * 1024);
      for (;;) {
        const count = fs.readSync(source, buffer, 0, buffer.length, null);
        if (!count) break;
        hash.update(buffer.subarray(0, count));
        let offset = 0;
        while (offset < count) {
          const written = fs.writeSync(destination, buffer, offset, count - offset);
          if (written <= 0) throw new Error("目标文件写入不完整");
          offset += written;
        }
        size += count;
      }
      fs.fsyncSync(destination);
    } finally { fs.closeSync(destination); }
    const after = fs.fstatSync(source);
    if (before.size !== size || after.size !== size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error("复制期间源文件发生变化");
    }
    const original = { size, hash: hash.digest("hex") };
    const copied = hashFile(to);
    if (original.size !== copied.size || original.hash !== copied.hash) throw new Error("复制文件大小或SHA-256校验失败");
    return original;
  } finally { fs.closeSync(source); }
}

function hashFile(file) {
  const before = checkedFile(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile() || opened.nlink !== 1) throw new Error("校验文件已被替换");
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let size = 0;
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
      size += count;
    }
    const after = fs.fstatSync(fd);
    if (before.size !== size || after.size !== size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error("校验期间源文件发生变化");
    }
    return { size, hash: hash.digest("hex") };
  } finally { fs.closeSync(fd); }
}

/**
 * Startup-only, synchronous migration manager. configPath and defaultDirectory
 * are trusted main-process constants, never renderer-provided paths.
 * resolve() -> {directory,defaultDirectory,migrated?,previousDirectory?,migrationWarning?}
 * stage(path) -> getStatus(); copies nothing until a NEW instance calls resolve.
 * getStatus() -> {directory,defaultDirectory,pendingDirectory,restartRequired}
 * Old roots and unsuccessful targets are NEVER removed. No source content other
 * than the exact configPath is written, even when configPath lives in userData.
 */
function createStorageLocation({ configPath, defaultDirectory } = {}) {
  const configurationFile = absolute(configPath, "位置配置文件");
  const defaultRoot = absolute(defaultDirectory, "默认数据目录");
  const configurationDirectory = path.dirname(configurationFile);
  let resolved;

  function emptyConfig() { return { format: FORMAT, version: 1, currentDirectory: defaultRoot }; }

  function readConfig() {
    if (!directory(configurationDirectory)) return emptyConfig();
    let value;
    try { value = readSmallJson(configurationFile); }
    catch (error) { if (error.code === "ENOENT") return emptyConfig(); throw error; }
    if (!record(value) || value.format !== FORMAT || value.version !== 1) throw new Error("位置配置格式无效");
    const currentDirectory = absolute(value.currentDirectory, "当前数据目录");
    let pending;
    let pendingError;
    if (value.pending !== undefined && value.pending !== null) {
      try {
        const item = value.pending;
        if (!record(item) || !UUID.test(item.id) || typeof item.stagedAt !== "string" || !Number.isFinite(Date.parse(item.stagedAt))) {
          throw new Error("待迁移位置配置无效");
        }
        pending = { id: item.id, stagedAt: item.stagedAt, from: absolute(item.from, "原数据目录"), to: absolute(item.to, "目标数据目录") };
        if (!samePath(pending.from, currentDirectory)) throw new Error("待迁移源目录与当前目录不一致");
      } catch (error) { pending = undefined; pendingError = error.message; }
    }
    return { format: FORMAT, version: 1, currentDirectory, ...(pending ? { pending } : {}), ...(pendingError ? { pendingError } : {}) };
  }

  function validateTarget(target, source) {
    for (const protectedDirectory of [source, defaultRoot, configurationDirectory]) {
      if (contains(protectedDirectory, target) || contains(target, protectedDirectory)) {
        throw new Error("目标目录不能与当前、默认数据目录或位置配置目录相同、互相包含");
      }
    }
    directory(source);
    directory(target); // Reject junctions in ANY existing ancestor, before writes.
  }

  const ticketPath = target => path.join(target, TICKET);
  function matchingTicket(pending) {
    const ticket = readSmallJson(ticketPath(pending.to));
    if (!record(ticket) || ticket.format !== TICKET_FORMAT || ticket.version !== 1 || ticket.id !== pending.id
      || ticket.from !== pending.from || ticket.to !== pending.to || ticket.stagedAt !== pending.stagedAt) {
      throw new Error("目标目录迁移标记不匹配");
    }
    return ticket;
  }

  function scan(root, { target = false } = {}) {
    if (!directory(root)) throw new Error("原数据目录不存在");
    const entries = [];
    function visit(relative) {
      const parent = path.join(root, relative);
      for (const name of fs.readdirSync(parent).sort()) {
        const childRelative = path.join(relative, name);
        const child = path.join(root, childRelative);
        if (samePath(child, configurationFile) || (target && childRelative === TICKET)) continue;
        const stat = fs.lstatSync(child);
        // Chromium lock symlinks are intentionally skipped, but a directory
        // merely called LOCK is real data, not permission to skip its subtree.
        if (!target && LOCKS.has(name) && !stat.isDirectory()) continue;
        if (stat.isSymbolicLink()) throw new Error("数据目录含符号链接或联接，为避免复制外部内容已停止迁移");
        if (stat.isDirectory()) { entries.push({ relative: childRelative, type: "directory" }); visit(childRelative); }
        else if (stat.isFile() && stat.nlink === 1) entries.push({ relative: childRelative, type: "file", size: stat.size });
        else throw new Error("数据目录含硬链接或特殊文件，已停止迁移");
      }
    }
    visit("");
    return entries;
  }

  function remapCovers(from, to) {
    const oldLibrary = path.join(from, "library");
    const newLibrary = path.join(to, "library");
    const changes = new Map();
    function remap(value, allowUrl) {
      if (typeof value !== "string" || !value) return value;
      let local = value;
      let asUrl = false;
      if (/^file:/i.test(value)) {
        if (!allowUrl) return value;
        try { local = fileURLToPath(value); asUrl = true; } catch { return value; }
      }
      if (!path.isAbsolute(local) || !contains(oldLibrary, path.resolve(local))) return value;
      const next = path.join(newLibrary, path.relative(oldLibrary, path.resolve(local)));
      return asUrl ? pathToFileURL(next).href : next;
    }
    const gameFields = ["coverPath", "backgroundPath"];
    const readingFields = ["coverPath", "coverUrl"];
    function rewriteItems(items, fields) {
      let changed = false;
      for (const item of items) for (const field of fields) {
        const next = remap(item[field], field === "coverUrl");
        if (next !== item[field]) { item[field] = next; changed = true; }
      }
      return changed;
    }
    function save(relative, value) {
      const serialized = JSON.stringify(value, null, 2);
      changes.set(relative, { size: Buffer.byteLength(serialized),
        hash: crypto.createHash("sha256").update(serialized).digest("hex") });
      atomicJson(path.join(to, relative), value);
    }
    function readOptional(relative, tolerateInvalid = false) {
      const file = path.join(to, relative);
      try { checkedFile(file); } catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
      try { return JSON.parse(fs.readFileSync(file, "utf8")); }
      catch (error) { if (tolerateInvalid && error instanceof SyntaxError) return undefined; throw error; }
    }
    for (const [filename, fields] of [["games.json", gameFields], ["reading-items.json", readingFields]]) {
      const relative = path.join("library", filename);
      const items = readOptional(relative);
      if (items === undefined) continue;
      if (!Array.isArray(items) || items.some(item => !record(item))) throw new Error(`封面路径重映射失败：${filename}不是条目数组`);
      if (rewriteItems(items, fields)) save(relative, items);
    }
    // Trash items may later be restored; remap only their collection-specific
    // cover fields, never source executables or book filePath references.
    const trashRelative = path.join("library", "trash.json");
    const trash = readOptional(trashRelative, true);
    if (Array.isArray(trash)) {
      let changed = false;
      for (const entry of trash) {
        if (!record(entry) || !record(entry.item)) continue;
        if (entry.collection === "games") changed = rewriteItems([entry.item], gameFields) || changed;
        if (entry.collection === "readingItems") changed = rewriteItems([entry.item], readingFields) || changed;
      }
      if (changed) save(trashRelative, trash);
    }
    const backupDirectory = path.join(to, "library-backups");
    if (directory(backupDirectory)) for (const name of fs.readdirSync(backupDirectory)) {
      const match = /^snapshot-([0-9a-f-]+)\.json$/.exec(name);
      if (!match || !UUID.test(match[1])) continue;
      const relative = path.join("library-backups", name);
      const envelope = readOptional(relative, true);
      if (!record(envelope) || envelope.format !== "reverie-vault-backup-history" || envelope.version !== 1
        || !record(envelope.manifest) || envelope.manifest.id !== match[1] || !record(envelope.payload)
        || envelope.payload.version !== 2 || !Array.isArray(envelope.payload.readingItems)) continue;
      try { validateBackupCollections(envelope.payload.games, envelope.payload.readingItems); }
      catch { continue; } // Preserve corrupt/incompatible snapshots byte-for-byte.
      const gamesChanged = rewriteItems(envelope.payload.games, gameFields);
      const readingChanged = rewriteItems(envelope.payload.readingItems, readingFields);
      if (gamesChanged || readingChanged) save(relative, envelope);
    }
    return changes;
  }

  function migrate(pending) {
    validateTarget(pending.to, pending.from);
    if (!directory(pending.from) || !directory(pending.to)) throw new Error("迁移源目录或目标目录不存在");
    matchingTicket(pending);
    const initial = fs.readdirSync(pending.to);
    if (initial.length !== 1 || initial[0] !== TICKET) throw new Error("目标目录不再为空或含上次中断的复制，未覆盖任何文件");
    const sourceEntries = scan(pending.from);
    if (sourceEntries.some(entry => entry.relative === TICKET)) throw new Error("原目录包含保留迁移标记，已停止迁移");
    const expected = new Map();
    for (const entry of sourceEntries) {
      const from = path.join(pending.from, entry.relative);
      const to = path.join(pending.to, entry.relative);
      directory(path.dirname(to));
      if (entry.type === "directory") { fs.mkdirSync(to, { mode: 0o700 }); continue; }
      // Open source without following a final symlink; wx never overwrites any
      // destination that appeared after the empty-directory check.
      expected.set(entry.relative, copyVerified(from, to));
    }
    const afterSource = scan(pending.from);
    if (JSON.stringify(afterSource) !== JSON.stringify(sourceEntries)) throw new Error("迁移过程中原目录内容发生变化");
    // Re-hash every source file so mutations during a long migration are caught.
    for (const [relative, original] of expected) {
      const current = hashFile(path.join(pending.from, relative));
      if (current.hash !== original.hash || current.size !== original.size) throw new Error("迁移过程中原文件发生变化");
    }
    // Only the intended serialized bytes of changed cover metadata are allowed
    // to differ. Never accept an arbitrary re-read target hash as the expected one.
    for (const [relative, digest] of remapCovers(pending.from, pending.to)) expected.set(relative, digest);
    const afterTarget = scan(pending.to, { target: true });
    if (JSON.stringify(afterTarget.map(({ relative, type }) => ({ relative, type })))
      !== JSON.stringify(sourceEntries.map(({ relative, type }) => ({ relative, type })))) throw new Error("目标目录出现未知文件或缺少文件");
    for (const [relative, original] of expected) {
      const current = hashFile(path.join(pending.to, relative));
      if (current.hash !== original.hash || current.size !== original.size) throw new Error("目标文件最终校验失败");
    }
    matchingTicket(pending);
    fs.unlinkSync(ticketPath(pending.to)); // Only our exact, revalidated ticket.
    atomicJson(configurationFile, { format: FORMAT, version: 1, currentDirectory: pending.to });
  }

  function resolve() {
    if (resolved) return { ...resolved };
    let config;
    try { config = readConfig(); }
    catch (error) {
      resolved = { directory: defaultRoot, defaultDirectory: defaultRoot,
        migrationWarning: `数据目录配置无法读取，已使用默认目录；原配置未覆盖：${error.message}` };
      return { ...resolved };
    }
    resolved = { directory: config.currentDirectory, defaultDirectory: defaultRoot };
    if (config.pending || config.pendingError) {
      try {
        if (config.pendingError) throw new Error(config.pendingError);
        migrate(config.pending);
        resolved = { directory: config.pending.to, defaultDirectory: defaultRoot, migrated: true, previousDirectory: config.currentDirectory };
      } catch (error) {
        let clearingWarning = "";
        try { atomicJson(configurationFile, { format: FORMAT, version: 1, currentDirectory: config.currentDirectory }); }
        catch (clearError) { clearingWarning = `；待迁移标记未能清除：${clearError.message}`; }
        resolved.migrationWarning = `数据目录迁移失败，继续使用原目录；源数据和已复制目标均已保留：${error.message}${clearingWarning}`;
      }
    }
    return { ...resolved };
  }

  function getStatus() {
    let config;
    try { config = readConfig(); }
    catch (error) {
      const active = resolved || resolve();
      return { directory: active.directory, defaultDirectory: defaultRoot, pendingDirectory: null, restartRequired: false,
        migrationWarning: active.migrationWarning || `数据目录配置无法读取：${error.message}` };
    }
    return { directory: resolved?.directory || config.currentDirectory, defaultDirectory: defaultRoot,
      pendingDirectory: config.pending?.to || null, restartRequired: Boolean(config.pending || config.pendingError) };
  }

  function stage(newDirectory) {
    const target = absolute(newDirectory, "目标数据目录");
    const config = readConfig();
    if (config.pending || config.pendingError) throw new Error("已有待迁移目录，请重启处理后再修改");
    const source = resolved?.directory || config.currentDirectory;
    if (!samePath(source, config.currentDirectory)) throw new Error("当前目录配置发生变化，请重启后再修改");
    validateTarget(target, source);
    if (!directory(source)) throw new Error("原数据目录不存在，无法安排迁移");
    directory(target, true);
    if (fs.readdirSync(target).length !== 0) throw new Error("目标数据目录必须为空，不会覆盖已有文件");
    const pending = { id: crypto.randomUUID(), stagedAt: new Date().toISOString(), from: source, to: target };
    let ticketCreated = false;
    try {
      atomicJson(ticketPath(target), { format: TICKET_FORMAT, version: 1, ...pending }, { exclusive: true });
      ticketCreated = true;
      atomicJson(configurationFile, { format: FORMAT, version: 1, currentDirectory: source, pending });
    } catch (error) {
      if (ticketCreated) {
        try { matchingTicket(pending); fs.unlinkSync(ticketPath(target)); } catch { /* Never remove unknown content. */ }
      }
      throw new Error(`无法安排数据目录迁移，原目录未变更：${error.message}`, { cause: error });
    }
    // Calling resolve again in this process MUST NOT migrate an active Electron
    // profile. Pending work is only applied by a new startup instance.
    if (!resolved) resolved = { directory: source, defaultDirectory: defaultRoot };
    return getStatus();
  }

  return { resolve, stage, getStatus };
}

module.exports = { createStorageLocation };
