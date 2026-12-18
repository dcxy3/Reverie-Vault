// Renderer-only image scheduling. No filesystem access: the caller supplies the
// existing IPC reader. Reset fences replies while preserving the *actual*
// in-flight limit, including requests belonging to a replaced library.
export function createLibraryImageLoader(
  readImage: (path: string) => Promise<string>,
  publish: (cache: Record<string, string>) => void,
  options: { concurrency?: number; maxEntries?: number; maxBytes?: number } = {}
) {
  const concurrency = options.concurrency ?? 4;
  const maxEntries = options.maxEntries ?? 128;
  const maxBytes = options.maxBytes ?? 48 * 1024 * 1024;
  const cache = new Map<string, { value: string; bytes: number }>();
  const pending = new Map<string, number>();
  let generation = 0;
  let paths: string[] = [];
  let wanted = new Set<string>();
  let bytes = 0;

  function emit() {
    publish(Object.fromEntries(Array.from(cache, ([path, entry]) => [path, entry.value])));
  }
  function remove(path: string) {
    const entry = cache.get(path);
    if (!entry) return;
    bytes -= entry.bytes;
    cache.delete(path);
  }
  function store(path: string, value: string) {
    remove(path);
    // Account for UTF-16 string storage, not just base64 payload bytes. A single
    // oversized reply, or a viewport whose pinned images exceed the hard budget,
    // becomes a cached miss instead of evicting a visible/current image or
    // entering an endless re-read loop. Explicit image re-selection can retry it.
    let size = value.length * 2;
    if (size > maxBytes) { value = ""; size = 0; }
    for (const key of cache.keys()) {
      if (cache.size < maxEntries && bytes + size <= maxBytes) break;
      if (!wanted.has(key)) remove(key);
    }
    if (size > maxBytes || bytes + size > maxBytes) { value = ""; size = 0; }
    cache.set(path, { value, bytes: size });
    bytes += size;
  }
  function pump() {
    for (const path of paths) {
      if (pending.size >= concurrency) break;
      if (cache.has(path) || pending.has(path) || /^https?:\/\//i.test(path)) continue;
      const requestGeneration = generation;
      pending.set(path, requestGeneration);
      Promise.resolve().then(() => readImage(path)).catch(() => "").then(value => {
        if (generation === requestGeneration && wanted.has(path)) {
          store(path, value);
          emit();
        }
      }).finally(() => {
        pending.delete(path);
        pump();
      });
    }
  }
  return {
    setPaths(nextPaths: string[]) {
      const next = Array.from(new Set(nextPaths.filter(Boolean))).slice(0, maxEntries);
      if (next.length === paths.length && next.every((path, i) => path === paths[i])) return;
      paths = next;
      wanted = new Set(paths);
      let changed = false;
      // Touch demanded entries in priority order without evicting any of them.
      for (const path of paths) {
        const entry = cache.get(path);
        if (entry) { cache.delete(path); cache.set(path, entry); }
        else if (/^https?:\/\//i.test(path)) { store(path, path); changed = true; }
      }
      // New remote entries may push out stale entries even before local reads.
      for (const key of cache.keys()) {
        if (cache.size <= maxEntries && bytes <= maxBytes) break;
        if (!wanted.has(key)) { remove(key); changed = true; }
      }
      if (changed) emit();
      pump();
    },
    retry(path: string) {
      if (cache.get(path)?.value !== "") return;
      remove(path);
      emit();
      pump();
    },
    reset(notify = true) {
      generation++;
      paths = [];
      wanted = new Set();
      cache.clear();
      bytes = 0;
      if (notify) emit();
    }
  };
}
