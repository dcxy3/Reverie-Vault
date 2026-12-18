const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

// Run after `npm run build`. Three real main/preload/dist-renderer processes
// share ONLY this test's disposable profile. All business IPC remains real.
// Only native SaveDialog responses, external network and relaunch are controlled.
function runInElectron() {
  const { app, session, ipcMain, dialog, safeStorage } = require("electron");
  const fs = require("node:fs");
  const path = require("node:path");
  const assert = require("node:assert/strict");
  const { setTimeout: delay } = require("node:timers/promises");
  const root = process.env.REVERIE_CLEANUP_TEST_ROOT;
  const directory = process.env.REVERIE_CLEANUP_TEST_DIRECTORY;
  const stage = Number(process.env.REVERIE_CLEANUP_TEST_STAGE);
  const data = path.join(directory, "custom-data");
  const manifestFile = path.join(directory, "fixture-state.json");
  const results = path.join(root, "test-results");
  const logFile = path.join(directory, `stage-${stage}.log`);
  const pendingFile = path.join(data, ".reverie-vault-cleanup-pending.json");
  const cleanupScope = "[data-app-data-cleanup]";
  const groupScope = `${cleanupScope} [role=group]`;
  const channels = Object.create(null);
  const rendererConsole = [];
  const networkRequests = [];
  const saveDialogResults = [];
  let testedWindow;
  let finished = false;
  let expectedRequest = null;
  let relaunchCalls = 0;
  let saveDialogCalls = 0;
  const count = channel => channels[channel] || 0;
  const log = message => fs.appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`);
  const manifest = () => JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const saveManifest = value => fs.writeFileSync(manifestFile, JSON.stringify(value, null, 2));
  function within(parent, child) {
    const relative = path.relative(parent, child);
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  }
  function assertOriginals() {
    const fixture = manifest();
    for (const entry of fixture.sources) assert.equal(fs.readFileSync(entry.path).toString("base64"), entry.base64, `Original source changed: ${entry.path}`);
    for (const entry of fixture.keepFiles) assert.equal(fs.readFileSync(entry.path, "utf8"), entry.content, `Unknown/migration file changed: ${entry.path}`);
    assert.equal(fs.readFileSync(fixture.pointer, "utf8"), fixture.pointerBytes, "Custom data directory pointer must remain byte-identical");
    assert.equal(JSON.parse(fs.readFileSync(fixture.pointer, "utf8")).currentDirectory, data);
    assert.equal(app.getPath("userData"), data, "Startup must continue using the selected custom data directory");
  }
  function assertAuthAndCoversRetained() {
    const fixture = manifest();
    assert.equal(fs.readFileSync(path.join(data, "library", "netease-auth.json"), "utf8"), fixture.authBytes, "Cache cleanup must preserve encrypted music auth bytes");
    for (const entry of fixture.coverFiles) assert.equal(fs.readFileSync(entry.path).toString("base64"), entry.base64, "Cache cleanup must preserve cover/background bytes");
    for (const file of fixture.snapshots) assert.equal(fs.existsSync(file), true, "Cache cleanup must preserve known snapshots");
  }
  function completeScheduledRequest(mode, info) {
    assert.equal(mode, expectedRequest, "Unexpected destructive mode requested through UI");
    assert.equal(count("cleanup:request"), 1, "Exactly one cleanup request is allowed in this process");
    assert.equal(info.pendingMode, mode);
    const ticket = JSON.parse(fs.readFileSync(pendingFile, "utf8"));
    assert.equal(ticket.mode, mode);
    assert.equal(ticket.directory, data);
    assertOriginals();
    assertAuthAndCoversRetained();
    for (const item of manifest().cacheSentinels) {
      if (stage === 1) assert.equal(fs.existsSync(item), true, "Scheduling cache cleanup must not execute it immediately");
    }
    if (stage === 2) assert.equal(JSON.parse(fs.readFileSync(path.join(data, "library", "games.json"), "utf8")).length, 1, "Scheduling reset must not empty metadata immediately");
    assert.equal(relaunchCalls, 0);
    fs.writeFileSync(path.join(directory, `stage-${stage}-result.json`), JSON.stringify({ stage, pendingMode: info.pendingMode, channels, relaunchCalls, saveDialogCalls }, null, 2));
    log(`PASS: real UI cleanup:request scheduled ${mode}; pending recorded; no immediate deletion; ${JSON.stringify(channels)}`);
    finished = true;
    clearTimeout(deadline);
    // The business handler's real 250ms restart timer is intentionally left intact.
    // Exit this process on the next turn, before it can ever call relaunch/quit.
    setImmediate(() => app.exit(0));
  }
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, async (event, ...args) => {
    channels[channel] = count(channel) + 1;
    const value = await listener(event, ...args);
    if (channel === "cleanup:request") completeScheduledRequest(args[0], value);
    return value;
  });
  dialog.showSaveDialog = async (_window, options) => {
    saveDialogCalls++;
    assert.match(options.title, /重置前导出资料备份/);
    assert.ok(saveDialogResults.length > 0, "Unexpected native SaveDialog");
    return saveDialogResults.shift();
  };
  dialog.showErrorBox = (title, content) => { throw new Error(`Unexpected startup error dialog: ${title}: ${content}`); };
  app.relaunch = () => {
    relaunchCalls++;
    log("FAIL: real automatic relaunch timer was reached; relaunch is blocked");
    app.exit(1);
  };
  for (const [name, subdirectory] of [["home", "home"], ["appData", "app-data"], ["userData", "bootstrap-profile"],
    ["sessionData", "bootstrap-session"], ["temp", "temp"], ["logs", "bootstrap-logs"], ["crashDumps", "bootstrap-crash"]]) {
    const value = path.join(directory, subdirectory);
    fs.mkdirSync(value, { recursive: true });
    app.setPath(name, value);
  }
  app.getAppPath = () => root;
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  fs.mkdirSync(results, { recursive: true });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, ...args) => {
    if (/^https?:/i.test(String(url?.url || url))) {
      networkRequests.push(String(url?.url || url));
      return Promise.reject(new Error("External HTTP disabled by isolated app cleanup UI regression"));
    }
    return originalFetch(url, ...args);
  };
  async function finish(code, error) {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    if (error) {
      log(`FAIL: ${error.stack || error}`);
      log(`CHANNELS ${JSON.stringify(channels)}`);
      log(`RENDERER_CONSOLE ${JSON.stringify(rendererConsole.slice(-50))}`);
      if (testedWindow && !testedWindow.isDestroyed()) {
        try { fs.writeFileSync(path.join(results, `app-cleanup-stage-${stage}-failure.png`), (await testedWindow.webContents.capturePage()).toPNG()); }
        catch (captureError) { log(`Failure screenshot unavailable: ${captureError.message}`); }
      }
    } else {
      assert.equal(relaunchCalls, 0);
      fs.writeFileSync(path.join(directory, `stage-${stage}-result.json`), JSON.stringify({ stage, channels, relaunchCalls, networkRequests: networkRequests.length }, null, 2));
      log(`PASS: stage ${stage}; ${JSON.stringify(channels)}`);
    }
    app.exit(code);
  }
  const deadline = setTimeout(() => { void finish(1, new Error(`App cleanup UI stage ${stage} exceeded 90 seconds`)); }, 90000);
  process.on("uncaughtException", error => { void finish(1, error); });
  process.on("unhandledRejection", error => { void finish(1, error); });
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const external = /^https?:/i.test(details.url);
      if (external) networkRequests.push(details.url);
      callback({ cancel: external });
    });
  });
  app.on("browser-window-created", (_event, window) => {
    if (testedWindow) return;
    testedWindow = window;
    window.setPosition(-10000, -10000);
    window.setSize(1440, 1040);
    window.hide();
    window.webContents.setBackgroundThrottling(false);
    window.webContents.on("console-message", (_event, level, message, line, source) => rendererConsole.push({ level, message, line, source }));
    window.webContents.on("render-process-gone", (_event, details) => { void finish(1, new Error(`Renderer exited: ${JSON.stringify(details)}`)); });
    window.webContents.once("did-finish-load", () => {
      check(window).then(() => {
        if (!finished && stage < 3) return finish(1, new Error("Stage returned without scheduling its real cleanup request"));
        if (!finished) return finish(0);
      }).catch(error => finish(1, error));
    });
  });

  async function check(window) {
    const evaluate = code => window.webContents.executeJavaScript(code, true);
    async function until(code, label = code) {
      let lastError;
      for (let attempt = 0; attempt < 150; attempt++) {
        try { if (await evaluate(code)) return; } catch (error) { lastError = error; }
        await delay(60);
      }
      throw new Error(`UI condition timed out: ${label}${lastError ? `; ${lastError.message}` : ""}`);
    }
    const idle = () => until('document.querySelector("[role=dialog][aria-modal=true]")?.getAttribute("aria-busy") === "false"', "settings idle");
    function buttonExpression(label, scope = cleanupScope) {
      return `Array.from(document.querySelector(${JSON.stringify(scope)})?.querySelectorAll("button") || []).find(button => button.textContent.replace(/\\s+/g, " ").trim() === ${JSON.stringify(label)})`;
    }
    async function clickText(label, scope = cleanupScope) {
      const expression = buttonExpression(label, scope);
      await until(`Boolean(${expression}) && !(${expression}).disabled`, `enabled button: ${label}`);
      await evaluate(`(${expression}).click()`);
    }
    async function openSettings() {
      await until('Boolean(document.querySelector("[aria-label=统一设置中心]"))');
      await evaluate('document.querySelector("[aria-label=统一设置中心]").click()');
      await idle();
      await until(`Boolean(document.querySelector(${JSON.stringify(cleanupScope)})) && document.querySelector(${JSON.stringify(cleanupScope)}).textContent.includes(${JSON.stringify(data)})`, "cleanup component mounted and static info loaded");
      assert.equal(await evaluate('document.querySelectorAll("[role=dialog][aria-modal=true]").length'), 1, "Cleanup must remain inline in the existing settings dialog");
    }
    async function reloadUI() {
      const loaded = new Promise(resolve => window.webContents.once("did-finish-load", resolve));
      window.webContents.reload();
      await loaded;
      await until('Boolean(document.querySelector("[aria-label=统一设置中心]")) && document.body.textContent.includes("Cleanup UI Fixture Game")');
      await delay(120);
    }
    async function setResetInput(value) {
      await evaluate(`(() => { const input = document.querySelector('input[aria-label="输入清空应用数据确认"]');
        if (!input) throw new Error("Missing cleanup confirmation input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event("input", {bubbles:true}));
        input.dispatchEvent(new Event("change", {bubbles:true})); })()`);
    }
    async function cancelConfirmation() {
      await clickText("取消", groupScope);
      await until(`!document.querySelector(${JSON.stringify(groupScope)})`);
      assert.equal(count("cleanup:request"), 0);
    }
    async function escapeConfirmation() {
      await evaluate(`(() => { const group = document.querySelector(${JSON.stringify(groupScope)});
        const target = group.querySelector("input, button"); target.focus();
        target.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", code:"Escape", bubbles:true, cancelable:true})); })()`);
      await until(`!document.querySelector(${JSON.stringify(groupScope)})`);
      assert.equal(await evaluate('Boolean(document.querySelector("[role=dialog][aria-modal=true]"))'), true, "Escape must cancel cleanup confirmation, not close settings");
      assert.equal(count("cleanup:request"), 0);
    }
    async function assertLiveLibrary() {
      const state = await evaluate("window.galLauncher.loadLibraryState()");
      assert.equal(state.games.length, 1);
      assert.equal(state.games[0].id, "cleanup-ui-game");
      assert.equal(state.games[0].totalPlaySeconds, 4321);
      assert.equal(state.games[0].playCount, 3);
      assert.equal(state.readingItems.length, 1);
      assert.equal(state.readingItems[0].lastReadPage, 7);
      assert.equal(state.readingItems[0].totalReadingSeconds, 987);
      assert.equal((await evaluate("window.galLauncher.listTrashEntries()")).length, 1);
      assert.equal((await evaluate("window.galLauncher.loadLocalMusicLibrary()")).length, 1);
      return state;
    }
    async function assertLastResult(mode) {
      const info = await evaluate("window.galLauncher.getAppCleanupInfo()");
      assert.equal(info.pendingMode, null);
      assert.equal(info.lastResult?.mode, mode);
      assert.equal(info.lastResult?.success, true, `Cleanup failed: ${JSON.stringify(info.lastResult)}`);
      assert.ok(info.lastResult.deletedFiles > 0);
      assert.ok(info.lastResult.deletedBytes > 0);
      assert.deepEqual(info.lastResult.warnings, []);
      await openSettings();
      const title = mode === "cache" ? "上次缓存清理：成功" : "上次应用数据重置：成功";
      await until(`document.querySelector(${JSON.stringify(cleanupScope)}).textContent.includes(${JSON.stringify(title)})`, "real startup cleanup result visible in settings");
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(cleanupScope)}).textContent.includes(${JSON.stringify(`${info.lastResult.deletedFiles.toLocaleString("zh-CN")} 个文件`)})`), true);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(cleanupScope)}).textContent.includes(${JSON.stringify(`${info.lastResult.deletedBytes.toLocaleString("zh-CN")} bytes`)})`), true);
      log(`STARTUP_RESULT ${JSON.stringify(info.lastResult)}`);
    }
    await until('Boolean(window.galLauncher?.getAppCleanupInfo) && Boolean(document.querySelector("[aria-label=统一设置中心]"))');
    assertOriginals();
    for (const name of ["appData", "userData", "sessionData", "temp", "logs", "crashDumps"]) assert.ok(within(directory, app.getPath(name)), `Unisolated Electron path: ${name}`);
    if (stage === 1) {
      const fixture = manifest();
      const now = new Date().toISOString();
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6L9sAAAAASUVORK5CYII=", "base64");
      fixture.coverFiles = ["covers", "backgrounds", "reading-covers", "cover-candidates"].map(name => {
        const file = path.join(data, "library", name, "cleanup-ui-fixture.png");
        fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, png);
        return { path: file, base64: png.toString("base64") };
      });
      const game = { id: "cleanup-ui-game", title: "Cleanup UI Fixture Game", originalTitle: "", description: "Isolated native cleanup regression", developer: "",
        releaseDate: "", installPath: path.dirname(fixture.sources[0].path), executablePath: fixture.sources[0].path,
        workingDirectory: path.dirname(fixture.sources[0].path), coverPath: fixture.coverFiles[0].path, backgroundPath: fixture.coverFiles[1].path,
        status: "进行中", tags: ["UI回归"], rating: 0, playCount: 3, totalPlaySeconds: 4321,
        currentSessionId: null, currentSessionStartedAt: null, lastPlayedAt: now, createdAt: now, updatedAt: now, bgmRatingCheckedAt: now, sessions: [] };
      const trashGame = { ...game, id: "cleanup-ui-trash-game", title: "Cleanup UI Trash Fixture" };
      const reading = [{ id: "cleanup-ui-book", title: "Cleanup UI Fixture Book", kind: "novel", format: "txt", importedAt: now,
        filePath: fixture.sources[1].path, coverPath: fixture.coverFiles[2].path, lastReadPage: 7, lastReadLocation: "fixture-chapter", totalReadingSeconds: 987 }];
      await evaluate(`(async () => { const api = window.galLauncher; let state = await api.loadLibraryState();
        await api.saveLibrary(${JSON.stringify([game, trashGame])}, state.revision); state = await api.loadLibraryState();
        await api.saveReadingLibrary(${JSON.stringify(reading)}, state.revision); state = await api.loadLibraryState();
        await api.moveToTrash("games", "cleanup-ui-trash-game", state.revision);
        await api.saveAppSettings({autoBackupEnabled:false,backupRetention:7}); await api.createBackupVersion();
        localStorage.setItem("cleanup-ui-sentinel", "retained-before-reset"); })()`);
      assert.equal(safeStorage.isEncryptionAvailable(), true, "Native encrypted music auth fixture requires safeStorage");
      fixture.authBytes = JSON.stringify({ encryptedCookie: safeStorage.encryptString("MUSIC_U=isolated-cleanup-ui-fixture; __csrf=fixture").toString("base64") });
      fs.writeFileSync(path.join(data, "library", "netease-auth.json"), fixture.authBytes);
      fs.writeFileSync(path.join(data, "library", "local-music.json"), JSON.stringify([{ id: "cleanup-ui-song", title: "Cleanup UI Fixture Song", filePath: fixture.sources[2].path, format: "mp3" }]));
      fixture.snapshots = fs.readdirSync(path.join(data, "library-backups")).filter(name => /^snapshot-[0-9a-f-]+\.json$/.test(name)).map(name => path.join(data, "library-backups", name));
      assert.ok(fixture.snapshots.length > 0);
      fixture.cacheSentinels = ["temp/cleanup-ui-cache-sentinel.txt", "logs/cleanup-ui-cache-sentinel.log", "library/cover-candidate-cache/cleanup-ui-cache-sentinel.json"].map(relative => {
        const file = path.join(data, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `Disposable cache sentinel: ${relative}`); return file;
      });
      saveManifest(fixture);
      await reloadUI();
      await assertLiveLibrary();
      assertAuthAndCoversRetained();
      await openSettings();
      assert.equal(count("cleanup:request"), 0);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(cleanupScope)}).textContent.includes("旧迁移副本") && document.querySelector(${JSON.stringify(cleanupScope)}).textContent.includes("路径指针")`), true);
      await clickText("清理缓存");
      await until(`Boolean(document.querySelector(${JSON.stringify(groupScope)}))`);
      assert.equal(count("cleanup:request"), 0);
      await cancelConfirmation();
      await clickText("清理缓存");
      await escapeConfirmation();
      await clickText("清空应用数据");
      const finalReset = buttonExpression("确认清空数据并重启", groupScope);
      for (const value of ["", "清空应用数椐", "清空应用数据 ", " 清空应用数据"]) {
        await setResetInput(value);
        await until(`(${finalReset})?.disabled === true`, "reset with empty/mistyped/spaced text remains disabled");
        await evaluate(`(${finalReset}).click()`);
        assert.equal(count("cleanup:request"), 0);
      }
      await setResetInput("清空应用数据");
      await until(`(${finalReset})?.disabled === false`, "exact reset confirmation enables final button");
      // Hidden Chromium windows can capture an old compositor frame mid-fade.
      // Keep this window offscreen but visible, finish the existing fade, then
      // wait for fresh animation frames before collecting actual UI evidence.
      window.showInactive();
      await evaluate(`(() => { document.querySelector(".settings-backdrop").getAnimations().forEach(animation => animation.finish());
        const group = document.querySelector(${JSON.stringify(groupScope)});
        group.scrollIntoView({block:"center",behavior:"instant"});
        group.querySelector("input").focus({preventScroll:true});
        return document.fonts.ready.then(() => true); })()`);
      window.webContents.invalidate();
      await delay(250);
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
      const confirmationVisible = await evaluate(`(() => { const group = document.querySelector(${JSON.stringify(groupScope)}).getBoundingClientRect();
        const panel = document.querySelector(".settings-main").getBoundingClientRect();
        return group.height > 100 && group.top >= panel.top && group.bottom <= panel.bottom; })()`);
      assert.equal(confirmationVisible, true, "Reset confirmation must be in the captured settings viewport");
      const image = await window.webContents.capturePage();
      assert.equal(image.isEmpty(), false);
      fs.writeFileSync(path.join(results, "app-cleanup-confirm.png"), image.toPNG());
      await cancelConfirmation();
      await clickText("清空应用数据");
      await setResetInput("清空应用数据");
      await escapeConfirmation();
      log("GATES: cache cancel/Esc, reset exact-input enablement/cancel/Esc all made zero cleanup:request calls");

      saveDialogResults.push({ canceled: true, filePath: undefined });
      await clickText("重置前导出资料备份");
      await idle();
      assert.equal(count("cleanup:exportBackup"), 1);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(cleanupScope)}).textContent.includes("资料备份已导出")`), false, "Cancelled SaveDialog must not report export success");
      const refusedExport = path.join(data, "must-not-export-here.json");
      saveDialogResults.push({ canceled: false, filePath: refusedExport });
      await clickText("重置前导出资料备份");
      await idle();
      await until(`Boolean(document.querySelector('${cleanupScope} [role=alert]'))`, "inside-profile backup export rejected inline");
      assert.equal(fs.existsSync(refusedExport), false);
      saveDialogResults.push({ canceled: false, filePath: fixture.exportFile });
      await clickText("重置前导出资料备份");
      await idle();
      await until(`document.querySelector(${JSON.stringify(cleanupScope)}).textContent.includes("资料备份已导出")`);
      const exported = JSON.parse(fs.readFileSync(fixture.exportFile, "utf8"));
      assert.equal(exported.app, "Reverie Vault"); assert.equal(exported.games[0].id, game.id); assert.equal(exported.readingItems[0].id, reading[0].id);
      assert.equal(within(data, fixture.exportFile), false);
      assert.equal(count("cleanup:request"), 0);
      assert.equal(saveDialogCalls, 3);
      assertOriginals();
      log("EXPORT: native cancellation has no success; profile-local path rejected; real external JSON written through actual IPC");
      session.defaultSession.flushStorageData();
      await delay(180);
      await clickText("清理缓存");
      expectedRequest = "cache";
      await clickText("确认清理缓存并重启", groupScope);
      await delay(1000); // The IPC wrapper must have exited before this can resolve.
      if (!finished) throw new Error("Expected cache cleanup request was not observed");
    } else if (stage === 2) {
      for (const file of manifest().cacheSentinels) assert.equal(fs.existsSync(file), false, "Startup cache cleanup must remove our sentinels, regardless of Chromium rebuilding other caches");
      assertAuthAndCoversRetained();
      await assertLiveLibrary();
      assert.equal(await evaluate('localStorage.getItem("cleanup-ui-sentinel")'), "retained-before-reset");
      const settings = await evaluate("window.galLauncher.getAppSettings()");
      assert.equal(settings.autoBackupEnabled, false); assert.equal(settings.backupRetention, 7);
      await assertLastResult("cache");
      assertOriginals();
      await clickText("清空应用数据");
      await setResetInput("清空应用数据");
      expectedRequest = "reset";
      await clickText("确认清空数据并重启", groupScope);
      await delay(1000);
      if (!finished) throw new Error("Expected data reset request was not observed");
    } else {
      assert.equal(stage, 3);
      const fixture = manifest();
      const state = await evaluate("window.galLauncher.loadLibraryState()");
      assert.deepEqual(state.games, []); assert.deepEqual(state.readingItems, []);
      assert.deepEqual(await evaluate("window.galLauncher.listTrashEntries()"), []);
      assert.deepEqual(await evaluate("window.galLauncher.loadLocalMusicLibrary()"), []);
      assert.equal((await evaluate("window.galLauncher.getMusicSession()")).loggedIn, false);
      assert.equal(fs.existsSync(path.join(data, "library", "netease-auth.json")), false);
      for (const entry of fixture.coverFiles) assert.equal(fs.existsSync(entry.path), false, "Known managed covers/backgrounds must be removed by reset");
      for (const file of fixture.snapshots) assert.equal(fs.existsSync(file), false, "Known backup snapshots must be removed by reset");
      for (const name of ["games.json", "reading-items.json", "local-music.json", "trash.json"]) {
        const file = path.join(data, "library", name);
        if (fs.existsSync(file)) assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), [], "Any freshly recreated metadata must be empty, never restored from old backups");
      }
      assert.equal(await evaluate('localStorage.getItem("cleanup-ui-sentinel")'), null);
      const settings = await evaluate("window.galLauncher.getAppSettings()");
      assert.equal(settings.autoBackupEnabled, true); assert.equal(settings.backupRetention, 10);
      assert.equal(JSON.parse(fs.readFileSync(fixture.exportFile, "utf8")).games[0].id, "cleanup-ui-game", "External pre-reset export must survive reset");
      assertOriginals();
      await assertLastResult("reset");
      assert.equal(count("cleanup:request"), 0, "Reading a completed result must never schedule another cleanup");
      log("RESET: cold startup emptied libraries/progress/auth/known covers/backups/LocalStorage/settings; original works, unknown/migration files, external backup and custom directory pointer retained");
    }
  }
  require(path.join(root, "electron", "main.cjs"));
}

const prefix = "reverie-app-cleanup-ui-";
const temporaryParent = path.resolve(os.tmpdir());
const directory = fs.mkdtempSync(path.join(temporaryParent, prefix));
const startedAt = Date.now();
try {
  const root = path.resolve(__dirname, "..");
  assert.ok(fs.existsSync(path.join(root, "dist", "index.html")), "Run npm run build before the isolated native app cleanup UI regression");
  const data = path.join(directory, "custom-data");
  for (const name of ["app-data", "local-app-data", "temp", "home", "custom-data", "original-works", "old-migration-profile/library"]) fs.mkdirSync(path.join(directory, name), { recursive: true });
  const pointer = path.join(directory, "app-data", "Reverie Vault", "storage-location.json");
  fs.mkdirSync(path.dirname(pointer), { recursive: true });
  const pointerBytes = JSON.stringify({ format: "reverie-vault-storage-location", version: 1, currentDirectory: data }, null, 2);
  fs.writeFileSync(pointer, pointerBytes);
  const sources = [["original-works/game/fixture.exe", "MZ -- fixture game original; never execute or delete"],
    ["original-works/books/fixture.txt", "清理原生回归测试读物。原文件不可删除。"],
    ["original-works/music/fixture.mp3", "fixture song original bytes; never play or delete"],
    ["original-works/game/save/fixture.sav", "fixture original game save bytes"]].map(([relative, content]) => {
      const file = path.join(directory, relative); const bytes = Buffer.from(content, "utf8");
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
      return { path: file, base64: bytes.toString("base64") };
    });
  const keepFiles = [["custom-data/keep-unknown.txt", "Unknown files must survive both cleanup modes"],
    ["custom-data/library-backups/unknown-backup.json", "Unknown backup name must survive"],
    ["custom-data/old-migration-copy/library/games.json", "Historical migration copy must not be traversed"],
    ["old-migration-profile/library/games.json", "Previous data root must never be cleaned"]].map(([relative, content]) => {
      const file = path.join(directory, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content);
      return { path: file, content };
    });
  fs.writeFileSync(path.join(directory, "fixture-state.json"), JSON.stringify({ pointer, pointerBytes, sources, keepFiles, exportFile: path.join(directory, "exported-before-reset.json") }, null, 2));
  const driver = path.join(directory, "native-cleanup-driver.js");
  fs.writeFileSync(driver, `(${runInElectron.toString()})();`, "utf8");
  const baseEnv = { ...process.env, REVERIE_CLEANUP_TEST_ROOT: root, REVERIE_CLEANUP_TEST_DIRECTORY: directory,
    APPDATA: path.join(directory, "app-data"), LOCALAPPDATA: path.join(directory, "local-app-data"),
    HOME: path.join(directory, "home"), USERPROFILE: path.join(directory, "home"),
    TEMP: path.join(directory, "temp"), TMP: path.join(directory, "temp"), TMPDIR: path.join(directory, "temp"),
    VITE_DEV_SERVER_URL: "", PROXY_PORT: "", COVER_QUIET: "1" };
  delete baseEnv.ELECTRON_RUN_AS_NODE;
  const electron = require("electron");
  for (const stage of [1, 2, 3]) {
    const remaining = 120000 - (Date.now() - startedAt);
    assert.ok(remaining > 0, "All three native cleanup stages must finish within the 120-second outer budget");
    const result = spawnSync(electron, [driver], { env: { ...baseEnv, REVERIE_CLEANUP_TEST_STAGE: String(stage) }, encoding: "utf8", windowsHide: true, timeout: Math.min(95000, remaining), maxBuffer: 8 * 1024 * 1024 });
    const logFile = path.join(directory, `stage-${stage}.log`);
    if (fs.existsSync(logFile)) console.log(fs.readFileSync(logFile, "utf8"));
    if (result.error || result.status !== 0) {
      if (result.stdout) console.error(result.stdout);
      if (result.stderr) console.error(result.stderr);
    }
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `Native app cleanup UI stage ${stage} failed; see logs and test-results/app-cleanup-stage-${stage}-failure.png`);
    assert.ok(fs.existsSync(path.join(directory, `stage-${stage}-result.json`)), `Missing stage ${stage} completion record`);
  }
  console.log("PASS: three isolated native Electron stages; real UI/IPC cache and reset, cold-start execution, export and safety invariants verified. Screenshot: test-results/app-cleanup-confirm.png");
} finally {
  // Verify the resolved, absolute, directly-created target immediately before deletion.
  const absolute = path.resolve(directory);
  assert.equal(path.dirname(absolute), temporaryParent);
  assert.ok(path.basename(absolute).startsWith(prefix));
  assert.notEqual(absolute, temporaryParent);
  fs.rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
