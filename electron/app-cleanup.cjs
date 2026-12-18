const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { fileURLToPath } = require("node:url");
const { validateBackupCollections } = require("./library-backup.cjs");

// Main-process constants, NEVER paths supplied by a renderer or by the ticket.
const PENDING = ".reverie-vault-cleanup-pending.json";
const RESULT = ".reverie-vault-cleanup-result.json";
const FORMAT = "reverie-vault-app-cleanup";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SNAPSHOT = /^snapshot-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;
const CONFIRM = Object.freeze({ cache: "清理缓存", reset: "清空应用数据" });
const CACHE_DIRS = Object.freeze([
  "Cache", "Code Cache", "GPUCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache",
  "GrShaderCache", "ShaderCache", "temp", "logs", "crash-dumps", "library/cover-candidate-cache"
]);
const RESET_DIRS = Object.freeze([
  "library/cover-candidates", "library/covers", "library/backgrounds", "library/reading-covers",
  "Local Storage", "Session Storage", "IndexedDB", "Network"
]);
const RESET_FILES = Object.freeze([
  "library/games.json", "library/reading-items.json", "library/local-music.json", "library/netease-auth.json",
  "library/play-session-journal.json", "library/trash.json", "library/library-recovery.json", "app-settings.json",
  "Cookies", "Cookies-journal", "Preferences", "Secure Preferences", "Local State", "TransportSecurity",
  "Network Persistent State", "QuotaManager", "QuotaManager-journal", "DIPS", "DIPS-wal", "DIPS-shm",
  "Trust Tokens", "Trust Tokens-journal", "Reporting and NEL", "Reporting and NEL-journal"
]);
const CACHE_LABELS = Object.freeze(["Chromium 页面、代码、GPU 与着色器缓存", "应用临时文件、日志和崩溃转储", "封面搜索响应缓存（保留已下载候选封面）"]);
const RESET_LABELS = Object.freeze([
  ...CACHE_LABELS, "游戏、小说、漫画和本地音乐的应用内资料", "音乐登录信息、使用设置和游玩记录",
  "应用内回收站和明确命名的有效自动备份快照", "应用管理的封面、背景和候选封面",
  "浏览器本地存储、Cookie、会话和已知 Chromium 配置（不删除作品本体、存档或历史迁移副本）"
]);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const samePath = (a, b) => path.relative(a, b) === "";
const contains = (a, b) => { const rel = path.relative(a, b); return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
const intersects = (a, b) => contains(a, b) || contains(b, a);
const identity = stat => ({ dev: String(stat.dev), ino: String(stat.ino) });
const sameIdentity = (a, b) => String(a.dev) === String(b.dev) && String(a.ino) === String(b.ino);
const isoDate = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const exactKeys = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const isMode = value => value === "cache" || value === "reset";

function absolute(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") || /^\\\\[?.]\\/.test(value)) {
    throw new Error("清理目录必须是普通绝对路径");
  }
  const root = path.resolve(value);
  if (samePath(root, path.parse(root).root)) throw new Error("清理目录不能是磁盘或共享根目录");
  if (process.platform === "win32" && root.slice(path.parse(root).root.length).split(path.sep).some(part =>
    /[ .]$|[<>:\"|?*]/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error("清理目录包含不安全的路径名称");
  }
  return root;
}

/**
 * Synchronous, main-process-only cleanup. Construct with the resolved userData
 * root, never a renderer path. Factory/getInfo do not scan data or create files.
 * schedule(mode, exactChineseConfirmation) -> CleanupInfo; no data is deleted.
 * runPending() -> CleanupResult|null, ONLY on next startup AFTER acquiring the
 * single-instance lock and BEFORE stores, session or BrowserWindow are created.
 * The same instance cannot execute a request it just scheduled.
 *
 * No exception may be handled by selecting/recreating a different data root.
 * If the started record or ticket cannot safely be consumed, runPending throws
 * and startup MUST stop. Once consumed, even partial failures never replay.
 */
function createAppCleanup({ directory } = {}) {
  const root = absolute(directory);
  let pinnedRoot;
  let stagedId;

  function maybeStat(file) {
    try { return fs.lstatSync(file); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }

  function safeDirectory(dir) {
    const volume = path.parse(dir).root;
    let current = volume;
    // Check the volume itself AND every ancestor, not only userData's leaf.
    for (const part of ["", ...path.relative(volume, dir).split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      const stat = maybeStat(current);
      if (!stat) return false;
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("清理目录及其祖先不能是符号链接、联接或普通文件");
      if (!samePath(path.resolve(fs.realpathSync(current)), path.resolve(current))) throw new Error("清理目录含重定向路径或联接");
      if (samePath(current, root)) {
        if (pinnedRoot && !sameIdentity(pinnedRoot, stat)) throw new Error("清理根目录已被替换，已停止操作");
        pinnedRoot ||= identity(stat);
      }
    }
    return true;
  }

  function rootReady(required = true) {
    const exists = safeDirectory(root);
    if (!exists && required) throw new Error("清理目录不存在，未创建或替换任何目录");
    return exists;
  }

  function relativePath(relative) {
    const full = path.resolve(root, relative);
    if (!relative || !contains(root, full) || samePath(root, full)) throw new Error("清理目标超出严格子路径白名单");
    return full;
  }

  function checkedNode(relative, expected) {
    rootReady();
    const full = relativePath(relative);
    if (!safeDirectory(path.dirname(full))) return null;
    const stat = maybeStat(full);
    if (!stat) return null;
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink !== 1)) {
      throw new Error(`清理范围包含符号链接、联接、硬链接或特殊文件：${relative}`);
    }
    if (expected && (expected === "directory" ? !stat.isDirectory() : !stat.isFile())) throw new Error(`清理目标类型异常：${relative}`);
    if (!samePath(path.resolve(fs.realpathSync(full)), full)) throw new Error(`清理目标发生路径重定向：${relative}`);
    return stat;
  }

  function readJson(relative, limit = 64 * 1024 * 1024) {
    const before = checkedNode(relative, "file");
    if (!before) return undefined;
    if (before.size > limit) throw new Error(`关键资料文件过大，已停止清理：${relative}`);
    const fd = fs.openSync(relativePath(relative), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || !sameIdentity(before, opened)) throw new Error(`资料文件已被替换：${relative}`);
      const text = fs.readFileSync(fd, "utf8");
      const after = fs.fstatSync(fd);
      const current = checkedNode(relative, "file");
      if (!current || !sameIdentity(before, current) || before.size !== after.size || before.mtimeMs !== after.mtimeMs
        || before.ctimeMs !== after.ctimeMs) throw new Error(`读取期间资料文件发生变化：${relative}`);
      return { value: JSON.parse(text), stat: before };
    } finally { fs.closeSync(fd); }
  }

  function readPending() { return readJson(PENDING, 64 * 1024); }

  function validatePending(value) {
    if (!exactKeys(value, ["format", "version", "id", "mode", "confirmation", "directory", "rootIdentity", "stagedAt"])
      || value.format !== FORMAT || value.version !== 1 || !UUID.test(value.id) || !isMode(value.mode)
      || value.confirmation !== CONFIRM[value.mode] || value.directory !== root || !isoDate(value.stagedAt)
      || !exactKeys(value.rootIdentity, ["dev", "ino"]) || !/^\d+$/.test(value.rootIdentity.dev)
      || !/^\d+$/.test(value.rootIdentity.ino) || !sameIdentity(value.rootIdentity, pinnedRoot)) {
      throw new Error("待清理请求无效或目录身份不匹配，未执行任何清理");
    }
    return value;
  }

  function validateResult(value) {
    if (!exactKeys(value, ["format", "version", "requestId", "state", "result"]) || value.format !== FORMAT || value.version !== 1
      || !UUID.test(value.requestId) || !["started", "finished"].includes(value.state)) throw new Error("清理结果记录无效");
    const result = value.result;
    if (!exactKeys(result, ["mode", "completedAt", "deletedFiles", "deletedBytes", "warnings", "success"])
      || !isMode(result.mode) || !isoDate(result.completedAt) || !Number.isSafeInteger(result.deletedFiles) || result.deletedFiles < 0
      || !Number.isSafeInteger(result.deletedBytes) || result.deletedBytes < 0 || !Array.isArray(result.warnings)
      || result.warnings.some(item => typeof item !== "string") || typeof result.success !== "boolean"
      || (value.state === "started" && result.success)) throw new Error("清理结果内容无效");
    return value;
  }

  function storedResult() {
    const value = readJson(RESULT, 64 * 1024);
    return value ? validateResult(value.value) : null;
  }

  function assertUnchanged(relative, expected) {
    const now = checkedNode(relative, expected.isDirectory() ? "directory" : "file");
    if (!now || !sameIdentity(expected, now) || (now.isFile() && (expected.size !== now.size
      || expected.mtimeMs !== now.mtimeMs || expected.ctimeMs !== now.ctimeMs))) throw new Error(`清理节点已被替换或修改：${relative}`);
    return now;
  }

  function syncRootDirectory() {
    // POSIX rename/unlink durability requires the containing directory to be
    // flushed too. Windows does not expose directory fsync through Node; the
    // committed result file itself is reopened and flushed below on all hosts.
    if (process.platform === "win32") return;
    rootReady();
    const fd = fs.openSync(root, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0));
    try {
      if (!sameIdentity(pinnedRoot, fs.fstatSync(fd))) throw new Error("清理根目录已被替换");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }

  function writeExclusive(relative, value) {
    rootReady();
    if (checkedNode(relative)) throw new Error("已有待清理请求，请重启后再操作");
    const fd = fs.openSync(relativePath(relative), "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 2), "utf8");
      fs.fsyncSync(fd);
      const opened = fs.fstatSync(fd);
      const current = checkedNode(relative, "file");
      if (!opened.isFile() || opened.nlink !== 1 || !current || !sameIdentity(opened, current)) throw new Error("清理请求写入时被替换");
    } finally { fs.closeSync(fd); }
    syncRootDirectory();
    // A failed/partial write is deliberately retained: startup then fails closed,
    // rather than silently allowing another request to overwrite this ticket.
  }

  function writeResult(envelope) {
    validateResult(envelope);
    rootReady();
    const previous = checkedNode(RESULT, "file");
    const temporary = `${RESULT}.${randomUUID()}.tmp`;
    let owns = false;
    let temporaryStat;
    try {
      const fd = fs.openSync(relativePath(temporary), "wx", 0o600);
      owns = true;
      try {
        fs.writeFileSync(fd, JSON.stringify(envelope, null, 2), "utf8");
        fs.fsyncSync(fd);
        temporaryStat = fs.fstatSync(fd);
      } finally { fs.closeSync(fd); }
      assertUnchanged(temporary, temporaryStat);
      if (previous) assertUnchanged(RESULT, previous);
      else if (checkedNode(RESULT)) throw new Error("清理结果路径被占用");
      rootReady();
      fs.renameSync(relativePath(temporary), relativePath(RESULT));
      owns = false;
      const published = checkedNode(RESULT, "file");
      if (!published || !sameIdentity(temporaryStat, published)) throw new Error("清理结果原子记录失败");
      const committed = fs.openSync(relativePath(RESULT), fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
      try {
        if (!sameIdentity(published, fs.fstatSync(committed))) throw new Error("清理结果提交时被替换");
        fs.fsyncSync(committed);
      } finally { fs.closeSync(committed); }
      syncRootDirectory();
    } finally {
      if (owns && temporaryStat) {
        try { assertUnchanged(temporary, temporaryStat); fs.unlinkSync(relativePath(temporary)); }
        catch { /* Never remove a substituted temp file, or hide the real error. */ }
      }
    }
  }

  function consumePending(original) {
    assertUnchanged(PENDING, original);
    fs.unlinkSync(relativePath(PENDING));
    if (checkedNode(PENDING)) throw new Error("待清理请求未能安全消费，已阻止启动");
    syncRootDirectory();
  }

  function sourcePath(value, label, paths) {
    if (typeof value !== "string") throw new Error(`关键资料路径损坏：${label}`);
    if (value === "") return;
    let source = value;
    if (/^file:/i.test(source)) {
      try { source = fileURLToPath(source); } catch { throw new Error(`关键资料路径无效：${label}`); }
    }
    if (!path.isAbsolute(source) || source.includes("\0") || /^\\\\[?.]\\/.test(source)) throw new Error(`关键资料不是安全的绝对路径：${label}`);
    source = path.resolve(source);
    paths.add(source); // Protect the ORIGINAL lexical reference as well as aliases.
    const suffix = [];
    let existing = source;
    for (;;) {
      try { paths.add(path.resolve(fs.realpathSync(existing), ...suffix)); break; }
      catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw new Error(`无法核实作品路径，已停止清理：${label}`, { cause: error });
        const parent = path.dirname(existing);
        if (samePath(parent, existing)) break; // An offline volume still has lexical protection.
        suffix.unshift(path.basename(existing));
        existing = parent;
      }
    }
  }

  function gamePaths(items, paths) {
    for (const item of items) for (const field of ["executablePath", "installPath", "workingDirectory"]) sourcePath(item[field], `游戏 ${field}`, paths);
  }

  function readingPaths(items, paths) { for (const item of items) sourcePath(item.filePath, "阅读作品 filePath", paths); }

  function musicPaths(items, paths) {
    if (!Array.isArray(items) || items.some(item => !record(item) || typeof item.id !== "string" || !item.id)) throw new Error("本地音乐关键索引损坏，已停止清理");
    for (const item of items) {
      if (typeof item.filePath !== "string" || !item.filePath) throw new Error("本地音乐路径损坏，已停止清理");
      sourcePath(item.filePath, "本地音乐 filePath", paths);
    }
  }

  function validHistory(value, id) {
    if (!record(value) || value.format !== "reverie-vault-backup-history" || value.version !== 1 || !record(value.manifest)
      || value.manifest.id !== id || !isoDate(value.manifest.createdAt) || typeof value.manifest.reason !== "string"
      || !value.manifest.reason.trim() || value.manifest.reason.length > 128 || !record(value.payload)
      || value.payload.app !== "Reverie Vault" || value.payload.version !== 2 || value.payload.exportedAt !== value.manifest.createdAt
      || value.payload.contentPolicy !== "metadata-and-local-paths-only") return false;
    try { validateBackupCollections(value.payload.games, value.payload.readingItems); return true; }
    catch { return false; }
  }

  function protectedContent() {
    const paths = new Set();
    const warnings = [];
    const snapshots = [];
    const gamesRecord = readJson("library/games.json");
    const readingRecord = readJson("library/reading-items.json");
    const games = gamesRecord ? gamesRecord.value : [];
    const reading = readingRecord ? readingRecord.value : [];
    // Validate raw bytes, never a sanitized/compacted import representation.
    validateBackupCollections(games, reading);
    gamePaths(games, paths);
    readingPaths(reading, paths);
    const music = readJson("library/local-music.json");
    if (music) musicPaths(music.value, paths);
    const recovery = readJson("library/library-recovery.json");
    if (recovery) {
      if (!record(recovery.value)) throw new Error("资料恢复日志损坏，已停止清理");
      validateBackupCollections(recovery.value.games, recovery.value.readingItems);
      gamePaths(recovery.value.games, paths);
      readingPaths(recovery.value.readingItems, paths);
    }
    const trash = readJson("library/trash.json");
    if (trash) {
      if (!Array.isArray(trash.value)) throw new Error("回收站关键索引损坏，已停止清理");
      for (const entry of trash.value) {
        if (!record(entry) || !["games", "readingItems"].includes(entry.collection) || !record(entry.item)) throw new Error("回收站作品记录损坏，已停止清理");
        const games = entry.collection === "games" ? [entry.item] : [];
        const reading = entry.collection === "readingItems" ? [entry.item] : [];
        validateBackupCollections(games, reading);
        gamePaths(games, paths);
        readingPaths(reading, paths);
      }
    }
    if (checkedNode("library-backups", "directory")) {
      for (const name of fs.readdirSync(relativePath("library-backups")).sort()) {
        const match = SNAPSHOT.exec(name);
        if (!match) continue; // Unknown files and all migration copies stay put.
        const relative = `library-backups/${name}`;
        let snapshot;
        try { snapshot = readJson(relative); }
        catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          warnings.push(`保留损坏的历史快照：${name}`);
          continue;
        }
        if (!snapshot || !validHistory(snapshot.value, match[1])) {
          warnings.push(`保留未知或无效的历史快照：${name}`);
          continue;
        }
        // Do not compact or parseLibraryBackup() before reading source paths.
        gamePaths(snapshot.value.payload.games, paths);
        readingPaths(snapshot.value.payload.readingItems, paths);
        if (snapshot.value.payload.localMusic !== undefined) musicPaths(snapshot.value.payload.localMusic, paths);
        snapshots.push(relative);
      }
    }
    return { paths, snapshots, warnings };
  }

  function preflight(mode) {
    rootReady();
    const { paths, snapshots, warnings } = protectedContent();
    const targets = [
      ...CACHE_DIRS.map(relative => ({ relative, type: "directory" })),
      ...(mode === "reset" ? [...RESET_DIRS.map(relative => ({ relative, type: "directory" })),
        ...RESET_FILES.map(relative => ({ relative, type: "file" })), ...snapshots.map(relative => ({ relative, type: "file" }))] : [])
    ];
    for (const target of targets) for (const content of paths) {
      if (intersects(relativePath(target.relative), content)) throw new Error(`清理范围与真实作品路径相交（${target.relative}），已整体拒绝`);
    }
    const nodes = [];
    function visit(relative, expected, target) {
      if (!contains(relativePath(target.relative), relativePath(relative))) throw new Error("清理节点超出白名单树");
      const stat = checkedNode(relative, expected);
      if (!stat) return;
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(relativePath(relative)).sort()) visit(path.join(relative, name), undefined, target);
        assertUnchanged(relative, stat);
      }
      nodes.push({ relative, stat, target }); // children first, no recursive rm.
    }
    for (const target of targets) visit(target.relative, target.type, target);
    // Recheck every node after the ENTIRE scan before allowing the first unlink.
    for (const node of nodes) assertUnchanged(node.relative, node.stat);
    return { nodes, warnings };
  }

  function getInfo() {
    let pendingMode = null;
    let lastResult = null;
    if (rootReady(false)) {
      const pending = readPending();
      if (pending) pendingMode = validatePending(pending.value).mode;
      const previous = storedResult();
      if (previous) lastResult = structuredClone(previous.result);
    }
    return { directory: root, cacheItems: [...CACHE_LABELS], resetItems: [...RESET_LABELS], pendingMode, lastResult };
  }

  function schedule(mode, confirmation) {
    if (!isMode(mode)) throw new Error("清理模式必须为 cache 或 reset");
    if (confirmation !== CONFIRM[mode]) throw new Error(`请输入完整确认文字：${CONFIRM[mode]}`);
    rootReady();
    if (checkedNode(PENDING)) throw new Error("已有待清理请求，请重启后再操作");
    // Validate/read the old result BEFORE committing a ticket, so a damaged
    // result cannot make a successful schedule misleadingly report failure.
    const previous = storedResult();
    // The only size/tree scans are explicit scheduling and startup execution.
    preflight(mode);
    const ticket = { format: FORMAT, version: 1, id: randomUUID(), mode, confirmation, directory: root,
      rootIdentity: { ...pinnedRoot }, stagedAt: new Date().toISOString() };
    writeExclusive(PENDING, ticket);
    stagedId = ticket.id;
    return { directory: root, cacheItems: [...CACHE_LABELS], resetItems: [...RESET_LABELS], pendingMode: mode,
      lastResult: previous ? structuredClone(previous.result) : null };
  }

  function runPending() {
    // Compatibility-only existence probe: an old linked profile without an
    // explicit cleanup request must still start normally. This lstat may follow
    // parent links but never opens the ticket or grants permission to delete.
    // ANY existing leaf (including a link/directory) enters strict validation.
    if (!maybeStat(relativePath(PENDING))) return null;
    if (!rootReady(false)) return null;
    // A linked/special ticket cannot safely be consumed: THROW and stop startup.
    const ticketStat = checkedNode(PENDING, "file");
    if (!ticketStat) return null;
    let pending;
    let invalid;
    try { pending = validatePending(readPending().value); }
    catch (error) { invalid = error; }
    if (!invalid && pending.id === stagedId) return null;
    const requestId = pending?.id || randomUUID();
    const mode = isMode(pending?.mode) ? pending.mode : "cache";
    let previous;
    try { previous = storedResult(); }
    catch (error) {
      // A malformed JSON result can be replaced, but a linked/unreadable result
      // cannot. writeResult performs the final regular-file and boundary check.
      invalid ||= new Error(`历史清理结果无法核实，本次请求未执行：${error.message}`);
    }
    if (previous?.requestId === requestId) {
      // Crash after durable started record but before ticket consumption: never
      // replay, not even if no application data had yet been removed.
      consumePending(ticketStat);
      return structuredClone(previous.result);
    }
    const started = { mode, completedAt: new Date().toISOString(), deletedFiles: 0, deletedBytes: 0,
      warnings: ["清理请求已标记为开始；若操作中断，可能已部分清理，此旧请求不会在下次启动重复执行。"], success: false };
    const envelope = result => ({ format: FORMAT, version: 1, requestId, state: "finished", result });
    // BOTH must succeed before preflight or any application data deletion.
    // Failure here must propagate; the main process must not silently switch roots.
    writeResult({ ...envelope(started), state: "started" });
    consumePending(ticketStat);
    const result = { mode, completedAt: new Date().toISOString(), deletedFiles: 0, deletedBytes: 0, warnings: [], success: false };
    try {
      if (invalid) throw invalid;
      const plan = preflight(mode); // Re-read raw indices and links after restart.
      result.warnings.push(...plan.warnings);
      for (const node of plan.nodes) {
        if (!contains(relativePath(node.target.relative), relativePath(node.relative))) throw new Error("删除节点超出固定白名单");
        const current = assertUnchanged(node.relative, node.stat);
        if (current.isDirectory()) fs.rmdirSync(relativePath(node.relative));
        else {
          fs.unlinkSync(relativePath(node.relative));
          result.deletedFiles++;
          result.deletedBytes += current.size;
        }
      }
      result.success = true;
    } catch (error) {
      result.warnings.push(`${result.deletedFiles ? "部分清理失败" : "清理未完成（可能有空目录已清理）"}：${error.message}；已消费旧请求，不会重复执行。`);
    }
    result.completedAt = new Date().toISOString();
    try { writeResult(envelope(result)); }
    catch (error) {
      result.success = false;
      result.warnings.push(`最终结果无法持久化：${error.message}；已保留“开始/可能中断”失败记录且不会重放旧请求。`);
    }
    return structuredClone(result);
  }

  return { getInfo, schedule, runPending };
}

module.exports = { createAppCleanup };
