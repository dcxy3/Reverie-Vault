"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");

const MAX_REFERENCES = 20000;
const DEFAULT_CONCURRENCY = 32;
const MAX_CONCURRENCY = 64;
const FIELDS = Object.freeze({
  games: Object.freeze({ installPath: "directory", workingDirectory: "directory", executablePath: "file", coverPath: "file", backgroundPath: "file" }),
  readingItems: Object.freeze({ filePath: "either", coverPath: "file", coverUrl: "file" })
});
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isWindows = api => api.sep === "\\";

function pathApiFor(value) {
  if (/^[a-z]:/i.test(value) || value.startsWith("\\") || value.startsWith("//")) return path.win32;
  if (value.startsWith("/")) return path.posix;
  return process.platform === "win32" ? path.win32 : path;
}

function settings(options = {}) {
  if (!isRecord(options)) throw new TypeError("路径检查选项必须为对象");
  const api = options.pathApi;
  if (api !== undefined && (!api || !["\\", "/"].includes(api.sep)
    || ["normalize", "isAbsolute", "relative", "join", "parse"].some(key => typeof api[key] !== "function"))) {
    throw new TypeError("pathApi 必须为 Node path.win32 或 path.posix 兼容对象");
  }
  const stat = options.stat ?? fs.stat;
  if (typeof stat !== "function") throw new TypeError("stat 必须为异步函数");
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new RangeError(`concurrency 必须为 1 至 ${MAX_CONCURRENCY} 的整数`);
  }
  const maxReferences = options.maxReferences ?? MAX_REFERENCES;
  if (!Number.isSafeInteger(maxReferences) || maxReferences < 1 || maxReferences > MAX_REFERENCES) {
    throw new RangeError(`maxReferences 必须为 1 至 ${MAX_REFERENCES} 的整数`);
  }
  return { api, stat, concurrency, maxReferences };
}

// Keep the stored string intact. Only blank strings are trimmed for detection.
// URLs never cause network requests; file: URLs are decoded into local paths.
function localPath(value, forcedApi) {
  if (/^file:/i.test(value)) {
    const url = new URL(value);
    const api = forcedApi ?? (url.hostname || /^\/[a-z]:\//i.test(url.pathname) ? path.win32 : path.posix);
    return { local: fileURLToPath(url, { windows: isWindows(api) }), api, fileUrl: true };
  }
  if (!/^[a-z]:/i.test(value) && /^[a-z][a-z\d+.-]*:/i.test(value)) return null;
  return { local: value, api: forcedApi ?? pathApiFor(value), fileUrl: false };
}

function collectReferences(libraries, config) {
  if (!isRecord(libraries)) throw new TypeError("资料库必须为包含 games / readingItems 的对象");
  const references = [];
  let skipped = 0;
  let fieldCount = 0;
  let itemCount = 0;
  for (const [collection, fields] of Object.entries(FIELDS)) {
    const items = libraries[collection] ?? [];
    if (!Array.isArray(items)) throw new TypeError(`${collection} 必须为数组`);
    itemCount += items.length;
    if (itemCount > config.maxReferences) throw new RangeError(`资料库条目数量超过上限 ${config.maxReferences}`);
    const ids = new Set();
    for (const item of items) {
      if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim() || ids.has(item.id)
        || (item.title !== undefined && typeof item.title !== "string")) {
        throw new TypeError(`${collection} 条目必须具有唯一字符串 id 及字符串 title`);
      }
      ids.add(item.id);
      for (const [field, expectedType] of Object.entries(fields)) {
        const value = item[field];
        if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
          skipped++;
          continue;
        }
        if (typeof value !== "string") throw new TypeError(`${collection}.${field} 必须为路径字符串`);
        if (++fieldCount > config.maxReferences) throw new RangeError(`路径引用数量超过上限 ${config.maxReferences}`);
        let descriptor;
        try { descriptor = localPath(value, config.api); }
        catch { throw new TypeError(`${collection}.${field} 的本地 file URL 无效`); }
        if (!descriptor) { skipped++; continue; }
        references.push({ collection, itemId: item.id, title: item.title ?? "", field, value, expectedType, ...descriptor });
      }
    }
  }
  return { references, skipped };
}

function canonical(value, api) {
  let normalized = api.normalize(value);
  if (isWindows(api)) {
    const rootLength = api.parse(normalized).root.length;
    while (normalized.length > rootLength && normalized.endsWith("\\")) normalized = normalized.slice(0, -1);
    normalized = normalized.toLowerCase();
  }
  return `${api.sep}:${normalized}`;
}

async function statPaths(references, config) {
  const unique = new Map();
  for (const reference of references) {
    const key = canonical(reference.local, reference.api);
    if (!unique.has(key)) unique.set(key, reference.local);
  }
  const entries = [...unique];
  const results = new Map();
  let next = 0;
  async function worker() {
    while (next < entries.length) {
      const [key, filePath] = entries[next++];
      try {
        const stats = await config.stat(filePath);
        results.set(key, { exists: true, file: stats.isFile(), directory: stats.isDirectory() });
      } catch (error) {
        const code = typeof error?.code === "string" ? error.code : undefined;
        const missing = code === "ENOENT" || code === "ENOTDIR";
        results.set(key, {
          exists: false, status: missing ? "missing" : "unavailable", ...(code ? { code } : {}),
          message: missing ? "路径不存在或父路径不是目录" : `无法访问路径${code ? `（${code}）` : ""}：${error?.message || "未知文件系统错误"}`
        });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(config.concurrency, entries.length) }, worker));
  return results;
}

function referenceStatus(reference, results) {
  const result = results.get(canonical(reference.local, reference.api));
  if (!result.exists) return result;
  if ((reference.expectedType === "file" && !result.file)
    || (reference.expectedType === "directory" && !result.directory)
    || (reference.expectedType === "either" && !result.file && !result.directory)) {
    const expected = reference.expectedType === "directory" ? "目录" : reference.expectedType === "file" ? "文件" : "文件或目录";
    return { exists: true, status: "wrong-type", message: `路径类型不符，应为${expected}` };
  }
  return { exists: true, status: "healthy", message: "路径可访问且类型正确" };
}

function identity(reference) {
  return { collection: reference.collection, itemId: reference.itemId, title: reference.title, field: reference.field };
}

/**
 * Read-only, manual check: only stat registered local paths, never enumerate.
 * Counters are FIELD REFERENCES, not items or unique paths; skipped counts empty
 * and URL fields. options: stat(path), pathApi, concurrency (1..64, default 32),
 * maxReferences (1..20000; also bounds item count). Missing collections mean [].
 */
async function inspectLibraryPaths(libraries, options) {
  const config = settings(options);
  const { references, skipped } = collectReferences(libraries, config);
  const results = await statPaths(references, config);
  const issues = [];
  const counts = { checked: references.length, healthy: 0, missing: 0, unavailable: 0, wrongType: 0 };
  for (const reference of references) {
    const status = referenceStatus(reference, results);
    if (status.status === "healthy") { counts.healthy++; continue; }
    counts[status.status === "wrong-type" ? "wrongType" : status.status]++;
    issues.push({ ...identity(reference), path: reference.value, status: status.status, message: status.message,
      ...(status.code ? { code: status.code } : {}) });
  }
  return { ...counts, issues, skipped, uniquePaths: results.size };
}

function mappingRoots(mapping, config) {
  if (!isRecord(mapping)) throw new TypeError("目录映射必须为对象");
  for (const field of ["oldRoot", "newRoot"]) {
    if (typeof mapping[field] !== "string" || !mapping[field].trim() || mapping[field].includes("\0")
      || mapping[field].length > 32768 || /^file:/i.test(mapping[field])) {
      throw new TypeError(`${field} 必须为非空绝对本地目录路径`);
    }
  }
  const api = config.api ?? pathApiFor(mapping.oldRoot);
  const normalizeRoot = value => {
    let root = api.normalize(value);
    const minimum = api.parse(root).root.length;
    while (root.length > minimum && root.endsWith(api.sep)) root = root.slice(0, -1);
    return root;
  };
  const oldRoot = normalizeRoot(mapping.oldRoot);
  const newRoot = normalizeRoot(mapping.newRoot);
  for (const root of [oldRoot, newRoot]) {
    // win32.isAbsolute also accepts "\\folder"; reject drive-relative and
    // incomplete UNC roots so mapping never depends on a process current drive.
    const fullyQualified = !isWindows(api) || /^[a-z]:\\/i.test(root) || /^\\\\[^\\]+\\[^\\]+(?:\\|$)/.test(root);
    if (!api.isAbsolute(root) || !fullyQualified || (isWindows(api) && /^\\\\[?.]\\/.test(root))) {
      throw new TypeError("映射根目录必须为绝对本地路径（完整盘符或 UNC 共享），不能为 URL 或相对路径");
    }
  }
  if (canonical(oldRoot, api) === canonical(newRoot, api)) throw new Error("旧目录与新目录相同，无需映射");
  return { api, oldRoot, newRoot };
}

/**
 * A candidate is applicable only when exists && status === 'healthy'.
 * exists=true alone does NOT imply correct type. unavailable is exists=false
 * (existence could not be confirmed). Only NEW candidate paths are stat'ed.
 * This result is a snapshot, not authorization: main must re-run preview/stat
 * against its current libraries and compare exact oldPath before applying,
 * then preserve every other metadata/session/progress field while writing.
 * Neither operation mutates inputs, writes files, nor recursively traverses directories.
 */
async function previewPathMapping(libraries, mapping, options) {
  const config = settings(options);
  const { api, oldRoot, newRoot } = mappingRoots(mapping, config);
  const collected = collectReferences(libraries, config);
  const candidates = [];
  let skipped = collected.skipped;
  for (const reference of collected.references) {
    if (isWindows(reference.api) !== isWindows(api) || !api.isAbsolute(reference.local)) { skipped++; continue; }
    const relative = api.relative(oldRoot, api.normalize(reference.local));
    if (relative === ".." || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) { skipped++; continue; }
    const local = api.join(newRoot, relative);
    // Joining a validated relative suffix cannot escape the replacement root.
    const newPath = reference.fileUrl ? pathToFileURL(local, { windows: isWindows(api) }).href : local;
    candidates.push({ ...reference, oldPath: reference.value, newPath, local, api });
  }
  const results = await statPaths(candidates, config);
  let applicable = 0;
  const changes = candidates.map(reference => {
    const status = referenceStatus(reference, results);
    const canApply = status.exists && status.status === "healthy";
    if (canApply) applicable++;
    return { ...identity(reference), oldPath: reference.oldPath, newPath: reference.newPath,
      exists: status.exists, status: status.status, applicable: canApply, message: status.message,
      ...(status.code ? { code: status.code } : {}) };
  });
  return { oldRoot, newRoot, changes, skipped, checked: changes.length, applicable, uniquePaths: results.size };
}

module.exports = { inspectLibraryPaths, previewPathMapping };
