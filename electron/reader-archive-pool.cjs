const fs = require("node:fs");
const yauzl = require("yauzl");

// Keep only a small LRU of idle archive indexes. In-use leases may temporarily
// exceed the limit: an image stream must finish before its archive is closed.
function createReaderArchivePool({ maxArchives = 4, stat = fs.statSync,
  openArchive = filePath => yauzl.openPromise(filePath, { autoClose: false, decodeStrings: true, validateEntrySizes: true }) } = {}) {
  if (!Number.isSafeInteger(maxArchives) || maxArchives < 1) throw new Error("Invalid archive cache limit");
  const archives = new Map();
  let generation = 0;
  const assertCurrent = expected => {
    if (expected !== generation) {
      const error = new Error("Reader resources were released");
      error.name = "AbortError";
      throw error;
    }
  };
  const closeIfIdle = record => {
    if (!record.retired || record.leases || !record.zipFile) return;
    const zipFile = record.zipFile;
    record.zipFile = null;
    try { zipFile.close(); } catch { /* Already closed after an archive error. */ }
  };
  const retire = (filePath, record) => {
    if (archives.get(filePath) === record) archives.delete(filePath);
    record.retired = true;
    closeIfIdle(record);
  };
  const trim = () => {
    if (archives.size <= maxArchives) return;
    for (const [filePath, record] of archives) {
      if (!record.leases) retire(filePath, record);
      if (archives.size <= maxArchives) break;
    }
  };

  async function acquire(filePath, expectedGeneration = generation) {
    assertCurrent(expectedGeneration);
    const info = stat(filePath);
    let record = archives.get(filePath);
    if (record && (record.size !== info.size || record.mtimeMs !== info.mtimeMs)) {
      retire(filePath, record);
      record = null;
    }
    if (!record) {
      record = { size: info.size, mtimeMs: info.mtimeMs, leases: 0, retired: false, zipFile: null, promise: null };
      const created = record;
      archives.set(filePath, created);
      created.promise = (async () => {
        const zipFile = await openArchive(filePath);
        created.zipFile = zipFile;
        try {
          // A close during open must not begin indexing or reinsert this archive.
          assertCurrent(expectedGeneration);
          const entries = new Map();
          for await (const entry of zipFile.eachEntry()) {
            assertCurrent(expectedGeneration);
            if (!/\/$/.test(entry.fileName) && /\.(?:jpe?g|png|webp|gif|bmp|avif)$/i.test(entry.fileName)) entries.set(entry.fileName, entry);
          }
          assertCurrent(expectedGeneration);
          return { zipFile, entries };
        } catch (error) {
          retire(filePath, created);
          throw error;
        } finally {
          closeIfIdle(created);
        }
      })();
    } else {
      archives.delete(filePath);
      archives.set(filePath, record);
    }
    record.leases++;
    trim();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      record.leases--;
      closeIfIdle(record);
      trim();
    };
    try {
      const index = await record.promise;
      assertCurrent(expectedGeneration);
      return { ...index, release };
    } catch (error) {
      retire(filePath, record);
      release();
      throw error;
    }
  }

  return {
    acquire,
    get generation() { return generation; },
    assertCurrent,
    invalidate(filePath) { const record = archives.get(filePath); if (record) retire(filePath, record); },
    clear() {
      generation++;
      for (const [filePath, record] of archives) retire(filePath, record);
    }
  };
}

module.exports = { createReaderArchivePool };
