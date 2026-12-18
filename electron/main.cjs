const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, protocol, safeStorage, session, shell } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Readable } = require("node:stream");
const { spawn, execFile, fork } = require("node:child_process");
const yauzl = require("yauzl");
const { decodeTextBuffer } = require("./text-decoder.cjs");
const { createFileResponse, createPdfResponse } = require("./pdf-stream.cjs");
const { compactBackupReplacer, createBackupPayload, parseLibraryBackup } = require("./library-backup.cjs");
const { createBackupHistory } = require("./backup-history.cjs");
const { createLibraryStore, atomicWriteJson, readJson } = require("./library-store.cjs");
const { createLibraryTrash } = require("./library-trash.cjs");
const { createPathMaintenance } = require("./path-maintenance.cjs");
const { createStorageLocation } = require("./storage-location.cjs");
const { createAppCleanup } = require("./app-cleanup.cjs");
const { buildProcessQuery, parseProcessIds } = require("./process-monitor.cjs");
const { createReaderResourceUrls } = require("./reader-resources.cjs");
const { createReaderArchivePool } = require("./reader-archive-pool.cjs");

// Acquire the stable bootstrap-profile lock BEFORE selecting/migrating data.
// A second process must never copy a profile still owned by the first process.
if (typeof app.requestSingleInstanceLock === "function" && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
protocol.registerSchemesAsPrivileged([{
  scheme: "reverie-reader",
  privileges: { standard: true, secure: true, corsEnabled: true, supportFetchAPI: true, stream: true }
}]);

// Keep existing libraries and settings available after the visible product rename.
const legacyUserDataPath = path.join(app.getPath("appData"), "gal-launcher");
const reverieUserDataPath = path.join(app.getPath("appData"), "Reverie Vault");
const storageLocation = createStorageLocation({
  configPath: path.join(reverieUserDataPath, "storage-location.json"),
  defaultDirectory: fs.existsSync(legacyUserDataPath) ? legacyUserDataPath : reverieUserDataPath
});
const storageStartup = storageLocation.resolve();
fs.mkdirSync(storageStartup.directory, { recursive: true });
app.setPath("userData", storageStartup.directory);
const applicationDataRoot = app.getPath("userData");
const appCleanup = createAppCleanup({ directory: applicationDataRoot });
try {
  const result = appCleanup.runPending();
  if (result && !result.success) console.warn("应用数据清理未全部完成", result.warnings);
} catch (error) {
  // Never open a writable profile if an old reset request cannot be consumed:
  // the next startup must not replay that request over newly created data.
  dialog.showErrorBox?.("应用数据清理已被安全阻止", `${error.message}\n未切换数据目录。请检查目录权限，保留原文件后再试。`);
  app.exit?.(1);
  throw error;
}
app.setPath("sessionData", applicationDataRoot);
for (const [name, child] of [["temp", "temp"], ["logs", "logs"], ["crashDumps", "crash-dumps"]]) {
  const directory = path.join(applicationDataRoot, child);
  fs.mkdirSync(directory, { recursive: true });
  app.setPath(name, directory);
}

  const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);
  let mainWindow;
  const activePlaySessions = new Map();
  let pendingGameLaunches = 0;
  let relocationPending = false;
  let cleanupRestartPending = false;
  const readingWatchers = new Map();
  const readingWatchTimers = new Map();
  const readerResourceUrls = createReaderResourceUrls();
  const mangaArchivePool = createReaderArchivePool({
    openArchive: archivePath => yauzl.openPromise(archivePath, { autoClose: false, decodeStrings: true, validateEntrySizes: true })
  });
  let musicWorker = null;
  let musicRequestId = 0;
  const pendingMusicRequests = new Map();
  let neteaseSessionCookie = "";
  let musicSessionCache = null;
  let musicPlaylistCache = null;

  let musicWorkerRestart = null;
  let musicShuttingDown = false;

  function musicWorkerError(message, worker) {
    return Object.assign(new Error(message), { worker });
  }

  function rejectPendingMusicRequests(error, worker) {
    for (const [id, request] of pendingMusicRequests) {
      if (worker && request.worker !== worker) continue;
      clearTimeout(request.timer);
      pendingMusicRequests.delete(id);
      request.reject(error);
    }
  }

  function stopMusicWorker(worker, error) {
    if (musicWorker === worker) musicWorker = null;
    rejectPendingMusicRequests(error, worker);
    if (!worker.killed) { try { worker.kill(); } catch {} }
  }

  function ensureMusicWorker() {
    if (musicShuttingDown) throw new Error("应用正在退出");
    if (musicWorker?.connected && !musicWorker.killed) return musicWorker;
    if (musicWorker) stopMusicWorker(musicWorker, musicWorkerError("音乐服务已停止，请重试", musicWorker));
    const workerPath = path.join(__dirname, "music-worker.cjs");
    const worker = fork(workerPath, [], {
      windowsHide: true,
      silent: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NO_COLOR: "1", TEMP: app.getPath("temp"), TMP: app.getPath("temp"), TMPDIR: app.getPath("temp") }
    });
    musicWorker = worker;
    worker.on("message", (message) => {
      if (message?.type === "worker-error") {
        console.warn("[music-worker]", message.error);
        return;
      }
      const request = pendingMusicRequests.get(message?.id);
      if (!request || request.worker !== worker) return;
      clearTimeout(request.timer);
      pendingMusicRequests.delete(message.id);
      if (message.ok) request.resolve(message.result);
      else request.reject(new Error(message.error || "网易云音乐请求失败"));
    });
    worker.on("error", (error) => {
      stopMusicWorker(worker, musicWorkerError(`音乐服务启动失败：${error.message}`, worker));
    });
    worker.on("exit", (code) => {
      if (musicWorker === worker) musicWorker = null;
      rejectPendingMusicRequests(musicWorkerError(`音乐服务已停止（代码 ${code ?? "unknown"}），请重试`, worker), worker);
    });
    // The third-party module logs heavily during startup. Always drain stdout so its pipe cannot fill and stall it.
    worker.stdout?.on("data", () => undefined);
    worker.stderr?.on("data", (data) => console.warn("[music-worker]", String(data).trim()));
    return worker;
  }

  function restartMusicWorker(failedWorker) {
    if (musicShuttingDown) return Promise.reject(new Error("应用正在退出"));
    if (musicWorker && musicWorker !== failedWorker && musicWorker.connected && !musicWorker.killed) return Promise.resolve(musicWorker);
    if (!musicWorkerRestart) {
      // All requests rejected by one failed process share a single replacement.
      musicWorkerRestart = Promise.resolve().then(() => {
        if (musicWorker === failedWorker && failedWorker) stopMusicWorker(failedWorker, musicWorkerError("音乐服务已停止，请重试", failedWorker));
        return ensureMusicWorker();
      }).finally(() => { musicWorkerRestart = null; });
    }
    return musicWorkerRestart;
  }

  function callMusicApiOnce(method, args, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      let worker;
      try { worker = ensureMusicWorker(); } catch (error) { reject(error); return; }
      const id = ++musicRequestId;
      const timer = setTimeout(() => {
        stopMusicWorker(worker, musicWorkerError("网易云音乐请求超时，请检查网络后重试", worker));
      }, timeoutMs);
      pendingMusicRequests.set(id, { resolve, reject, timer, worker });
      try {
        worker.send({ id, method, args }, (error) => {
          if (error) stopMusicWorker(worker, musicWorkerError(`音乐服务启动失败：${error.message}`, worker));
        });
      } catch (error) {
        stopMusicWorker(worker, musicWorkerError(`音乐服务启动失败：${error.message}`, worker));
      }
    });
  }

  async function callMusicApi(method, args, timeoutMs = 20000) {
    try {
      return await callMusicApiOnce(method, args, timeoutMs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/音乐服务已停止|音乐服务启动失败|请求超时/.test(message)) throw error;
      await restartMusicWorker(error.worker);
      return callMusicApiOnce(method, args, timeoutMs);
    }
  }

  function musicAuthPath() {
    return path.join(app.getPath("userData"), "library", "netease-auth.json");
  }

  function readMusicCookie() {
    if (neteaseSessionCookie) return neteaseSessionCookie;
    try {
      if (!safeStorage.isEncryptionAvailable()) return "";
      const stored = JSON.parse(fs.readFileSync(musicAuthPath(), "utf8"));
      neteaseSessionCookie = safeStorage.decryptString(Buffer.from(stored.encryptedCookie, "base64"));
    } catch {
      neteaseSessionCookie = "";
    }
    return neteaseSessionCookie;
  }

  function writeMusicCookie(cookie) {
    musicSessionCache = null;
    musicPlaylistCache = null;
    neteaseSessionCookie = String(cookie || "");
    const authPath = musicAuthPath();
    if (!neteaseSessionCookie) {
      try { fs.unlinkSync(authPath); } catch {}
      return;
    }
    if (!safeStorage.isEncryptionAvailable()) return;
    fs.mkdirSync(path.dirname(authPath), { recursive: true });
    fs.writeFileSync(authPath, JSON.stringify({
      encryptedCookie: safeStorage.encryptString(neteaseSessionCookie).toString("base64")
    }), "utf8");
  }

  function musicBody(result) {
    let body = result?.body ?? result ?? {};
    while (body?.data && typeof body.data === "object" && !Array.isArray(body.data) && Object.keys(body).length <= 3 && body.data.code) body = body.data;
    return body;
  }

  function musicProfile(body) {
    const profile = body?.profile || body?.data?.profile || body?.account?.profile;
    if (!profile?.userId) return null;
    return { userId: String(profile.userId), nickname: String(profile.nickname || "网易云用户"), avatarUrl: String(profile.avatarUrl || "") };
  }

  async function getMusicSession() {
    if (musicSessionCache && Date.now() - musicSessionCache.cachedAt < 5 * 60 * 1000) return musicSessionCache.value;
    const cookie = readMusicCookie();
    if (!cookie) return { loggedIn: false };
    try {
      const body = musicBody(await callMusicApi("login_status", { cookie, timestamp: Date.now() }));
      const profile = musicProfile(body);
      if (!profile) return { loggedIn: false };
      const value = { loggedIn: true, profile };
      musicSessionCache = { cachedAt: Date.now(), value };
      return value;
    } catch {
      return { loggedIn: false };
    }
  }

  const domainQueues = new Map();
  function withDomainLimit(url, concurrency = 3, task) {
    const origin = new URL(url).origin;
    if (!domainQueues.has(origin)) {
      domainQueues.set(origin, { running: 0, queue: [] });
    }
    const queue = domainQueues.get(origin);
    return new Promise((resolve, reject) => {
      const run = async () => {
        queue.running++;
        try {
          resolve(await task());
        } catch (error) {
          reject(error);
        } finally {
          queue.running--;
          const next = queue.queue.shift();
          if (next) next();
        }
      };
      if (queue.running < concurrency) {
        run();
      } else {
        queue.queue.push(run);
      }
    });
  }

async function configureProxy(proxyPort) {
  if (!proxyPort) return;
  try {
    await session.defaultSession.setProxy({
      proxyRules: `http://127.0.0.1:${proxyPort}`,
      proxyBypassRules: "lzacg.cc,*.lzacg.cc,ossimg.nyaya.top,*.ossimg.nyaya.top,<local>"
    });
  } catch (err) {
    console.warn("[proxy] 代理配置失败，使用直连:", err.message);
  }
}

function issueMangaResourceUrl(resource) {
  return readerResourceUrls.issue(resource);
}

function clearReaderResources() {
  readerResourceUrls.clear();
  mangaArchivePool.clear();
}

function mangaImageMime(fileName) {
  const extension = path.extname(fileName).toLowerCase();
  return ({ ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp", ".avif": "image/avif" })[extension] || "application/octet-stream";
}

async function createArchiveImageResponse(resource) {
  const generation = mangaArchivePool.generation;
  const lease = await mangaArchivePool.acquire(resource.archivePath, generation);
  try {
    const entry = lease.entries.get(resource.entryName);
    if (!entry) { lease.release(); return new Response("Archive image not found", { status: 404 }); }
    const stream = await lease.zipFile.openReadStreamPromise(entry);
    // Keep the archive pinned until the Node stream is consumed, cancelled or
    // fails. Cache eviction/reader close cannot truncate an active response.
    stream.once("end", lease.release);
    stream.once("close", lease.release);
    stream.once("error", lease.release);
    if (generation !== mangaArchivePool.generation) {
      stream.destroy();
      lease.release();
      mangaArchivePool.assertCurrent(generation);
    }
    return new Response(Readable.toWeb(stream), {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
        "Content-Length": String(entry.uncompressedSize),
        "Content-Type": resource.mime
      }
    });
  } catch (error) {
    lease.release();
    throw error;
  }
}

function registerMangaResourceProtocol() {
  protocol.handle("reverie-reader", async (request) => {
    const resource = readerResourceUrls.resolve(request.url);
    if (!resource) return new Response("Reader resource not found", { status: 404 });
    try {
      if (resource.kind === "archive") return await createArchiveImageResponse(resource);
      if (!fs.existsSync(resource.filePath)) return new Response("Reader resource not found", { status: 404 });
      if (resource.mime === "application/pdf") return createPdfResponse(resource.filePath, request);
      return createFileResponse(resource.filePath, resource.mime, request);
    } catch (error) {
      console.warn("reader resource failed:", error.message);
      return new Response("Reader resource failed", { status: 500 });
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: "#121316",
    title: "Reverie Vault",
    icon: path.join(app.getAppPath(), "build", "electron-icon.png"),
    titleBarStyle: "hiddenInset",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // Register F12 to toggle DevTools (Ctrl+Shift+I doesn't work with autoHideMenuBar)
  mainWindow.webContents.on("before-input-event", (_event, input) => {
    if (input.key === "F11" && input.type === "keyDown") mainWindow.setFullScreen(!mainWindow.isFullScreen());
    if (input.key === "Escape" && input.type === "keyDown" && mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    if (input.key === "F12" && input.type === "keyDown") {
      mainWindow.webContents.toggleDevTools();
    }
  });

  const notifyFullscreenChanged = () => mainWindow.webContents.send("window:fullscreenChanged", { fullscreen: mainWindow.isFullScreen() });
  mainWindow.on("enter-full-screen", notifyFullscreenChanged);
  mainWindow.on("leave-full-screen", notifyFullscreenChanged);
  mainWindow.on("closed", clearReaderResources);

  if (isDev) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }
}

function dataPath() {
  const dir = path.join(app.getPath("userData"), "library");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "games.json");
}

function readingDataPath() {
  const dir = path.join(app.getPath("userData"), "library");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "reading-items.json");
}

function localMusicDataPath() {
  const dir = path.join(app.getPath("userData"), "library");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "local-music.json");
}

function readLocalMusicLibrary() {
  try {
    const tracks = JSON.parse(fs.readFileSync(localMusicDataPath(), "utf8"));
    return Array.isArray(tracks) ? tracks.filter((track) => track?.id && track?.filePath) : [];
  } catch {
    return [];
  }
}

function writeLocalMusicLibrary(tracks) {
  const safeTracks = Array.isArray(tracks) ? tracks : [];
  fs.writeFileSync(localMusicDataPath(), JSON.stringify(safeTracks, null, 2), "utf8");
  return safeTracks;
}

function publicLocalMusicTracks(tracks = readLocalMusicLibrary()) {
  return tracks.map((track) => ({ id: String(track.id), title: String(track.title || "未知歌曲"), format: String(track.format || "AUDIO") }));
}

function journalFile() {
  return path.join(app.getPath("userData"), "library", "play-session-journal.json");
}

function readJournal() {
  try {
    return JSON.parse(fs.readFileSync(journalFile(), "utf8"));
  } catch {
    return {};
  }
}

function journalAdd(gameId, sessionId, startedAt, startedMs) {
  const journal = readJournal();
  journal[sessionId] = { gameId, sessionId, startedAt, startedMs };
  writeJsonFile(journalFile(), journal);
}

function journalRemove(sessionId) {
  const journal = readJournal();
  delete journal[sessionId];
  writeJsonFile(journalFile(), journal);
}

function journalSnapshot(sessionId, seconds) {
  const journal = readJournal();
  if (journal[sessionId]) {
    journal[sessionId].snapshotSeconds = seconds;
    writeJsonFile(journalFile(), journal);
  }
}

const backupDirectory = path.join(app.getPath("userData"), "library-backups");
const settingsFile = path.join(app.getPath("userData"), "app-settings.json");
let lastAutomaticBackup = 0;
let backupWarning = "";
function readAppSettings() {
  const settings = readJson(settingsFile, { autoBackupEnabled: true, backupRetention: 10 });
  if (typeof settings.autoBackupEnabled !== "boolean" || !Number.isSafeInteger(settings.backupRetention) || settings.backupRetention < 3 || settings.backupRetention > 50) throw new Error("设置文件格式无效，未覆盖原文件");
  return { autoBackupEnabled: settings.autoBackupEnabled, backupRetention: settings.backupRetention };
}
const libraryStore = createLibraryStore({
  directory: path.join(app.getPath("userData"), "library"),
  onReadingChanged: configureReadingWatchers,
  beforeChange({ critical, reason }) {
    if (critical) {
      const snapshot = backupHistory.create(reason);
      backupWarning = snapshot?.warning || "";
      lastAutomaticBackup = Date.now();
      return;
    }
    if (Date.now() - lastAutomaticBackup < 60000) return;
    lastAutomaticBackup = Date.now();
    try {
      const snapshot = backupHistory.create(reason, { automatic: true });
      if (snapshot) backupWarning = snapshot.warning || "";
    } catch (error) {
      backupWarning = `自动备份失败：${error.message}`;
      console.warn(backupWarning);
    }
  }
});
const backupHistory = createBackupHistory({
  directory: backupDirectory, userDataDirectory: app.getPath("userData"),
  readCollections: () => libraryStore.read(), getSettings: readAppSettings
});
const libraryTrash = createLibraryTrash({ file: path.join(app.getPath("userData"), "library", "trash.json"), store: libraryStore });
function ensureMaintenanceAllowed() {
  if (cleanupRestartPending) throw new Error("即将重启清理应用数据，请稍候");
  if (relocationPending) throw new Error("即将重启迁移数据，请稍候");
  if (activePlaySessions.size || pendingGameLaunches) throw new Error("请先结束正在运行的游戏，再恢复、移除作品或修复路径");
}
function clearRestoredSessions(collections) {
  return { ...collections, games: collections.games.map(game => ({ ...game, currentSessionId: null, currentSessionStartedAt: null })) };
}
function readLibrary() { return libraryStore.read().games; }
function writeLibrary(games) { return libraryStore.saveGames(games); }
function readReadingLibrary() { return libraryStore.read().readingItems; }
function writeReadingLibrary(items) { return libraryStore.saveReadingItems(items); }
let normalizationInFlight = null;
function loadRuntimeLibraryState() {
  if (!normalizationInFlight) normalizationInFlight = Promise.resolve().then(async () => {
    await normalizeLibraryForRuntime(readLibrary());
    return libraryStore.read();
  }).finally(() => { normalizationInFlight = null; });
  return normalizationInFlight;
}

function configureReadingWatchers(items) {
  const wanted = new Map((Array.isArray(items) ? items : []).filter((item) => item?.id && item?.filePath).map((item) => [item.id, item]));
  for (const [itemId, watcher] of readingWatchers) {
    const item = wanted.get(itemId);
    if (item && watcher.sourcePath === item.filePath) continue;
    watcher.handle.close();
    clearTimeout(readingWatchTimers.get(itemId));
    readingWatchTimers.delete(itemId);
    readingWatchers.delete(itemId);
  }
  for (const [itemId, item] of wanted) {
    if (readingWatchers.has(itemId) || !fs.existsSync(item.filePath)) continue;
    const stat = fs.statSync(item.filePath);
    const watchPath = stat.isDirectory() ? item.filePath : path.dirname(item.filePath);
    try {
      const isDirectory = stat.isDirectory();
      const handle = fs.watch(watchPath, { recursive: isDirectory }, (_eventType, fileName) => {
        if (!isDirectory && fileName && path.resolve(watchPath, String(fileName)) !== path.resolve(item.filePath)) return;
        const extension = path.extname(String(fileName || "")).toLowerCase();
        const relevant = !fileName || (item.kind === "manga" ? [".pdf", ".cbz", ".zip", ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".avif"].includes(extension) : [".txt", ".md", ".markdown", ".epub", ".mobi", ".azw3", ".fb2"].includes(extension));
        if (!relevant) return;
        if (item.kind === "manga") {
          const changedPath = isDirectory && fileName ? path.resolve(watchPath, String(fileName)) : item.filePath;
          mangaArchivePool.invalidate(changedPath);
        }
        clearTimeout(readingWatchTimers.get(itemId));
        readingWatchTimers.set(itemId, setTimeout(() => {
          readingWatchTimers.delete(itemId);
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("reader:contentChanged", { itemId });
        }, 500));
      });
      handle.on("error", (error) => {
        console.warn("reading content watcher stopped:", item.filePath, error.message);
        handle.close();
        clearTimeout(readingWatchTimers.get(itemId));
        readingWatchTimers.delete(itemId);
        readingWatchers.delete(itemId);
      });
      readingWatchers.set(itemId, { sourcePath: item.filePath, handle });
    } catch (error) {
      console.warn("reading content watch failed:", item.filePath, error.message);
    }
  }
}


function assetDir(name) {
  const dir = path.join(app.getPath("userData"), "library", name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function isUsableProcessRoot(root) {
  if (!root) return false;
  const resolved = path.resolve(root);
  const parsed = path.parse(resolved);
  return resolved.length > parsed.root.length + 4;
}

function monitorRootForGame(game) {
  return game.installPath || game.workingDirectory || path.dirname(game.executablePath || "");
}

function runningProcessIdsUnder(root) {
  return new Promise((resolve) => {
    if (process.platform !== "win32" || !isUsableProcessRoot(root)) {
      resolve([]);
      return;
    }
    const script = buildProcessQuery(root);
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, timeout: 4500, maxBuffer: 1024 * 64 },
      (error, stdout) => {
        if (error) {
          resolve([]);
          return;
        }
        resolve(parseProcessIds(stdout));
      }
    );
  });
}

async function normalizeLibraryForRuntime(games) {
  if (!Array.isArray(games)) return [];
  const nowMs = Date.now();
  const journal = readJournal();
  let changed = false;
  let journalChanged = false;
  const normalized = [];
  const MAX_RECOVERY_SECONDS = 24 * 3600; // 24-hour cap for crash recovery

  for (const game of games) {
    const next = {
      ...game,
      playCount: Number.isFinite(game.playCount) ? game.playCount : 0,
      totalPlaySeconds: Number.isFinite(game.totalPlaySeconds) ? game.totalPlaySeconds : 0,
      currentSessionId: game.currentSessionId ?? null,
      currentSessionStartedAt: game.currentSessionStartedAt ?? null
    };

    if (next.currentSessionStartedAt) {
      const startedMs = new Date(next.currentSessionStartedAt).getTime();
      if (!Number.isFinite(startedMs)) {
        // Corrupt timestamp — clear session fields
        next.currentSessionId = null;
        next.currentSessionStartedAt = null;
        changed = true;
      } else {
        // Ensure sessionId exists
        if (!next.currentSessionId) {
          next.currentSessionId = crypto.randomUUID();
          changed = true;
        }

        // Only recover if a matching journal entry proves this was a real session
        const journalEntry = journal[next.currentSessionId];
        if (journalEntry) {
          const pids = await runningProcessIdsUnder(monitorRootForGame(next));
          if (pids.length > 0) {
            // Game still running — resume monitoring
            startPlaySession(next, next.currentSessionId, next.currentSessionStartedAt, null, startedMs);
          } else {
            // Crashed: prefer exact snapshot from before-quit, fall back to wall clock with 24h cap
            let recoveryDuration;
            if (typeof journalEntry.snapshotSeconds === "number" && journalEntry.snapshotSeconds >= 0) {
              recoveryDuration = Math.min(journalEntry.snapshotSeconds, MAX_RECOVERY_SECONDS);
            } else {
              const computedSeconds = Math.round((nowMs - startedMs) / 1000);
              recoveryDuration = Math.max(0, Math.min(computedSeconds, MAX_RECOVERY_SECONDS));
            }
            next.totalPlaySeconds += recoveryDuration;
            const sessions = Array.isArray(next.sessions) ? next.sessions : [];
            sessions.push({
              sessionId: next.currentSessionId,
              startedAt: next.currentSessionStartedAt,
              endedAt: new Date(nowMs).toISOString(),
              durationSeconds: recoveryDuration
            });
            next.sessions = sessions.slice(-50);
            next.currentSessionId = null;
            next.currentSessionStartedAt = null;
            changed = true;

            // Clean up journal entry
            delete journal[next.currentSessionId];
            journalChanged = true;
          }
        } else {
          // No journal entry — orphan session fields, just clear them
          next.currentSessionId = null;
          next.currentSessionStartedAt = null;
          changed = true;
        }
      }
    }

    normalized.push(next);
  }

  // Clean up stale journal entries that don't match any game
  for (const sid of Object.keys(journal)) {
    if (!normalized.some((g) => g.currentSessionId === sid)) {
      delete journal[sid];
      journalChanged = true;
    }
  }

  if (changed) writeLibrary(normalized);
  if (journalChanged) writeJsonFile(journalFile(), journal);
  return normalized;
}

function guessTitleFromPath(filePath) {
  const dir = path.dirname(filePath);
  const folder = path.basename(dir);
  const file = path.basename(filePath, path.extname(filePath));
  return folder && folder !== "." ? folder : file;
}

function readDirSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function walkFiles(root, depth = 2, limit = 3000) {
  const output = [];
  const ignoredDirs = new Set([
    "$recycle.bin",
    "node_modules",
    "save",
    "savedata",
    "patch",
    "htvoice",
    "dic",
    "cursor",
    "ptclpi"
  ]);

  function visit(dir, level) {
    if (level > depth || output.length >= limit) return;
    for (const entry of readDirSafe(dir)) {
      if (output.length >= limit) return;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name.toLowerCase())) visit(fullPath, level + 1);
        continue;
      }
      if (entry.isFile()) output.push(fullPath);
    }
  }

  visit(root, 0);
  return output;
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function readTextFile(filePath) {
  try {
    return decodeTextBuffer(fs.readFileSync(filePath)).text;
  } catch {
    return "";
  }
}

function normalizeTags(value) {
  if (Array.isArray(value)) return value.map(cleanText).filter(Boolean);
  return cleanText(value)
    .split(/[,，、/|]/)
    .map(cleanText)
    .filter(Boolean);
}

function imageDimensions(filePath) {
  if (/\.webp$/i.test(filePath)) {
    const webp = webpDimensions(filePath);
    if (webp.width && webp.height) return { ...webp, ratio: webp.width / webp.height };
  }
  try {
    const image = nativeImage.createFromPath(filePath);
    if (image.isEmpty()) return { width: 0, height: 0, ratio: 0 };
    const { width, height } = image.getSize();
    return { width, height, ratio: height ? width / height : 0 };
  } catch {
    return { width: 0, height: 0, ratio: 0 };
  }
}

function webpDimensions(filePath) {
  try {
    const buffer = fs.readFileSync(filePath);
    if (buffer.slice(0, 4).toString("ascii") !== "RIFF" || buffer.slice(8, 12).toString("ascii") !== "WEBP") {
      return { width: 0, height: 0 };
    }

    for (let offset = 12; offset < buffer.length - 16; ) {
      const chunk = buffer.slice(offset, offset + 4).toString("ascii");
      const size = buffer.readUInt32LE(offset + 4);
      if (chunk === "VP8X") {
        return {
          width: 1 + buffer.readUIntLE(offset + 12, 3),
          height: 1 + buffer.readUIntLE(offset + 15, 3)
        };
      }
      if (chunk === "VP8 ") {
        const start = offset + 8;
        const keyFrame = buffer.indexOf(Buffer.from([0x9d, 0x01, 0x2a]), start);
        if (keyFrame >= 0 && keyFrame + 7 < buffer.length) {
          return {
            width: buffer.readUInt16LE(keyFrame + 3) & 0x3fff,
            height: buffer.readUInt16LE(keyFrame + 5) & 0x3fff
          };
        }
      }
      if (chunk === "VP8L") {
        const bits = buffer.readUInt32LE(offset + 9);
        return {
          width: (bits & 0x3fff) + 1,
          height: ((bits >> 14) & 0x3fff) + 1
        };
      }
      offset += 8 + size + (size % 2);
    }
  } catch {}
  return { width: 0, height: 0 };
}

function scoreImage(filePath, mode) {
  const name = path.basename(filePath).toLowerCase();
  const parent = path.basename(path.dirname(filePath)).toLowerCase();
  const joined = `${parent}/${name}`;
  const badWords = ["icon", "logo", "button", "cursor", "config", "staff", "credit", "copyright", "uninst", "save", "thumbnail", "thumb", "caution", "warning", "group", "qq", "wechat", "readme", "manual", "交流群"];
  const coverWords = ["cover", "jacket", "package", "pkg", "poster", "パッケージ", "ジャケット"];
  const backgroundWords = ["mainvisual", "keyvisual", "kv", "background", "wallpaper", "hero", "ogp", "top", "メイン", "キービジュアル"];
  const dimensions = imageDimensions(filePath);
  const semanticWords = mode === "cover" ? coverWords : backgroundWords;
  const hasSemanticName = semanticWords.some((word) => joined.includes(word));
  let score = 0;

  for (const word of badWords) {
    if (joined.includes(word)) score -= 40;
  }
  for (const word of semanticWords) {
    if (joined.includes(word)) score += 38;
  }

  try {
    const size = fs.statSync(filePath).size;
    if (size < 80 * 1024) score -= 42;
    if (size > 250 * 1024) score += 10;
    if (size > 900 * 1024) score += 10;
  } catch {
    score -= 50;
  }

  if (dimensions.width < 360 || dimensions.height < 360) score -= 60;
  if (mode === "cover") {
    if (dimensions.ratio >= 0.55 && dimensions.ratio <= 0.9) score += 46;
    if (dimensions.ratio > 1.15) score -= 20;
    if (!hasSemanticName) score -= 34;
  } else {
    if (dimensions.ratio >= 1.35) score += 48;
    if (dimensions.width >= 1200 || dimensions.height >= 720) score += 20;
    if (dimensions.ratio < 1.1) score -= 44;
    if (/screenshot|sample|event|cg|ss[0-9_-]?|ev[0-9_-]?/i.test(joined)) score -= 38;
    if (!hasSemanticName) score -= 70;
  }

  if (/^(staff|banner|icon|logo|btn|cursor)\./i.test(name)) score -= 70;
  return score;
}

function pickBestImage(files, mode) {
  const images = files.filter((file) => /\.(png|jpe?g|webp|bmp)$/i.test(file));
  if (images.length === 0) return "";
  const best = images
    .map((file) => ({ file, score: scoreImage(file, mode) }))
    .sort((a, b) => b.score - a.score)[0];
  return best.score >= (mode === "cover" ? 58 : 70) ? best.file : "";
}

function scanRoots(installPath) {
  const roots = [installPath];
  const base = path.basename(installPath).toLowerCase();
  if (/patch|chs|cn|zh|汉化|補丁|补丁|ai翻译|translation/i.test(base)) {
    roots.push(path.dirname(installPath));
  }
  const parent = path.basename(path.dirname(installPath)).toLowerCase();
  if (/patch|chs|cn|zh|汉化|補丁|补丁|ai翻译|translation/i.test(parent)) {
    roots.push(path.dirname(path.dirname(installPath)));
  }
  return Array.from(new Set(roots)).filter((root) => root && fs.existsSync(root));
}

function readJsonMetadata(files) {
  const preferredNames = ["metadata", "game", "info", "vndb", "product"];
  const jsonFiles = files
    .filter((file) => path.extname(file).toLowerCase() === ".json")
    .sort((a, b) => {
      const an = path.basename(a, ".json").toLowerCase();
      const bn = path.basename(b, ".json").toLowerCase();
      return Number(preferredNames.some((key) => bn.includes(key))) - Number(preferredNames.some((key) => an.includes(key)));
    });

  for (const file of jsonFiles.slice(0, 8)) {
    try {
      const data = JSON.parse(readTextFile(file));
      const title = cleanText(data.title ?? data.name ?? data.productName ?? data.workTitle);
      const originalTitle = cleanText(data.originalTitle ?? data.original_title ?? data.japaneseTitle ?? data.jaTitle);
      const developer = cleanText(data.developer ?? data.brand ?? data.maker ?? data.circle ?? data.publisher);
      const releaseDate = cleanText(data.releaseDate ?? data.release_date ?? data.date ?? data.released);
      const description = cleanText(data.description ?? data.summary ?? data.story ?? data.introduction ?? data.intro);
      const tags = normalizeTags(data.tags ?? data.genres ?? data.genre);
      if (title || originalTitle || developer || releaseDate || description || tags.length) {
        return { title, originalTitle, developer, releaseDate, description, tags };
      }
    } catch {
      continue;
    }
  }

  return {};
}

function readXmlMetadata(files) {
  const startup = files.find((file) => /(^|[\\/])config[\\/]startup\.xml$/i.test(file));
  if (!startup) return {};
  const text = readTextFile(startup);
  const title = cleanText(text.match(/<title>([^<]+)<\/title>/i)?.[1]);
  return title ? { title } : {};
}

function readBootDfnMetadata(files) {
  const boot = files.find((file) => /(^|[\\/])boot\.dfn$/i.test(file));
  if (!boot) return {};
  const text = readTextFile(boot);
  const developer = cleanText(text.match(/^\s*brand\s+"([^"]+)"/m)?.[1]);
  const title = cleanText(text.match(/^\s*title\s+"([^"]+)"/m)?.[1]);
  return {
    developer: developer && !developer.includes("\uFFFD") ? developer : "",
    title: title && !title.includes("\uFFFD") ? title : ""
  };
}

function readTextMetadata(files, installPath) {
  const textFiles = files
    .filter((file) => /\.(txt|md)$/i.test(file))
    .filter((file) => path.dirname(file) === installPath)
    .filter((file) => /story|intro|introduction|summary|about|作品|紹介/i.test(path.basename(file)))
    .slice(0, 6);

  for (const file of textFiles) {
    const text = readTextFile(file)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/^[-=#*_\s]+$/.test(line))
      .slice(0, 18)
      .join("\n");

    if (/HTS Voice|MMDAgent|Copyright|DirectX|乱码|杀毒软件|补丁|免DVD|攻略/i.test(text)) continue;
    if (text.length > 24) return { description: text.slice(0, 520) };
  }

  return {};
}

function parseFolderMetadata(folderName) {
  const metadata = { title: folderName.replace(/[_-]?(chs|cn|zh|utf8|patch|步兵|无码)$/i, "") };
  const bracket = folderName.match(/^\s*[\[\(【](.+?)[\]\)】]\s*(.+)$/);
  if (bracket) {
    metadata.developer = bracket[1].trim();
    metadata.title = bracket[2].trim();
  }

  const parenSuffix = metadata.title.match(/^(.+?)\s*[\(（](.+?)[\)）]\s*$/);
  if (parenSuffix && !metadata.developer) {
    metadata.title = parenSuffix[1].trim();
    metadata.developer = parenSuffix[2].trim();
  }

  return metadata;
}

function scanGameMetadata(installPath, executablePath) {
  const files = scanRoots(installPath).flatMap((root) => walkFiles(root, 4, 2200));
  const folderMeta = parseFolderMetadata(path.basename(installPath));
  const jsonMeta = readJsonMetadata(files);
  const xmlMeta = readXmlMetadata(files);
  const bootMeta = readBootDfnMetadata(files);
  const textMeta = readTextMetadata(files, installPath);

  return {
    title: jsonMeta.title || xmlMeta.title || bootMeta.title || folderMeta.title || guessTitleFromPath(executablePath),
    originalTitle: jsonMeta.originalTitle || "",
    developer: jsonMeta.developer || bootMeta.developer || folderMeta.developer || "",
    releaseDate: jsonMeta.releaseDate || "",
    description: jsonMeta.description || textMeta.description || "",
    tags: jsonMeta.tags || [],
    coverPath: pickBestImage(files, "cover"),
    backgroundPath: pickBestImage(files, "background")
  };
}

function stripMarkup(text) {
  return cleanText(text)
    .replace(/\[url=[^\]]+\]/gi, "")
    .replace(/\[\/url\]/gi, "")
    .replace(/\[(?:spoiler|quote|i|b|u)\]/gi, "")
    .replace(/\[\/(?:spoiler|quote|i|b|u)\]/gi, "")
    .replace(/\r/g, "")
    .trim();
}

function normalizeSearchText(value) {
  return cleanText(value)
    .replace(/\.(exe|bat|cmd|lnk)$/i, "")
    .replace(/[_-]?(chs|cn|zh|utf8|patch|translation|crack|uncensor|ai|gemini|claude|deepseek|v\d+(?:\.\d+)*)/gi, " ")
    .replace(/\b(?:version|ver)\s*\d+(?:\.\d+)*\b/gi, " ")
    .replace(/[【】\[\]（）()]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();
}

function isGenericSearchText(value) {
  const text = normalizeSearchText(value);
  if (!text) return true;
  if (text.length < 3) return true;
  return new Set([
    "galgame",
    "game",
    "games",
    "visual novel",
    "visual novels",
    "新建文件夹",
    "汉化",
    "汉化补丁",
    "补丁",
    "patch",
    "crack",
    "setup",
    "start",
    "launcher",
    "launch",
    "boot",
    "config",
    "update",
    "siglusengine",
    "siglusengine chs",
    "siglusengine cn",
    "data"
  ]).has(text);
}

function collectTitleVariants(game) {
  const terms = [];
  const add = (v) => { if (v && typeof v === "string" && cleanText(v)) terms.push(cleanText(v)); };

  add(game.title);
  add(game.originalTitle);
  add(game.developer);
  add(path.basename(game.installPath || ""));
  add(path.basename(path.dirname(game.installPath || "")));
  add(path.basename(game.executablePath || "", path.extname(game.executablePath || "")));

  // VNDB-enriched metadata from "重搜资料"
  add(game.vndbTitle);
  add(game.vndbOriginalTitle);

  // Tags as extra context
  for (const tag of normalizeTags(game.tags || []).slice(0, 3)) {
    add(tag);
  }

  return Array.from(new Set(terms.filter(Boolean)));
}

function expandSearchAlias(query) {
  const output = [query];
  if (/sakuranotoki|sakura\s*no\s*toki|sakura\s*toki/i.test(query)) output.push("Sakura no Toki", "サクラノ刻", "樱之刻", "櫻之刻");
  if (/hokejyo|hokejo|hokenshitsu|joshu/i.test(query)) output.push("Hokenshitsu no Sensei to Shabondama Chuudoku no Joshu", "保健室のセンセーとシャボン玉中毒の助手", "保健室的老师与肥皂泡中毒的助手");
  if (/hungry\s+lamb|the\s+hungry\s+lamb/i.test(query)) output.push("饿殍", "明末千里行", "Hungry Lamb");
  if (/tenshi\s+sz|tenshi|angelic\s+chaos/i.test(query)) output.push("天使骚骚", "天使☆騒々", "Tenshi Souzou", "Angel Chaos");
  if (/nine\s+yukiiro|9\s+nine|yukiiro/i.test(query)) output.push("9-nine", "雪色雪花雪余痕");
  if (/dracu/i.test(query)) output.push("DRACU-RIOT", "德拉库里奥特");
  if (/hamidashi|creative/i.test(query)) output.push("常轨脱离Creative", "ハミダシクリエイティブ");
  if (/otome\s*domain/i.test(query)) output.push("少女领域", "オトメドメイン");
  if (/haison/i.test(query)) output.push("废村少女", "廃村少女");
  if (/limelight/i.test(query)) output.push("聚光灯下的青柠恋曲", "ライムライト");
  if (/nekonin|neko\s*nin/i.test(query)) output.push("猫忍之心", "NEKO-NIN");
  if (/amakano2plus|amakano2\s*plus/i.test(query)) output.push("甜蜜女友2+", "アマカノ2+");
  if (/amakano3/i.test(query)) output.push("甜蜜女友3", "アマカノ3");
  if (/amakano2pe|amakanop[e]?|amakano2/i.test(query)) output.push("甜蜜女友2", "アマカノ2");
  if (/anemoi/i.test(query)) output.push("anemoi");
  if (/\bwa\s*2\b|white\s*album\s*2|white\s*album2|bum2/i.test(query)) output.push("WHITE ALBUM2", "白色相簿2", "白色相簿 2");
  if (/tsukiniyori|tsuki\s*ni\s*yori|otome\s*no\s*sahou|近月|キンゲツ|つきに?より|tukiniyori/i.test(query)) output.push("Tsuki ni Yori Sou Otome no Sahou", "Tsuki ni Yorisou Otome no Sahou", "月に寄りそう乙女の作法", "近月少女的礼仪", "近月少女");
  return output;
}

function titleQueriesFor(game) {
  const variants = collectTitleVariants(game);
  // Apply hardcoded aliases only to the primary 2 variants
  const primary = variants.slice(0, 2).flatMap(expandSearchAlias);
  const rest = variants.slice(2).map(normalizeSearchText).filter((item) => !isGenericSearchText(item));
  return Array.from(new Set([...primary, ...rest].filter((item) => !isGenericSearchText(item)))).slice(0, 10);
}

function rawTitleQueriesFor(game) {
  const variants = collectTitleVariants(game);
  // Primary variants get alias expansion + dual raw/normalized forms
  const primary = variants.slice(0, 2).flatMap((item) => {
    const raw = cleanText(item).replace(/\.(exe|bat|cmd|lnk)$/i, "");
    return expandSearchAlias(raw).flatMap((q) => [q, normalizeSearchText(q)]);
  });
  // Secondary variants: just normalized form
  const secondary = variants.slice(2).map((item) => {
    const raw = cleanText(item).replace(/\.(exe|bat|cmd|lnk)$/i, "");
    return normalizeSearchText(raw);
  });
  return Array.from(new Set([...primary, ...secondary].filter((item) => !isGenericSearchText(item)))).slice(0, 16);
}

function similarity(a, b) {
  const left = normalizeSearchText(a);
  const right = normalizeSearchText(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const leftNumbers = left.match(/\d+/g) || [];
  const rightNumbers = right.match(/\d+/g) || [];
  const numberMismatch = leftNumbers.length > 0 && rightNumbers.length > 0 && leftNumbers.join(",") !== rightNumbers.join(",");
  const numberMissing = (leftNumbers.length > 0) !== (rightNumbers.length > 0);
  if (left.includes(right) || right.includes(left)) return numberMismatch || numberMissing ? 0.58 : 0.86;
  const leftParts = new Set(left.split(/\s+/).filter((part) => part.length >= 2));
  const rightParts = new Set(right.split(/\s+/).filter((part) => part.length >= 2));
  if (leftParts.size === 0 || rightParts.size === 0) return 0;
  let hit = 0;
  for (const part of leftParts) {
    if (rightParts.has(part)) hit += 1;
  }
  let score = hit / Math.max(leftParts.size, rightParts.size);
  if (numberMismatch) score -= 0.35;
  if (numberMissing) score -= 0.28;
  return Math.max(0, score);
}

function scoreVnCandidate(query, vn) {
  const titles = [vn.title, vn.alttitle, ...(vn.titles || []).flatMap((title) => [title.title, title.latin])].filter(Boolean);
  return Math.max(...titles.map((title) => similarity(query, title)), 0);
}

function stripHtml(text) {
  return stripMarkup(String(text || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
}

function isMostlyEnglish(text) {
  const value = cleanText(text);
  if (!value) return false;
  const latin = (value.match(/[A-Za-z]/g) || []).length;
  const cjk = (value.match(/[\u3400-\u9fff]/g) || []).length;
  return latin > 80 && latin > cjk * 4;
}

function hasCjk(text) {
  return /[\u3400-\u9fff]/.test(String(text || ""));
}

const vndbTagTranslations = new Map([
  ["ADV", "文字冒险"],
  ["High School", "高中"],
  ["University", "大学"],
  ["Drama", "剧情"],
  ["Romance", "恋爱"],
  ["Comedy", "喜剧"],
  ["Slice of Life", "日常"],
  ["Nakige", "泣系"],
  ["Utsuge", "郁系"],
  ["Pure Love Story", "纯爱"],
  ["Mystery", "悬疑"],
  ["Suspense", "悬念"],
  ["Supernatural", "超自然"],
  ["Fantasy", "幻想"],
  ["Action", "动作"],
  ["Multiple Endings", "多结局"],
  ["Male Protagonist", "男主角"],
  ["Female Protagonist", "女主角"],
  ["School Festival", "学园祭"],
  ["Musical Environment", "音乐"],
  ["Musician Heroine", "音乐人女主"],
  ["Insert Songs", "插入歌"],
  ["The Holiday Season", "节日季"],
  ["Other Perspectives", "多视角"],
  ["Childhood Friend Heroine", "青梅竹马"],
  ["Student Council", "学生会"],
  ["Club Activities", "社团活动"],
  ["Countryside", "乡村"],
  ["Urban", "都市"],
  ["Winter", "冬季"],
  ["Summer", "夏季"]
]);

async function translateToChinese(text) {
  const value = stripMarkup(text || "").replace(/\n{3,}/g, "\n\n").trim();
  if (!value) return value;
  if (hasCjk(value) && !/QUERY LENGTH LIMIT EXCEEDED|MAX ALLOWED QUERY/i.test(value)) return value;
  const chunks = [];
  for (let index = 0; index < value.length; index += 450) chunks.push(value.slice(index, index + 450));
  const translated = [];
  for (const chunk of chunks.slice(0, 2)) {
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(chunk)}`;
      const response = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(4000)
      });
      if (!response.ok) throw new Error(`translate ${response.status}`);
      const data = await response.json();
      translated.push((data[0] || []).map((part) => part[0]).join(""));
    } catch {
      try {
        const fallbackUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=en|zh-CN`;
        const fallback = await fetch(fallbackUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
          signal: AbortSignal.timeout(6000)
        });
        if (!fallback.ok) throw new Error(`fallback translate ${fallback.status}`);
        const data = await fallback.json();
        const text = String(data.responseData?.translatedText || "");
        translated.push(/QUERY LENGTH LIMIT EXCEEDED|MAX ALLOWED QUERY/i.test(text) ? chunk : text || chunk);
      } catch {
        translated.push(chunk);
      }
    }
  }
  return translated.join("\n").trim();
}

function pickVndbTags(vn) {
  return (vn.tags || [])
    .filter((tag) => tag.spoiler === 0)
    .filter((tag) => tag.category !== "ero")
    .filter((tag) => Number(tag.rating || 0) >= 1.7)
    .sort((a, b) => Number(b.rating || 0) - Number(a.rating || 0))
    .map((tag) => vndbTagTranslations.get(tag.name) || tag.name)
    .filter(Boolean)
    .filter((tag, index, list) => list.indexOf(tag) === index)
    .slice(0, 8);
}

function pickPreferredTitle(vn) {
  const titles = vn.titles || [];
  return (
    titles.find((title) => title.lang === "zh-Hans")?.title ||
    titles.find((title) => title.lang === "zh-Hant")?.title ||
    titles.find((title) => title.main)?.title ||
    vn.title ||
    ""
  );
}

const vndbSearchCache = new Map();

async function searchVndb(query) {
  const cacheKey = normalizeSearchText(query);
  const cached = vndbSearchCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < 30 * 60 * 1000) return cached.promise;

  const promise = fetchWithRetry("https://api.vndb.org/kana/vn", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filters: ["search", "=", query],
      fields: "id,title,alttitle,titles.title,titles.latin,titles.lang,titles.main,description,image.url,screenshots.url,screenshots.thumbnail,released,developers.name,tags.name,tags.rating,tags.spoiler,tags.category,extlinks.url,extlinks.label,extlinks.name",
      results: 5
    }),
    signal: AbortSignal.timeout(6000)
  }, 1).then(async (response) => {
    if (!response.ok) throw new Error(`VNDB ${response.status}`);
    return (await response.json()).results || [];
  });
  vndbSearchCache.set(cacheKey, { cachedAt: Date.now(), promise });
  promise.catch(() => vndbSearchCache.delete(cacheKey));
  return promise;
}

async function getVndbById(id) {
  if (!id) return null;
  const response = await fetchWithRetry("https://api.vndb.org/kana/vn", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filters: ["id", "=", id],
      fields: "id,title,alttitle,titles.title,titles.latin,titles.lang,titles.main,description,image.url,screenshots.url,screenshots.thumbnail,released,developers.name,tags.name,tags.rating,tags.spoiler,tags.category,extlinks.url,extlinks.label,extlinks.name",
      results: 1
    }),
    signal: AbortSignal.timeout(6000)
  }, 1);
  if (!response.ok) return null;
  return ((await response.json()).results || [])[0] || null;
}

async function downloadOnlineImage(url, id, dirName) {
  if (!url) return "";
  const ext = path.extname(new URL(url).pathname).toLowerCase() || ".jpg";
  const safeExt = [".jpg", ".jpeg", ".png", ".webp"].includes(ext) ? ext : ".jpg";
  const filePath = path.join(assetDir(dirName), `${id}${safeExt}`);
  if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) return filePath;

  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) return "";
  fs.writeFileSync(filePath, Buffer.from(await response.arrayBuffer()));
  return filePath;
}

async function enrichOnlineMetadata(game) {
  const candidates = await searchMetadataCandidates(game, "");
  const best = candidates[0];
  if (!best || best.confidence < 0.72) {
    return { confidence: best?.confidence || 0, source: "none" };
  }
  return hydrateMetadataCandidate(game, best);
}

async function searchMetadataCandidates(game, keyword = "") {
  const queries = keyword ? [keyword, ...titleQueriesFor({ ...game, title: keyword, originalTitle: keyword })] : titleQueriesFor(game);
  const matches = [];

  const uniqueQueries = Array.from(new Set(queries)).slice(0, 4);
  const settled = await Promise.allSettled(
    uniqueQueries.map((query) => searchVndb(query).then((results) => ({ query, results })))
  );
  for (const item of settled) {
    if (item.status !== "fulfilled") continue;
    for (const vn of item.value.results) {
      const confidence = scoreVnCandidate(item.value.query, vn);
      if (confidence >= 0.5) matches.push({ vn, confidence, query: item.value.query });
    }
  }

  const bestById = new Map();
  for (const match of matches.sort((a, b) => b.confidence - a.confidence)) {
    const existing = bestById.get(match.vn.id);
    if (!existing || match.confidence > existing.confidence) bestById.set(match.vn.id, match);
  }

  return Array.from(bestById.values())
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 8)
    .map(({ vn, confidence, query }) => ({
      source: "vndb",
      sourceId: vn.id,
      confidence,
      matchedQuery: query,
      title: pickPreferredTitle(vn),
      originalTitle: vn.alttitle || vn.title || "",
      developer: (vn.developers || []).map((item) => item.name).filter(Boolean).join(", "),
      releaseDate: vn.released || "",
      descriptionPreview: stripMarkup(vn.description || "").slice(0, 220),
      coverUrl: vn.image?.url || ""
    }));
}

async function hydrateMetadataCandidate(game, candidate) {
  const directMatch = await getVndbById(candidate.sourceId).catch(() => null);
  const vn = directMatch || (await searchVndb(candidate.title || "")).find((item) => item.id === candidate.sourceId);
  if (!vn) return { confidence: 0, source: "none" };
  const coverPath = vn.image?.url || "";
  let description = vn.description || "";
  try { description = await translateToChinese(vn.description || ""); } catch { /* translation timeout — use original */ }
  const title = pickPreferredTitle(vn);
  const developer = (vn.developers || []).map((item) => item.name).filter(Boolean).join(", ");

  return {
    source: "vndb",
    sourceId: vn.id,
    confidence: candidate.confidence || 0,
    title,
    originalTitle: vn.alttitle || vn.title || "",
    developer,
    releaseDate: vn.released || "",
    description,
    coverPath,
    backgroundPath: coverPath,
    tags: []
  };
}

function coverCandidateScore(filePath, sourceWeight = 0) {
  const dimensions = imageDimensions(filePath);
  if (!dimensions.width || !dimensions.height) return null;
  const { width, height, ratio } = dimensions;

  let tier = null;
  if (width >= 1024 && height >= 560 && ratio >= 1.18 && ratio <= 2.80) {
    tier = "landscape";
  } else if (width >= 400 && height >= 560 && ratio >= 0.50 && ratio < 1.18) {
    tier = "portrait";
  } else {
    return null;
  }

  const megapixels = (width * height) / 1_000_000;
  const name = path.basename(filePath).toLowerCase();
  let score = sourceWeight + Math.min(80, megapixels * 28);
  if (ratio >= 1.45 && ratio <= 1.95) score += 50;
  if (width >= 1280) score += 28;
  if (width >= 1920) score += 24;
  if (height >= 720) score += 18;
  if (/mainvisual|keyvisual|visual|kv|hero|background|wallpaper|ogp|top|main|official/i.test(name)) score += 28;
  // Reduced penalty for portrait (VNDB covers etc.)
  if (/cover|jacket|package|poster/i.test(name) && tier === "portrait") score -= 12;
  else if (/cover|jacket|package|poster|icon|logo|button|thumb|thumbnail|caution|warning|readme|manual|sprite/i.test(name)) score -= 60;
  if (/cg|ss|sample|event/i.test(name)) score -= 24;
  if (tier === "portrait") score -= 40;

  return { width, height, score };
}

function urlHintScore(url) {
  const value = decodeURIComponent(String(url || "")).toLowerCase();
  let score = 0;
  if (/keyvisual|mainvisual|main-visual|kv|mv|hero|mainimg|main_img|mainimage|topvisual|top_visual/i.test(value)) score += 80;
  if (/background|wallpaper|visual|ogp|twitter|top|bg/i.test(value)) score += 38;
  if (/1920|1600|1440|1366|1280|1080|720/i.test(value)) score += 26;
  if (/bnr|banner|logo|icon|button|btn|thumb|thumbnail|package|jacket|cover|poster/i.test(value)) score -= 70;
  if (/cg|sample|ss|screenshot|event|gallery|character|chara|face|stand|sprite/i.test(value)) score -= 48;
  return score;
}

function localCoverCandidates(game) {
  const roots = scanRoots(game.installPath || path.dirname(game.executablePath || ""));
  const files = roots.flatMap((root) => walkFiles(root, 4, 3500)).filter((file) => /\.(png|jpe?g|webp|bmp)$/i.test(file));
  return files
    .map((file) => {
      const scored = coverCandidateScore(file, 20);
      if (!scored) return null;
      return {
        id: crypto.createHash("sha1").update(file).digest("hex"),
        title: path.basename(file),
        source: "本地文件夹",
        path: file,
        width: scored.width,
        height: scored.height,
        score: scored.score,
        reason: "来自游戏目录"
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);
}

function existingCoverCandidate(game) {
  if (!game.backgroundPath || !fs.existsSync(game.backgroundPath)) return null;
  const scored = coverCandidateScore(game.backgroundPath, 120);
  if (!scored) return null;
  return {
    id: crypto.createHash("sha1").update(`current-background:${game.backgroundPath}`).digest("hex"),
    title: path.basename(game.backgroundPath),
    source: "当前横版图",
    path: game.backgroundPath,
    width: scored.width,
    height: scored.height,
    score: scored.score,
    reason: "已在主页中使用"
  };
}

function candidateFilePath(game, url, prefix) {
  const ext = path.extname(new URL(url).pathname).toLowerCase();
  const safeExt = [".jpg", ".jpeg", ".png", ".webp"].includes(ext) ? ext : ".jpg";
  const hash = crypto.createHash("sha1").update(url).digest("hex").slice(0, 14);
  return path.join(assetDir("cover-candidates"), `${game.id || "candidate"}-${prefix}-${hash}${safeExt}`);
}

function coverCacheKey(game) {
  const value = [
    game.id,
    game.title,
    game.originalTitle,
    game.developer,
    game.installPath,
    game.executablePath
  ].filter(Boolean).join("|");
  return crypto.createHash("sha1").update(value || "unknown").digest("hex");
}

function coverCachePath(game) {
  return path.join(assetDir("cover-candidate-cache"), `${coverCacheKey(game)}.json`);
}

function readCoverCandidateCache(game) {
  const payload = readJsonFile(coverCachePath(game), null);
  const currentAgeMs = Date.now() - new Date(payload?.updatedAt || 0).getTime();
  const current = payload?.version === 4 && Array.isArray(payload.candidates) && Number.isFinite(currentAgeMs) && currentAgeMs <= 24 * 60 * 60 * 1000
    ? payload.candidates
    : [];

  const legacy = [];
  const cacheDir = assetDir("cover-candidate-cache");
  const gamePrefix = `${game.id}-`;
  try {
    const files = fs.readdirSync(cacheDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => path.join(cacheDir, entry.name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
      .slice(0, 200);
    for (const filePath of files) {
      const oldPayload = readJsonFile(filePath, null);
      if (!Array.isArray(oldPayload?.candidates)) continue;
      const belongsToGame = oldPayload.candidates.some((candidate) => path.basename(String(candidate?.path || "")).startsWith(gamePrefix));
      if (belongsToGame) legacy.push(...oldPayload.candidates);
    }
  } catch {
    // Cache recovery is best-effort; a fresh online search remains available.
  }

  return mergeCoverCandidates([current, legacy])
    .filter((candidate) => candidate?.path && fs.existsSync(candidate.path))
    .slice(0, 24);
}

function writeCoverCandidateCache(game, candidates) {
  writeJsonFile(coverCachePath(game), {
    version: 4,
    updatedAt: new Date().toISOString(),
    gameId: game.id,
    candidates
  });
}

async function downloadCandidate(game, url, source, sourceWeight, reason) {
  if (!url) return null;
  const filePath = candidateFilePath(game, url, source.toLowerCase().replace(/[^a-z0-9]+/g, ""));
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
    const response = await withDomainLimit(url, 4, () => fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
      signal: AbortSignal.timeout(12000)
    }));
    if (!response.ok) { console.log(`[cover] ${source} download failed: HTTP ${response.status} — ${url.slice(0, 80)}`); return null; }
    fs.writeFileSync(filePath, Buffer.from(await response.arrayBuffer()));
  }

  const scored = coverCandidateScore(filePath, sourceWeight + urlHintScore(url));
  if (!scored) {
    if (!process.env.COVER_QUIET) {
      const dim = imageDimensions(filePath);
      console.log(`[cover] ${source} rejected: ${dim.width}x${dim.height} ratio=${dim.ratio?.toFixed(2)} (min 1024x560, ratio 1.18-2.8) — ${path.basename(filePath)}`);
    }
    return null;
  }
  return {
    id: crypto.createHash("sha1").update(`${source}:${url}`).digest("hex"),
    title: path.basename(filePath),
    source,
    path: filePath,
    width: scored.width,
    height: scored.height,
    score: scored.score,
    reason
  };
}

function coverSourcePriority(source) {
  const value = String(source || "");
  if (/Steam/i.test(value)) return 90;
  if (/官网|official/i.test(value)) return 72;
  if (/DLsite/i.test(value)) return 68;
  if (/2DFan/i.test(value)) return 52;
  if (/量子|Lzacg/i.test(value)) return 46;
  if (/本地|当前横版图/i.test(value)) return 38;
  if (/VNDB/i.test(value)) return 28;
  if (/Bangumi/i.test(value)) return 26;
  return 0;
}

function mergeCoverCandidates(candidateGroups) {
  const byPath = new Map();
  for (const candidate of candidateGroups.flat().filter(Boolean)) {
    const existing = byPath.get(candidate.path);
    if (!existing || candidate.score > existing.score) byPath.set(candidate.path, candidate);
  }
  return Array.from(byPath.values())
    .sort((a, b) => (b.score + coverSourcePriority(b.source)) - (a.score + coverSourcePriority(a.source)) || b.height * b.width - a.height * a.width)
    .slice(0, 24);
}

async function fetchWithRetry(url, options = {}, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, options);
      if (response.ok) return response;
      if (response.status >= 500 && attempt < retries) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1) + Math.random() * 400));
        continue;
      }
      return response;
    } catch (err) {
      if (options.signal?.aborted) throw err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1) + Math.random() * 400));
        continue;
      }
      throw err;
    }
  }
}

async function searchBangumi(query) {
  const response = await fetch("https://api.bgm.tv/v0/search/subjects", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 (local personal use)"
    },
    body: JSON.stringify({
      keyword: query,
      filter: { type: [4], nsfw: true },
      sort: "match"
    }),
    signal: AbortSignal.timeout(6000)
  });
  if (!response.ok) {
    console.log(`[bangumi] API error ${response.status} for "${query}": ${response.statusText}`);
    return [];
  }
  return (await response.json()).data || [];
}

function parseBangumiSearchItems(html, query) {
  const items = [];
  const blocks = html.match(/<li id=["']item_\d+["'][\s\S]*?<\/li>/gi) || [];
  for (const block of blocks) {
    const id = Number(block.match(/id=["']item_(\d+)["']/i)?.[1] || 0);
    if (!id) continue;
    const coverRaw = block.match(/<img[^>]+src=["']([^"']+)["'][^>]*class=["']cover["']/i)?.[1] || "";
    // Strip resize path segment /r/400/ to get original resolution
    const coverFull = coverRaw.replace(/\/r\/\d+\//, "/").replace(/^\/\//, "https://");
    const coverUrl = coverRaw ? new URL(coverFull, "https://bgm.tv").toString() : "";
    const title = stripHtml(block.match(/<a href=["']\/subject\/\d+["'][^>]*class=["']l["'][^>]*>([\s\S]*?)<\/a>/i)?.[1] || "");
    const subtitle = stripHtml(block.match(/<small class=["']grey["']>([\s\S]*?)<\/small>/i)?.[1] || "");
    const info = stripHtml(block.match(/<p class=["']info tip["']>([\s\S]*?)<\/p>/i)?.[1] || "");
    const score = Number(block.match(/<small class=["']fade["']>([\d.]+)<\/small>/i)?.[1] || 0);
    const scoreCount = Number((block.match(/(\d+)人评分/)?.[1] || "0").replace(/[^\d]/g, ""));
    const rank = Number(block.match(/Rank\s*<\/small>(\d+)/i)?.[1] || 0);
    const titleScore = Math.max(similarity(query, title), similarity(query, subtitle));
    const exact = [title, subtitle].some((value) => normalizeSearchText(value) === normalizeSearchText(query));
    const confidence = titleScore + (exact ? 0.45 : 0) + (scoreCount >= 20 ? 0.12 : 0);
    items.push({ id, title, subtitle, info, score, scoreCount, rank, coverUrl, confidence });
  }
  return items.sort((a, b) => b.confidence - a.confidence || b.scoreCount - a.scoreCount);
}

async function searchBangumiWeb(query) {
  const response = await fetch(`https://bgm.tv/subject_search/${encodeURIComponent(query)}?cat=4`, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
    signal: AbortSignal.timeout(9000)
  });
  if (!response.ok) {
    console.log(`[bangumi] web error ${response.status} for "${query}": ${response.statusText}`);
    return [];
  }
  const html = await response.text();
  const items = parseBangumiSearchItems(html, query);
  console.log(`[bangumi] web scrape "${query}": ${items.length} items found`);
  return items;
}

async function searchBangumiApiItems(query) {
  const results = await searchBangumi(query).catch((err) => {
    console.log(`[bangumi] API fetch error for "${query}": ${err.message}`);
    return [];
  });
  console.log(`[bangumi] API "${query}": ${results.length} items found`);
  return results
    .map((item) => {
      const titleScore = Math.max(similarity(query, item.name || ""), similarity(query, item.name_cn || ""));
      const exact = [item.name, item.name_cn].some((value) => normalizeSearchText(value) === normalizeSearchText(query));
      const scoreCount = Number(item.rating?.total || 0);
      return {
        id: item.id,
        title: item.name_cn || item.name || "",
        subtitle: item.name || "",
        info: item.date || "",
        score: Number(item.rating?.score || 0),
        scoreCount,
        rank: Number(item.rating?.rank || item.rank || 0),
        coverUrl: item.images?.large || item.images?.common || "",
        confidence: titleScore + (exact ? 0.45 : 0) + (scoreCount >= 20 ? 0.12 : 0)
      };
    })
    .sort((a, b) => b.confidence - a.confidence || b.scoreCount - a.scoreCount);
}

async function lookupBangumiRating(game) {
  const queries = rawTitleQueriesFor(game).slice(0, 8);
  console.log(`[bangumi] lookup "${game.title}" queries:`, queries);
  const settled = await Promise.allSettled(
    queries.flatMap((query) => [
      searchBangumiWeb(query).then((items) => ({ query, items, source: "web" })),
      searchBangumiApiItems(query).then((items) => ({ query, items, source: "api" }))
    ])
  );
  let best = null;
  for (const item of settled) {
    if (item.status !== "fulfilled") continue;
    for (const result of item.value.items.slice(0, 4)) {
      console.log(`[bangumi] candidate q="${item.value.query}" src=${item.value.source} title="${result.title}" score=${result.score} count=${result.scoreCount} confidence=${result.confidence.toFixed(3)}`);
      if (!best || result.confidence > best.confidence || (result.confidence === best.confidence && result.scoreCount > best.scoreCount)) {
        best = result;
      }
    }
  }

  if (!best || best.confidence < 0.72 || !best.score || best.scoreCount < 1) {
    const reason = !best ? "no results" : best.confidence < 0.72 ? `confidence ${best.confidence.toFixed(3)} < 0.72` : `score=${best.score} count=${best.scoreCount}`;
    console.log(`[bangumi] MISS for "${game.title}": ${reason}`);
    return { bgmScore: 0, bgmScoreCount: 0, bgmRank: 0, bgmId: 0, bgmRatingCheckedAt: new Date().toISOString() };
  }

  console.log(`[bangumi] HIT for "${game.title}": score=${best.score} count=${best.scoreCount} confidence=${best.confidence.toFixed(3)}`);
  return {
    bgmScore: best.score,
    bgmScoreCount: best.scoreCount,
    bgmRank: best.rank || 0,
    bgmId: best.id,
    bgmRatingCheckedAt: new Date().toISOString()
  };
}

function imageUrlsFromHtml(html, pageUrl) {
  const urls = [];
  const add = (value) => {
    if (!value) return;
    for (const part of String(value).split(",")) {
      const candidate = part.trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, "");
      if (!candidate || candidate.startsWith("data:")) continue;
      if (!/\.(?:png|jpe?g|webp)(?:[?#].*)?$/i.test(candidate)) continue;
      try {
        urls.push(new URL(candidate.replace(/&amp;/g, "&"), pageUrl).toString());
      } catch {}
    }
  };

  const patterns = [
    /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image|twitter:image:src)["'][^>]+content=["']([^"']+)["'][^>]*>/gi,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image|twitter:image:src)["'][^>]*>/gi,
    /<(?:img|source)[^>]+(?:src|data-src|data-original|data-lazy|srcset)=["']([^"']+)["'][^>]*>/gi,
    /url\((["']?)([^"')]+)\1\)/gi
  ];

  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      add(match[2] || match[1]);
    }
  }

  return Array.from(new Set(urls))
    .map((url) => ({ url, score: urlHintScore(url) }))
    .filter((item) => item.score > -40)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.url);
}

function contentHtmlFromLzacg(html) {
  const match = html.match(/<div class=["']article-content["'][\s\S]*?<div class=["']article-tags/);
  return match ? match[0] : html;
}

function lzacgImageUrlsFromArticle(html, pageUrl) {
  let content = contentHtmlFromLzacg(html);
  const screenshotIndex = content.search(/游戏截图|\u6e38\u620f\u622a\u56fe|wp-block-heading["'][^>]*>\s*游戏截图/i);
  if (screenshotIndex >= 0) content = content.slice(screenshotIndex);
  const urls = [];
  for (const match of content.matchAll(/<img[^>]+(?:src|data-src|data-original|data-lazy)=["']([^"']+)["'][^>]*>/gi)) {
    const raw = match[1];
    if (!raw || raw.startsWith("data:")) continue;
    if (/logo|log444o|avatar|emoji|150x150|icon|qrcode|wechat|qq|ads?|6735e10f1faf5|6687bf2ecf940/i.test(raw)) continue;
    try {
      urls.push(new URL(raw.replace(/&amp;/g, "&"), pageUrl).toString());
    } catch {}
  }
  return Array.from(new Set(urls)).slice(0, 8);
}

function lzacgArticlesFromSearch(html, query) {
  const articles = [];
  const seen = new Set();
  const titlePattern = /<a[^>]+href=["'](https:\/\/lzacg\.cc\/\d+)["'][^>]*>([\s\S]{0,240}?)<\/a>/gi;
  for (const match of html.matchAll(titlePattern)) {
    const url = match[1];
    if (seen.has(url)) continue;
    const title = stripMarkup(match[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
    if (!title || title.length < 4 || /新人必读|广告|合作|友情链接|TG|群/i.test(title)) continue;
    const score = Math.max(similarity(query, title), similarity(normalizeSearchText(query), normalizeSearchText(title)));
    if (score < 0.32) continue;
    seen.add(url);
    articles.push({ url, title, score });
  }

  for (const match of html.matchAll(/href=["'](https:\/\/lzacg\.cc\/\d+)["'][^>]*title=["']([^"']+)["']/gi)) {
    const url = match[1];
    if (seen.has(url)) continue;
    const title = stripMarkup(match[2]);
    if (!title || /新人必读|广告|合作|友情链接|TG|群/i.test(title)) continue;
    const score = Math.max(similarity(query, title), similarity(normalizeSearchText(query), normalizeSearchText(title)));
    if (score < 0.32) continue;
    seen.add(url);
    articles.push({ url, title, score });
  }

  return articles.sort((a, b) => b.score - a.score).slice(0, 4);
}

function lzacgArticlesFromCategory(html, query) {
  const articles = [];
  const seen = new Set();
  const cards = html.match(/<h2[\s\S]*?<\/h2>/gi) || [];
  for (const card of cards) {
    const link = card.match(/href=["'](https:\/\/lzacg\.cc\/\d+)["']/i)?.[1];
    if (!link || seen.has(link)) continue;
    const title = stripMarkup(card.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
    if (!title || title.length < 4 || /新人必读|广告|合作|友情链接|TG|群/i.test(title)) continue;
    const score = Math.max(similarity(query, title), similarity(normalizeSearchText(query), normalizeSearchText(title)));
    if (score < 0.30) continue;
    seen.add(link);
    articles.push({ url: link, title, score });
  }
  return articles;
}

const lzacgPageCache = new Map();

async function fetchLzacgPage(url, forceRefresh = false) {
  const cached = lzacgPageCache.get(url);
  if (!forceRefresh && cached && Date.now() - cached.cachedAt < 30 * 60 * 1000) return cached.promise;
  if (forceRefresh) lzacgPageCache.delete(url);
  const promise = withDomainLimit(url, 3, async () => {
    const response = await fetchWithRetry(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
      signal: AbortSignal.timeout(9000)
    }, 1);
    return response.ok ? response.text() : "";
  });
  lzacgPageCache.set(url, { cachedAt: Date.now(), promise });
  promise.then((html) => {
    // 网络环境切换或站点临时拒绝访问后，下一次搜索必须重新请求。
    if (!html) lzacgPageCache.delete(url);
  }, () => lzacgPageCache.delete(url));
  return promise;
}

async function searchLzacgArticles(query, categoryPageLimit = 1, forceRefresh = false) {
  const all = [];
  try {
    const searchUrl = `https://lzacg.cc/?s=${encodeURIComponent(query)}`;
    const html = await fetchLzacgPage(searchUrl, forceRefresh);
    if (html) all.push(...lzacgArticlesFromSearch(html, query));
  } catch (error) {
    console.warn("[cover] Lzacg search failed:", error.message?.slice(0, 80));
  }

  const categoryPages = [
    "https://lzacg.cc/category/galgame",
    ...Array.from({ length: Math.max(0, categoryPageLimit - 1) }, (_, index) => `https://lzacg.cc/category/galgame/page/${index + 2}`)
  ];
  const settled = await Promise.allSettled(
    categoryPages.map(async (url) => {
      const html = await fetchLzacgPage(url, forceRefresh);
      return html ? lzacgArticlesFromCategory(html, query) : [];
    })
  );
  for (const item of settled) {
    if (item.status === "fulfilled") all.push(...item.value);
  }

  const byUrl = new Map();
  for (const article of all) {
    const existing = byUrl.get(article.url);
    if (!existing || article.score > existing.score) byUrl.set(article.url, article);
  }
  return Array.from(byUrl.values()).sort((a, b) => b.score - a.score).slice(0, 4);
}

async function lzacgCandidatesForArticle(game, article) {
  try {
    const response = await withDomainLimit(article.url, 3, () => fetch(article.url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
      signal: AbortSignal.timeout(9000)
    }));
    if (!response.ok) return [];
    const urls = lzacgImageUrlsFromArticle(await response.text(), article.url);
    const settled = await Promise.allSettled(
      urls.slice(0, 6).map((url, index) =>
        downloadCandidate(game, url, "量子ACG", 132 + article.score * 26 - index * 6, `${article.title} 第 ${index + 1} 张图`)
      )
    );
    return settled.flatMap((item) => (item.status === "fulfilled" && item.value ? [item.value] : []));
  } catch (error) {
    console.warn("[cover] Lzacg article failed:", error.message?.slice(0, 80));
    return [];
  }
}

async function findLzacgCandidates(game, options = {}) {
  const baseQueries = rawTitleQueriesFor(game).slice(0, options.fast ? 6 : 8);
  const onlineQueries = [];
  if (!options.fast) {
    const vnSettled = await Promise.allSettled(baseQueries.slice(0, 4).map((query) => searchVndb(query)));
    for (const item of vnSettled) {
      if (item.status !== "fulfilled") continue;
      for (const vn of item.value.slice(0, 3)) {
        onlineQueries.push(vn.title, vn.alttitle, ...(vn.titles || []).flatMap((title) => [title.title, title.latin]));
      }
    }
  }
  const queries = Array.from(
    new Set([...baseQueries, ...onlineQueries].map(cleanText).filter((item) => !isGenericSearchText(item)).flatMap(expandSearchAlias))
  ).slice(0, options.fast ? 8 : 12);
  const searchSettled = await Promise.allSettled(queries.map((query) => searchLzacgArticles(query, options.fast ? 6 : 10, options.forceRefresh)));
  const articles = [];
  const seen = new Set();
  for (const item of searchSettled) {
    if (item.status !== "fulfilled") continue;
    for (const article of item.value) {
      if (seen.has(article.url)) continue;
      seen.add(article.url);
      articles.push(article);
    }
  }
  const articleSettled = await Promise.allSettled(
    articles.sort((a, b) => b.score - a.score).slice(0, 3).map((article) => lzacgCandidatesForArticle(game, article))
  );
  return articleSettled.flatMap((item) => (item.status === "fulfilled" ? item.value : []));
}

// --- DLsite ---

function dlsiteImageUrlsFromProduct(html, pageUrl) {
  const urls = [];
  // og:image
  const ogMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["'][^>]*>/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["'][^>]*>/i);
  if (ogMatch) urls.push(ogMatch[1]);
  // product images — look for img tags with modpub/img.dlsite.jp in src
  for (const match of html.matchAll(/<img[^>]+src=["']([^"']*img\.dlsite\.jp[^"']+)["'][^>]*>/gi)) {
    urls.push(match[1]);
  }
  for (const match of html.matchAll(/<img[^>]+data-src=["']([^"']*img\.dlsite\.jp[^"']+)["'][^>]*>/gi)) {
    urls.push(match[1]);
  }
  // normalize: strip resize suffixes to get original resolution
  return Array.from(new Set(urls)).map((raw) => {
    let u = raw.replace(/&amp;/g, "&");
    // Strip dimension suffixes: _240x240, _800x600 etc. before extension
    u = u.replace(/_(\d{2,4})x(\d{2,4})(?=\.(?:png|jpe?g|webp))/gi, "");
    // Strip common thumbnail type markers
    u = u.replace(/_(?:sam|thumb|small|mini|sq)(?=\.)/gi, "");
    try {
      return { url: new URL(u, pageUrl).toString(), score: urlHintScore(u) };
    } catch {
      return null;
    }
  }).filter(Boolean).filter((item) => item.score > -50).sort((a, b) => b.score - a.score).map((item) => item.url);
}

function searchDlsiteArticlesFromHtml(html, query) {
  const articles = [];
  const seen = new Set();
  // Match product links: /maniax/work/=/product_id/XXX.html or /work/=/product_id/XXX.html
  // Links have title attribute with the product name
  const linkPattern = /<a[^>]+href=["'](\/[^"']*\/work\/=\/product_id\/[^"'\s]+?)(?:\.html)?["'][^>]*>/gi;
  for (const match of html.matchAll(linkPattern)) {
    const rawLink = match[1];
    if (seen.has(rawLink) || /reviewlist/i.test(rawLink)) continue;
    seen.add(rawLink);
    // Prefer title attribute, fallback to link text
    const titleAttr = match[0].match(/title=["']([^"']+)["']/i);
    const title = titleAttr ? titleAttr[1].trim() : stripMarkup(match[0].replace(/<[^>]+>/g, " ")).trim();
    if (!title || title.length < 2) continue;
    const score = Math.max(similarity(query, title), similarity(normalizeSearchText(query), normalizeSearchText(title)));
    if (score < 0.12) continue;
    articles.push({ url: new URL(rawLink, "https://www.dlsite.com").toString(), title, score });
  }
  return articles.sort((a, b) => b.score - a.score).slice(0, 4);
}

async function searchDlsiteArticles(query) {
  const urls = [
    `https://www.dlsite.com/soft/search/?keyword=${encodeURIComponent(query)}`,
    `https://www.dlsite.com/maniax/fsr/=/keyword/${encodeURIComponent(query)}/`
  ];
  const settled = await Promise.allSettled(urls.map(async (url) => {
    try {
      const response = await withDomainLimit(url, 3, () => fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(10000)
      }));
      if (!response.ok) return [];
      return searchDlsiteArticlesFromHtml(await response.text(), query);
    } catch (error) {
      console.warn("[cover] DLsite search failed:", error.message?.slice(0, 80));
      return [];
    }
  }));
  const seen = new Set();
  const all = [];
  for (const item of settled) {
    if (item.status !== "fulfilled") continue;
    for (const article of item.value) {
      if (seen.has(article.url)) continue;
      seen.add(article.url);
      all.push(article);
    }
  }
  return all.sort((a, b) => b.score - a.score).slice(0, 4);
}

async function dlsiteCandidatesForProduct(game, article) {
  try {
    const response = await withDomainLimit(article.url, 3, () => fetch(article.url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
      signal: AbortSignal.timeout(10000)
    }));
    if (!response.ok) return [];
    const urls = dlsiteImageUrlsFromProduct(await response.text(), article.url);
    const settled = await Promise.allSettled(
      urls.slice(0, 6).map((url, index) =>
        downloadCandidate(game, url, "DLsite", 126 + article.score * 24 - index * 6, `${article.title} / DLsite`)
      )
    );
    return settled.flatMap((item) => (item.status === "fulfilled" && item.value ? [item.value] : []));
  } catch (error) {
    console.warn("[cover] DLsite product failed:", error.message?.slice(0, 80));
    return [];
  }
}

async function findDlsiteCandidates(game) {
  const queries = rawTitleQueriesFor(game).slice(0, 4);
  const searchSettled = await Promise.allSettled(queries.map((query) => searchDlsiteArticles(query)));
  const articles = [];
  const seen = new Set();
  for (const item of searchSettled) {
    if (item.status !== "fulfilled") continue;
    for (const article of item.value) {
      if (seen.has(article.url)) continue;
      seen.add(article.url);
      articles.push(article);
    }
  }
  const articleSettled = await Promise.allSettled(
    articles.sort((a, b) => b.score - a.score).slice(0, 2).map((article) => dlsiteCandidatesForProduct(game, article))
  );
  return articleSettled.flatMap((item) => (item.status === "fulfilled" ? item.value : []));
}

// --- 2DFan ---

function search2DFanSubjectsFromHtml(html, query) {
  const subjects = [];
  const seen = new Set();
  // Match subject item cards: /subjects/<id>
  const itemPattern = /<a[^>]+href=["'](\/subjects\/\d+[^"']*)["'][^>]*>/gi;
  for (const match of html.matchAll(itemPattern)) {
    const link = match[1];
    if (seen.has(link)) continue;
    seen.add(link);
    const ctx = html.slice(Math.max(0, match.index - 600), match.index + 1200);
    const titleMatch = ctx.match(/<a[^>]+href=["'][^"']*\/subjects\/[^"']+["'][^>]*>([\s\S]*?)<\/a>/i);
    const title = titleMatch ? stripMarkup(titleMatch[1]).trim() : "";
    if (!title) continue;
    const score = Math.max(similarity(query, title), similarity(normalizeSearchText(query), normalizeSearchText(title)));
    if (score < 0.15) continue;
    subjects.push({ url: new URL(link, "https://2dfan.com").toString(), title, score });
  }
  return subjects.sort((a, b) => b.score - a.score).slice(0, 4);
}

function twoDFanImageUrlsFromSubject(html, pageUrl) {
  const urls = [];
  // og:image
  const ogMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["'][^>]*>/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["'][^>]*>/i);
  if (ogMatch) urls.push(ogMatch[1]);
  // subject cover / gallery images — narrow to likely cover containers
  const coverSection = html.match(/<div[^>]+class=["'][^"']*cover[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || html;
  for (const match of coverSection.matchAll(/<img[^>]+(?:src|data-src|data-original)=["']([^"']+)["'][^>]*>/gi)) {
    urls.push(match[1]);
  }
  // fallback: page-wide img tags if cover section didn't yield
  if (urls.length < 2) {
    for (const match of html.matchAll(/<img[^>]+(?:src|data-src|data-original)=["']([^"']+)["'][^>]*>/gi)) {
      urls.push(match[1]);
    }
  }
  return Array.from(new Set(urls)).map((raw) => {
    let u = raw.replace(/&amp;/g, "&");
    // Strip 2DFan resize suffixes to get original
    u = u.replace(/[!?]large/, "").replace(/[!?]medium/, "").replace(/[!?]small/, "").replace(/_\d+x\d+\./, ".");
    try {
      return { url: new URL(u, pageUrl).toString(), score: urlHintScore(u) };
    } catch {
      return null;
    }
  }).filter(Boolean).filter((item) => item.score > -50).sort((a, b) => b.score - a.score).map((item) => item.url);
}

function search2DFanSubjectsFromJson(data, query) {
  // Rails JSON search responses can be: array, {subjects: [...]}, {data: [...]}, {results: [...]}
  const items = Array.isArray(data) ? data
    : data.subjects || data.data || data.results || data.items || [];
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const id = item.id || item.slug;
    const name = item.name || item.title || item.name_cn || "";
    if (!id || !name) return null;
    const url = `https://2dfan.com/subjects/${id}`;
    const score = Math.max(similarity(query, name), similarity(normalizeSearchText(query), normalizeSearchText(name)));
    if (score < 0.15) return null;
    return { url, title: name, score };
  }).filter(Boolean).sort((a, b) => b.score - a.score).slice(0, 4);
}

async function search2DFanSubjects(query) {
  // 2DFan uses Rails UJS AJAX for search, so the HTML page may be an empty shell.
  // Try multiple URL formats: .json variant first, then HTML.
  const encoded = encodeURIComponent(query);
  const urls = [
    { url: `https://2dfan.com/subjects/search.json?q=${encoded}`, type: "json" },
    { url: `https://2dfan.com/subjects/search?q=${encoded}`, type: "html" }
  ];

  const settled = await Promise.allSettled(urls.map(async ({ url, type }) => {
    try {
      const response = await withDomainLimit(url, 3, () => fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          "Accept": type === "json" ? "application/json" : "text/html"
        },
        signal: AbortSignal.timeout(10000)
      }));
      if (!response.ok) return [];
      if (type === "json") {
        const data = await response.json().catch(() => null);
        if (!data) return [];
        // Rails JSON responses typically have subjects array or results
        return search2DFanSubjectsFromJson(data, query);
      }
      return search2DFanSubjectsFromHtml(await response.text(), query);
    } catch (error) {
      console.warn("[cover] 2DFan search failed:", error.message?.slice(0, 80));
      return [];
    }
  }));

  const seen = new Set();
  const all = [];
  for (const item of settled) {
    if (item.status !== "fulfilled") continue;
    for (const subject of item.value) {
      if (seen.has(subject.url)) continue;
      seen.add(subject.url);
      all.push(subject);
    }
  }
  return all.sort((a, b) => b.score - a.score).slice(0, 4);
}

async function twoDFanCandidatesForSubject(game, subject) {
  try {
    const response = await withDomainLimit(subject.url, 3, () => fetch(subject.url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
      signal: AbortSignal.timeout(10000)
    }));
    if (!response.ok) return [];
    const urls = twoDFanImageUrlsFromSubject(await response.text(), subject.url);
    const settled = await Promise.allSettled(
      urls.slice(0, 6).map((url, index) =>
        downloadCandidate(game, url, "2DFan", 118 + subject.score * 22 - index * 4, `${subject.title} / 2DFan`)
      )
    );
    return settled.flatMap((item) => (item.status === "fulfilled" && item.value ? [item.value] : []));
  } catch (error) {
    console.warn("[cover] 2DFan subject failed:", error.message?.slice(0, 80));
    return [];
  }
}

async function find2DFanCandidates(game) {
  const queries = rawTitleQueriesFor(game).slice(0, 4);
  const searchSettled = await Promise.allSettled(queries.map((query) => search2DFanSubjects(query)));
  const subjects = [];
  const seen = new Set();
  for (const item of searchSettled) {
    if (item.status !== "fulfilled") continue;
    for (const subject of item.value) {
      if (seen.has(subject.url)) continue;
      seen.add(subject.url);
      subjects.push(subject);
    }
  }
  const subjectSettled = await Promise.allSettled(
    subjects.sort((a, b) => b.score - a.score).slice(0, 2).map((subject) => twoDFanCandidatesForSubject(game, subject))
  );
  return subjectSettled.flatMap((item) => (item.status === "fulfilled" ? item.value : []));
}

async function findVndbScreenshotCandidates(game) {
  const queries = titleQueriesFor(game).slice(0, 6);
  const settled = await Promise.allSettled(queries.map((query) => searchVndb(query).then((results) => ({ query, results }))));
  const matches = [];
  for (const item of settled) {
    if (item.status !== "fulfilled") continue;
    for (const vn of item.value.results.slice(0, 5)) {
      const confidence = scoreVnCandidate(item.value.query, vn);
      if (confidence >= 0.58) matches.push({ vn, confidence, query: item.value.query });
    }
  }

  const bestById = new Map();
  for (const match of matches.sort((a, b) => b.confidence - a.confidence)) {
    const existing = bestById.get(match.vn.id);
    if (!existing || match.confidence > existing.confidence) bestById.set(match.vn.id, match);
  }

  const downloads = [];
  for (const { vn, confidence } of Array.from(bestById.values()).slice(0, 3)) {
    const urls = Array.from(new Set((vn.screenshots || []).flatMap((shot) => shot.url ? [shot.url] : []).filter(Boolean)));
    for (const [index, url] of urls.slice(0, 10).entries()) {
      downloads.push(downloadCandidate(game, url, "VNDB截图", 116 + confidence * 22 - index * 2, `${vn.title || vn.id} / ${vn.id}`));
    }
  }

  const results = await Promise.allSettled(downloads);
  return results.flatMap((item) => (item.status === "fulfilled" && item.value ? [item.value] : []));
}

  async function findVndbImageCandidates(game) {
    const queries = titleQueriesFor(game).slice(0, 6);
    const settled = await Promise.allSettled(queries.map((query) => searchVndb(query).then((results) => ({ query, results }))));
    const downloads = [];
    const seen = new Set();
    for (const item of settled) {
      if (item.status !== "fulfilled") continue;
      for (const vn of item.value.results.slice(0, 3)) {
        const confidence = scoreVnCandidate(item.value.query, vn);
        if (confidence < 0.60 || !vn.image?.url || seen.has(vn.image.url)) continue;
        seen.add(vn.image.url);
        downloads.push(downloadCandidate(game, vn.image.url, "VNDB封面", 62 + confidence * 12, `${vn.title || vn.id} / ${vn.id}`));
      }
    }
    const results = await Promise.allSettled(downloads.slice(0, 6));
    return results.flatMap((item) => (item.status === "fulfilled" && item.value ? [item.value] : []));
  }

  async function findVndbOfficialCandidates(game) {
    const queries = titleQueriesFor(game).slice(0, 4);
    const settled = await Promise.allSettled(queries.map((query) => searchVndb(query).then((results) => ({ query, results }))));
    const links = [];
    const seenVn = new Set();
    for (const item of settled) {
      if (item.status !== "fulfilled") continue;
      for (const vn of item.value.results.slice(0, 3)) {
        if (seenVn.has(vn.id)) continue;
        const confidence = scoreVnCandidate(item.value.query, vn);
        if (confidence < 0.72) continue;
        seenVn.add(vn.id);
        for (const link of vn.extlinks || []) {
          const url = String(link.url || "");
          const label = `${link.label || ""} ${link.name || ""}`;
          if (!/^https?:\/\//i.test(url)) continue;
          if (/official|website|homepage|公式|官网|product|steam/i.test(label) || /steam|dlsite|fanza|dmm|yuzu|key|august|sprite|citrus/i.test(url)) {
            links.push(url);
          }
        }
      }
    }

    const settledPages = await Promise.allSettled(
      Array.from(new Set(links)).slice(0, 4).map((url) => officialImageCandidatesFromPage(game, url, 0))
    );
    return settledPages.flatMap((item) => (item.status === "fulfilled" ? item.value : []));
  }

  async function findBangumiCoverCandidates(game) {
    const queries = rawTitleQueriesFor(game).slice(0, 4);
    const settled = await Promise.allSettled(
      queries.map((query) => searchBangumiWeb(query).then((items) => ({ query, items })))
    );
    const downloads = [];
    const seen = new Set();
    let totalFound = 0;
    let confFiltered = 0;
    for (const item of settled) {
      if (item.status !== "fulfilled") continue;
      for (const result of item.value.items.slice(0, 3)) {
        totalFound++;
        if (result.confidence < 0.55 || !result.coverUrl || seen.has(result.coverUrl)) {
          if (result.confidence < 0.55) confFiltered++;
          continue;
        }
        seen.add(result.coverUrl);
        downloads.push(downloadCandidate(game, result.coverUrl, "Bangumi", 86 + result.confidence * 28, `${result.title || result.subtitle} / bgm ${result.id}`));
      }
    }

    const results = await Promise.allSettled(downloads.slice(0, 4));
    const passed = results.filter((item) => item.status === "fulfilled" && item.value).length;
    if (!process.env.COVER_QUIET) {
      console.log(`[cover:${game.title.slice(0, 20)}] Bangumi: ${settled.filter((s) => s.status === "fulfilled").length}/${queries.length} queries ok, ${totalFound} items (${confFiltered} low-conf), ${downloads.length} downloaded, ${passed} passed quality`);
    }
    return results.flatMap((item) => (item.status === "fulfilled" && item.value ? [item.value] : []));
  }

  async function findSteamCandidates(game) {
    const queries = rawTitleQueriesFor(game)
      .filter((q) => q.length >= 3)
      .slice(0, 4);
    const appMatches = [];
    const searchResults = await Promise.allSettled(
      queries.map(async (query) => {
        const response = await fetchWithRetry(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query)}&l=english&cc=us`, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
          signal: AbortSignal.timeout(6000)
        }, 1);
        if (!response.ok) return [];
        const data = await response.json();
        const matches = [];
        for (const item of (data.items || []).slice(0, 6)) {
          const confidence = similarity(query, item.name || "");
          if (confidence >= 0.45) matches.push({ appid: item.id, name: item.name, confidence, query });
        }
        return matches;
      })
    );
    for (const result of searchResults) {
      if (result.status === "fulfilled") {
        appMatches.push(...result.value);
      } else {
        console.warn("[cover] Steam search failed:", result.reason?.message?.slice(0, 80));
      }
    }

    if (!process.env.COVER_QUIET) {
      console.log(`[cover:${game.title.slice(0, 20)}] Steam: ${queries.length} queries, ${appMatches.length} app matches`);
    }

    const bestByApp = new Map();
    for (const match of appMatches.sort((a, b) => b.confidence - a.confidence)) {
      if (!bestByApp.has(match.appid)) bestByApp.set(match.appid, match);
    }

    const downloads = [];
    const detailResults = await Promise.allSettled(Array.from(bestByApp.values()).slice(0, 3).map(async (match) => {
      try {
        const response = await fetch(`https://store.steampowered.com/api/appdetails?appids=${match.appid}&filters=basic,screenshots`, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
          signal: AbortSignal.timeout(7000)
        });
        if (!response.ok) return [];
        const details = (await response.json())?.[match.appid]?.data;
        if (!details) return [];
        const urls = [
          `https://cdn.cloudflare.steamstatic.com/steam/apps/${match.appid}/library_hero.jpg`,
          ...(details.screenshots || []).map((shot) => shot.path_full)
        ].filter(Boolean);
        const candidates = [];
        for (const [index, url] of Array.from(new Set(urls)).slice(0, 10).entries()) {
          const isLibraryAsset = /library_hero/i.test(url);
          const weight = (isLibraryAsset ? 148 : 122) + match.confidence * 38 - index * 2;
          candidates.push(downloadCandidate(game, url, "Steam", weight, `${details.name || match.name} / Steam ${match.appid}`));
        }
        return candidates;
      } catch (error) {
        console.warn("[cover] Steam details failed:", error.message?.slice(0, 80));
        return [];
      }
    }));
    for (const result of detailResults) {
      if (result.status === "fulfilled") downloads.push(...result.value);
    }

    const results = await Promise.allSettled(downloads);
    const passed = results.filter((item) => item.status === "fulfilled" && item.value).length;
    if (!process.env.COVER_QUIET) {
      console.log(`[cover:${game.title.slice(0, 20)}] Steam: ${downloads.length} downloaded, ${passed} passed quality`);
    }
    return results.flatMap((item) => (item.status === "fulfilled" && item.value ? [item.value] : []));
  }

  function officialLinksFromHtml(html, pageUrl) {
  let base;
  try {
    base = new URL(pageUrl);
  } catch {
    return [];
  }
  const links = [];
  for (const match of html.matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>/gi)) {
    try {
      const url = new URL(match[1].replace(/&amp;/g, "&"), pageUrl);
      if (url.origin !== base.origin) continue;
      const value = url.toString().toLowerCase();
      if (/product|index|top|special|visual|download|wallpaper|main|gallery|illust|character|wp_/.test(value)) links.push(url.toString());
    } catch {}
  }
  return Array.from(new Set(links)).slice(0, 6);
}

async function officialImageCandidatesFromPage(game, pageUrl, depth = 1, visited = new Set()) {
  if (visited.has(pageUrl) || visited.size >= 8) return [];
  visited.add(pageUrl);
  try {
    const response = await withDomainLimit(pageUrl, 3, () => fetch(pageUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
      signal: AbortSignal.timeout(6000)
    }));
    if (!response.ok) return [];
    const html = await response.text();
    const urls = imageUrlsFromHtml(html, pageUrl);
    const settled = await Promise.allSettled(
      urls.slice(0, 10).map((url) => downloadCandidate(game, url, "官网", 105, pageUrl))
    );
    const candidates = settled.flatMap((item) => (item.status === "fulfilled" && item.value ? [item.value] : []));
    if (depth <= 0 || candidates.some((item) => item.width >= 1280 && item.height >= 650 && item.score >= 170)) return candidates;

    const linkSettled = await Promise.allSettled(
      officialLinksFromHtml(html, pageUrl).map((url) => officialImageCandidatesFromPage(game, url, depth - 1, visited))
    );
    for (const item of linkSettled) {
      if (item.status === "fulfilled") candidates.push(...item.value);
    }
    return candidates;
  } catch (error) {
    console.warn("[cover] official site failed:", error.message?.slice(0, 80));
    return [];
  }
}

async function bangumiOfficialLinks(query) {
  const output = [];
  const results = await searchBangumi(query).catch(() => []);
  for (const item of results.slice(0, 3)) {
    const titleScore = Math.max(similarity(query, item.name || ""), similarity(query, item.name_cn || ""));
    if (titleScore < 0.55) continue;
    try {
      const response = await fetch(`https://api.bgm.tv/v0/subjects/${item.id}`, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 (local personal use)" },
        signal: AbortSignal.timeout(6000)
      });
      if (!response.ok) continue;
      const subject = await response.json();
      for (const info of subject.infobox || []) {
        const name = String(info.key || info.name || "");
        if (!/官网|官方网站|official|website|homepage|hp/i.test(name)) continue;
        const values = Array.isArray(info.value) ? info.value : [info.value];
        for (const value of values) {
          const text = typeof value === "object" ? value?.v || value?.url || value?.value : value;
          if (/^https?:\/\//i.test(String(text || ""))) output.push(String(text));
        }
      }
    } catch {}
  }
  return Array.from(new Set(output));
}

async function findCoverCandidates(game, forceRefresh = false) {
  const cached = readCoverCandidateCache(game);
  if (!forceRefresh && cached.length >= 16) return cached;

  const localCandidates = [
    ...cached,
    existingCoverCandidate(game)
  ].filter(Boolean);

  const sourceLabels = ["Steam", "Lzacg", "VNDB(screenshot)", "VNDB(image)", "Bangumi"];
  const fastResults = await Promise.allSettled([
    findSteamCandidates(game),
    findLzacgCandidates(game, { fast: true, forceRefresh }),
    findVndbScreenshotCandidates(game),
    findVndbImageCandidates(game),
    findBangumiCoverCandidates(game)
  ]);
  const fastGroups = fastResults.map((result) =>
    result.status === "fulfilled" && Array.isArray(result.value) ? result.value : []
  );
  if (!process.env.COVER_QUIET) {
    for (let i = 0; i < fastResults.length; i++) {
      const status = fastResults[i].status;
      const count = fastGroups[i].length;
      console.log(`[cover:${game.title.slice(0, 20)}] ${sourceLabels[i]}: ${status} → ${count} candidates`);
    }
  }
  let candidates = mergeCoverCandidates([localCandidates, ...fastGroups]);

  const strongCount = candidates.filter((item) => item.score >= 168 && item.width >= 1024).length;
  if (!process.env.COVER_QUIET) {
    console.log(`[cover:${game.title.slice(0, 20)}] Phase 1 total: ${candidates.length} (strong: ${strongCount}) → Phase 2: ${candidates.length < 16 ? "triggered" : "skipped"}`);
  }
  if (candidates.length < 16) {
    const slowLabels = ["DLsite", "2DFan", "VNDB(official)"];
    const slowResults = await Promise.allSettled([
      findDlsiteCandidates(game),
      find2DFanCandidates(game),
      findVndbOfficialCandidates(game)
    ]);
    const slowGroups = slowResults.map((result) =>
      result.status === "fulfilled" && Array.isArray(result.value) ? result.value : []
    );
    if (!process.env.COVER_QUIET) {
      for (let i = 0; i < slowResults.length; i++) {
        console.log(`[cover:${game.title.slice(0, 20)}] ${slowLabels[i]}: ${slowResults[i].status} → ${slowGroups[i].length} candidates`);
      }
    }
    candidates = mergeCoverCandidates([candidates, ...slowGroups]);
  }

  if (candidates.length) writeCoverCandidateCache(game, candidates);
  return candidates;
}

ipcMain.handle("library:load", async () => (await loadRuntimeLibraryState()).games);
ipcMain.handle("library:loadState", () => loadRuntimeLibraryState());
function runtimeStorageStatus() {
  return { ...storageLocation.getStatus(), directory: applicationDataRoot, ...(storageStartup.migrationWarning ? { migrationWarning: storageStartup.migrationWarning } : {}) };
}
ipcMain.handle("cleanup:getInfo", () => appCleanup.getInfo());
ipcMain.handle("cleanup:request", (_event, mode, confirmation, revision) => {
  ensureMaintenanceAllowed();
  libraryStore.assertRevision(revision);
  if (storageLocation.getStatus().restartRequired) throw new Error("请先完成存储位置迁移，再清理应用数据");
  const info = appCleanup.schedule(mode, confirmation);
  cleanupRestartPending = true;
  setTimeout(() => { app.relaunch(); app.quit(); }, 250);
  return info;
});
ipcMain.handle("cleanup:exportBackup", async () => {
  ensureMaintenanceAllowed();
  const result = await dialog.showSaveDialog(mainWindow, {
    title: "重置前导出资料备份（请选择应用数据目录之外的位置）",
    defaultPath: `reverie-vault-before-reset-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
    filters: [{ name: "JSON", extensions: ["json"] }]
  });
  if (result.canceled || !result.filePath) return "";
  ensureMaintenanceAllowed();
  const target = path.resolve(result.filePath);
  const relative = path.relative(applicationDataRoot, target);
  if (!path.isAbsolute(result.filePath) || path.extname(target).toLowerCase() !== ".json") throw new Error("请选择绝对路径下的 JSON 备份文件");
  if (relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) throw new Error("备份必须保存在当前应用数据目录之外，否则重置时可能被清除");
  // A directory junction must not disguise a backup destination inside the
  // profile that the user is about to reset. The picker supplies an existing parent.
  const physicalRoot = fs.realpathSync(applicationDataRoot);
  const physicalTarget = path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
  const physicalRelative = path.relative(physicalRoot, physicalTarget);
  if (physicalRelative === "" || (physicalRelative !== ".." && !physicalRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(physicalRelative))) throw new Error("备份位置实际位于应用数据目录内，请选择其他磁盘目录");
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("不能将重置备份写入链接或特殊文件");
  }
  const current = libraryStore.read();
  atomicWriteJson(target, createBackupPayload(current.games, current.readingItems));
  return target;
});
ipcMain.handle("storage:get", () => runtimeStorageStatus());
ipcMain.handle("storage:openFolder", async () => {
  const error = await shell.openPath(applicationDataRoot);
  if (error) throw new Error(error);
});
ipcMain.handle("storage:relocate", (_event, newDirectory, revision) => {
  ensureMaintenanceAllowed();
  libraryStore.assertRevision(revision);
  backupHistory.create("切换应用数据目录前的安全备份");
  storageLocation.stage(newDirectory);
  relocationPending = true;
  setTimeout(() => { app.relaunch(); app.quit(); }, 250);
  return runtimeStorageStatus();
});
ipcMain.handle("settings:get", () => ({ ...readAppSettings(), backupDirectory, backupWarning }));
ipcMain.handle("settings:save", (_event, patch) => {
  if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).some(key => !["autoBackupEnabled", "backupRetention"].includes(key))) throw new Error("设置参数无效");
  const next = { ...readAppSettings(), ...patch };
  if (typeof next.autoBackupEnabled !== "boolean" || !Number.isSafeInteger(next.backupRetention) || next.backupRetention < 3 || next.backupRetention > 50) throw new Error("备份保留数量应为 3 至 50 的整数");
  atomicWriteJson(settingsFile, next);
  return { ...next, backupDirectory, backupWarning };
});
const pathMaintenance = createPathMaintenance({ store: libraryStore, ensureAllowed: ensureMaintenanceAllowed });
ipcMain.handle("paths:inspect", () => pathMaintenance.inspect());
ipcMain.handle("paths:preview", (_event, oldRoot, newRoot) => pathMaintenance.preview(oldRoot, newRoot));
ipcMain.handle("paths:apply", (_event, token, revision) => pathMaintenance.apply(token, revision));
ipcMain.handle("trash:list", () => libraryTrash.list());
ipcMain.handle("trash:move", (_event, collection, itemId, revision) => {
  ensureMaintenanceAllowed();
  return libraryTrash.move(collection, itemId, revision);
});
ipcMain.handle("trash:restore", (_event, id, revision) => {
  ensureMaintenanceAllowed();
  return libraryTrash.restore(id, revision);
});
ipcMain.handle("trash:purge", (_event, id) => libraryTrash.purge(id));
ipcMain.handle("trash:clear", () => libraryTrash.clear());
ipcMain.handle("backup:list", () => backupHistory.list());
ipcMain.handle("backup:create", () => backupHistory.create("手动备份"));
ipcMain.handle("backup:preview", (_event, id) => backupHistory.preview(id));
ipcMain.handle("backup:restore", (_event, id, revision) => {
  ensureMaintenanceAllowed();
  libraryStore.assertRevision(revision);
  const current = libraryStore.read();
  const parsed = parseLibraryBackup(backupHistory.read(id), current.readingItems);
  return libraryStore.replace(clearRestoredSessions(parsed), { revision, reason: "恢复历史版本前的安全备份" });
});
ipcMain.handle("backup:openFolder", async () => {
  fs.mkdirSync(backupDirectory, { recursive: true });
  const error = await shell.openPath(backupDirectory);
  if (error) throw new Error(error);
});

ipcMain.handle("window:toggleFullscreen", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.setFullScreen(!mainWindow.isFullScreen());
  return mainWindow.isFullScreen();
});

ipcMain.handle("window:openCiallo", () => shell.openExternal("https://ciallo.cc/"));

ipcMain.handle("window:readCialloAudio", () => {
  const audioPath = path.join(app.getAppPath(), "ciallo.mp3");
  if (!fs.existsSync(audioPath)) throw new Error("Ciallo audio file was not found");
  const data = fs.readFileSync(audioPath);
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
});

ipcMain.handle("music:loadLocalLibrary", () => publicLocalMusicTracks());

ipcMain.handle("music:pickLocalTracks", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "导入本地音乐",
    properties: ["openFile", "multiSelections"],
    filters: [
      { name: "音频文件", extensions: ["mp3", "flac", "wav", "m4a", "aac", "ogg", "opus", "wma"] },
      { name: "所有文件", extensions: ["*"] }
    ]
  });
  if (result.canceled) return publicLocalMusicTracks();
  const existing = readLocalMusicLibrary();
  const byPath = new Map(existing.map((track) => [path.resolve(track.filePath).toLocaleLowerCase("zh-CN"), track]));
  for (const filePath of result.filePaths) {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) continue;
    const resolvedPath = path.resolve(filePath);
    const pathKey = resolvedPath.toLocaleLowerCase("zh-CN");
    if (byPath.has(pathKey)) continue;
    const extension = path.extname(resolvedPath);
    byPath.set(pathKey, {
      id: crypto.createHash("sha256").update(resolvedPath).digest("hex").slice(0, 24),
      title: path.basename(resolvedPath, extension),
      format: extension.replace(/^\./, "").toUpperCase() || "AUDIO",
      filePath: resolvedPath,
      importedAt: new Date().toISOString()
    });
  }
  const tracks = Array.from(byPath.values());
  writeLocalMusicLibrary(tracks);
  return publicLocalMusicTracks(tracks);
});

ipcMain.handle("music:removeLocalTrack", (_event, id) => {
  const tracks = readLocalMusicLibrary().filter((track) => track.id !== String(id));
  writeLocalMusicLibrary(tracks);
  return publicLocalMusicTracks(tracks);
});

ipcMain.handle("music:readLocalTrack", (_event, id) => {
  const track = readLocalMusicLibrary().find((item) => item.id === String(id));
  if (!track || !fs.existsSync(track.filePath)) throw new Error("本地音乐文件已被移动或删除");
  const stat = fs.statSync(track.filePath);
  if (!stat.isFile()) throw new Error("本地音乐路径不是文件");
  const mimeTypes = {
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg; codecs=opus",
    ".wma": "audio/x-ms-wma"
  };
  const data = fs.readFileSync(track.filePath);
  return {
    data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    mimeType: mimeTypes[path.extname(track.filePath).toLowerCase()] || "application/octet-stream"
  };
});

ipcMain.handle("music:getSession", () => getMusicSession());

ipcMain.handle("music:createQr", async () => {
  const keyResult = musicBody(await callMusicApi("login_qr_key", { timestamp: Date.now() }));
  const key = keyResult?.unikey || keyResult?.data?.unikey || keyResult?.data?.data?.unikey;
  if (!key) throw new Error("Unable to create the NetEase Cloud Music login key");
  const qrResult = musicBody(await callMusicApi("login_qr_create", { key, qrimg: true, timestamp: Date.now() }));
  const qrimg = qrResult?.qrimg || qrResult?.data?.qrimg || qrResult?.data?.data?.qrimg;
  if (!qrimg) throw new Error("Unable to create the NetEase Cloud Music QR code");
  return { key, qrimg };
});

ipcMain.handle("music:checkQr", async (_event, key) => {
  if (typeof key !== "string" || !key.trim()) throw new Error("The QR login key is invalid");
  const result = await callMusicApi("login_qr_check", { key: key.trim(), timestamp: Date.now() });
  const body = musicBody(result);
  const code = Number(body?.code || body?.data?.code || 0);
  const message = String(body?.message || body?.data?.message || "");
  if (code !== 803) return { code, message, loggedIn: false };
  const cookie = body?.cookie || body?.data?.cookie || (Array.isArray(result?.cookie) ? result.cookie.join("; ") : "");
  if (!cookie) throw new Error("Login succeeded but no session credential was returned");
  writeMusicCookie(cookie);
  return { code, message, ...(await getMusicSession()) };
});

ipcMain.handle("music:getLikedPlaylist", async () => {
  const cookie = readMusicCookie();
  const sessionState = await getMusicSession();
  if (!cookie || !sessionState.loggedIn) throw new Error("Please log in to NetEase Cloud Music first");
  if (musicPlaylistCache && musicPlaylistCache.userId === sessionState.profile.userId && Date.now() - musicPlaylistCache.cachedAt < 5 * 60 * 1000) return musicPlaylistCache.value;
  const playlistBody = musicBody(await callMusicApi("user_playlist", { uid: sessionState.profile.userId, limit: 200, cookie, timestamp: Date.now() }));
  const playlists = playlistBody?.playlist || playlistBody?.data?.playlist || [];
  const owned = playlists.filter((playlist) => String(playlist?.creator?.userId || playlist?.userId || "") === sessionState.profile.userId);
  const liked = owned.find((playlist) => String(playlist?.name || "").includes("\u559c\u6b22\u7684\u97f3\u4e50")) || owned[0] || playlists[0];
  if (!liked?.id) throw new Error("No playlist was found for this account");
  const tracksBody = musicBody(await callMusicApi("playlist_track_all", { id: liked.id, limit: 500, cookie, timestamp: Date.now() }, 30000));
  const songs = tracksBody?.songs || tracksBody?.data?.songs || [];
  const value = {
    id: String(liked.id),
    name: String(liked.name || "\u6211\u559c\u6b22\u7684\u97f3\u4e50"),
    coverUrl: String(liked.coverImgUrl || ""),
    trackCount: Number(liked.trackCount || songs.length),
    tracks: songs.map((song) => ({
      id: String(song.id),
      name: String(song.name || "Unknown track"),
      artists: (song.ar || song.artists || []).map((artist) => artist.name).filter(Boolean).join(" / "),
      album: String(song.al?.name || song.album?.name || ""),
      coverUrl: String(song.al?.picUrl || song.album?.picUrl || ""),
      durationMs: Number(song.dt || song.duration || 0)
    }))
  };
  musicPlaylistCache = { userId: sessionState.profile.userId, cachedAt: Date.now(), value };
  return value;
});

ipcMain.handle("music:getSongUrl", async (_event, id) => {
  const cookie = readMusicCookie();
  if (!cookie) throw new Error("Please log in to NetEase Cloud Music first");
  const body = musicBody(await callMusicApi("song_url_v1", { id: String(id), level: "standard", cookie, timestamp: Date.now() }));
  const song = (body?.data || body?.songs || [])[0];
  if (!song?.url) throw new Error("This track is unavailable due to membership, copyright, or regional restrictions");
  return { url: String(song.url), type: String(song.type || ""), level: String(song.level || "standard") };
});

ipcMain.handle("music:logout", async () => {
  const cookie = readMusicCookie();
  if (cookie) {
    try { await callMusicApi("logout", { cookie, timestamp: Date.now() }); } catch {}
  }
  writeMusicCookie("");
});

ipcMain.handle("library:save", (_event, games, revision) => {
  libraryStore.assertRevision(revision);
  return libraryStore.saveGames(games, { revision });
});

async function findReadingCoverCandidates(item) {
  const query = String(item?.title || "").trim();
  if (!query) return [];
  const candidates = [];
  const add = (source, title, imageUrl, score, reason) => {
    if (!imageUrl) return;
    candidates.push({ id: crypto.createHash("sha1").update(`${source}:${imageUrl}`).digest("hex"), title: title || query, source, imageUrl, score, reason });
  };
  const [apiResult, webResult, moegirlResult, aniListResult, mangaDexResult] = await Promise.allSettled([
    fetch("https://api.bgm.tv/v0/search/subjects", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keyword: query, filter: { type: [1] }, sort: "match" }), signal: AbortSignal.timeout(8000) }).then(async (response) => response.ok ? (await response.json()).data || [] : []),
    fetch(`https://bgm.tv/subject_search/${encodeURIComponent(query)}?cat=1`, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(9000) }).then(async (response) => response.ok ? parseBangumiSearchItems(await response.text(), query) : []),
    fetch(`https://zh.moegirl.org.cn/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=5&prop=pageimages&piprop=original|thumbnail&pithumbsize=600&format=json`, { headers: { "User-Agent": "Reverie Vault/0.3 local reader" }, signal: AbortSignal.timeout(9000) }).then(async (response) => response.ok ? await response.json() : {}),
    fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "query ($search: String!) { Page(perPage: 5) { media(search: $search, type: MANGA) { title { native romaji english } format coverImage { large } } } }", variables: { search: query } }), signal: AbortSignal.timeout(9000) }).then(async (response) => response.ok ? (await response.json()).data?.Page?.media || [] : []),
    fetch(`https://api.mangadex.org/manga?title=${encodeURIComponent(query)}&limit=5&includes[]=cover_art`, { signal: AbortSignal.timeout(9000) }).then(async (response) => response.ok ? (await response.json()).data || [] : [])
  ]);
  if (apiResult.status === "fulfilled") for (const entry of apiResult.value.slice(0, 5)) add("Bangumi API", entry.name_cn || entry.name, entry.images?.large || entry.images?.common, 90, "Bangumi 图书/漫画条目");
  if (webResult.status === "fulfilled") for (const entry of webResult.value.slice(0, 5)) add("Bangumi 搜索", entry.title || entry.subtitle, entry.coverUrl, 84 + entry.confidence * 10, "Bangumi 公开搜索结果");
  if (moegirlResult.status === "fulfilled") for (const entry of Object.values(moegirlResult.value?.query?.pages || {})) add("萌娘百科", entry.title, entry.original?.source || entry.thumbnail?.source, 70, "萌娘百科公开页面图片");
  if (aniListResult.status === "fulfilled") for (const entry of aniListResult.value) add("AniList", entry.title?.native || entry.title?.romaji || entry.title?.english, entry.coverImage?.large, entry.format === "NOVEL" ? 82 : 76, `AniList ${entry.format || "MANGA"} 条目`);
  if (mangaDexResult.status === "fulfilled") for (const entry of mangaDexResult.value) {
    const cover = entry.relationships?.find((relationship) => relationship.type === "cover_art");
    const fileName = cover?.attributes?.fileName;
    if (fileName) add("MangaDex", Object.values(entry.attributes?.title || {})[0], `https://uploads.mangadex.org/covers/${entry.id}/${fileName}.512.jpg`, 74, "MangaDex 漫画条目");
  }
  const seen = new Set();
  return candidates.filter((candidate) => !seen.has(candidate.imageUrl) && seen.add(candidate.imageUrl)).sort((a, b) => b.score - a.score).slice(0, 12);
}

ipcMain.handle("reader:load", () => {
  const items = readReadingLibrary();
  configureReadingWatchers(items);
  return items;
});

ipcMain.handle("reader:save", (_event, items, revision) => {
  libraryStore.assertRevision(revision);
  return libraryStore.saveReadingItems(items, { revision });
});

ipcMain.handle("reader:findCoverCandidates", async (_event, item) => findReadingCoverCandidates(item).catch((error) => { console.warn("reader cover search failed:", error.message); return []; }));

ipcMain.handle("reader:readNovel", (_event, item) => {
  if (!item || item.kind !== "novel" || typeof item.filePath !== "string") throw new Error("The light novel entry is invalid");
  if (!fs.existsSync(item.filePath)) throw new Error("The imported light novel path no longer exists");
  const stat = fs.statSync(item.filePath);
  const decodeText = (filePath) => {
    if (fs.statSync(filePath).size > 32 * 1024 * 1024) throw new Error(`文本超过 32 MB，请拆分为分卷文件：${path.basename(filePath)}`);
    const data = fs.readFileSync(filePath);
    const decoded = decodeTextBuffer(data);
    console.log(`[reader] ${path.basename(filePath)} decoded as ${decoded.encoding}`);
    return decoded.text;
  };
  if (stat.isFile()) {
    if ([".epub", ".mobi", ".azw3", ".fb2"].includes(path.extname(item.filePath).toLowerCase())) {
      return { title: item.title, fileName: path.basename(item.filePath), resourceUrl: issueMangaResourceUrl({ kind: "file", filePath: item.filePath, mime: "application/octet-stream" }) };
    }
    if (![".txt", ".md", ".markdown"].includes(path.extname(item.filePath).toLowerCase())) throw new Error("支持 TXT、Markdown、EPUB、MOBI、AZW3 和 FB2 小说");
    return { title: item.title, content: decodeText(item.filePath) };
  }
  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(entryPath);
      else if (entry.isFile() && [".txt", ".md", ".markdown"].includes(path.extname(entry.name).toLowerCase())) files.push(entryPath);
    }
  };
  visit(item.filePath);
  files.sort((left, right) => left.localeCompare(right, "zh-CN", { numeric: true, sensitivity: "base" }));
  if (!files.length) throw new Error("No TXT or Markdown chapters were found in this folder");
  return {
    title: item.title,
    chapters: files.map((filePath) => ({
      title: path.relative(item.filePath, filePath).replace(/\.(?:txt|md|markdown)$/i, "").split(path.sep).join(" / "),
      content: decodeText(filePath)
    }))
  };
});

const mangaImagePattern = /\.(?:jpe?g|png|webp|gif|bmp|avif)$/i;
const mangaArchivePattern = /\.(?:cbz|zip)$/i;
const mangaFilePattern = /\.(?:pdf|cbz|zip|jpe?g|png|webp|gif|bmp|avif)$/i;

function findMangaFiles(rootPath) {
  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(entryPath);
      else if (entry.isFile() && mangaFilePattern.test(entry.name)) files.push(entryPath);
    }
  };
  visit(rootPath);
  return files.sort((left, right) => left.localeCompare(right, "zh-CN", { numeric: true, sensitivity: "base" }));
}

function mangaRelativeTitle(rootPath, filePath) {
  const relative = path.relative(rootPath, filePath).split(path.sep).join(" / ");
  return relative.replace(/\.(?:pdf|cbz|zip)$/i, "") || path.basename(rootPath);
}

function mangaImagePage(filePath) {
  return {
    title: path.basename(filePath, path.extname(filePath)),
    url: issueMangaResourceUrl({ kind: "file", filePath, mime: mangaImageMime(filePath) })
  };
}

async function mangaArchiveChapter(filePath, title, generation) {
  const lease = await mangaArchivePool.acquire(filePath, generation);
  try {
    const names = Array.from(lease.entries.keys()).sort((left, right) => left.localeCompare(right, "zh-CN", { numeric: true, sensitivity: "base" }));
    return {
      title,
      kind: "images",
      pages: names.map((entryName) => ({
        title: path.basename(entryName, path.extname(entryName)),
        url: issueMangaResourceUrl({ kind: "archive", archivePath: filePath, entryName, mime: mangaImageMime(entryName) })
      }))
    };
  } finally { lease.release(); }
}

async function readMangaDocument(item) {
  const generation = mangaArchivePool.generation;
  if (!item || item.kind !== "manga" || typeof item.filePath !== "string") throw new Error("The comic entry is invalid");
  if (!fs.existsSync(item.filePath)) throw new Error("The imported comic path no longer exists");
  const stat = fs.statSync(item.filePath);
  if (stat.isFile() && !mangaFilePattern.test(item.filePath)) throw new Error("This comic format is not supported");
  const files = stat.isFile() ? [item.filePath] : findMangaFiles(item.filePath);
  if (!files.length) throw new Error("No supported comic files were found");

  const chapters = [];
  const imageGroups = new Map();
  for (const filePath of files) {
    mangaArchivePool.assertCurrent(generation);
    const title = stat.isFile() ? path.basename(filePath, path.extname(filePath)) : mangaRelativeTitle(item.filePath, filePath);
    if (path.extname(filePath).toLowerCase() === ".pdf") {
      chapters.push({ title, kind: "pdf", resourceUrl: issueMangaResourceUrl({ kind: "file", filePath, mime: "application/pdf" }), sortKey: filePath });
    } else if (mangaArchivePattern.test(filePath)) {
      chapters.push({ ...(await mangaArchiveChapter(filePath, title, generation)), sortKey: filePath });
    } else if (mangaImagePattern.test(filePath)) {
      const groupPath = stat.isFile() ? filePath : path.dirname(filePath);
      const group = imageGroups.get(groupPath) || [];
      group.push(filePath);
      imageGroups.set(groupPath, group);
    }
  }
  for (const [groupPath, imageFiles] of imageGroups) {
    imageFiles.sort((left, right) => left.localeCompare(right, "zh-CN", { numeric: true, sensitivity: "base" }));
    const title = stat.isFile() ? item.title : path.relative(item.filePath, groupPath).split(path.sep).join(" / ") || path.basename(item.filePath);
    chapters.push({ title, kind: "images", pages: imageFiles.map(mangaImagePage), sortKey: groupPath });
  }
  chapters.sort((left, right) => left.sortKey.localeCompare(right.sortKey, "zh-CN", { numeric: true, sensitivity: "base" }));
  console.log(`[reader] ${item.title}: ${chapters.length} manga chapter(s), ${chapters.reduce((total, chapter) => total + (chapter.pages?.length || 0), 0)} image page(s)`);
  return { title: item.title, chapters: chapters.map(({ sortKey: _sortKey, ...chapter }) => chapter) };
}

ipcMain.handle("reader:readManga", (_event, item) => readMangaDocument(item));
// Releasing a reader drops handles/indexes, not its stateless capability URLs:
// old pages remain reopenable after eviction and saved positions are untouched.
ipcMain.handle("reader:releaseResources", () => { mangaArchivePool.clear(); });

ipcMain.handle("dialog:pickReadingItems", async (_event, kind) => {
  const isManga = kind === "manga";
  const choice = await dialog.showMessageBox(mainWindow, {
    type: "question",
    title: isManga ? "导入漫画" : "导入轻小说",
    message: isManga ? "请选择漫画导入方式" : "请选择轻小说导入方式",
    detail: isManga
      ? "支持 PDF、CBZ、ZIP 和常见图片；文件夹会递归识别分卷、章节和图片目录。"
      : "单个文件支持 TXT、Markdown、EPUB、MOBI、AZW3、FB2（不支持 DRM 加密）；文件夹递归识别 TXT / Markdown 分卷和章节。",
    buttons: isManga ? ["导入漫画文件", "导入漫画文件夹", "取消"] : ["导入单个文件", "导入分卷文件夹", "取消"],
    defaultId: 0,
    cancelId: 2
  });
  if (choice.response === 2) return [];
  const importFolder = choice.response === 1;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: isManga ? "导入本地漫画" : "导入本地轻小说",
    properties: importFolder ? ["openDirectory"] : ["openFile", "multiSelections"],
    filters: isManga
      ? [
          { name: "漫画文件", extensions: ["pdf", "cbz", "zip", "jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"] },
          { name: "All files", extensions: ["*"] }
        ]
      : [
          { name: "轻小说", extensions: ["txt", "md", "markdown", "epub", "mobi", "azw3", "fb2"] },
          { name: "All files", extensions: ["*"] }
        ]
  });
  if (result.canceled) return [];
  return result.filePaths.map((filePath) => ({
    title: importFolder ? path.basename(filePath) : path.basename(filePath, path.extname(filePath)),
    kind: isManga ? "manga" : "novel",
    filePath,
    format: isManga ? (importFolder ? "漫画文件夹" : path.extname(filePath).replace(/^\./, "").toUpperCase() || "漫画") : importFolder ? "TXT / Markdown 文件夹" : path.extname(filePath).replace(/^\./, "").toUpperCase() || "FILE"
  }));
});

ipcMain.handle("dialog:pickLaunchFile", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select game launch file",
    properties: ["openFile"],
    filters: [
      { name: "Launch files", extensions: ["exe", "bat", "cmd", "lnk"] },
      { name: "All files", extensions: ["*"] }
    ]
  });

  if (result.canceled || result.filePaths.length === 0) return null;
  const filePath = result.filePaths[0];
  const installPath = path.dirname(filePath);
  const metadata = parseFolderMetadata(path.basename(installPath));
  return {
    ...metadata,
    executablePath: filePath,
    installPath,
    workingDirectory: installPath,
    title: metadata.title || guessTitleFromPath(filePath)
  };
});

ipcMain.handle("dialog:pickImage", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select image",
    properties: ["openFile"],
    filters: [
      { name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "bmp"] },
      { name: "All files", extensions: ["*"] }
    ]
  });

  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle("dialog:pickFolder", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select game folder",
    properties: ["openDirectory"]
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle("game:rescanMetadata", async (_event, game) => {
  const installPath = game.installPath || path.dirname(game.executablePath);
  return scanGameMetadata(installPath, game.executablePath);
});

ipcMain.handle("game:enrichOnlineMetadata", async (_event, game) => enrichOnlineMetadata(game));

ipcMain.handle("game:searchMetadataCandidates", async (_event, game, keyword) => searchMetadataCandidates(game, keyword));

ipcMain.handle("game:applyMetadataCandidate", async (_event, game, candidate) => hydrateMetadataCandidate(game, candidate));

ipcMain.handle("game:findCoverCandidates", async (_event, game, forceRefresh = false) => {
  try {
    return await findCoverCandidates(game, forceRefresh);
  } catch (error) {
    console.error("findCoverCandidates failed:", error);
    return [];
  }
});

ipcMain.handle("game:lookupBangumiRating", async (_event, game) => lookupBangumiRating(game));

ipcMain.handle("library:export", async (_event, games, readingItems) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: "Export library backup",
    defaultPath: `reverie-vault-backup-${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: "JSON", extensions: ["json"] }]
  });
  if (result.canceled || !result.filePath) return "";
  const payload = createBackupPayload(Array.isArray(games) ? games : readLibrary(), Array.isArray(readingItems) ? readingItems : readReadingLibrary());
  const serialized = JSON.stringify(payload, compactBackupReplacer);
  JSON.parse(serialized);
  fs.writeFileSync(result.filePath, serialized, "utf8");
  return result.filePath;
});

ipcMain.handle("library:import", async (_event, revision) => {
  libraryStore.assertRevision(revision);
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Import library backup",
    properties: ["openFile"],
    filters: [{ name: "JSON", extensions: ["json"] }]
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const backupFile = result.filePaths[0];
  const stat = fs.statSync(backupFile);
  if (stat.size > 25 * 1024 * 1024) throw new Error("备份文件异常过大，已取消导入");
  const data = JSON.parse(fs.readFileSync(backupFile, "utf8"));
  ensureMaintenanceAllowed();
  libraryStore.assertRevision(revision);
  const parsed = parseLibraryBackup(data, readReadingLibrary());
  return { ...libraryStore.replace(clearRestoredSessions(parsed), { revision, reason: "导入外部备份前的安全备份" }), version: parsed.version };
});

ipcMain.handle("image:readDataUrl", async (_event, imagePath) => {
  if (typeof imagePath !== "string" || !imagePath) return "";
  try {
    const stat = await fs.promises.stat(imagePath);
    if (!stat.isFile()) return "";
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
    throw error;
  }
  // Keep the existing string-source API, but stream the original image through
  // our authenticated local protocol. No whole-file/base64 copy crosses IPC;
  // the browser only requests and decodes images it actually needs to display.
  return issueMangaResourceUrl({ kind: "file", filePath: path.resolve(imagePath), mime: mangaImageMime(imagePath) });
});

function complementaryButtonPalette(image) {
  if (!image || image.isEmpty()) return null;
  const { width, height } = image.getSize();
  if (!width || !height) return null;
  const bitmap = image.toBitmap();
  const startY = Math.floor(height * 0.64);
  const step = Math.max(1, Math.floor(Math.sqrt((width * (height - startY)) / 14000)));
  let red = 0;
  let green = 0;
  let blue = 0;
  let count = 0;

  for (let y = startY; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const offset = (y * width + x) * 4;
      const alpha = bitmap[offset + 3];
      if (alpha < 32) continue;
      blue += bitmap[offset];
      green += bitmap[offset + 1];
      red += bitmap[offset + 2];
      count++;
    }
  }
  if (!count) return null;

  const complement = [red, green, blue].map((value) => Math.round(255 - value / count));
  const chrome = complement.map((value) => Math.round(value * 0.54));
  return { actionRgb: complement.join(", "), chromeRgb: chrome.join(", ") };
}

async function nativeImageFromSource(imagePath) {
  if (!imagePath) return null;
  if (/^https?:\/\//i.test(imagePath)) {
    const response = await net.fetch(imagePath, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" }
    });
    if (!response.ok) return null;
    return nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer()));
  }
  const image = nativeImage.createFromPath(imagePath);
  return image.isEmpty() ? null : image;
}

ipcMain.handle("image:sampleButtonPalette", async (_event, imagePath) => {
  try {
    return complementaryButtonPalette(await nativeImageFromSource(imagePath));
  } catch {
    return null;
  }
});

function startPlaySession(game, sessionId, startedAt, trackedPids, startedMs = Date.now()) {
  const monitorRoot = monitorRootForGame(game);
  const pids = Array.isArray(trackedPids) ? trackedPids : (trackedPids ? [trackedPids] : []);
  const session = {
    gameId: game.id,
    sessionId,
    startedAt,
    startedMs,
    monitorRoot,
    trackedPids: pids,
    childPid: pids[0] ?? null,
    emptyChecks: 0,
    monitorTimer: null,
    watchdogTimer: null
  };
  activePlaySessions.set(sessionId, session);

  // Write session journal for crash recovery
  journalAdd(game.id, sessionId, startedAt, startedMs);

  // Start monitoring immediately; give the game time to start its process tree
  scheduleMonitorCheck(session, pids.length > 0 ? 6000 : 10000);

  // Watchdog: every 60s, verify the polling loop hasn't stalled
  session.watchdogTimer = setInterval(() => {
    const s = activePlaySessions.get(sessionId);
    if (!s) return;
    if (!s.monitorTimer) {
      scheduleMonitorCheck(s, 0);
    }
  }, 60000);

  return session;
}

function isPidAlive(pid) {
  return new Promise((resolve) => {
    execFile("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      if (err) { resolve(false); return; }
      resolve(String(stdout).includes(`${pid}`));
    });
  });
}

function getChildPids(parentPid) {
  return new Promise((resolve) => {
    execFile(
      "wmic",
      ["process", "where", `ParentProcessId=${parentPid}`, "get", "ProcessId", "/format:csv"],
      { windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err) { resolve([]); return; }
        const lines = String(stdout).split(/\r?\n/).filter(Boolean).slice(1);
        const pids = lines
          .map((line) => {
            const parts = line.split(",");
            return Number(parts[parts.length - 1]?.trim());
          })
          .filter((pid) => Number.isFinite(pid) && pid > 0);
        resolve(pids);
      }
    );
  });
}

async function scheduleMonitorCheck(session, delay) {
  if (session.monitorTimer) clearTimeout(session.monitorTimer);
  session.monitorTimer = setTimeout(async () => {
    const current = activePlaySessions.get(session.sessionId);
    if (!current) return;

    let anyAlive = false;

    // Check all tracked PIDs (child process tree) first — narrowest detection
    if (current.trackedPids && current.trackedPids.length > 0) {
      const results = await Promise.all(current.trackedPids.map((pid) => isPidAlive(pid)));
      anyAlive = results.some(Boolean);
    }

    // Only fall back to broad directory scan when we have no tracked PIDs
    if (!anyAlive && current.trackedPids.length === 0) {
      const pids = await runningProcessIdsUnder(current.monitorRoot);
      anyAlive = pids.length > 0;
    }

    if (anyAlive) {
      current.emptyChecks = 0;
      scheduleMonitorCheck(current, 4000);
      return;
    }

    current.emptyChecks = (current.emptyChecks || 0) + 1;
    if (current.emptyChecks >= 2) {
      finishPlaySession(current.sessionId);
    } else {
      scheduleMonitorCheck(current, 2000);
    }
  }, delay);
}

function finishPlaySession(sessionId) {
  const current = activePlaySessions.get(sessionId);
  if (!current) return;
  activePlaySessions.delete(sessionId);
  if (current.monitorTimer) clearTimeout(current.monitorTimer);
  if (current.watchdogTimer) clearInterval(current.watchdogTimer);

  // Keep the recovery journal until the finished session is safely persisted.
  const endedMs = Date.now();
  const endedAt = new Date(endedMs).toISOString();
  const durationSeconds = Math.max(0, Math.round((endedMs - current.startedMs) / 1000));

  const games = readLibrary();
  const game = games.find((g) => g.id === current.gameId);
  if (game) {
    const sessions = Array.isArray(game.sessions) ? game.sessions : [];
    sessions.push({
      sessionId: current.sessionId,
      startedAt: current.startedAt,
      endedAt,
      durationSeconds
    });
    game.sessions = sessions.slice(-50);
    game.totalPlaySeconds = (game.totalPlaySeconds ?? 0) + durationSeconds;
    game.currentSessionId = null;
    game.currentSessionStartedAt = null;
    game.lastPlayedAt = endedAt;
  }
  writeLibrary(games);
  journalRemove(sessionId);

  const payload = {
    gameId: current.gameId,
    sessionId: current.sessionId,
    startedAt: current.startedAt,
    endedAt,
    durationSeconds,
    totalPlaySeconds: game ? (game.totalPlaySeconds ?? 0) : 0,
    sessions: game ? (Array.isArray(game.sessions) ? game.sessions : []).slice(-50) : []
  };

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("game:sessionEnded", payload);
  }
}


ipcMain.handle("game:launch", async (_event, game) => {
  if (cleanupRestartPending) throw new Error("即将重启清理应用数据，暂不能启动游戏");
  if (relocationPending) throw new Error("即将重启迁移数据，暂不能启动游戏");
  pendingGameLaunches++;
  try {
  if (!game?.executablePath || !fs.existsSync(game.executablePath)) {
    throw new Error("Launch file does not exist");
  }

  const startedAt = new Date().toISOString();
  const sessionId = crypto.randomUUID();
  const ext = path.extname(game.executablePath).toLowerCase();
  if (ext === ".lnk") {
    await shell.openPath(game.executablePath);
    startPlaySession(game, sessionId, startedAt, null);
    return { launched: true, sessionId, startedAt };
  }

  const child = spawn(game.executablePath, [], {
    cwd: game.workingDirectory || path.dirname(game.executablePath),
    detached: true,
    shell: ext === ".bat" || ext === ".cmd",
    stdio: "ignore",
    windowsHide: false
  });

  startPlaySession(game, sessionId, startedAt, [child.pid]);

  // Capture child process tree PIDs after a short delay to let the tree form
  setTimeout(async () => {
    const s = activePlaySessions.get(sessionId);
    if (!s) return;
    try {
      const childPids = await getChildPids(child.pid);
      if (childPids.length > 0) {
        s.trackedPids = [child.pid, ...childPids];
        s.childPid = child.pid;
      }
    } catch {
      // Silent — keep the original single PID tracking
    }
  }, 2000);

  child.once("exit", () => {
    const s = activePlaySessions.get(sessionId);
    if (s) scheduleMonitorCheck(s, 500);
  });
  child.once("error", () => {
    const s = activePlaySessions.get(sessionId);
    if (s) scheduleMonitorCheck(s, 500);
  });
  child.unref();
  return { launched: true, sessionId, startedAt };
  } finally { pendingGameLaunches--; }
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  registerMangaResourceProtocol();

  // Proxy: only use if PROXY_PORT env var is set
  configureProxy(process.env.PROXY_PORT);

  createWindow();
});

app.on("before-quit", () => {
  musicShuttingDown = true;
  if (musicWorker && !musicWorker.killed) {
    try { musicWorker.kill(); } catch {}
    musicWorker = null;
  }
  rejectPendingMusicRequests(new Error("应用正在退出"));
  for (const watcher of readingWatchers.values()) watcher.handle.close();
  readingWatchers.clear();
  for (const timer of readingWatchTimers.values()) clearTimeout(timer);
  readingWatchTimers.clear();
  clearReaderResources();
  // Snapshot all active sessions so crash recovery uses exact elapsed time,
  // not wall-clock difference (critical for system shutdown without closing app)
  for (const [sid, s] of activePlaySessions) {
    const elapsed = Math.round((Date.now() - s.startedMs) / 1000);
    journalSnapshot(sid, Math.max(0, elapsed));
  }
});

app.on("window-all-closed", () => {
  // Cleanup is explicit, scoped and validated at a cold startup, not an
  // unconditional recursive deletion on every ordinary window close.
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
app.on("second-instance", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});
} // Primary instance only.
