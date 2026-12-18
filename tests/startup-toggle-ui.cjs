const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

// Native Electron UI check: no Playwright, development server or real user data.
function runInElectron() {
  const { app, session } = require("electron");
  const fs = require("node:fs");
  const path = require("node:path");
  const assert = require("node:assert/strict");
  const { setTimeout: delay } = require("node:timers/promises");
  const root = process.env.REVERIE_TEST_ROOT;
  const directory = process.env.REVERIE_TEST_DIRECTORY;
  const log = message => fs.appendFileSync(path.join(directory, "stages.log"), message + "\n");
  const setPath = app.setPath.bind(app);
  app.setPath = (name, value) => setPath(name, name === "userData" ? directory : value);
  app.setPath("userData", directory);
  const bootstrap = path.join(directory, "isolated-app-data");
  fs.mkdirSync(bootstrap, { recursive: true });
  app.setPath("appData", bootstrap);
  app.getAppPath = () => root;
  const requests = [];
  const deadline = setTimeout(() => { log("TIMEOUT"); app.exit(1); }, 60000);
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      if (/\/startup\/|\/StartupFilm-/.test(details.url)) requests.push(details.url);
      callback({ cancel: /^https?:/.test(details.url) });
    });
  });
  app.on("browser-window-created", (_event, window) => {
    window.setPosition(-10000, -10000);
    window.hide();
    window.webContents.setBackgroundThrottling(false);
    window.webContents.once("did-finish-load", () => {
      check(window).then(() => { clearTimeout(deadline); log("PASS"); app.exit(0); })
        .catch(error => { log(error.stack); app.exit(1); });
    });
  });
  async function check(window) {
    const evaluate = code => window.webContents.executeJavaScript(code, true);
    async function until(code) {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await evaluate(code)) return;
        await delay(100);
      }
      throw new Error("UI condition timed out: " + code);
    }
    async function reload() {
      const finished = new Promise(resolve => window.webContents.once("did-finish-load", resolve));
      window.webContents.reload();
      await finished;
      await until("Boolean(document.querySelector('.startup-toggle'))");
      await delay(250);
    }
    const click = () => evaluate("document.querySelector('.startup-toggle').click()");
    const isOn = "document.querySelector('.startup-toggle')?.getAttribute('aria-pressed') === 'true'";
    const isOff = "document.querySelector('.startup-toggle')?.getAttribute('aria-pressed') === 'false'";
    await until(isOff);
    await delay(250);
    assert.equal(await evaluate("document.querySelectorAll('.startup-film, .startup-film-poster, video').length"), 0);
    assert.equal(await evaluate("document.querySelector('.rail-logo').disabled"), true);
    await evaluate("window.dispatchEvent(new Event('reverie:replay-startup'))");
    await delay(200);
    assert.deepEqual(requests, [], "默认关闭时不能加载开屏JS、CSS或媒体，重播事件也不能绕过开关");
    log("默认关闭，无开屏组件、样式或媒体请求");

    await click();
    await until(isOn);
    assert.equal(await evaluate("localStorage.getItem('reverie.startup.enabled.v1')"), "1");
    assert.equal(await evaluate("document.querySelectorAll('.startup-film').length"), 0);
    assert.deepEqual(requests, [], "仅开启选项不能打断当前界面或提前加载");
    await evaluate("document.querySelector('.rail-logo').click()");
    await until("Boolean(document.querySelector('.startup-film video'))");
    await until("document.querySelector('.startup-film video')?.videoWidth === 1920");
    assert.ok(requests.some(url => url.includes("reverie-intro.webm")));
    assert.ok(requests.some(url => /\/StartupFilm-.*\.js/.test(url)));
    log("开启并手动重播，按需加载且视频实际解码成功");

    await click();
    await until(isOff);
    await until("!document.querySelector('.startup-film') && !document.querySelector('.startup-app-content').inert");
    assert.equal(await evaluate("document.querySelectorAll('video, .startup-film-poster').length"), 0);
    assert.equal(await evaluate("localStorage.getItem('reverie.startup.enabled.v1')"), "0");
    requests.length = 0;
    await reload();
    await until(isOff);
    assert.deepEqual(requests, [], "关闭后刷新不能重新请求动画资源");
    log("播放中关闭立即卸载媒体，刷新保留关闭选择且零开屏请求");

    await click();
    await until(isOn);
    await evaluate("sessionStorage.removeItem('reverie.startup.seen.v1')");
    await reload();
    await until("Boolean(document.querySelector('.startup-film video'))");
    assert.equal(await evaluate(isOn), true);
    log("开启选择持久化，新会话自动播放");
    await click();
    await until(isOff);
    requests.length = 0;
    await reload();
    assert.deepEqual(requests, [], "再次关闭并刷新后仍然不加载开屏资源");
    window.setSize(1040, 680);
    await evaluate("document.querySelector('.startup-toggle').focus()");
    await delay(400);
    const bounds = await evaluate("(()=>{const r=document.querySelector('.startup-toggle').getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:innerWidth,height:innerHeight};})()");
    assert.ok(bounds.left >= 0 && bounds.top >= 0 && bounds.right <= bounds.width && bounds.bottom <= bounds.height);
    fs.mkdirSync(path.join(root, "test-results"), { recursive: true });
    fs.writeFileSync(path.join(root, "test-results/startup-toggle-off.png"), (await window.webContents.capturePage()).toPNG());
    log("小窗口下开关可见可聚焦");
  }
  require(path.join(root, "electron/main.cjs"));
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-startup-toggle-"));
try {
  const script = path.join(directory, "native-main.js");
  fs.writeFileSync(script, `(${runInElectron.toString()})();`, "utf8");
  const env = { ...process.env, REVERIE_TEST_ROOT: path.resolve(__dirname, ".."), REVERIE_TEST_DIRECTORY: directory, VITE_DEV_SERVER_URL: "", PROXY_PORT: "" };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(require("electron"), [script], { env, encoding: "utf8", windowsHide: true, timeout: 75000 });
  const logFile = path.join(directory, "stages.log");
  if (fs.existsSync(logFile)) console.log(fs.readFileSync(logFile, "utf8"));
  if (result.error || result.status !== 0) {
    if (result.stdout) console.error(result.stdout);
    if (result.stderr) console.error(result.stderr);
  }
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "原生Electron开屏开关自检失败");
} finally {
  assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
  assert.ok(path.basename(directory).startsWith("reverie-startup-toggle-"));
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
