const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

// Run against existing dist, or --packaged to exercise release/win-unpacked/
// resources/app.asar with the same project Electron runtime. Real renderer,
// preload/main/protocol/yauzl; no installer, Playwright, business API mocks,
// real AppData, external network access or build step.
function runInElectron() {
  const { app, BrowserWindow: NativeWindow, session, ipcMain, nativeImage } = require("electron");
  const fs = require("node:fs");
  const path = require("node:path");
  const assert = require("node:assert/strict");
  const { createRequire } = require("node:module");
  const { setTimeout: delay } = require("node:timers/promises");
  const directory = process.env.REVERIE_READER_DIRECTORY;
  const root = process.env.REVERIE_READER_ROOT;
  const appRoot = process.env.REVERIE_READER_APP_ROOT;
  const packaged = process.env.REVERIE_READER_PACKAGED === "1";
  const mainPath = path.join(appRoot, "electron", "main.cjs");
  assert.ok(fs.existsSync(mainPath), `Missing application main: ${mainPath}`);
  assert.ok(fs.existsSync(path.join(appRoot, "dist", "index.html")), "Missing application renderer");
  const logFile = path.join(directory, "stages.log");
  const log = message => fs.appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`);
  const channels = Object.create(null), opened = [], consoleMessages = [], blockedRequests = [];
  let window, finished = false, pauseNextOpen = false, blockedOpen = false, resumeOpen;
  const openCount = () => opened.filter(archive => archive.isOpen).length;
  const count = channel => channels[channel] || 0;
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, (event, ...args) => {
    channels[channel] = count(channel) + 1;
    return listener(event, ...args);
  });
  // Observe actual archive handles. The optional barrier delays a real open to
  // deterministically overlap a genuine watcher refresh with the user's close.
  const localRequire = createRequire(mainPath);
  const yauzlModule = localRequire.resolve("yauzl");
  if (packaged) {
    assert.ok(yauzlModule.startsWith(appRoot + path.sep), `Packaged main must observe its own asar yauzl, not development dependencies: ${yauzlModule}`);
  }
  const yauzl = localRequire("yauzl");
  const realOpen = yauzl.openPromise.bind(yauzl);
  yauzl.openPromise = async (...args) => {
    const archive = await realOpen(...args);
    opened.push(archive);
    if (pauseNextOpen) {
      pauseNextOpen = false;
      blockedOpen = true;
      await new Promise(resolve => { resumeOpen = resolve; });
    }
    return archive;
  };
  const nativeShowInactive = NativeWindow.prototype.showInactive;
  NativeWindow.prototype.show = function () { return nativeShowInactive.call(this); };
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  for (const [name, child] of [["home", "home"], ["appData", "app-data"], ["userData", "bootstrap-profile"],
    ["sessionData", "bootstrap-session"], ["temp", "temp"], ["logs", "bootstrap-logs"], ["crashDumps", "bootstrap-crash"]]) {
    const value = path.join(directory, child);
    fs.mkdirSync(value, { recursive: true });
    app.setPath(name, value);
  }
  app.getAppPath = () => appRoot;
  const series = path.join(directory, "synthetic-24-volumes");
  fs.mkdirSync(series);
  const { zip } = require(path.join(root, "scripts", "reader-fixtures.cjs"));
  const png = nativeImage.createFromBitmap(Buffer.alloc(32 * 48 * 4, 180), { width: 32, height: 48 }).toPNG();
  assert.ok(png.length > 0);
  const archiveBytes = zip({ "01.png": png, "02.png": png, "03.png": png });
  const volumes = Array.from({ length: 24 }, (_, index) => path.join(series, `volume-${String(index + 1).padStart(2, "0")}.cbz`));
  for (const file of volumes) fs.writeFileSync(file, archiveBytes);
  const item = { id: "native-reader-fixture", title: "Native Reader Resource Fixture", kind: "manga", format: "CBZ",
    filePath: series, importedAt: "2026-01-01T00:00:00.000Z", lastReadPage: 0, lastReadMangaPage: 0, totalReadingSeconds: 0 };
  const library = path.join(directory, "app-data", "Reverie Vault", "library");
  fs.mkdirSync(library, { recursive: true });
  fs.writeFileSync(path.join(library, "games.json"), "[]");
  fs.writeFileSync(path.join(library, "reading-items.json"), JSON.stringify([item]));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, ...args) => {
    const external = /^https?:/i.test(String(url?.url || url));
    if (external) { blockedRequests.push(String(url?.url || url)); return Promise.reject(new Error("External HTTP disabled by reader UI smoke")); }
    return originalFetch(url, ...args);
  };
  app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const external = /^https?:/i.test(details.url);
    if (external) blockedRequests.push(details.url);
    callback({ cancel: external });
  }));
  async function finish(code, error) {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    resumeOpen?.();
    if (error) {
      log(`FAIL ${error.stack || error}`);
      log(`CHANNELS ${JSON.stringify(channels)} OPEN_ARCHIVES ${openCount()}`);
      log(`RENDERER ${JSON.stringify(consoleMessages.slice(-40))}`);
      if (window && !window.isDestroyed()) {
        try { log(`DOM ${(await window.webContents.executeJavaScript("document.body.innerText")).slice(-6000)}`); } catch {}
      }
    }
    app.exit(code);
  }
  const deadline = setTimeout(() => {
    setTimeout(() => app.exit(1), 1000);
    void finish(1, new Error("Reader resource UI smoke exceeded 85 seconds"));
  }, 85000);
  process.on("uncaughtException", error => { void finish(1, error); });
  process.on("unhandledRejection", error => { void finish(1, error); });
  app.on("browser-window-created", (_event, created) => {
    if (window) return;
    window = created;
    window.setPosition(-10000, -10000);
    window.setSize(1320, 900);
    window.hide();
    window.webContents.setBackgroundThrottling(false);
    window.webContents.on("console-message", (_event, level, message) => { if (level >= 2) consoleMessages.push(message); });
    window.webContents.on("render-process-gone", (_event, details) => { void finish(1, new Error(`Renderer exited: ${JSON.stringify(details)}`)); });
    window.webContents.once("did-finish-load", () => check().then(() => finish(0)).catch(error => finish(1, error)));
  });

  async function check() {
    const evaluate = code => window.webContents.executeJavaScript(code, true);
    async function waitFor(condition, label) {
      let error;
      for (let attempt = 0; attempt < 130; attempt++) {
        try { if (await condition()) return; } catch (caught) { error = caught; }
        await delay(60);
      }
      throw new Error(`Timed out: ${label}${error ? `; ${error.message}` : ""}`);
    }
    const until = (code, label = code) => waitFor(() => evaluate(code), label);
    async function click(selector) {
      await until(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, selector);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    }
    const hasImage = 'Array.from(document.querySelectorAll(".manga-page-image")).some(image => image.complete && image.naturalWidth === 32 && image.naturalHeight === 48)';
    async function chapter(index) {
      await evaluate(`document.querySelectorAll(".local-reader-chapter-list button")[${index}].click()`);
      await until(`document.querySelector(".local-reader-kicker")?.textContent === ${JSON.stringify(`volume-${String(index + 1).padStart(2, "0")}`)} && (${hasImage})`, `chapter ${index + 1} valid image`);
    }
    const card = `[data-reading-item-id="${item.id}"]`;
    await until('Boolean(window.galLauncher?.releaseReaderResources) && Boolean(document.querySelector("[aria-label=本地书架]"))', "actual preload and shelf navigation");
    const rendererUrl = window.webContents.getURL();
    const { fileURLToPath } = require("node:url");
    assert.equal(path.resolve(fileURLToPath(rendererUrl)), path.resolve(appRoot, "dist", "index.html"), "renderer must come from the selected application, not development dist");
    // Electron 38 intentionally omits sandboxed preload paths from public
    // WebPreferences/CDP metadata. Verify the selected real main's __dirname-
    // relative preload configuration; the actual exposed bridge is exercised
    // by every UI/IPC check below, without substituting any preload or API.
    const preloadPath = path.join(appRoot, "electron", "preload.cjs");
    assert.match(fs.readFileSync(mainPath, "utf8"), /preload:\s*path\.join\(__dirname,\s*["']preload\.cjs["']\)/, "selected real main must configure its own relative preload");
    assert.ok(fs.existsSync(preloadPath), "selected application must contain its own preload");
    assert.equal(app.getAppPath(), appRoot);
    log(`MODE ${packaged ? "packaged" : "development-dist"}; appRoot=${appRoot}; renderer=${rendererUrl}; preload=${preloadPath}; yauzl=${yauzlModule}`);
    for (const name of ["appData", "userData", "sessionData", "temp", "logs", "crashDumps"]) {
      const relative = path.relative(directory, app.getPath(name));
      assert.ok(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), `isolated ${name}`);
    }
    await click('[aria-label="本地书架"]');
    await click(card);
    await until(`document.querySelector(${JSON.stringify(card)})?.classList.contains("selected")`);
    await click(card);
    await until('document.querySelectorAll(".local-reader-chapter-list button").length === 24', "24 real CBZ chapters opened through UI/preload/main");
    await until(hasImage, "real PNG decoded by Chromium");
    assert.ok(count("reader:readManga") >= 1);
    await delay(100);
    assert.ok(opened.length >= 24, `archive observer must see the real 24-volume index opens, got ${opened.length}`);
    assert.ok(openCount() > 0 && openCount() <= 4, `real bounded archive cache must retain 1-4 handles before release, got ${openCount()}`);
    const earlyUrl = await evaluate('document.querySelector(".manga-page-image").src');
    await chapter(23);
    const lateUrl = await evaluate('document.querySelector(".manga-page-image").src');
    await chapter(0);
    const bytes = await evaluate(`Promise.all(${JSON.stringify([earlyUrl, lateUrl])}.map(async url => {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error("Reader protocol HTTP " + response.status);
      return (await response.arrayBuffer()).byteLength;
    }))`);
    assert.deepEqual(bytes, [png.length, png.length]);
    log(`UI opened 24 volumes; earliest/latest protocol PNG bytes=${bytes}; handles=${openCount()}`);

    await chapter(23);
    await evaluate('(() => { const stage=document.querySelector(".manga-page-stage"), target=document.querySelectorAll("[data-manga-page]")[2]; stage.scrollTop=target.offsetTop + target.offsetHeight * .25; stage.dispatchEvent(new Event("scroll")); })()');
    await until('document.querySelector(".manga-reader-controls")?.textContent.includes("第 3 / 3")', "third page selected");
    await until(`window.galLauncher.loadLibraryState().then(state => {
      const saved=state.readingItems.find(entry => entry.id === ${JSON.stringify(item.id)});
      return saved?.lastReadPage === 23 && saved.lastReadMangaPage === 2;
    })`, "real saved reading position");
    const saved = await evaluate(`window.galLauncher.loadLibraryState().then(state => state.readingItems.find(entry => entry.id === ${JSON.stringify(item.id)}))`);
    assert.ok(saved.lastReadMangaOffset >= 0);
    const releasesBeforeClose = count("reader:releaseResources");
    const refreshesBefore = count("reader:readManga");
    // Real fs.watch -> reader:contentChanged -> LocalShelf refresh -> genuine
    // delayed yauzl open. Closing here must fence both renderer and pool tasks.
    pauseNextOpen = true;
    fs.writeFileSync(volumes[0], archiveBytes);
    await waitFor(() => blockedOpen, "watcher refresh reached asynchronous archive open");
    assert.ok(count("reader:readManga") > refreshesBefore);
    await click(".local-reader-exit");
    await until('!document.querySelector(".local-reader")', "reader closed");
    await waitFor(() => count("reader:releaseResources") > releasesBeforeClose, "UI close invoked actual release IPC");
    resumeOpen();
    await waitFor(() => openCount() === 0, "all idle and late-open archive handles released");
    await delay(700);
    assert.equal(await evaluate('Boolean(document.querySelector(".local-reader"))'), false, "late refresh must not reopen the reader");
    log(`Closed during real pending watcher refresh; handles=0; releases=${count("reader:releaseResources")}; no resurrection`);

    // Reader release keeps the stateless capabilities valid, even before reopen.
    const opensBeforeOldUrl = opened.length;
    const oldUrlBytes = await evaluate(`fetch(${JSON.stringify(earlyUrl)}, {cache:"no-store"}).then(async response => {
      if (!response.ok) throw new Error("Old URL invalid after release: " + response.status);
      return (await response.arrayBuffer()).byteLength;
    })`);
    assert.equal(oldUrlBytes, png.length);
    assert.ok(opened.length > opensBeforeOldUrl, "old capability URL must reopen an observed real archive after release");
    await evaluate("window.galLauncher.releaseReaderResources()");
    await waitFor(() => openCount() === 0, "explicit real release after old URL read");
    await click(card);
    await until('document.querySelector(".local-reader-kicker")?.textContent === "volume-24"', "reopen retained saved chapter");
    await until(hasImage, "reopened image displayed");
    await until('document.querySelector(".manga-reader-controls")?.textContent.includes("第 3 / 3")', "reopen retained saved manga page");
    await click(".local-reader-exit");
    await waitFor(() => openCount() === 0, "final close released all archives");
    const result = { mode: packaged ? "packaged" : "development-dist", appRoot, rendererUrl, preloadPath, yauzlModule,
      volumes: 24, pagesPerVolume: 3, pngBytes: png.length, archiveOpens: opened.length,
      releaseCalls: count("reader:releaseResources"), readMangaCalls: count("reader:readManga"), finalOpenArchives: openCount(),
      savedChapter: saved.lastReadChapter, savedPage: saved.lastReadMangaPage, savedOffset: saved.lastReadMangaOffset,
      externalRequestsBlocked: blockedRequests.length, pendingRefreshCancelled: true, oldUrlsReusable: true, reopenedProgress: true };
    fs.writeFileSync(path.join(directory, "result.json"), JSON.stringify(result));
    log(`PASS ${JSON.stringify(result)}`);
  }
  require(mainPath);
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-reader-resource-ui-"));
try {
  const root = path.resolve(__dirname, "..");
  const packaged = process.argv.includes("--packaged");
  const appRoot = packaged ? path.join(root, "release", "win-unpacked", "resources", "app.asar") : root;
  if (packaged) {
    assert.ok(fs.existsSync(appRoot) && fs.statSync(appRoot).isFile(), "Package the application before running --packaged; app.asar is missing");
    // Plain Node cannot inspect asar contents; the Electron driver verifies its
    // actual main, preload, renderer and own yauzl dependency after launch.
  } else {
    assert.ok(fs.existsSync(path.join(appRoot, "dist", "index.html")), "Build the application before running this native smoke");
  }
  const script = path.join(directory, "driver.js");
  fs.writeFileSync(script, `(${runInElectron.toString()})();`);
  for (const name of ["app-data", "local-app-data", "home", "temp"]) fs.mkdirSync(path.join(directory, name), { recursive: true });
  const env = { ...process.env, REVERIE_READER_ROOT: root, REVERIE_READER_APP_ROOT: appRoot,
    REVERIE_READER_PACKAGED: packaged ? "1" : "0", REVERIE_READER_DIRECTORY: directory,
    APPDATA: path.join(directory, "app-data"), LOCALAPPDATA: path.join(directory, "local-app-data"),
    HOME: path.join(directory, "home"), USERPROFILE: path.join(directory, "home"),
    TEMP: path.join(directory, "temp"), TMP: path.join(directory, "temp"), TMPDIR: path.join(directory, "temp"),
    VITE_DEV_SERVER_URL: "", PROXY_PORT: "", COVER_QUIET: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawnSync(require("electron"), [script], { cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 95000, maxBuffer: 8 * 1024 * 1024 });
  const logFile = path.join(directory, "stages.log");
  if (fs.existsSync(logFile)) console.log(fs.readFileSync(logFile, "utf8"));
  if (child.error || child.status !== 0) {
    if (child.stdout) console.error(child.stdout);
    if (child.stderr) console.error(child.stderr);
  }
  if (child.error) throw child.error;
  assert.equal(child.status, 0, "Native reader resource smoke failed; see stage log above");
  assert.ok(fs.existsSync(path.join(directory, "result.json")), "Missing native reader result");
  console.log(`PASS native reader resources ${fs.readFileSync(path.join(directory, "result.json"), "utf8")}`);
} finally {
  const absolute = path.resolve(directory);
  assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
  assert.ok(path.basename(absolute).startsWith("reverie-reader-resource-ui-"));
  assert.notEqual(absolute, path.resolve(os.tmpdir()));
  fs.rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
