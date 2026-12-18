const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

function runInElectron() {
  const { app, session, ipcMain, nativeImage } = require("electron");
  const fs = require("node:fs");
  const path = require("node:path");
  const assert = require("node:assert/strict");
  const { setTimeout: delay } = require("node:timers/promises");
  const directory = process.env.REVERIE_PERF_DIRECTORY;
  const root = process.env.REVERIE_PERF_ROOT;
  const count = Number(process.env.REVERIE_PERF_COUNT);
  const baseline = process.env.REVERIE_PERF_BASELINE === "1";
  const started = performance.now();
  const requests = [];
  const ipc = {};
  const logs = [];
  let finished = false;
  let window;
  for (const [name, child] of [["home", "home"], ["appData", "app-data"], ["userData", "profile"], ["sessionData", "session"], ["temp", "temp"], ["logs", "logs"], ["crashDumps", "crash"]]) {
    const value = path.join(directory, child); fs.mkdirSync(value, { recursive: true }); app.setPath(name, value);
  }
  const data = path.join(directory, "app-data", "Reverie Vault");
  fs.mkdirSync(path.join(data, "library"), { recursive: true });
  const stamp = "2026-01-01T00:00:00.000Z";
  const games = Array.from({ length: count }, (_, index) => ({
    id: `perf-${index}`, title: `Perf Game ${String(index).padStart(5, "0")}`, originalTitle: "", description: "", developer: "Perf fixture", releaseDate: "",
    installPath: "C:\\PerfFixture", executablePath: "C:\\PerfFixture\\never-launched.exe", workingDirectory: "C:\\PerfFixture",
    coverPath: `https://perf.invalid/cover-${index}.jpg`, backgroundPath: `https://perf.invalid/background-${index}.jpg`,
    status: "未开始", tags: ["性能测试"], rating: 0, playCount: 0, totalPlaySeconds: 0, currentSessionId: null, currentSessionStartedAt: null,
    lastPlayedAt: null, createdAt: stamp, updatedAt: stamp, bgmRatingCheckedAt: stamp, sessions: []
  }));
  fs.writeFileSync(path.join(data, "library", "games.json"), JSON.stringify(games));
  const localCover = path.join(directory, "streamed-local-cover.png");
  fs.writeFileSync(localCover, nativeImage.createFromBitmap(Buffer.from([120, 80, 180, 255]), { width: 1, height: 1 }).toPNG());
  app.getAppPath = () => root;
  app.commandLine.appendSwitch("enable-precise-memory-info");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, (event, ...args) => {
    ipc[channel] = (ipc[channel] || 0) + 1; return listener(event, ...args);
  });
  const fetch = globalThis.fetch;
  globalThis.fetch = (url, ...args) => /^https?:/.test(String(url?.url || url)) ? Promise.reject(new Error("External network disabled by isolated perf test")) : fetch(url, ...args);
  app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    if (/^https?:/.test(details.url)) requests.push(details.url);
    callback({ cancel: /^https?:/.test(details.url) });
  }));
  const deadline = setTimeout(() => finish(1, new Error("Native large-library performance test timed out")), 85000);
  async function finish(code, error) {
    if (finished) return; finished = true; clearTimeout(deadline);
    if (error) fs.writeFileSync(path.join(directory, "failure.log"), `${error.stack || error}\n${logs.join("\n")}`);
    app.exit(code);
  }
  app.on("browser-window-created", (_event, created) => {
    if (window) return; window = created;
    window.setPosition(-10000, -10000); window.hide(); window.show = () => window.showInactive(); window.webContents.setBackgroundThrottling(false);
    window.on("close", () => { if (!finished) finish(1, new Error("Performance window closed before checks completed")); });
    window.webContents.on("console-message", (_event, level, message) => { if (level >= 2) logs.push(message); });
    window.webContents.on("render-process-gone", (_event, details) => finish(1, new Error(JSON.stringify(details))));
    window.webContents.once("did-finish-load", () => check().then(() => finish(0)).catch(error => finish(1, error)));
  });
  async function check() {
    const evaluate = code => window.webContents.executeJavaScript(code, true);
    async function until(code, label) {
      for (let attempt = 0; attempt < 120; attempt++) { if (await evaluate(code)) return; await delay(60); }
      throw new Error(`Timed out: ${label || code}`);
    }
    await until('document.querySelectorAll(".shelf-card").length > 0', "game library mounted");
    const bootMs = performance.now() - started;
    await delay(300);
    const result = await evaluate(`({ shelfCards: document.querySelectorAll('.shelf-card').length, initialNodes: document.querySelectorAll('*').length, heapBytes: performance.memory?.usedJSHeapSize || 0 })`);
    result.count = count; result.bootMs = Math.round(bootMs); result.initialRemoteAttempts = requests.filter(url => url.startsWith("https://perf.invalid/")).length;
    result.initialUniqueRemoteUrls = new Set(requests.filter(url => url.startsWith("https://perf.invalid/"))).size;
    result.eagerAudioReads = ipc["window:readCialloAudio"] || 0;
    try {
      window.webContents.debugger.attach("1.3");
      const object = await window.webContents.debugger.sendCommand("Runtime.evaluate", { expression: "window" });
      const events = await window.webContents.debugger.sendCommand("DOMDebugger.getEventListeners", { objectId: object.result.objectId });
      result.onlineListeners = events.listeners.filter(listener => listener.type === "online").length;
      result.offlineListeners = events.listeners.filter(listener => listener.type === "offline").length;
    } finally { if (window.webContents.debugger.isAttached()) window.webContents.debugger.detach(); }
    const localSource = await evaluate(`window.galLauncher.readImageDataUrl(${JSON.stringify(localCover)})`);
    const decoded = await evaluate(`new Promise((resolve, reject) => { const image = new Image(); const timer = setTimeout(() => reject(new Error('Local streamed cover timed out')), 5000); image.onload = () => { clearTimeout(timer); resolve([image.naturalWidth, image.naturalHeight]); }; image.onerror = () => { clearTimeout(timer); reject(new Error('Local streamed cover failed to decode')); }; image.src = ${JSON.stringify(localSource)}; })`);
    assert.deepEqual(decoded, [1, 1]); result.localStreamImageDecoded = true;
    const last = `Perf Game ${String(count - 1).padStart(5, "0")}`;
    await evaluate(`document.querySelector('.cover-row').scrollTo({left: document.querySelector('.cover-row').scrollWidth, behavior: 'instant'})`);
    await until(`Boolean(document.querySelector(${JSON.stringify(`.cover-row [aria-label=${JSON.stringify(last)}]`)}))`, "last shelf game reachable");
    await evaluate(`document.querySelector(${JSON.stringify(`.cover-row [aria-label=${JSON.stringify(last)}]`)}).click()`);
    await until(`document.querySelector('.showcase-overlay h1')?.textContent === ${JSON.stringify(last)}`, "last game selected");
    if (!baseline) {
      assert.ok(result.shelfCards <= 32, `Shelf mounted ${result.shelfCards} cards`);
      assert.ok(result.initialUniqueRemoteUrls <= 48, `Eagerly requested ${result.initialUniqueRemoteUrls} remote images`);
      assert.equal(result.eagerAudioReads, 0, "Unused mystery audio must not be read during startup");
      assert.ok(result.onlineListeners <= 2, `Duplicate online listeners: ${result.onlineListeners}`);
      assert.ok(result.offlineListeners <= 2);
      await evaluate("document.querySelector('.shelf-card.active').focus(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Home', bubbles:true}))");
      await until("document.activeElement?.getAttribute('aria-label') === 'Perf Game 00000'", "Home reaches first virtual game");
    }
    const collectionStart = performance.now();
    await evaluate('document.querySelector("[aria-label=收藏展示柜]").click()');
    await until('document.querySelectorAll(".collection-poster-card").length > 0', "collection mounted");
    result.collectionMs = Math.round(performance.now() - collectionStart);
    result.collectionCards = await evaluate("document.querySelectorAll('.collection-poster-card').length");
    if (!baseline) assert.ok(result.collectionCards <= 80, `Collection mounted ${result.collectionCards} cards`);
    await evaluate("document.querySelector('.collection-wall').scrollTo({top:document.querySelector('.collection-wall').scrollHeight,behavior:'instant'})");
    await until(`Boolean(document.querySelector(${JSON.stringify(`.collection-wall [aria-label=${JSON.stringify(last)}]`)}))`, "last collection game reachable");
    result.collectionEndCards = await evaluate("document.querySelectorAll('.collection-poster-card').length");
    await evaluate(`document.querySelector(${JSON.stringify(`.collection-wall [aria-label=${JSON.stringify(last)}]`)}).click()`);
    await until(`document.querySelector('.showcase-overlay h1')?.textContent === ${JSON.stringify(last)}`, "collection selection remains correct");
    assert.equal(await evaluate("document.querySelectorAll('.shelf-card.active').length"), 1);
    result.errors = logs.filter(message => !/ERR_BLOCKED_BY_CLIENT|ERR_FAILED|Autofocus|Electron Security Warning/.test(message));
    result.totalRemoteAttempts = requests.filter(url => url.startsWith("https://perf.invalid/")).length;
    result.ipc = ipc;
    fs.writeFileSync(path.join(directory, "result.json"), JSON.stringify(result, null, 2));
  }
  require(path.join(root, "electron", "main.cjs"));
}

const root = path.resolve(__dirname, "..");
const baseline = process.argv.includes("--baseline");
const sizes = process.env.REVERIE_PERF_SIZES ? process.env.REVERIE_PERF_SIZES.split(",").map(Number) : [1000, 5000];
const output = [];
for (const count of sizes) {
  assert.ok(Number.isInteger(count) && count > 0 && count <= 5000);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-library-render-ui-"));
  const script = path.join(directory, "driver.js");
  try {
    fs.writeFileSync(script, `(${runInElectron.toString()})();`);
    const env = { ...process.env, REVERIE_PERF_DIRECTORY: directory, REVERIE_PERF_ROOT: root, REVERIE_PERF_COUNT: String(count), REVERIE_PERF_BASELINE: baseline ? "1" : "0",
      APPDATA: path.join(directory, "app-data"), LOCALAPPDATA: path.join(directory, "local"), USERPROFILE: directory, HOME: directory, TEMP: path.join(directory, "temp"), TMP: path.join(directory, "temp"), TMPDIR: path.join(directory, "temp") };
    delete env.ELECTRON_RUN_AS_NODE; delete env.VITE_DEV_SERVER_URL;
    const child = spawnSync(require("electron"), [script], { cwd: root, env, encoding: "utf8", timeout: 95000 });
    if (child.status !== 0 || !fs.existsSync(path.join(directory, "result.json"))) {
      const failure = path.join(directory, "failure.log");
      throw new Error(`Native perf ${count} failed: ${child.error?.message || child.status}\n${fs.existsSync(failure) ? fs.readFileSync(failure, "utf8") : "No driver log"}\n${child.stdout}\n${child.stderr}`);
    }
    const result = JSON.parse(fs.readFileSync(path.join(directory, "result.json"), "utf8")); output.push(result);
    console.log(JSON.stringify(result));
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("reverie-library-render-ui-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
const results = path.join(root, "test-results"); fs.mkdirSync(results, { recursive: true });
fs.writeFileSync(path.join(results, `library-render-${baseline ? "baseline" : "optimized"}.json`), JSON.stringify({ recordedAt: new Date().toISOString(), scenarios: output }, null, 2));
console.log(`PASS: isolated native library render ${baseline ? "baseline" : "regression"}`);
