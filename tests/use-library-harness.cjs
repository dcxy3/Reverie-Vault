const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

// Run the real hook without a browser or access to the user's Electron library.
function createLibraryHarness(initialGames, apiOverrides = {}) {
  const states = [];
  const effects = [];
  const refs = [];
  let stateIndex;
  let effectIndex;
  let refIndex;
  let dirty = true;
  let sessionEnded;
  let controller;
  const savedLibraries = [];
  const savedReadingLibraries = [];
  const windowTimers = [];
  const api = {
    loadLibrary: async () => structuredClone(initialGames),
    loadReadingLibrary: async () => [],
    loadLibraryState: async () => ({ games: await api.loadLibrary(), readingItems: await api.loadReadingLibrary(), revision: "test-revision" }),
    saveLibrary: async games => { savedLibraries.push(structuredClone(games)); },
    saveReadingLibrary: async items => { savedReadingLibraries.push(structuredClone(items)); },
    pickLaunchFile: async () => null,
    pickReadingItems: async () => [],
    pickImage: async () => "",
    searchMetadataCandidates: async () => [],
    findCoverCandidates: async () => [],
    applyMetadataCandidate: async () => ({}),
    rescanMetadata: async () => ({}),
    launchGame: async () => ({ launched: true }),
    exportLibrary: async () => "",
    importLibrary: async () => null,
    onPlaySessionEnded: callback => { sessionEnded = callback; return () => {}; },
    readImageDataUrl: async () => "",
    sampleButtonPalette: async () => null,
    lookupBangumiRating: async () => ({ bgmRatingCheckedAt: new Date().toISOString() }),
    ...apiOverrides
  };
  const react = {
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
      return [states[index], update => {
        const next = typeof update === "function" ? update(states[index]) : update;
        if (!Object.is(states[index], next)) { states[index] = next; dirty = true; }
      }];
    },
    useEffect(run, dependencies) {
      const index = effectIndex++;
      const previous = effects[index];
      if (!previous || !dependencies || dependencies.some((value, i) => !Object.is(value, previous.dependencies?.[i]))) {
        effects[index] = { run, dependencies, cleanup: previous?.cleanup, pending: true };
      }
    },
    useMemo: calculate => calculate(),
    useRef(initial) { const index = refIndex++; return refs[index] ||= { current: initial }; }
  };
  const cache = new Map();
  const globals = {
    window: {
      galLauncher: api, addEventListener() {}, removeEventListener() {}, setInterval: () => 1, clearInterval() {},
      setTimeout(callback) { windowTimers.push(callback); return windowTimers.length; }
    },
    document: { documentElement: { style: { setProperty() {}, removeProperty() {} } } },
    navigator: { onLine: true },
    confirm: () => true,
    Image: class {},
    setTimeout: () => 1,
    clearTimeout() {},
    console,
    crypto: require("node:crypto").webcrypto
  };
  function load(filePath) {
    if (cache.has(filePath)) return cache.get(filePath).exports;
    const module = { exports: {} };
    cache.set(filePath, module);
    const source = ts.transpileModule(fs.readFileSync(filePath, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    }).outputText;
    vm.runInNewContext(source, {
      ...globals, module, exports: module.exports,
      require(name) {
        if (name === "react") return react;
        if (name.startsWith(".")) return load(path.resolve(path.dirname(filePath), name + ".ts"));
        return require(name);
      }
    }, { filename: filePath });
    return module.exports;
  }
  const { useLibrary } = load(path.resolve(__dirname, "../src/useLibrary.ts"));
  async function flush() {
    for (let cycle = 0; cycle < 30; cycle++) {
      if (dirty) {
        dirty = false;
        stateIndex = effectIndex = refIndex = 0;
        controller = useLibrary();
      }
      for (const effect of effects) {
        if (!effect.pending) continue;
        effect.pending = false;
        effect.cleanup?.();
        effect.cleanup = effect.run();
      }
      await new Promise(setImmediate);
      if (!dirty) return controller;
    }
    throw new Error("Hook did not settle after 30 renders");
  }
  return {
    flush, savedLibraries, savedReadingLibraries,
    runWindowTimers() { for (const callback of windowTimers.splice(0)) callback(); },
    get controller() { return controller; },
    endSession(event) { sessionEnded(event); }
  };
}

function gameFixture(overrides = {}) {
  return {
    id: "game-1", title: "原始标题", originalTitle: "", description: "", developer: "", releaseDate: "",
    installPath: "C:\\Games\\Example", executablePath: "C:\\Games\\Example\\game.exe", workingDirectory: "C:\\Games\\Example",
    coverPath: "", backgroundPath: "", status: "进行中", tags: ["测试"], rating: 0,
    playCount: 1, totalPlaySeconds: 10, currentSessionId: "session-1", currentSessionStartedAt: "2026-01-01T00:00:00Z",
    lastPlayedAt: "2026-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    bgmRatingCheckedAt: "2026-01-01T00:00:00Z", sessions: [], ...overrides
  };
}

module.exports = { createLibraryHarness, gameFixture };
