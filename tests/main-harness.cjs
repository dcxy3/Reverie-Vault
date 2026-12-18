const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { createRequire } = require("node:module");
function loadMainHarness(directory) {
  const handlers = new Map();
  const app = new EventEmitter();
  const paths = { appData: directory, userData: directory };
  let ready;
  let window;
  Object.assign(app, {
    getPath: name => paths[name],
    setPath: (name, value) => { paths[name] = name === "userData" ? directory : value; },
    getAppPath: () => path.resolve(__dirname, ".."),
    whenReady: () => ({ then: callback => { ready = callback; } }),
    quit() {}, relaunch() {}
  });
  class BrowserWindow extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); this.webContents.send = () => {}; window = this; }
    loadFile() {} loadURL() {} isDestroyed() { return false; }
  }
  const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
  const electron = {
    app, BrowserWindow, dialog, shell: { openPath: async () => "" },
    Menu: { setApplicationMenu() {} },
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} }
  };
  const mainPath = path.resolve(__dirname, "../electron/main.cjs");
  const localRequire = createRequire(mainPath);
  vm.runInNewContext(fs.readFileSync(mainPath, "utf8"), {
    require: name => name === "electron" ? electron : localRequire(name), __dirname: path.dirname(mainPath),
    process: { platform: process.platform, env: { ...process.env, VITE_DEV_SERVER_URL: "", PROXY_PORT: "" } },
    console, Buffer, URL, Response, Request, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate
  }, { filename: mainPath });
  ready();
  return { app, dialog, handlers, get window() { return window; },
    async call(channel, ...args) {
      if (!handlers.has(channel)) throw new Error(`Missing IPC ${channel}`);
      return handlers.get(channel)({}, ...args);
    }
  };
}
module.exports = { loadMainHarness };
