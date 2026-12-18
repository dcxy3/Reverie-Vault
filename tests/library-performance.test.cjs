const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const { performance } = require("node:perf_hooks");
const { gameFixture } = require("./use-library-harness.cjs");

// This separate harness deliberately implements dependency-aware useMemo. The
// existing semantic harness recomputes every memo, so it cannot measure render
// invalidation. All library data, image replies and timers here stay in memory.
const hookPath = path.resolve(__dirname, "../src/useLibrary.ts");
const compiledSources = new Map();
function compiled(file) {
  if (!compiledSources.has(file)) compiledSources.set(file, ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText);
  return compiledSources.get(file);
}
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}
function syntheticGames(size, images = "none") {
  return Array.from({ length: size }, (_, index) => gameFixture({
    id: `synthetic-${index}`, title: `合成游戏 ${String((index * 7919) % size).padStart(5, "0")}`,
    status: ["想玩", "未开始", "进行中", "已通关", "搁置"][index % 5],
    tags: [`tag-${index % 17}`, `tag-${index % 31}`],
    coverPath: images === "none" ? "" : images === "remote" || (images === "mixed" && index % 2 === 0)
      ? `https://synthetic.invalid/${index}/cover.jpg` : `synthetic-${index}-cover.png`,
    backgroundPath: images === "none" ? "" : images === "remote" || (images === "mixed" && index % 2 === 0)
      ? `https://synthetic.invalid/${index}/background.jpg` : `synthetic-${index}-background.png`,
    lastPlayedAt: index % 9 === 0 ? null : new Date(Date.UTC(2026, 0, 1) + ((index * 3571) % size) * 1000).toISOString(),
    totalPlaySeconds: index * 37,
    currentSessionId: index === 0 ? "synthetic-running" : null,
    currentSessionStartedAt: index === 0 ? "2026-01-01T00:00:00Z" : null
  }));
}
function createPerformanceHarness(initialGames, overrides = {}) {
  let now = Date.UTC(2026, 0, 2);
  const stats = { renders: 0, renderMs: 0, reads: {}, imageReads: [], imageInstances: 0, saves: 0, memoRuns: {} };
  const instrument = games => games.map(game => new Proxy(game, {
    get(target, field, receiver) {
      if (typeof field === "string") stats.reads[field] = (stats.reads[field] || 0) + 1;
      return Reflect.get(target, field, receiver);
    }
  }));
  const states = [], refs = [], memos = [], effects = [], intervals = [];
  let stateIndex = 0, refIndex = 0, memoIndex = 0, effectIndex = 0, dirty = true, controller;
  const same = (left, right) => left && right && left.length === right.length && right.every((value, i) => Object.is(value, left[i]));
  const react = {
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
      return [states[index], update => {
        const next = typeof update === "function" ? update(states[index]) : update;
        if (!Object.is(states[index], next)) { states[index] = next; dirty = true; }
      }];
    },
    useRef(initial) { return refs[refIndex++] ||= { current: initial }; },
    useMemo(calculate, dependencies) {
      const index = memoIndex++;
      if (!memos[index] || !same(memos[index].dependencies, dependencies)) {
        const label = /localeCompare/.test(calculate.toString()) ? "collectionSort"
          : /getTotalPlaySeconds/.test(calculate.toString()) ? "totalSeconds" : `memo-${index}`;
        stats.memoRuns[label] = (stats.memoRuns[label] || 0) + 1;
        memos[index] = { dependencies, value: calculate() };
      }
      return memos[index].value;
    },
    useEffect(run, dependencies) {
      const index = effectIndex++;
      const previous = effects[index];
      if (!previous || !same(previous.dependencies, dependencies)) effects[index] = { run, dependencies, cleanup: previous?.cleanup, pending: true };
    }
  };
  const initialState = { games: instrument(initialGames), readingItems: [], revision: "synthetic-revision" };
  const api = {
    loadLibraryState: async () => initialState,
    saveLibrary: async () => { stats.saves++; },
    saveReadingLibrary: async () => {},
    onPlaySessionEnded: () => () => {},
    readImageDataUrl: async imagePath => { stats.imageReads.push(imagePath); return "data:image/png;base64,c3ludGhldGlj"; },
    sampleButtonPalette: async () => null,
    lookupBangumiRating: async () => ({ bgmRatingCheckedAt: "2026-01-01T00:00:00Z" }),
    ...overrides
  };
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const globals = {
    window: { galLauncher: api, addEventListener() {}, removeEventListener() {},
      setInterval(callback, delay) { intervals.push({ callback, delay }); return intervals.length; }, clearInterval() {}, setTimeout: () => 1 },
    document: { documentElement: { style: { setProperty() {}, removeProperty() {} } } },
    navigator: { onLine: true }, confirm: () => true, Date: Clock,
    Image: class { constructor() { stats.imageInstances++; } },
    setTimeout: () => 1, clearTimeout() {}, console, crypto: require("node:crypto").webcrypto
  };
  const modules = new Map();
  function load(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    vm.runInNewContext(compiled(file), { ...globals, module, exports: module.exports, require(name) {
      if (name === "react") return react;
      if (name.startsWith(".")) return load(path.resolve(path.dirname(file), name + ".ts"));
      return require(name);
    } }, { filename: file });
    return module.exports;
  }
  const { useLibrary } = load(hookPath);
  async function flush() {
    for (let cycle = 0; cycle < 40; cycle++) {
      if (dirty) {
        dirty = false;
        stateIndex = refIndex = memoIndex = effectIndex = 0;
        const start = performance.now();
        controller = useLibrary();
        stats.renderMs += performance.now() - start;
        stats.renders++;
      }
      for (const effect of effects) if (effect.pending) {
        effect.pending = false;
        effect.cleanup?.();
        effect.cleanup = effect.run();
      }
      await new Promise(setImmediate);
      if (!dirty) return controller;
    }
    throw new Error("Performance hook harness did not settle");
  }
  return {
    stats, flush, instrument,
    resetStats() { stats.renders = stats.renderMs = stats.imageInstances = stats.saves = 0; stats.reads = {}; stats.imageReads = []; stats.memoRuns = {}; },
    tick(milliseconds = 30000) { now += milliseconds; for (const timer of intervals) timer.callback(); },
    get intervals() { return intervals; },
    get controller() { return controller; }
  };
}

async function benchmark() {
  console.log(`Synthetic in-memory useLibrary benchmark; ${process.version}; no browser, network, disk library or AppData access`);
  for (const size of [1000, 5000]) {
    const harness = createPerformanceHarness(syntheticGames(size, "mixed"));
    await harness.flush();
    const initial = { renders: harness.stats.renders, renderMs: harness.stats.renderMs, localImageIPC: harness.stats.imageReads.length,
      remotePreloaders: harness.stats.imageInstances, saves: harness.stats.saves };
    const rows = [];
    for (const scenario of ["notice", "query", "clockTick", "titleSave"]) {
      harness.resetStats();
      const repetitions = scenario === "titleSave" ? 12 : 60;
      const start = performance.now();
      for (let index = 0; index < repetitions; index++) {
        const lib = harness.controller;
        if (scenario === "notice") lib.setNotice(`synthetic notice ${index}`);
        if (scenario === "query") lib.setQuery(`synthetic query ${index}`);
        if (scenario === "clockTick") harness.tick();
        if (scenario === "titleSave") lib.persistGame({ ...lib.games[index], title: `synthetic edited ${index}` });
        await harness.flush();
      }
      rows.push({ scenario, repetitions, wallMs: +(performance.now() - start).toFixed(3),
        renderMs: +harness.stats.renderMs.toFixed(3), renders: harness.stats.renders,
        statusReads: harness.stats.reads.status || 0, playSecondsReads: harness.stats.reads.totalPlaySeconds || 0,
        pathReads: (harness.stats.reads.coverPath || 0) + (harness.stats.reads.backgroundPath || 0),
        collectionSortRuns: harness.stats.memoRuns.collectionSort || 0, imageIPC: harness.stats.imageReads.length,
        remotePreloaders: harness.stats.imageInstances, saves: harness.stats.saves });
    }
    const pending = deferred();
    let reads = 0, active = 0, peak = 0;
    const slowGames = syntheticGames(size, "mixed");
    const slowImages = createPerformanceHarness(slowGames, { readImageDataUrl: () => {
      reads++;
      peak = Math.max(peak, ++active);
      return pending.promise.finally(() => active--);
    } });
    await slowImages.flush();
    const delayedMixedLocalImageIPC = reads;
    slowImages.controller.setVisibleImagePaths(slowGames.slice(0, 32).map(game => game.coverPath));
    await slowImages.flush();
    const startedBeforeReply = reads;
    // No real image is allocated: resolving all replies only exercises promises.
    pending.resolve("");
    await slowImages.flush();
    const viewport = { visibleCovers: 32, startedBeforeReply, totalLocalIPC: reads, peakInFlight: peak, cachedPaths: Object.keys(slowImages.controller.imageCache).length };
    console.log(JSON.stringify({ size, initial, rows, delayedMixedLocalImageIPC, viewport }));
  }
}

function loadImageLoader() {
  const module = { exports: {} };
  vm.runInNewContext(compiled(path.resolve(__dirname, "../src/library-images.ts")), { module, exports: module.exports });
  return module.exports.createLibraryImageLoader;
}
const drain = () => new Promise(setImmediate);

if (process.argv.includes("--benchmark")) {
  benchmark().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  test("performance harness uses real memo invalidation and the existing 30-second timer", async () => {
    const harness = createPerformanceHarness(syntheticGames(1000));
    const lib = await harness.flush();
    const collection = lib.collectionGames;
    harness.resetStats();
    lib.setNotice("unrelated UI render");
    const next = await harness.flush();
    assert.equal(next.collectionGames, collection);
    assert.equal(harness.stats.memoRuns.collectionSort || 0, 0);
    assert.equal(harness.intervals[0].delay, 30000);
    assert.equal(harness.stats.saves, 0);
    assert.equal(harness.stats.reads.status || 0, 0, "unrelated renders must not recount the library");
  });

  test("collection sorting does not mutate library/filter/save order and retains date/title ordering", async () => {
    const games = [
      gameFixture({ id: "first", title: "Z", lastPlayedAt: null }),
      gameFixture({ id: "second", title: "B", lastPlayedAt: "2026-01-02T00:00:00Z" }),
      gameFixture({ id: "third", title: "A", lastPlayedAt: "2026-01-02T00:00:00Z" }),
      gameFixture({ id: "fourth", title: "D", lastPlayedAt: "2026-01-01T00:00:00Z" })
    ];
    const harness = createPerformanceHarness(games);
    let lib = await harness.flush();
    const ids = entries => Array.from(entries, game => game.id);
    assert.deepEqual(ids(lib.games), ["first", "second", "third", "fourth"]);
    assert.deepEqual(ids(lib.filteredGames), ids(games));
    assert.equal(lib.selected.id, "first");
    assert.deepEqual(ids(lib.collectionGames), ["third", "second", "fourth", "first"]);
    assert.deepEqual(ids(lib.recentGames), ["second", "third", "fourth"], "recent-date ties preserve original library order");
    lib.persistGame({ ...lib.games[0], title: "edited" });
    lib = await harness.flush();
    assert.deepEqual(ids(lib.games), ids(games));
  });

  test("status/tag/query behavior and real-time totals survive memoization without idle full-library scans", async () => {
    const games = syntheticGames(5000);
    games.push(gameFixture({ id: "invalid-start", currentSessionStartedAt: "invalid", totalPlaySeconds: 45 }));
    const harness = createPerformanceHarness(games);
    let lib = await harness.flush();
    const before = lib.totalSeconds;
    const counts = lib.counts;
    harness.resetStats();
    harness.tick();
    lib = await harness.flush();
    assert.equal(lib.totalSeconds, before + 30);
    assert.equal(lib.counts, counts);
    assert.equal(harness.stats.reads.status || 0, 0);
    assert.ok((harness.stats.reads.totalPlaySeconds || 0) <= 4, "tick only reads active/invalid running sessions, not all 5001 games");
    assert.equal(harness.stats.memoRuns.collectionSort || 0, 0);
    assert.equal(harness.stats.saves, 0);
    lib.setStatusFilter("已通关");
    lib.setTagFilter("tag-3");
    lib.setQuery("legacy query state must not silently add a filter");
    lib = await harness.flush();
    assert.deepEqual(Array.from(lib.filteredGames, game => game.id), games.filter(game => game.status === "已通关" && game.tags.includes("tag-3")).map(game => game.id));
    assert.deepEqual({ ...lib.counts }, { total: 5001, active: 1001, done: 1000 });
  });

  test("5000 local games initially read only the selected hero, then only requested viewport covers", async () => {
    const games = syntheticGames(5000, "local");
    const harness = createPerformanceHarness(games);
    let lib = await harness.flush();
    assert.deepEqual(harness.stats.imageReads, [games[0].backgroundPath, games[0].coverPath]);
    assert.equal(Object.keys(lib.imageCache).length, 2);
    harness.resetStats();
    const setter = lib.setVisibleImagePaths;
    const visible = games.slice(1, 21).map(game => game.coverPath);
    lib.setVisibleImagePaths([...visible, visible[0]]);
    lib = await harness.flush();
    assert.equal(lib.setVisibleImagePaths, setter);
    assert.deepEqual(harness.stats.imageReads, visible);
    assert.equal(Object.keys(lib.imageCache).length, 22);
    harness.resetStats();
    lib.setVisibleImagePaths(visible.slice());
    await harness.flush();
    assert.equal(harness.stats.renders, 0, "equal path contents must not form a UI effect/render loop");
    assert.equal(harness.stats.imageReads.length, 0);
  });

  test("remote images never allocate hidden preloaders and unrelated saves do not reload them", async () => {
    const games = syntheticGames(5000, "remote");
    const harness = createPerformanceHarness(games);
    let lib = await harness.flush();
    assert.equal(harness.stats.imageInstances, 0);
    assert.equal(harness.stats.imageReads.length, 0);
    assert.equal(lib.imageCache[games[0].backgroundPath], games[0].backgroundPath);
    assert.equal(lib.remoteImagePaths.length, 2);
    const before = lib.imageCache;
    harness.resetStats();
    lib.persistGame({ ...lib.games[0], title: "only title changed" });
    lib = await harness.flush();
    assert.equal(lib.imageCache, before);
    assert.equal(harness.stats.imageInstances, 0);
    assert.equal(harness.stats.imageReads.length, 0);
  });

  test("mixed slow local/remote images are deduplicated with at most four actual IPC calls in flight", async () => {
    const requests = [];
    let active = 0, peak = 0;
    const games = syntheticGames(1000, "mixed");
    const harness = createPerformanceHarness(games, { readImageDataUrl: imagePath => {
      const request = deferred();
      requests.push({ path: imagePath, finish(value = "image") { active--; request.resolve(value); } });
      peak = Math.max(peak, ++active);
      return request.promise;
    } });
    let lib = await harness.flush();
    lib.setVisibleImagePaths(games.slice(1, 20).map(game => game.coverPath));
    lib = await harness.flush();
    assert.equal(requests.length, 4);
    lib.setNotice("while requests are pending");
    harness.tick();
    lib.persistGame({ ...lib.games[0], title: "pending title edit" });
    await harness.flush();
    assert.equal(requests.length, 4);
    for (let index = 0; index < requests.length; index++) {
      requests[index].finish();
      await harness.flush();
    }
    assert.equal(peak, 4);
    assert.equal(new Set(requests.map(request => request.path)).size, requests.length);
    assert.equal(requests.length, 10, "only ten local covers are in the viewport; no nonselected backgrounds");
  });

  test("image generation fencing also covers same-revision restore and preserves the real in-flight limit", async () => {
    const createLoader = loadImageLoader();
    const requests = [];
    const snapshots = [];
    const loader = createLoader(imagePath => {
      const request = deferred();
      requests.push({ path: imagePath, ...request });
      return request.promise;
    }, cache => snapshots.push(cache));
    loader.setPaths(["old-a", "old-b", "old-c", "old-d", "old-e"]);
    await drain();
    assert.equal(requests.length, 4);
    loader.reset();
    loader.setPaths(["old-a", "fresh"]);
    await drain();
    assert.equal(requests.length, 4, "reset cannot pretend uncancellable old IPC has finished");
    requests[0].resolve("stale image");
    await drain();
    assert.equal(requests.length, 5);
    assert.equal(requests[4].path, "old-a", "same path in a new generation requires a fresh read");
    assert.equal(Object.hasOwn(snapshots.at(-1), "old-a"), false);
    requests[4].resolve("new image");
    await drain();
    assert.equal(snapshots.at(-1)["old-a"], "new image");
    for (const request of requests.slice(1, 4)) request.resolve("stale image");
    await drain();
    const fresh = requests.find(request => request.path === "fresh");
    fresh.resolve("fresh image");
    await drain();
    assert.deepEqual(Object.keys(snapshots.at(-1)).sort(), ["fresh", "old-a"]);
    assert.equal(snapshots.at(-1).fresh, "fresh image");
  });

  test("cache retains visible images, evicts nonvisible LRU entries, and bounds oversized/failed replies", async () => {
    const createLoader = loadImageLoader();
    let latest = {}, reads = 0;
    const loader = createLoader(async imagePath => {
      reads++;
      if (imagePath === "huge") return "x".repeat(100);
      if (imagePath === "failed") throw new Error("synthetic missing image");
      return "1234";
    }, cache => { latest = cache; }, { maxEntries: 3, maxBytes: 24 });
    loader.setPaths(["a", "b"]);
    await drain();
    loader.setPaths(["c"]);
    await drain();
    loader.setPaths(["d", "c"]);
    await drain();
    assert.equal(Object.hasOwn(latest, "a"), false);
    assert.equal(latest.c, "1234");
    assert.equal(latest.d, "1234");
    loader.setPaths(["c", "huge", "failed"]);
    await drain();
    assert.equal(latest.c, "1234", "pinned visible image must not be evicted");
    assert.equal(latest.huge, "");
    assert.equal(latest.failed, "");
    assert.ok(Object.keys(latest).length <= 3);
    assert.ok(Object.values(latest).reduce((sum, value) => sum + value.length * 2, 0) <= 24);
    const before = reads;
    loader.setPaths(["failed", "c", "huge"]);
    await drain();
    assert.equal(reads, before, "failure and budget misses must not spin on demand reordering");
    loader.retry("failed");
    await drain();
    assert.equal(reads, before + 1);
  });

  test("scrolling through 5000 synthetic covers retains at most 128 entries and pins the current hero", async () => {
    const createLoader = loadImageLoader();
    let latest = {}, peakEntries = 0, heroReads = 0;
    const loader = createLoader(async imagePath => {
      if (imagePath === "hero") heroReads++;
      return "data:image/png;base64,c3ludGhldGlj";
    }, cache => { latest = cache; peakEntries = Math.max(peakEntries, Object.keys(cache).length); });
    for (let offset = 0; offset < 5000; offset += 50) {
      loader.setPaths(["hero", ...Array.from({ length: 50 }, (_, index) => `cover-${offset + index}`)]);
      await drain();
      assert.equal(latest.hero, "data:image/png;base64,c3ludGhldGlj");
    }
    assert.equal(heroReads, 1);
    assert.equal(peakEntries, 128);
    assert.equal(Object.keys(latest).length, 128);
    assert.equal(Object.hasOwn(latest, "cover-0"), false);
    assert.equal(Object.hasOwn(latest, "cover-4999"), true);
  });

  test("hook restore clears previously visible paths and cannot publish an old same-path image", async () => {
    const requests = [];
    const harness = createPerformanceHarness([gameFixture({ coverPath: "shared.png", backgroundPath: "", currentSessionStartedAt: null })], {
      readImageDataUrl: imagePath => { const request = deferred(); requests.push({ path: imagePath, ...request }); return request.promise; }
    });
    let lib = await harness.flush();
    lib.setVisibleImagePaths(["old-viewport.png"]);
    lib = await harness.flush();
    lib.applyLibraryState({ games: [gameFixture({ coverPath: "shared.png", backgroundPath: "", title: "restored" })], readingItems: [], revision: "synthetic-revision" });
    await harness.flush();
    requests[0].resolve("stale data");
    requests[1].resolve("stale viewport");
    await harness.flush();
    assert.equal(requests.length, 3);
    assert.equal(requests[2].path, "shared.png");
    requests[2].resolve("fresh data");
    lib = await harness.flush();
    assert.equal(lib.imageCache["shared.png"], "fresh data");
    assert.equal(Object.hasOwn(lib.imageCache, "old-viewport.png"), false);
    assert.equal(lib.games[0].title, "restored");
    assert.equal(harness.stats.saves, 0);
  });
}
