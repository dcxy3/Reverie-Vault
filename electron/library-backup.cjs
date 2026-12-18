const gameStatuses = new Set(["想玩", "未开始", "进行中", "已通关", "搁置"]);
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = value => typeof value === "string";
const isNonEmptyString = value => isString(value) && value.trim().length > 0;
const isNonNegativeNumber = value => Number.isFinite(value) && value >= 0;
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isDate = value => isString(value) && Number.isFinite(Date.parse(value));

function invalid(collection, index, field) {
  throw new Error(`备份中的${collection}数据无效（第 ${index + 1} 项：${field}），未导入任何内容`);
}

function validateCollection(items, collection, validate) {
  if (!Array.isArray(items)) throw new Error(`备份中的${collection}数据必须为数组，未导入任何内容`);
  const ids = new Set();
  items.forEach((item, index) => {
    const check = (field, predicate) => { if (!predicate(item[field])) invalid(collection, index, field); };
    const optional = (field, predicate) => { if (item[field] !== undefined) check(field, predicate); };
    if (!isRecord(item)) invalid(collection, index, "条目必须为对象");
    check("id", isNonEmptyString);
    if (ids.has(item.id)) invalid(collection, index, "id 重复");
    ids.add(item.id);
    check("title", isString);
    validate(item, check, optional);
  });
}

function validateBackupCollections(games, readingItems) {
  validateCollection(games, "游戏", (game, check, optional) => {
    for (const field of ["originalTitle", "description", "developer", "releaseDate", "installPath", "executablePath", "workingDirectory", "coverPath", "backgroundPath", "createdAt", "updatedAt"]) check(field, isString);
    check("status", value => gameStatuses.has(value));
    check("tags", value => Array.isArray(value) && value.every(isString));
    check("rating", Number.isFinite);
    check("playCount", isCount);
    check("lastPlayedAt", value => value === null || isDate(value));
    optional("totalPlaySeconds", isNonNegativeNumber);
    optional("currentSessionId", value => value === null || isNonEmptyString(value));
    optional("currentSessionStartedAt", value => value === null || isDate(value));
    optional("bgmScore", Number.isFinite);
    for (const field of ["bgmScoreCount", "bgmRank", "bgmId"]) optional(field, isCount);
    optional("bgmRatingCheckedAt", isString);
    optional("sessions", value => Array.isArray(value) && value.every(session => isRecord(session)
      && isNonEmptyString(session.sessionId) && isDate(session.startedAt) && isDate(session.endedAt)
      && isNonNegativeNumber(session.durationSeconds)));
  });
  validateCollection(readingItems, "书架", (_item, check, optional) => {
    check("kind", value => value === "novel" || value === "manga");
    check("filePath", isNonEmptyString);
    for (const field of ["format", "importedAt", "lastReadLocation", "lastReadChapter", "coverUrl", "coverPath", "coverSource"]) optional(field, isString);
    for (const field of ["lastReadPage", "lastReadMangaPage"]) optional(field, isCount);
    optional("lastReadMangaOffset", value => isNonNegativeNumber(value) && value <= 1);
    optional("totalReadingSeconds", isNonNegativeNumber);
    optional("lastReadAt", isDate);
  });
}

function compactBackupReplacer(_key, value) {
  if (Buffer.isBuffer(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return undefined;
  if (typeof value === "string" && value.length > 1024 && /^data:(?:(?:image|audio|video)\/|application\/pdf)/i.test(value)) return "";
  return value;
}

function backupReadingItems(items) {
  const optionalFields = ["lastReadPage", "lastReadMangaPage", "lastReadMangaOffset", "lastReadLocation", "lastReadChapter", "lastReadAt", "totalReadingSeconds", "coverUrl", "coverPath", "coverSource"];
  return items.map(item => ({
    id: item.id, title: item.title, kind: item.kind, filePath: item.filePath,
    format: item.format ?? "", importedAt: item.importedAt ?? "",
    ...Object.fromEntries(optionalFields.filter(field => item[field] !== undefined).map(field => [field, item[field]]))
  }));
}

function compactCollections(games, readingItems) {
  // Validate the original values before coercion, compaction or any disk write.
  validateBackupCollections(games, readingItems);
  const compacted = JSON.parse(JSON.stringify({ games, readingItems: backupReadingItems(readingItems) }, compactBackupReplacer));
  // The replacer may remove large embedded media strings. Required identifiers
  // and paths must remain valid after that transformation as well.
  validateBackupCollections(compacted.games, compacted.readingItems);
  return compacted;
}

function createBackupPayload(games, readingItems) {
  return {
    app: "Reverie Vault", version: 2, exportedAt: new Date().toISOString(),
    contentPolicy: "metadata-and-local-paths-only", ...compactCollections(games, readingItems)
  };
}

function parseLibraryBackup(data, currentReadingItems) {
  if (!Array.isArray(data) && !isRecord(data)) throw new Error("备份文件格式错误，未导入任何内容");
  const games = Array.isArray(data) ? data : data.games;
  const hasReadingBackup = !Array.isArray(data) && Object.prototype.hasOwnProperty.call(data, "readingItems");
  const readingItems = hasReadingBackup ? data.readingItems : currentReadingItems;
  // Legacy array and v1 backups omit readingItems; keep the current shelf.
  const collections = compactCollections(games, readingItems);
  return { ...collections, version: Number(data.version || 1) };
}

function restoreLibraryBackup(data, store) {
  const previousGames = store.readGames();
  const previousReadingItems = store.readReadingItems();
  const parsed = parseLibraryBackup(data, previousReadingItems);
  try {
    store.writeGames(parsed.games);
    store.writeReadingItems(parsed.readingItems);
  } catch (error) {
    try { store.writeGames(previousGames); } catch {}
    try { store.writeReadingItems(previousReadingItems); } catch {}
    throw error;
  }
  return parsed;
}

module.exports = { compactBackupReplacer, createBackupPayload, parseLibraryBackup, restoreLibraryBackup, validateBackupCollections };
