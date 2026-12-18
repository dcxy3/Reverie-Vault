// Exercise the real main-process response and cancellation paths using only
// synthetic archives. The harness is intentionally local to this test file.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { createRequire } = require("node:module");
const { zip } = require("../scripts/reader-fixtures.cjs");
const root = path.resolve(__dirname, "..");
const mainPath = path.join(root, "electron/main.cjs");
const tick = () => new Promise(setImmediate);
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}
function loadMain(directory, opened, afterOpen = () => {}) {
  const handlers = new Map(), protocols = new Map();
  const app = new EventEmitter(), paths = { appData: directory, userData: directory };
  let ready;
  Object.assign(app, {
    getPath: name => paths[name], setPath: (name, value) => { paths[name] = value; },
    getAppPath: () => root, whenReady: () => ({ then: callback => { ready = callback; } }), quit() {}
  });
  class BrowserWindow extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); }
    loadFile() {}
    loadURL() {}
  }
  const electron = { app, BrowserWindow, Menu: { setApplicationMenu() {} },
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    protocol: { registerSchemesAsPrivileged() {}, handle: (scheme, callback) => protocols.set(scheme, callback) } };
  const localRequire = createRequire(mainPath), yauzl = localRequire("yauzl");
  vm.runInNewContext(fs.readFileSync(mainPath, "utf8"), {
    require(name) {
      if (name === "electron") return electron;
      if (name === "yauzl") return { ...yauzl, openPromise: async (...args) => {
        const archive = await yauzl.openPromise(...args); opened.push(archive); await afterOpen(archive); return archive;
      } };
      return localRequire(name);
    },
    __dirname: path.dirname(mainPath), process: { platform: process.platform, env: {} },
    console: { ...console, log() {} }, Buffer, URL, Response, Request, setTimeout, clearTimeout, setInterval, clearInterval
  }, { filename: mainPath });
  ready();
  return { handlers, app, respond: request => protocols.get("reverie-reader")(request) };
}
function fixture(context, afterOpen) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-reader-life-"));
  const opened = [], main = loadMain(directory, opened, afterOpen);
  context.after(async () => {
    main.app.emit("before-quit");
    await tick();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("reverie-reader-life-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const makeBook = index => {
    const filePath = path.join(directory, `${index}.cbz`);
    fs.writeFileSync(filePath, zip({ "01.png": "synthetic" }));
    return { kind: "manga", title: String(index), filePath };
  };
  return { main, opened, makeBook, directory };
}

test("真实协议响应的active stream在LRU淘汰和关闭阅读器时保持有效，结束即释放", async context => {
  const { main, opened, makeBook } = fixture(context);
  const read = item => main.handlers.get("reader:readManga")({}, item);
  const book = await read(makeBook("active"));
  const activeArchive = opened[0], stream = new PassThrough();
  activeArchive.openReadStreamPromise = async () => stream;
  const response = await main.respond(new Request(book.chapters[0].pages[0].url));
  assert.equal(response.status, 200);
  for (let i = 0; i < 12; i++) await read(makeBook(i));
  assert.equal(activeArchive.isOpen, true);
  main.handlers.get("reader:releaseResources")();
  assert.equal(activeArchive.isOpen, true);
  assert.equal(opened.filter(archive => archive.isOpen).length, 1);
  const body = response.text();
  stream.end("synthetic");
  assert.equal(await body, "synthetic");
  await tick();
  assert.equal(activeArchive.isOpen, false);
});

test("真实readManga目录被release取消后不再开启后续分卷或重新填充缓存", async context => {
  const pause = deferred(), opening = deferred();
  const { main, opened, makeBook, directory } = fixture(context, async () => { opening.resolve(); await pause.promise; });
  for (let i = 0; i < 8; i++) makeBook(i);
  const pending = main.handlers.get("reader:readManga")({}, { kind: "manga", title: "cancelled", filePath: directory });
  const rejection = assert.rejects(pending, error => error.name === "AbortError");
  await opening.promise;
  main.handlers.get("reader:releaseResources")();
  pause.resolve();
  await rejection;
  assert.equal(opened.length, 1, "cancelled folder scan must not continue opening later volumes");
  assert.equal(opened[0].isOpen, false, "archive whose asynchronous open arrived late must be closed");
});
