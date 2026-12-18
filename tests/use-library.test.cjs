const test = require("node:test");
const assert = require("node:assert/strict");
const { createLibraryHarness, gameFixture } = require("./use-library-harness.cjs");

test("移除等待主进程成功后才更新界面，撤销保留资料且不发出过期自动保存", async () => {
  const pending = deferred();
  const entry = { id: "trash-1", originalId: "game-1", title: "原始标题", kind: "game", removedAt: new Date().toISOString() };
  const game = gameFixture();
  const harness = createLibraryHarness([game], {
    moveToTrash: async () => pending.promise,
    restoreTrashEntry: async () => ({ games: [game], readingItems: [], revision: "restored-revision" })
  });
  let lib = await harness.flush();
  const removal = lib.deleteGame(lib.games[0]);
  lib = await harness.flush();
  assert.equal(lib.games.length, 1);
  pending.resolve({ games: [], readingItems: [], revision: "removed-revision", removedEntry: entry });
  await removal;
  lib = await harness.flush();
  assert.equal(lib.games.length, 0);
  assert.equal(lib.lastRemovedEntry.id, entry.id);
  await lib.undoRemove();
  lib = await harness.flush();
  assert.equal(lib.games[0].totalPlaySeconds, game.totalPlaySeconds);
  assert.equal(lib.lastRemovedEntry, null);
  assert.equal(harness.savedLibraries.length, 0);
});

test("移入回收站失败时保留当前界面及作品", async () => {
  const harness = createLibraryHarness([gameFixture()], { moveToTrash: async () => { throw new Error("安全备份失败"); } });
  let lib = await harness.flush();
  await lib.deleteGame(lib.games[0]);
  lib = await harness.flush();
  assert.equal(lib.games.length, 1);
  assert.equal(lib.lastRemovedEntry, null);
  assert.match(lib.notice, /安全备份失败/);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const restoredGame = () => gameFixture({ title: "恢复后的标题", installPath: "E:\\恢复\\游戏", executablePath: "E:\\恢复\\游戏\\new.exe",
  workingDirectory: "E:\\恢复\\游戏", coverPath: "restored-cover.png", backgroundPath: "restored-background.png",
  playCount: 42, totalPlaySeconds: 900, currentSessionId: null, currentSessionStartedAt: null });
const readingFixture = (overrides = {}) => ({ id: "book-1", title: "恢复后的读物", kind: "novel", filePath: "E:\\恢复\\书.txt",
  lastReadPage: 14, lastReadLocation: "epubcfi(/6/2)", totalReadingSeconds: 55, ...overrides });
async function restoreSameId(harness, overrides = {}) {
  harness.controller.applyLibraryState({ games: [restoredGame()], readingItems: [readingFixture()], revision: "restored-revision", ...overrides });
  let lib = await harness.flush();
  lib.setNotice("新世代通知");
  return harness.flush();
}
function assertRestored(lib) {
  assert.equal(lib.games.length, 1);
  assert.equal(lib.games[0].title, "恢复后的标题");
  assert.equal(lib.games[0].installPath, "E:\\恢复\\游戏");
  assert.equal(lib.games[0].executablePath, "E:\\恢复\\游戏\\new.exe");
  assert.equal(lib.games[0].coverPath, "restored-cover.png");
  assert.equal(lib.games[0].backgroundPath, "restored-background.png");
  assert.equal(lib.games[0].playCount, 42);
  assert.equal(lib.games[0].totalPlaySeconds, 900);
  assert.equal(lib.games[0].currentSessionId, null);
  assert.equal(lib.getLibraryRevision(), "restored-revision");
  assert.equal(lib.notice, "新世代通知");
}

for (const failure of ["empty", "reject"]) {
  test(`失效封面读取${failure === "empty" ? "返回空值" : "抛出异常"}后不循环重试`, async () => {
    let reads = 0;
    const harness = createLibraryHarness([gameFixture({ coverPath: "missing-cover.png" })], {
      readImageDataUrl: async () => {
        reads++;
        if (failure === "reject") throw new Error("文件已删除");
        return "";
      }
    });
    let lib = await harness.flush();
    assert.equal(reads, 1);
    assert.equal(lib.imageCache["missing-cover.png"], "");
    lib.persistGame({ ...lib.games[0], title: "只修改标题" });
    lib = await harness.flush();
    assert.equal(reads, 1, "无关的游戏状态变化也不应重试失效路径");
    assert.equal(lib.games[0].title, "只修改标题");
  });
}

test("成功封面正常缓存，切换到新路径后可继续读取", async () => {
  const reads = [];
  const harness = createLibraryHarness([gameFixture({ coverPath: "cover-a.png" })], {
    readImageDataUrl: async file => { reads.push(file); return `data:image/png;base64,${file}`; }
  });
  let lib = await harness.flush();
  assert.deepEqual(reads, ["cover-a.png"]);
  assert.equal(lib.imageCache["cover-a.png"], "data:image/png;base64,cover-a.png");
  lib.persistGame({ ...lib.games[0], coverPath: "cover-b.png" });
  lib = await harness.flush();
  assert.deepEqual(reads, ["cover-a.png", "cover-b.png"]);
  assert.equal(lib.imageCache["cover-b.png"], "data:image/png;base64,cover-b.png");
});

for (const field of ["coverPath", "backgroundPath"]) {
  test(`恢复文件并显式重选同一路径时重新读取${field}`, async () => {
    let available = false;
    let reads = 0;
    const harness = createLibraryHarness([gameFixture({ [field]: "restored.png" })], {
      pickImage: async () => "restored.png",
      readImageDataUrl: async () => { reads++; return available ? "data:image/png;base64,restored" : ""; }
    });
    let lib = await harness.flush();
    assert.equal(reads, 1);
    lib.startEdit(lib.games[0]);
    lib = await harness.flush();
    available = true;
    await lib.chooseImage(field);
    lib = await harness.flush();
    lib.saveDraft();
    lib = await harness.flush();
    assert.equal(reads, 2);
    assert.equal(lib.imageCache["restored.png"], "data:image/png;base64,restored");
  });
}

test("重新确认同一本地候选封面时可重试失败缓存", async () => {
  let available = false;
  let reads = 0;
  const candidate = { id: "cover", path: "restored.png", title: "封面", source: "本地文件夹", width: 1200, height: 800, score: 1, reason: "测试" };
  const harness = createLibraryHarness([gameFixture({ coverPath: candidate.path })], {
    findCoverCandidates: async () => [candidate],
    readImageDataUrl: async () => { reads++; return available ? "data:image/png;base64,restored" : ""; }
  });
  let lib = await harness.flush();
  await lib.findCovers(lib.games[0]);
  lib = await harness.flush();
  assert.equal(reads, 1, "展示候选不能自动循环重试");
  available = true;
  lib.chooseCover(candidate);
  lib = await harness.flush();
  assert.equal(reads, 2);
  assert.equal(lib.imageCache[candidate.path], "data:image/png;base64,restored");
});

test("失败缓存也支持与对象原型同名的相对路径", async () => {
  let reads = 0;
  const harness = createLibraryHarness([gameFixture({ coverPath: "__proto__" })], {
    readImageDataUrl: async () => { reads++; return ""; }
  });
  const lib = await harness.flush();
  assert.equal(reads, 1);
  assert.equal(Object.hasOwn(lib.imageCache, "__proto__"), true);
  assert.equal(lib.imageCache["__proto__"], "");
});

test("编辑期间游戏结束，保存资料不得回滚游玩记录", async () => {
  const harness = createLibraryHarness([gameFixture()]);
  let lib = await harness.flush();
  lib.startEdit(lib.games[0]);
  lib = await harness.flush();
  lib.setDraft({ ...lib.draft, title: "修改后的标题", tags: ["新标签"] });
  await harness.flush();
  const sessions = [{ sessionId: "session-1", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:00Z", durationSeconds: 60 }];
  harness.endSession({ gameId: "game-1", sessionId: "session-1", durationSeconds: 60, endedAt: "2026-01-01T00:01:00Z", totalPlaySeconds: 70, sessions });
  lib = await harness.flush();
  lib.saveDraft();
  lib = await harness.flush();
  const saved = lib.games[0];
  assert.equal(saved.title, "修改后的标题");
  assert.deepEqual(Array.from(saved.tags), ["新标签"]);
  assert.equal(saved.totalPlaySeconds, 70);
  assert.equal(saved.currentSessionId, null);
  assert.equal(saved.currentSessionStartedAt, null);
  assert.equal(saved.lastPlayedAt, "2026-01-01T00:01:00Z");
  assert.equal(saved.sessions.length, 1);
  assert.equal(saved.sessions[0].durationSeconds, 60);
  assert.equal(harness.savedLibraries.at(-1)[0].totalPlaySeconds, 70);
});

test("旧资料快照不能覆盖新启动的会话和启动次数", async () => {
  const harness = createLibraryHarness([gameFixture({ currentSessionId: null, currentSessionStartedAt: null })], {
    launchGame: async () => ({ launched: true, sessionId: "new-session", startedAt: "2026-01-02T00:00:00Z" })
  });
  let lib = await harness.flush();
  const oldSnapshot = lib.games[0];
  await lib.launch(oldSnapshot);
  lib = await harness.flush();
  lib.persistGame({ ...oldSnapshot, status: "已通关" });
  lib = await harness.flush();
  assert.equal(lib.games[0].status, "已通关");
  assert.equal(lib.games[0].playCount, 2);
  assert.equal(lib.games[0].currentSessionId, "new-session");
  assert.equal(lib.games[0].currentSessionStartedAt, "2026-01-02T00:00:00Z");
  assert.equal(lib.games[0].lastPlayedAt, "2026-01-02T00:00:00Z");
});

for (const outcome of ["resolve", "reject"]) {
  test(`旧rescanMetadata${outcome}不能覆盖恢复后的同ID路径/资料或通知`, async () => {
    const pending = deferred();
    let searches = 0;
    const harness = createLibraryHarness([gameFixture()], {
      rescanMetadata: () => pending.promise,
      searchMetadataCandidates: async () => { searches++; return []; }
    });
    const lib = await harness.flush();
    const request = lib.rescanMetadata(lib.games[0]);
    await restoreSameId(harness);
    const savesBefore = harness.savedLibraries.length;
    if (outcome === "resolve") pending.resolve({ title: "过期资料", coverPath: "old-cover.png" });
    else pending.reject(new Error("旧识别请求失败"));
    await request;
    const current = await harness.flush();
    assertRestored(current);
    assert.equal(current.isCandidatePickerOpen, false);
    assert.equal(searches, 0);
    assert.equal(harness.savedLibraries.length, savesBefore);
  });

  test(`旧applyMetadataCandidate${outcome}不能回滚恢复后的同ID或关闭新候选窗口`, async () => {
    const pending = deferred();
    const candidate = { id: "candidate", title: "候选", source: "Bangumi" };
    const harness = createLibraryHarness([gameFixture()], {
      searchMetadataCandidates: async () => [candidate],
      applyMetadataCandidate: () => pending.promise
    });
    let lib = await harness.flush();
    await lib.openMetadataCandidates(lib.games[0]);
    lib = await harness.flush();
    const request = lib.applyMetadataCandidate(candidate);
    lib = await restoreSameId(harness);
    await lib.openMetadataCandidates(lib.games[0], "新查询");
    lib = await harness.flush();
    lib.setNotice("新世代通知");
    await harness.flush();
    const savesBefore = harness.savedLibraries.length;
    if (outcome === "resolve") pending.resolve({ title: "旧候选标题", description: "旧说明" });
    else pending.reject(new Error("旧候选应用失败"));
    await request;
    const current = await harness.flush();
    assertRestored(current);
    assert.equal(current.isCandidatePickerOpen, true);
    assert.equal(current.metadataKeyword, "新查询");
    assert.equal(current.metadataCandidates[0].id, candidate.id);
    assert.equal(harness.savedLibraries.length, savesBefore);
  });

  for (const field of ["coverPath", "backgroundPath"]) {
    test(`旧chooseImage(${field})${outcome}不能复活旧draft或改写恢复后的新编辑`, async () => {
      const pending = deferred();
      const harness = createLibraryHarness([gameFixture()], { pickImage: () => pending.promise });
      let lib = await harness.flush();
      lib.startEdit(lib.games[0]);
      lib = await harness.flush();
      const request = lib.chooseImage(field);
      lib = await restoreSameId(harness);
      assert.equal(lib.draft, null);
      assert.equal(lib.isEditing, false);
      lib.startEdit(lib.games[0]);
      lib = await harness.flush();
      lib.setDraft({ ...lib.draft, description: "新编辑的说明" });
      await harness.flush();
      if (outcome === "resolve") pending.resolve("old-selected-image.png");
      else pending.reject(new Error("旧文件选择器失败"));
      await request;
      const current = await harness.flush();
      assertRestored(current);
      assert.equal(current.isEditing, true);
      assert.equal(current.draft.title, "恢复后的标题");
      assert.equal(current.draft.description, "新编辑的说明");
      assert.equal(current.draft[field], field === "coverPath" ? "restored-cover.png" : "restored-background.png");
    });
  }

  for (const kind of ["metadata", "covers"]) {
    test(`旧${kind}搜索${outcome}及finally不能污染新世代的候选/loading/通知`, async () => {
      const old = deferred();
      const fresh = deferred();
      let calls = 0;
      const apiName = kind === "metadata" ? "searchMetadataCandidates" : "findCoverCandidates";
      const method = kind === "metadata" ? "openMetadataCandidates" : "findCovers";
      const loading = kind === "metadata" ? "isSearchingMetadata" : "isFindingCovers";
      const picker = kind === "metadata" ? "isCandidatePickerOpen" : "isCoverPickerOpen";
      const results = kind === "metadata" ? "metadataCandidates" : "coverCandidates";
      const harness = createLibraryHarness([gameFixture()], { [apiName]: () => ++calls === 1 ? old.promise : fresh.promise });
      let lib = await harness.flush();
      const oldRequest = lib[method](lib.games[0]);
      lib = await harness.flush();
      assert.equal(lib[loading], true);
      lib = await restoreSameId(harness);
      assert.equal(lib[loading], false);
      assert.equal(lib[results].length, 0);
      const freshRequest = lib[method](lib.games[0]);
      lib = await harness.flush();
      lib.setNotice("新世代通知");
      await harness.flush();
      if (outcome === "resolve") old.resolve([{ id: "old", path: "old.png", title: "旧候选" }]);
      else old.reject(new Error("旧搜索失败"));
      await oldRequest;
      lib = await harness.flush();
      assertRestored(lib);
      assert.equal(lib[loading], true, "旧finally不能清除新查询的loading");
      assert.equal(lib[picker], false);
      assert.equal(lib[results].length, 0);
      fresh.resolve([{ id: "fresh", path: "fresh.png", title: "新候选" }]);
      await freshRequest;
      lib = await harness.flush();
      assert.equal(lib[loading], false);
      assert.equal(lib[picker], true);
      assert.equal(lib[results][0].id, "fresh");
    });
  }

  for (const kind of ["game", "reading", "launch", "import", "export"]) {
    test(`旧${kind}操作${outcome}不能修改恢复后的库/会话或通知`, async () => {
      const pending = deferred();
      const apiName = { game: "pickLaunchFile", reading: "pickReadingItems", launch: "launchGame", import: "importLibrary", export: "exportLibrary" }[kind];
      const harness = createLibraryHarness([gameFixture()], { [apiName]: () => pending.promise });
      const lib = await harness.flush();
      const request = kind === "game" ? lib.addGame() : kind === "reading" ? lib.importReadingItems("novel")
        : kind === "launch" ? lib.launch(lib.games[0]) : kind === "import" ? lib.importBackup() : lib.exportBackup();
      await restoreSameId(harness);
      const gameSaves = harness.savedLibraries.length;
      const readingSaves = harness.savedReadingLibraries.length;
      if (outcome === "reject") pending.reject(new Error("旧操作失败"));
      else pending.resolve(kind === "game" ? { title: "旧选择的游戏", executablePath: "D:\\old.exe" }
        : kind === "reading" ? [readingFixture({ id: undefined, title: "旧选择的读物", filePath: "D:\\old.txt" })]
          : kind === "launch" ? { launched: true, sessionId: "old-session", startedAt: "2026-02-02T00:00:00Z" }
            : kind === "import" ? { games: [gameFixture({ title: "旧恢复结果" })], readingItems: [], revision: "old-import-revision" } : "old-backup.json");
      await request;
      const current = await harness.flush();
      assertRestored(current);
      assert.equal(current.readingItems.length, 1);
      assert.equal(current.readingItems[0].title, "恢复后的读物");
      assert.equal(current.readingItems[0].lastReadLocation, "epubcfi(/6/2)");
      assert.equal(harness.savedLibraries.length, gameSaves);
      assert.equal(harness.savedReadingLibraries.length, readingSaves);
    });
  }
}

test("添加游戏后的延迟资料搜索也绑定原世代，恢复后不会重新打开旧游戏候选", async () => {
  let searches = 0;
  const harness = createLibraryHarness([gameFixture()], {
    pickLaunchFile: async () => ({ title: "新添加游戏", executablePath: "D:\\new.exe", installPath: "D:\\", workingDirectory: "D:\\" }),
    searchMetadataCandidates: async () => { searches++; return []; }
  });
  let lib = await harness.flush();
  await lib.addGame();
  lib = await harness.flush();
  assert.equal(lib.games.length, 2);
  await restoreSameId(harness);
  harness.runWindowTimers();
  lib = await harness.flush();
  assertRestored(lib);
  assert.equal(searches, 0);
  assert.equal(lib.isCandidatePickerOpen, false);
});

test("关闭或切换编辑也会失效旧chooseImage，当前选择成功则保留最新draft的其他字段", async () => {
  const old = deferred();
  const fresh = deferred();
  let calls = 0;
  const harness = createLibraryHarness([gameFixture()], { pickImage: () => ++calls === 1 ? old.promise : fresh.promise });
  let lib = await harness.flush();
  lib.startEdit(lib.games[0]);
  lib = await harness.flush();
  const oldRequest = lib.chooseImage("coverPath");
  lib.closeEdit();
  lib.startEdit(lib.games[0]);
  lib = await harness.flush();
  const freshRequest = lib.chooseImage("backgroundPath");
  lib.setDraft({ ...lib.draft, title: "选择期间的新标题" });
  await harness.flush();
  old.resolve("stale.png");
  await oldRequest;
  lib = await harness.flush();
  assert.equal(lib.draft.coverPath, "");
  assert.equal(lib.draft.title, "选择期间的新标题");
  fresh.resolve("fresh.png");
  await freshRequest;
  lib = await harness.flush();
  assert.equal(lib.draft.backgroundPath, "fresh.png");
  assert.equal(lib.draft.title, "选择期间的新标题");
});

for (const kind of ["game", "reading"]) {
  test(`旧${kind}保存延迟拒绝不能覆盖新世代的通知`, async () => {
    const pending = deferred();
    const api = kind === "game" ? "saveLibrary" : "saveReadingLibrary";
    const harness = createLibraryHarness([gameFixture()], {
      loadReadingLibrary: async () => [readingFixture()],
      [api]: () => pending.promise
    });
    let lib = await harness.flush();
    if (kind === "game") lib.persistGame({ ...lib.games[0], title: "触发旧保存" });
    else lib.renameReadingItem("book-1", "触发旧保存");
    await harness.flush();
    await restoreSameId(harness);
    pending.reject(new Error("旧保存版本已过期"));
    lib = await harness.flush();
    assertRestored(lib);
    assert.equal(lib.readingItems[0].title, "恢复后的读物");
  });
}

for (const outcome of ["resolve", "reject"]) {
  test(`迟到的启动loadState${outcome}不能覆盖手动应用的新世代`, async () => {
    const pending = deferred();
    const harness = createLibraryHarness([gameFixture()], { loadLibraryState: () => pending.promise });
    await harness.flush();
    await restoreSameId(harness);
    if (outcome === "resolve") pending.resolve({ games: [gameFixture()], readingItems: [], revision: "old-startup" });
    else pending.reject(new Error("旧启动读取失败"));
    const lib = await harness.flush();
    assertRestored(lib);
  });
}

// A maintenance response may reuse a revision if it made no disk changes. Local
// pending UI work must still be cancelled when applyLibraryState resets state.
test("即便维护返回相同revision，旧异步结果仍会被本地generation失效", async () => {
  const pending = deferred();
  const harness = createLibraryHarness([gameFixture()], { rescanMetadata: () => pending.promise });
  const lib = await harness.flush();
  const request = lib.rescanMetadata(lib.games[0]);
  await restoreSameId(harness, { revision: lib.getLibraryRevision() });
  pending.resolve({ title: "旧请求回写" });
  await request;
  const current = await harness.flush();
  assert.equal(current.games[0].title, "恢复后的标题");
  assert.equal(current.notice, "新世代通知");
  assert.equal(current.getLibraryRevision(), "test-revision");
});
