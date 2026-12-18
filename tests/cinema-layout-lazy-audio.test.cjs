const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const filename = path.resolve(__dirname, "../src/layouts/CinemaLayout.tsx");
const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true }
}).outputText;

// This renderer only evaluates CinemaLayout and effects; child components and
// browser/media APIs are in-memory fakes. No Electron process or profile opens.
function harness({ audioThrows = false } = {}) {
  const hooks = [];
  let cursor = 0, pending = [], tree, resolveRead;
  const timers = new Map();
  const stats = { reads: 0, audios: [], blobs: [], revoked: [], launches: 0, fullscreenCleanup: 0 };
  const audioRead = new Promise(resolve => { resolveRead = resolve; });
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const react = {
    useState(value) {
      const index = cursor++;
      if (!hooks[index]) hooks[index] = { value: typeof value === "function" ? value() : value };
      return [hooks[index].value, next => { hooks[index].value = typeof next === "function" ? next(hooks[index].value) : next; }];
    },
    useRef(value) { return hooks[cursor++] ||= { current: value }; },
    useMemo(calculate, dependencies) {
      const index = cursor++;
      if (!hooks[index] || !same(hooks[index].dependencies, dependencies)) hooks[index] = { value: calculate(), dependencies };
      return hooks[index].value;
    },
    useEffect(effect, dependencies) {
      const index = cursor++;
      if (!hooks[index] || !same(hooks[index].dependencies, dependencies)) {
        const previous = hooks[index];
        hooks[index] = { dependencies };
        pending.push(() => { previous?.cleanup?.(); hooks[index].cleanup = effect(); });
      }
    }
  };
  const jsx = (type, props, key) => ({ type, props: props || {}, key });
  const module = { exports: {} };
  const window = {
    galLauncher: {
      onFullscreenChanged: () => () => { stats.fullscreenCleanup++; },
      readCialloAudio: () => { stats.reads++; return audioRead; },
      openCiallo: () => { stats.launches++; return Promise.resolve(); }
    },
    setTimeout: (callback, delay) => { const id = timers.size + 1; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id)
  };
  const context = {
    module, exports: module.exports, window, Blob,
    URL: {
      createObjectURL: blob => { stats.blobs.push(blob); return `blob:fake-${stats.blobs.length}`; },
      revokeObjectURL: url => stats.revoked.push(url)
    },
    Audio: function (url) {
      if (audioThrows) throw new Error("Synthetic Audio constructor failure");
      const audio = { url, currentTime: 17, plays: 0, pauses: 0, pause() { this.pauses++; }, play() { this.plays++; return Promise.resolve(); } };
      stats.audios.push(audio);
      return audio;
    },
    require: name => {
      if (name === "react") return react;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "fragment" };
      if (name === "lucide-react") return new Proxy({}, { get: (_, key) => `icon-${String(key)}` });
      if (name === "../utils") return { formatPlayTime: () => "0分钟" };
      if (name === "../network") return { useOnlineStatus: () => true, isRemoteResource: () => false, ResilientImage: "image" };
      if (name === "../components/StartupExperience") return { useStartupAnimation: () => ({ enabled: true, toggle() {} }) };
      return new Proxy({}, { get: (_, key) => `stub-${String(key)}` });
    }
  };
  vm.runInNewContext(code, context, { filename });
  const noop = () => undefined;
  const lib = {
    games: [], readingItems: [], query: "", statusFilter: "全部", viewMode: "library",
    imageCache: {}, tagFilter: null, shelfRef: { current: null }, selected: null,
    selectedImage: "", fadingImage: "", filteredGames: [], collectionGames: [],
    counts: { total: 0, active: 0, done: 0 }, totalSeconds: 0, recentGames: [], popularTags: [],
    setQuery: noop, setStatusFilter: noop, setViewMode: noop, setIsInfoOpen: noop,
    setTagFilter: noop, setVisibleImagePaths: noop, setSelectedId: noop
  };
  Object.defineProperty(lib, "remoteImagePaths", { get() { throw new Error("CinemaLayout must not request the old full-library preload list"); } });
  function render() {
    cursor = 0;
    tree = module.exports.CinemaLayout({ lib, onOpenSettings: noop });
    const effects = pending; pending = [];
    for (const effect of effects) effect();
    return tree;
  }
  function find(node, predicate) {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) { for (const child of node) { const found = find(child, predicate); if (found) return found; } return null; }
    return predicate(node) ? node : find(node.props?.children, predicate);
  }
  const mystery = () => find(tree, node => node.props?.["aria-label"] === "神秘小按钮");
  render();
  return {
    stats, timers, render,
    click() { mystery().props.onClick(); render(); },
    title() { return mystery().props.title; },
    hasPreload() { return Boolean(find(tree, node => node.props?.className === "image-preload")); },
    resolve() { resolveRead(new Uint8Array([1, 2, 3]).buffer); },
    unmount() { for (const hook of hooks) hook?.cleanup?.(); },
    runLaunch() { const entry = [...timers.entries()].find(([, timer]) => timer.delay === 1000); assert.ok(entry); timers.delete(entry[0]); entry[1].callback(); render(); }
  };
}
const settle = async () => { for (let turn = 0; turn < 5; turn++) await Promise.resolve(); };

test("unused mystery button reads no audio and CinemaLayout has no hidden remote preload", () => {
  const app = harness();
  assert.equal(app.stats.reads, 0);
  assert.equal(app.stats.audios.length, 0);
  assert.equal(app.hasPreload(), false);
  app.unmount();
  assert.equal(app.stats.fullscreenCleanup, 1);
});

test("rapid three-click easter egg shares one audio read and reuses its player later", async () => {
  const app = harness();
  app.click();
  assert.equal(app.title(), "神秘小按钮（2/3）");
  app.click();
  assert.equal(app.title(), "神秘小按钮（3/3）");
  app.click();
  app.click(); // The launch lock ignores further clicks until its existing timer.
  assert.equal(app.stats.reads, 1);
  assert.equal(app.stats.launches, 0);
  app.resolve();
  await settle();
  assert.equal(app.stats.audios.length, 1);
  assert.equal(app.stats.audios[0].plays, 1);
  app.runLaunch();
  assert.equal(app.stats.launches, 1);
  assert.equal(app.title(), "神秘小按钮（1/3）");
  app.click();
  await settle();
  assert.equal(app.stats.reads, 1);
  assert.equal(app.stats.audios[0].plays, 2);
  assert.equal(app.stats.audios[0].currentTime, 0);
  app.unmount();
  assert.deepEqual(app.stats.revoked, ["blob:fake-1"]);
  assert.equal(app.timers.size, 0);
});

test("late audio IPC after unmount creates neither Audio nor Blob URL", async () => {
  const app = harness();
  app.click(); app.click();
  app.unmount();
  app.resolve();
  await settle();
  assert.equal(app.stats.reads, 1);
  assert.equal(app.stats.audios.length, 0);
  assert.equal(app.stats.blobs.length, 0);
  assert.equal(app.stats.revoked.length, 0);
  assert.equal(app.timers.size, 0);
});

test("failed Audio construction revokes its Blob URL without breaking the easter egg", async () => {
  const app = harness({ audioThrows: true });
  app.click(); app.resolve();
  await settle();
  assert.deepEqual(app.stats.revoked, ["blob:fake-1"]);
  app.click(); app.click(); app.runLaunch();
  assert.equal(app.stats.launches, 1);
  assert.equal(app.stats.reads, 1);
  app.unmount();
  assert.deepEqual(app.stats.revoked, ["blob:fake-1"]);
});
