const test = require("node:test");
const assert = require("node:assert/strict");
const { createReaderArchivePool } = require("../electron/reader-archive-pool.cjs");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function archive() {
  return { isOpen: true, closes: 0,
    async *eachEntry() { yield { fileName: "01.png" }; },
    close() { this.isOpen = false; this.closes++; }
  };
}
const stat = () => ({ size: 100, mtimeMs: 1 });

test("有界LRU保留正在使用的archive，release后再淘汰，重复release安全", async () => {
  const opened = [];
  const pool = createReaderArchivePool({ maxArchives: 2, stat, openArchive: async () => { const zip = archive(); opened.push(zip); return zip; } });
  const active = await pool.acquire("active");
  for (let i = 0; i < 20; i++) (await pool.acquire(`other-${i}`)).release();
  assert.equal(active.zipFile.isOpen, true, "LRU must not close an active stream's archive lease");
  assert.ok(opened.filter(zip => zip.isOpen).length <= 2);
  pool.clear();
  assert.equal(active.zipFile.isOpen, true, "reader release must not truncate an active response");
  assert.equal(opened.filter(zip => zip.isOpen).length, 1);
  active.release();
  active.release();
  assert.equal(opened.filter(zip => zip.isOpen).length, 0);
  assert.equal(opened[0].closes, 1);
});

test("所有archive都活跃时暂不关闭，stream结束后恢复缓存上限", async () => {
  const opened = [];
  const pool = createReaderArchivePool({ maxArchives: 2, stat, openArchive: async () => { const zip = archive(); opened.push(zip); return zip; } });
  const leases = await Promise.all(Array.from({ length: 6 }, (_, index) => pool.acquire(String(index))));
  assert.equal(opened.filter(zip => zip.isOpen).length, 6);
  for (const lease of leases) lease.release();
  assert.equal(opened.filter(zip => zip.isOpen).length, 2);
  pool.clear();
  assert.equal(opened.filter(zip => zip.isOpen).length, 0);
});

test("关闭发生于异步open期间：迟到archive被关闭且旧任务不得开启下一卷", async () => {
  const pending = deferred();
  const old = archive();
  let opens = 0;
  const pool = createReaderArchivePool({ stat, openArchive: () => ++opens === 1 ? pending.promise : Promise.resolve(archive()) });
  const generation = pool.generation;
  const opening = pool.acquire("old", generation);
  const rejection = assert.rejects(opening, error => error.name === "AbortError");
  pool.clear();
  pending.resolve(old);
  await rejection;
  assert.equal(old.isOpen, false);
  assert.equal(old.closes, 1);
  await assert.rejects(pool.acquire("next-old-chapter", generation), error => error.name === "AbortError");
  assert.equal(opens, 1, "old directory task must stop before opening any more chapter archives");
  const reopened = await pool.acquire("old");
  assert.equal(opens, 2, "late old archive must not have been cached");
  assert.equal(reopened.zipFile.isOpen, true);
  reopened.release();
  pool.clear();
});

test("索引遍历时关闭会终止旧索引并释放已打开archive", async () => {
  const pause = deferred(), entered = deferred();
  const zip = archive();
  zip.eachEntry = async function* () {
    entered.resolve();
    await pause.promise;
    yield { fileName: "01.png" };
  };
  const pool = createReaderArchivePool({ stat, openArchive: async () => zip });
  const pending = pool.acquire("indexing");
  const rejection = assert.rejects(pending, error => error.name === "AbortError");
  await entered.promise;
  pool.clear();
  pause.resolve();
  await rejection;
  assert.equal(zip.isOpen, false);
});

test("同路径并发共享open；文件更新和invalidate不截断仍在使用的旧archive", async () => {
  let mtimeMs = 1;
  const opened = [];
  const pool = createReaderArchivePool({ stat: () => ({ size: 100, mtimeMs }), openArchive: async () => { const zip = archive(); opened.push(zip); return zip; } });
  const [first, shared] = await Promise.all([pool.acquire("book"), pool.acquire("book")]);
  assert.equal(opened.length, 1);
  mtimeMs++;
  const updated = await pool.acquire("book");
  assert.equal(opened.length, 2);
  assert.equal(first.zipFile.isOpen, true);
  first.release();
  assert.equal(first.zipFile.isOpen, true);
  shared.release();
  assert.equal(first.zipFile.isOpen, false);
  pool.invalidate("book");
  assert.equal(updated.zipFile.isOpen, true);
  updated.release();
  assert.equal(updated.zipFile.isOpen, false);
  pool.clear();
});

test("索引失败也关闭archive，后续可重试而非命中失败缓存", async () => {
  const opened = [];
  const pool = createReaderArchivePool({ stat, openArchive: async () => {
    const zip = archive();
    if (!opened.length) zip.eachEntry = async function* () { throw new Error("synthetic index failure"); };
    opened.push(zip);
    return zip;
  } });
  await assert.rejects(pool.acquire("broken"), /synthetic index failure/);
  assert.equal(opened[0].isOpen, false);
  const retry = await pool.acquire("broken");
  assert.equal(opened.length, 2);
  retry.release();
  pool.clear();
  assert.equal(opened[1].isOpen, false);
});
