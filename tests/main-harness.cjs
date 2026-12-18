const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { createRequire } = require("node:module");
function loadMainHarness(directory, { respectBootstrap = false, singleInstance = true } = {}) {
  const handlers = new Map();
  const protocols = new Map();
  const app = new EventEmitter();
  const paths = { appData: directory, userData: directory };
  let ready;
  let window;
  Object.assign(app, {
    getPath: name => paths[name],
    setPath: (name, value) => { paths[name] = name === "userData" && !respectBootstrap ? directory : value; },
    requestSingleInstanceLock: () => singleInstance,
    getAppPath: () => path.resolve(__dirname, ".."),
    whenReady: () => ({ then: callback => { ready = callback; } }),
    quitCalls: 0, relaunchCalls: 0,
    quit() { app.quitCalls++; }, relaunch() { app.relaunchCalls++; }
  });
  class BrowserWindow extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); this.webContents.send = () => {}; window = this; }
    loadFile() {} loadURL() {} isDestroyed() { return false; }
  }
  const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
  const shell = { openPath: async () => "" };
  const electron = {
    app, BrowserWindow, dialog, shell,
    Menu: { setApplicationMenu() {} },
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    protocol: { registerSchemesAsPrivileged() {}, handle: (scheme, handler) => protocols.set(scheme, handler) }
  };
  const mainPath = path.resolve(__dirname, "../electron/main.cjs");
  const localRequire = createRequire(mainPath);
  vm.runInNewContext(fs.readFileSync(mainPath, "utf8"), {
    require: name => name === "electron" ? electron : localRequire(name), __dirname: path.dirname(mainPath),
    process: { platform: process.platform, env: { ...process.env, VITE_DEV_SERVER_URL: "", PROXY_PORT: "" } },
    console, Buffer, URL, Response, Request, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate
  }, { filename: mainPath });
  if (ready) ready();
  return { app, dialog, shell, handlers, protocols, get window() { return window; },
    async call(channel, ...args) {
      if (!handlers.has(channel)) throw new Error(`Missing IPC ${channel}`);
      return handlers.get(channel)({}, ...args);
    }
  };
}
module.exports = { loadMainHarness };
