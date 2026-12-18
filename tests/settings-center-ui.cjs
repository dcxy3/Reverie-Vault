const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

// Run after `npm run build`. Uses the real bundled renderer, preload and main;
// no Playwright, mock business API, development server or real AppData profile.
function runInElectron() {
  const { app, session, ipcMain, dialog } = require("electron");
  const fs = require("node:fs");
  const path = require("node:path");
  const assert = require("node:assert/strict");
  const { setTimeout: delay } = require("node:timers/promises");
  const root = process.env.REVERIE_TEST_ROOT;
  const directory = process.env.REVERIE_TEST_DIRECTORY;
  const results = path.join(root, "test-results");
  const logFile = path.join(directory, "stages.log");
  const log = message => fs.appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`);
  const oldRoot = path.join(directory, "old-library-root");
  const newRoot = path.join(directory, "new-library-root");
  const migrationTarget = path.join(directory, "empty-migration-target");
  const channels = Object.create(null);
  const rendererConsole = [];
  const blockedRequests = [];
  const pathStats = [];
  let relaunchCalls = 0;
  let testedWindow;
  let finished = false;
  const count = channel => channels[channel] || 0;
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, async (event, ...args) => {
    channels[channel] = count(channel) + 1;
    return listener(event, ...args);
  });
  const stat = fs.promises.stat.bind(fs.promises);
  fs.promises.stat = (file, ...args) => {
    if (typeof file === "string" && [oldRoot, newRoot].some(base => {
      const relative = path.relative(base, file);
      return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
    })) pathStats.push(file);
    return stat(file, ...args);
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, ...args) => {
    if (/^https?:/i.test(String(url?.url || url))) {
      blockedRequests.push(String(url?.url || url));
      return Promise.reject(new Error("External HTTP disabled by settings UI test"));
    }
    return originalFetch(url, ...args);
  };
  // Only the native folder picker is controlled; dialog:pickFolder still runs
  // through its real registered handler, and relocation itself is never invoked.
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [migrationTarget] });
  app.relaunch = () => { relaunchCalls++; throw new Error("Unexpected relaunch: confirmation safety regression"); };
  for (const [name, subdirectory] of [["appData", "app-data"], ["userData", "bootstrap-profile"],
    ["sessionData", "bootstrap-session"], ["temp", "temp"], ["logs", "bootstrap-logs"], ["crashDumps", "bootstrap-crash"]]) {
    const value = path.join(directory, subdirectory);
    fs.mkdirSync(value, { recursive: true });
    app.setPath(name, value);
  }
  app.getAppPath = () => root;
  for (const base of [oldRoot, newRoot]) {
    for (const name of ["main-game", "trash-game"]) {
      fs.mkdirSync(path.join(base, name), { recursive: true });
      fs.writeFileSync(path.join(base, name, "fixture.exe"), `fixture executable: ${name}; never launched`);
    }
    fs.mkdirSync(path.join(base, "books"), { recursive: true });
    fs.writeFileSync(path.join(base, "books", "fixture.txt"), "设置中心原生UI测试读物。不会删除本体。", "utf8");
  }
  fs.mkdirSync(migrationTarget);
  fs.mkdirSync(results, { recursive: true });

  async function finish(code, error) {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    if (error) {
      log(`FAIL ${error.stack || error}`);
      log(`CHANNELS ${JSON.stringify(channels)}`);
      log(`PATH_STATS ${JSON.stringify(pathStats)}`);
      log(`RENDERER_CONSOLE ${JSON.stringify(rendererConsole.slice(-60))}`);
      if (testedWindow && !testedWindow.isDestroyed()) {
        try { fs.writeFileSync(path.join(results, "settings-center-failure.png"), (await testedWindow.webContents.capturePage()).toPNG()); }
        catch (captureError) { log(`Failure screenshot unavailable: ${captureError.message}`); }
      }
    } else {
      log(`CHANNELS ${JSON.stringify(channels)}`);
      log(`PASS; external HTTP blocked=${blockedRequests.length}; relaunch=${relaunchCalls}`);
    }
    app.exit(code);
  }
  const deadline = setTimeout(() => {
    log("TIMEOUT: settings center test exceeded 110 seconds");
    setTimeout(() => app.exit(1), 1500);
    void finish(1, new Error("Settings UI global timeout"));
  }, 110000);
  process.on("uncaughtException", error => { void finish(1, error); });
  process.on("unhandledRejection", error => { void finish(1, error); });
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const external = /^https?:/i.test(details.url);
      if (external) blockedRequests.push(details.url);
      callback({ cancel: external });
    });
  });
  app.on("browser-window-created", (_event, window) => {
    if (testedWindow) return;
    testedWindow = window;
    window.setPosition(-10000, -10000);
    window.setSize(1400, 940);
    window.hide();
    window.webContents.setBackgroundThrottling(false);
    window.webContents.on("console-message", (_event, level, message, line, source) => {
      rendererConsole.push({ level, message, line, source });
    });
    window.webContents.on("render-process-gone", (_event, details) => { void finish(1, new Error(`Renderer exited: ${JSON.stringify(details)}`)); });
    window.webContents.once("did-finish-load", () => {
      check(window).then(() => finish(0)).catch(error => finish(1, error));
    });
  });

  async function check(window) {
    const evaluate = code => window.webContents.executeJavaScript(code, true);
    async function until(code, label = code) {
      let lastError;
      for (let attempt = 0; attempt < 150; attempt++) {
        try { if (await evaluate(code)) return; } catch (error) { lastError = error; }
        await delay(80);
      }
      throw new Error(`UI condition timed out: ${label}${lastError ? `; ${lastError.message}` : ""}`);
    }
    const idle = () => until('document.querySelector("[role=dialog][aria-modal=true]")?.getAttribute("aria-busy") === "false"', "settings not busy");
    async function clickSelector(selector) {
      await until(`Boolean(document.querySelector(${JSON.stringify(selector)})) && !document.querySelector(${JSON.stringify(selector)}).disabled`, selector);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    }
    async function clickText(text, scope = '[role="dialog"][aria-modal="true"]') {
      const expression = `Array.from(document.querySelector(${JSON.stringify(scope)})?.querySelectorAll("button") || []).find(button => button.textContent.replace(/\\s+/g, " ").trim() === ${JSON.stringify(text)} && !button.disabled)`;
      await until(`Boolean(${expression})`, `enabled button: ${text}`);
      await evaluate(`(${expression}).click()`);
    }
    async function tab(name) {
      await idle();
      await clickSelector(`[role="tab"][data-settings-tab="${name}"]`);
      await until(`document.querySelector('[data-settings-tab="${name}"]')?.getAttribute("aria-selected") === "true"`);
      await idle();
      assert.equal(await evaluate('Boolean(document.querySelector("[role=tabpanel]"))'), true);
    }
    async function openSettings() {
      await clickSelector('[aria-label="统一设置中心"]');
      await idle();
      assert.equal(await evaluate('document.querySelectorAll("[role=tab]").length'), 4);
    }
    async function reloadUI() {
      const loaded = new Promise(resolve => window.webContents.once("did-finish-load", resolve));
      window.webContents.reload();
      await loaded;
      await until('Boolean(document.querySelector("[aria-label=统一设置中心]"))');
      await until('document.body.textContent.includes("Settings UI Fixture Game")', "seeded game rendered");
      await delay(200);
    }
    async function screenshot(filename) {
      await evaluate('document.fonts.ready.then(() => true)');
      await delay(180);
      const image = await window.webContents.capturePage();
      assert.equal(image.isEmpty(), false);
      fs.writeFileSync(path.join(results, filename), image.toPNG());
      log(`SCREENSHOT ${filename}`);
    }
    async function setInput(suffix, value) {
      await evaluate(`(() => { const input = document.querySelector('input[id$="${suffix}"]');
        if (!input) throw new Error("Missing semantic input: ${suffix}");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event("input", {bubbles:true}));
        input.dispatchEvent(new Event("change", {bubbles:true})); })()`);
    }

    await until('Boolean(window.galLauncher?.loadLibraryState) && Boolean(document.querySelector("[aria-label=统一设置中心]"))');
    const now = new Date().toISOString();
    const game = (id, title, folder) => ({ id, title, originalTitle: "", description: "原生 Electron 隔离验证资料", developer: "",
      releaseDate: "", installPath: path.join(oldRoot, folder), executablePath: path.join(oldRoot, folder, "fixture.exe"),
      workingDirectory: path.join(oldRoot, folder), coverPath: "", backgroundPath: "", status: "未开始", tags: ["UI自检"], rating: 0,
      playCount: 0, totalPlaySeconds: 0, currentSessionId: null, currentSessionStartedAt: null, lastPlayedAt: null,
      createdAt: now, updatedAt: now, bgmRatingCheckedAt: now, sessions: [] });
    const games = [game("settings-main-game", "Settings UI Fixture Game", "main-game"),
      game("settings-trash-game", "Settings UI Trash Fixture", "trash-game")];
    const reading = [{ id: "settings-reader", title: "Settings UI Fixture Book", kind: "novel", format: "txt", importedAt: now,
      filePath: path.join(oldRoot, "books", "fixture.txt"), lastReadPage: 0, lastReadLocation: "", totalReadingSeconds: 15 }];
    const seeded = await evaluate(`(async () => { const api=window.galLauncher;
      let state=await api.loadLibraryState(); await api.saveLibrary(${JSON.stringify(games)},state.revision);
      state=await api.loadLibraryState(); await api.saveReadingLibrary(${JSON.stringify(reading)},state.revision);
      state=await api.loadLibraryState(); return api.moveToTrash("games","settings-trash-game",state.revision); })()`);
    assert.equal(seeded.games.length, 1);
    assert.equal(seeded.readingItems.length, 1);
    assert.equal(count("trash:move"), 1);
    await reloadUI();
    const actualStorage = await evaluate("window.galLauncher.getStorageLocation()");
    assert.equal(actualStorage.directory, app.getPath("userData"));
    const within = path.relative(directory, actualStorage.directory);
    assert.ok(within && within !== ".." && !within.startsWith(`..${path.sep}`) && !path.isAbsolute(within));
    log(`Isolated userData=${actualStorage.directory}`);

    const statsBeforeOpen = pathStats.length;
    await openSettings();
    assert.equal(count("paths:inspect"), 0);
    assert.equal(pathStats.length, statsBeforeOpen, "opening settings must not stat registered paths");
    assert.equal(await evaluate(`Array.from(document.querySelectorAll("[role=tabpanel] dd")).some(element => element.textContent === ${JSON.stringify(actualStorage.directory)})`), true);
    const startupSwitch = '[role="switch"][aria-label="播放开屏动画"]';
    await clickSelector(startupSwitch);
    await until(`document.querySelector(${JSON.stringify(startupSwitch)})?.getAttribute("aria-checked") === "true" && document.querySelector(".startup-toggle")?.getAttribute("aria-pressed") === "true"`);
    assert.equal(await evaluate('Boolean(document.querySelector(".startup-film"))'), false, "enabling preference must not start a film over settings");
    await clickSelector(startupSwitch);
    await until(`document.querySelector(${JSON.stringify(startupSwitch)})?.getAttribute("aria-checked") === "false" && document.querySelector(".startup-toggle")?.getAttribute("aria-pressed") === "false"`);
    await screenshot("settings-center-general.png");
    log("General: actual isolated directory displayed; startup preference synchronizes with sidebar");

    await clickText("选择空目录");
    await idle();
    await until(`document.querySelector('input[id$="-target"]')?.value === ${JSON.stringify(migrationTarget)}`);
    await clickText("迁移数据并重启");
    await until('Boolean(document.querySelector("[role=group]"))');
    assert.equal(count("storage:relocate"), 0);
    assert.equal(relaunchCalls, 0);
    await clickText("取消", '[role="group"]');
    await until('!document.querySelector("[role=group]")');
    assert.equal(count("storage:relocate"), 0);
    assert.deepEqual(fs.readdirSync(migrationTarget), []);
    log("Storage: real folder-pick channel opens confirmation; cancellation makes zero relocation/relaunch calls");

    await tab("paths");
    assert.equal(count("paths:inspect"), 0);
    assert.equal(pathStats.length, statsBeforeOpen, "visiting Paths alone must not stat registered paths");
    await clickText("开始检查");
    await idle();
    await until('Boolean(document.querySelector(".settings-stats"))');
    assert.equal(count("paths:inspect"), 1);
    assert.ok(pathStats.length > statsBeforeOpen, "explicit inspection must really stat registered local paths");
    log(`Paths: explicit inspection only; registered-path stat calls=${pathStats.length - statsBeforeOpen}`);

    await tab("backups");
    const createdBefore = count("backup:create");
    await clickText("立即创建快照");
    await idle();
    assert.equal(count("backup:create"), createdBefore + 1);
    const manualArticle = 'Array.from(document.querySelectorAll("[role=tabpanel] article")).find(article => article.querySelector("strong")?.textContent === "手动备份")';
    await until(`Boolean(${manualArticle})`);
    await evaluate(`(${manualArticle}).querySelector("button").click()`);
    await idle();
    await until('Boolean(document.querySelector(".settings-preview"))');
    assert.ok(count("backup:preview") >= 1);
    assert.equal(await evaluate('document.querySelector(".settings-preview").textContent.includes("Settings UI Fixture Game") && document.querySelector(".settings-preview").textContent.includes("Settings UI Fixture Book")'), true);
    assert.equal(count("backup:restore"), 0);
    await clickText("恢复此版本");
    await until('Boolean(document.querySelector("[role=group]"))');
    assert.equal(count("backup:restore"), 0, "opening restore confirmation must not invoke restoration");
    await clickText("取消", '[role="group"]');
    await until('!document.querySelector("[role=group]")');
    assert.equal(count("backup:restore"), 0);
    log("Backups: manually created and previewed real snapshot; restore confirmation cancelled with zero restore calls");

    await tab("trash");
    const trashArticle = 'Array.from(document.querySelectorAll("[role=tabpanel] article")).find(article => article.querySelector("strong")?.textContent === "Settings UI Trash Fixture")';
    await until(`Boolean(${trashArticle})`);
    await evaluate(`Array.from((${trashArticle}).querySelectorAll("button")).find(button => button.textContent.trim() === "恢复").click()`);
    await idle();
    await until(`!(${trashArticle})`);
    const restored = await evaluate("window.galLauncher.loadLibraryState()");
    assert.equal(restored.games.some(item => item.id === "settings-trash-game"), true);
    assert.equal(count("trash:restore"), 1);
    assert.equal(fs.readFileSync(path.join(oldRoot, "trash-game", "fixture.exe"), "utf8"), "fixture executable: trash-game; never launched");
    assert.equal(fs.readFileSync(reading[0].filePath, "utf8"), "设置中心原生UI测试读物。不会删除本体。");
    log("Trash: real API move followed by UI restore; original executable and book remain byte-identical");

    await tab("paths");
    await setInput("-old-root", oldRoot);
    await setInput("-new-root", newRoot);
    const applyBefore = count("paths:apply");
    await clickText("预览映射");
    await idle();
    await until('Boolean(document.querySelector(".settings-mapping-table"))');
    assert.equal(count("paths:apply"), applyBefore);
    assert.ok(count("paths:preview") >= 1);
    assert.equal(await evaluate(`document.querySelector(".settings-mapping-table").textContent.includes(${JSON.stringify(newRoot)})`), true);
    const unchanged = await evaluate("window.galLauncher.loadLibraryState()");
    assert.equal(unchanged.games.find(item => item.id === "settings-main-game").executablePath, games[0].executablePath);
    await evaluate('document.querySelector(".settings-root-grid").scrollIntoView({block:"start"})');
    await screenshot("settings-center-paths.png");
    await evaluate('Array.from(document.querySelectorAll("[role=tabpanel] button")).find(button => /^应用 \\d+ 处可用映射$/.test(button.textContent.trim())).click()');
    await until('Boolean(document.querySelector("[role=group]"))');
    assert.equal(count("paths:apply"), applyBefore, "opening apply confirmation must not mutate metadata");
    const reloaded = new Promise(resolve => window.webContents.once("did-finish-load", resolve));
    await clickText("确认应用并刷新", '[role="group"]');
    await reloaded;
    await until('Boolean(document.querySelector("[aria-label=统一设置中心]")) && document.body.textContent.includes("Settings UI Fixture Game")');
    await delay(250);
    assert.equal(count("paths:apply"), applyBefore + 1);
    const mapped = await evaluate("window.galLauncher.loadLibraryState()");
    assert.equal(mapped.games.find(item => item.id === "settings-main-game").executablePath, path.join(newRoot, "main-game", "fixture.exe"));
    assert.equal(mapped.games.find(item => item.id === "settings-trash-game").installPath, path.join(newRoot, "trash-game"));
    assert.equal(mapped.readingItems[0].filePath, path.join(newRoot, "books", "fixture.txt"));
    assert.equal(fs.readFileSync(games[0].executablePath, "utf8"), "fixture executable: main-game; never launched");
    assert.equal(fs.readFileSync(path.join(newRoot, "main-game", "fixture.exe"), "utf8"), "fixture executable: main-game; never launched");
    assert.equal(fs.readFileSync(reading[0].filePath, "utf8"), "设置中心原生UI测试读物。不会删除本体。");
    assert.equal(count("backup:restore"), 0);
    assert.equal(count("storage:relocate"), 0);
    assert.equal(relaunchCalls, 0);
    assert.equal(await evaluate('Boolean(document.querySelector("[role=dialog][aria-modal=true]"))'), false);
    log("Paths: actual oldRoot→newRoot metadata applied only after confirmation; reload completed, source files unchanged");
  }
  require(path.join(root, "electron", "main.cjs"));
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-settings-center-ui-"));
try {
  const root = path.resolve(__dirname, "..");
  assert.ok(fs.existsSync(path.join(root, "dist", "index.html")), "Run npm run build before the native settings UI test");
  const script = path.join(directory, "native-main.js");
  fs.writeFileSync(script, `(${runInElectron.toString()})();`, "utf8");
  for (const name of ["app-data", "local-app-data", "temp", "home"]) fs.mkdirSync(path.join(directory, name), { recursive: true });
  const env = { ...process.env, REVERIE_TEST_ROOT: root, REVERIE_TEST_DIRECTORY: directory,
    APPDATA: path.join(directory, "app-data"), LOCALAPPDATA: path.join(directory, "local-app-data"),
    HOME: path.join(directory, "home"), USERPROFILE: path.join(directory, "home"),
    TEMP: path.join(directory, "temp"), TMP: path.join(directory, "temp"), TMPDIR: path.join(directory, "temp"),
    VITE_DEV_SERVER_URL: "", PROXY_PORT: "", COVER_QUIET: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(require("electron"), [script], { env, encoding: "utf8", windowsHide: true, timeout: 118000, maxBuffer: 8 * 1024 * 1024 });
  const logFile = path.join(directory, "stages.log");
  if (fs.existsSync(logFile)) console.log(fs.readFileSync(logFile, "utf8"));
  if (result.error || result.status !== 0) {
    if (result.stdout) console.error(result.stdout);
    if (result.stderr) console.error(result.stderr);
  }
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "Native Electron settings center UI check failed; see console and test-results/settings-center-failure.png");
} finally {
  const absolute = path.resolve(directory);
  assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
  assert.ok(path.basename(absolute).startsWith("reverie-settings-center-ui-"));
  assert.notEqual(absolute, path.resolve(os.tmpdir()));
  fs.rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
