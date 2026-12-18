const test = require("node:test");
const assert = require("node:assert/strict");
const { createLibraryHarness, gameFixture } = require("./use-library-harness.cjs");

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
