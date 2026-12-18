// Regression tests converted from the read-only resource/performance audit repros.
// No real Electron profile, user files, network requests or services are used.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { createRequire } = require("node:module");
const ts = require("typescript");
const { zip } = require("../scripts/reader-fixtures.cjs");
const root = path.resolve(__dirname, "..");
const mainPath = path.join(root, "electron/main.cjs");
const mainSource = fs.readFileSync(mainPath, "utf8");
const tick = () => new Promise(setImmediate);

function loadMain(directory, opened) {
  const handlers = new Map();
  const protocols = new Map();
  const app = new EventEmitter();
  const paths = { appData: directory, userData: directory };
  const windows = [];
  let ready;
  Object.assign(app, {
    getPath: name => paths[name], setPath: (name, value) => { paths[name] = value; },
    getAppPath: () => root, whenReady: () => ({ then: callback => { ready = callback; } }), quit() {}
  });
  class BrowserWindow extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); windows.push(this); }
    loadFile() {}
    loadURL() {}
  }
  const electron = { app, BrowserWindow, Menu: { setApplicationMenu() {} },
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    protocol: { registerSchemesAsPrivileged() {}, handle: (scheme, callback) => protocols.set(scheme, callback) } };
  const localRequire = createRequire(mainPath);
  const yauzl = localRequire("yauzl");
  vm.runInNewContext(mainSource, {
    require(name) {
      if (name === "electron") return electron;
      if (name === "yauzl") return { ...yauzl, openPromise: async (...args) => {
        const archive = await yauzl.openPromise(...args); opened.push(archive); return archive;
      } };
      return localRequire(name);
    },
    __dirname: path.dirname(mainPath), process: { platform: process.platform, env: {} },
    console: { ...console, log() {} }, Buffer, URL, Response, Request, setTimeout, clearTimeout, setInterval, clearInterval
  }, { filename: mainPath });
  ready();
  return { handlers, app, windows, respond: request => protocols.get("reverie-reader")(request) };
}

test("CBZ目录索引使用有界缓存，淘汰及释放后旧页面URL仍可重新读取", async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-perf-audit-"));
  const opened = [];
  const main = loadMain(directory, opened);
  context.after(async () => {
    main.app.emit("before-quit");
    await tick();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("reverie-perf-audit-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const series = path.join(directory, "synthetic-series");
  fs.mkdirSync(series);
  for (let i = 0; i < 24; i++) fs.writeFileSync(path.join(series, `${i}.cbz`), zip({ "01.png": "synthetic-image" }));
  const readManga = main.handlers.get("reader:readManga");
  const book = await readManga({}, { kind: "manga", title: "synthetic series", filePath: series });
  assert.equal(book.chapters.length, 24);
  assert.equal(opened.length, 24);
  assert.ok(opened.filter(archive => archive.isOpen).length <= 4, "24 indexes retain at most four archive handles");
  const firstPageUrl = book.chapters[0].pages[0].url;
  assert.equal(await (await main.respond(new Request(firstPageUrl))).text(), "synthetic-image", "evicted first archive can be reopened by its old URL");
  const anotherPath = path.join(directory, "another.cbz");
  fs.writeFileSync(anotherPath, zip({ "01.png": "another-image" }));
  await readManga({}, { kind: "manga", title: "another book", filePath: anotherPath });
  assert.ok(opened.filter(archive => archive.isOpen).length <= 4);
  main.handlers.get("reader:releaseResources")();
  await tick();
  assert.equal(opened.filter(archive => archive.isOpen).length, 0, "closing only the reader releases its archive handles");
  assert.equal(await (await main.respond(new Request(firstPageUrl))).text(), "synthetic-image", "reader release does not invalidate stable capability URLs");
  main.windows[0].emit("closed");
  await tick();
  assert.equal(opened.filter(archive => archive.isOpen).length, 0);
  assert.equal((await main.respond(new Request(firstPageUrl))).status, 404, "closing the application still revokes capabilities");
});

function shelfHarness(initialItems, overrides = {}, propOverrides = {}) {
  const states = [], effects = [], refs = [];
  const listeners = new Map();
  let stateIndex = 0, effectIndex = 0, refIndex = 0;
  let dirty = true, items = initialItems, tree, contentChanged;
  const api = { readImageDataUrl: async () => "data:image/png;base64,c3ludGhldGlj", releaseReaderResources: async () => {}, onReadingContentChanged(callback) {
    contentChanged = callback; return () => { if (contentChanged === callback) contentChanged = undefined; };
  }, ...overrides };
  const react = {
    lazy: () => "LazyReader", Suspense: "Suspense",
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
      return [states[index], update => {
        const next = typeof update === "function" ? update(states[index]) : update;
        if (!Object.is(next, states[index])) { states[index] = next; dirty = true; }
      }];
    },
    useRef(initial) { const index = refIndex++; return refs[index] ||= { current: initial }; },
    useEffect(run, dependencies) {
      const index = effectIndex++, previous = effects[index];
      if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
        effects[index] = { run, dependencies, cleanup: previous?.cleanup, pending: true };
      }
    }
  };
  const source = ts.transpileModule(fs.readFileSync(path.join(root, "src/components/LocalShelf.tsx"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX }
  }).outputText;
  const module = { exports: {} };
  const element = (type, props) => ({ type, props });
  vm.runInNewContext(source, {
    module, exports: module.exports,
    require(name) {
      if (name === "react") return react;
      if (name === "react/jsx-runtime") return { jsx: element, jsxs: element };
      if (name === "lucide-react") return new Proxy({}, { get: (_, name) => name });
      if (name === "../network") return { ResilientImage: "ResilientImage", useOnlineStatus: () => true };
      throw new Error(`Unexpected dependency ${name}`);
    },
    window: { galLauncher: api, addEventListener(name, callback) { listeners.set(name, callback); },
      removeEventListener(name, callback) { if (listeners.get(name) === callback) listeners.delete(name); } },
    console
  }, { filename: "LocalShelf.tsx" });
  const props = { onImport() {}, onSaveProgress() {}, onRename() {}, onAddReadingTime() {}, onRemoveItem: async () => false,
    onSetCover() {}, onSetLocalCover() {}, ...propOverrides };
  async function flush() {
    for (let cycle = 0; cycle < 20; cycle++) {
      if (dirty) { dirty = false; stateIndex = effectIndex = refIndex = 0; tree = module.exports.LocalShelf({ ...props, items }); }
      for (const effect of effects) if (effect.pending) { effect.pending = false; effect.cleanup?.(); effect.cleanup = effect.run(); }
      await tick();
      if (!dirty) return tree;
    }
    throw new Error("Shelf did not settle");
  }
  function findNode(predicate, node) {
    if (!node || typeof node !== "object") return undefined;
    if (Array.isArray(node)) { for (const child of node) { const result = findNode(predicate, child); if (result) return result; } return; }
    if (predicate(node)) return node;
    return findNode(predicate, node.props?.children);
  }
  return { flush, find: predicate => findNode(predicate, tree), updateItems(next) { items = next; dirty = true; },
    contentChanged: event => contentChanged(event), key: key => listeners.get("keydown")?.({ key }),
    unmount() { effects.forEach(effect => effect.cleanup?.()); } };
}

const readingItem = index => ({ id: `book-${index}`, kind: "manga", title: `Book ${index}`, filePath: `${index}.cbz`, coverPath: `${index}.png` });

test("阅读进度变化不重复读取封面，路径变化只读取新资源", async context => {
  const reads = [];
  const items = Array.from({ length: 20 }, (_, index) => readingItem(index));
  const shelf = shelfHarness(items, { readImageDataUrl: async file => { reads.push(file); return "data:image/png;base64,eA=="; } });
  context.after(() => shelf.unmount());
  await shelf.flush();
  assert.equal(reads.length, 20);
  for (let progress = 1; progress <= 10; progress++) {
    shelf.updateItems(items.map((item, index) => index ? item : { ...item, lastReadMangaPage: progress }));
    await shelf.flush();
  }
  assert.equal(reads.length, 20, "ten progress changes must not reread any cover");
  assert.equal(new Set(reads).size, 20);
  shelf.updateItems(items.map((item, index) => index ? item : { ...item, coverPath: "new-cover.png" }));
  await shelf.flush();
  assert.equal(reads.length, 21, "only the changed path needs I/O");
  assert.equal(reads.at(-1), "new-cover.png");
  shelf.updateItems(items);
  await shelf.flush();
  assert.equal(reads.length, 22, "paths removed from the shelf cache are released rather than retained forever");
});

test("关闭阅读器会释放资源且旧内容刷新完成后不能重新打开", async context => {
  let resolveRefresh;
  let reads = 0;
  let releases = 0;
  const document = { title: "synthetic manga", chapters: [{ title: "Chapter 1", kind: "images", pages: [{ title: "1", url: "synthetic" }] }] };
  const item = readingItem(0);
  const shelf = shelfHarness([item], { releaseReaderResources: async () => { releases++; },
    readManga: () => ++reads === 1 ? Promise.resolve(document) : new Promise(resolve => { resolveRefresh = resolve; }) });
  context.after(() => shelf.unmount());
  await shelf.flush();
  shelf.find(node => node.props?.["data-reading-item-id"] === item.id).props.onClick();
  await shelf.flush();
  shelf.find(node => node.props?.["data-reading-item-id"] === item.id).props.onClick();
  await shelf.flush();
  assert.ok(shelf.find(node => node.props?.role === "dialog"));
  shelf.contentChanged({ itemId: item.id });
  shelf.key("Escape");
  await shelf.flush();
  assert.equal(shelf.find(node => node.props?.role === "dialog"), undefined);
  resolveRefresh(document);
  await shelf.flush();
  assert.equal(shelf.find(node => node.props?.role === "dialog"), undefined, "stale contentChanged callback must not resurrect the dialog");
  assert.equal(releases, 2, "opening releases the previous reader, Escape releases the current one");
});

test("封面初始读取每批最多四个并发", async context => {
  const completions = [];
  let active = 0, maximum = 0, reads = 0;
  const shelf = shelfHarness(Array.from({ length: 13 }, (_, index) => readingItem(index)), {
    readImageDataUrl: () => new Promise(resolve => {
      reads++; active++; maximum = Math.max(maximum, active);
      completions.push(() => { active--; resolve("data:image/png;base64,eA=="); });
    })
  });
  context.after(() => shelf.unmount());
  await shelf.flush();
  assert.equal(reads, 4);
  while (completions.length) {
    for (const complete of completions.splice(0)) complete();
    await shelf.flush();
  }
  assert.equal(reads, 13);
  assert.equal(maximum, 4);
});

test("共享封面路径只读一次，失败不循环重试，显式重选相同路径可刷新", async context => {
  let available = false, reads = 0;
  const changed = [];
  const items = [readingItem(0), { ...readingItem(1), coverPath: "0.png" }, { ...readingItem(2), coverUrl: "https://example.invalid/cover.png" }];
  const shelf = shelfHarness(items, {
    readImageDataUrl: async () => { reads++; if (!available) throw new Error("synthetic missing cover"); return "data:image/png;base64,eA=="; },
    pickImage: async () => "0.png"
  }, { onSetLocalCover: (...args) => changed.push(args) });
  context.after(() => shelf.unmount());
  await shelf.flush();
  assert.equal(reads, 1);
  shelf.updateItems(items.map(item => ({ ...item, lastReadMangaPage: 5 })));
  await shelf.flush();
  assert.equal(reads, 1);
  shelf.find(node => node.props?.["data-reading-item-id"] === items[0].id).props.onClick();
  await shelf.flush();
  shelf.find(node => node.props?.["aria-label"] === "阅读设置").props.onClick();
  await shelf.flush();
  available = true;
  await shelf.find(node => Array.isArray(node.props?.children) && node.props.children.includes("上传本地封面")).props.onClick();
  await shelf.flush();
  assert.equal(reads, 2);
  assert.deepEqual(changed, [[items[0].id, "0.png"]]);
});

test("初始打开仍在等待时关闭，迟到结果不能打开阅读器", async context => {
  let resolveOpen;
  let releases = 0;
  const item = readingItem(0);
  const shelf = shelfHarness([item], {
    releaseReaderResources: async () => { releases++; },
    readManga: () => new Promise(resolve => { resolveOpen = resolve; })
  });
  context.after(() => shelf.unmount());
  await shelf.flush();
  shelf.find(node => node.props?.["data-reading-item-id"] === item.id).props.onClick();
  await shelf.flush();
  shelf.find(node => node.props?.["data-reading-item-id"] === item.id).props.onClick();
  await shelf.flush();
  shelf.key("Escape");
  await shelf.flush();
  resolveOpen({ title: "late", chapters: [{ title: "Late chapter", kind: "images", pages: [] }] });
  await shelf.flush();
  assert.equal(shelf.find(node => node.props?.role === "dialog"), undefined);
  assert.equal(releases, 2);
});

test("关闭释放资源不重置已保存的漫画页码和偏移", async context => {
  const saves = [];
  const item = { ...readingItem(0), lastReadMangaPage: 4, lastReadMangaOffset: 0.25 };
  const chapter = { title: "Saved chapter", kind: "images", pages: Array.from({ length: 6 }, () => ({ title: "page", url: "synthetic" })) };
  const shelf = shelfHarness([item], { readManga: async () => ({ title: item.title, chapters: [chapter] }) }, {
    onSaveProgress: (...args) => saves.push(args)
  });
  context.after(() => shelf.unmount());
  await shelf.flush();
  shelf.find(node => node.props?.["data-reading-item-id"] === item.id).props.onClick();
  await shelf.flush();
  shelf.find(node => node.props?.["data-reading-item-id"] === item.id).props.onClick();
  await shelf.flush();
  const viewer = shelf.find(node => node.props?.chapter?.kind === "images");
  assert.equal(viewer.props.pageIndex, 4);
  assert.equal(viewer.props.initialOffset, 0.25);
  viewer.props.onPageChange(5, 0.4);
  await shelf.flush();
  shelf.key("Escape");
  await shelf.flush();
  assert.equal(saves.length, 1);
  assert.deepEqual(Array.from(saves[0]).slice(0, 4), [item.id, 0, chapter.title, 5]);
  assert.equal(saves[0][4].mangaOffset, 0.4);
});

test("音乐worker超时并发重试只创建一个替代进程，旧exit/error/message不影响新请求", async () => {
  const workers = [], timers = [];
  const source = mainSource.slice(mainSource.indexOf("  let musicWorkerRestart = null;"), mainSource.indexOf("  function musicAuthPath("));
  const context = { console, __dirname: path.join(root, "electron"), path, process: { env: {} }, app: { getPath: () => "synthetic-temp" },
    setTimeout(callback) { const timer = { callback }; timers.push(timer); return timer; }, clearTimeout(timer) { timer.cleared = true; },
    fork() {
      const worker = new EventEmitter();
      Object.assign(worker, { connected: true, killed: false, stdout: new EventEmitter(), stderr: new EventEmitter(),
        messages: [], send(message) { this.messages.push(message); }, kill() { this.killed = true; } });
      workers.push(worker); return worker;
    }
  };
  vm.createContext(context);
  vm.runInContext(`let musicWorker = null; let musicRequestId = 0; const pendingMusicRequests = new Map();\n${source}\nthis.api = { callMusicApi, current: () => musicWorker, pending: () => pendingMusicRequests.size };`, context);
  const first = context.api.callMusicApi("first", {});
  const second = context.api.callMusicApi("second", {});
  const results = Promise.all([first, second]);
  assert.equal(workers.length, 1);
  timers[0].callback(); // Both requests from the same failed worker share one restart.
  await tick();
  assert.equal(workers.length, 2);
  assert.equal(context.api.current(), workers[1]);
  assert.equal(context.api.pending(), 2);
  assert.equal(timers[0].cleared, true);
  assert.equal(timers[1].cleared, true);
  workers[0].emit("exit", 1);
  workers[0].emit("error", new Error("late old-process error"));
  workers[0].emit("message", { id: workers[1].messages[0].id, ok: true, result: "wrong-worker" });
  assert.equal(context.api.pending(), 2, "old worker events must leave replacement requests untouched");
  assert.equal(context.api.current(), workers[1]);
  assert.equal(workers[1].killed, false);
  for (const message of workers[1].messages) workers[1].emit("message", { id: message.id, ok: true, result: message.method });
  assert.deepEqual(await results, ["first", "second"]);
  assert.equal(context.api.pending(), 0);
  assert.equal(context.api.current(), workers[1]);
});
