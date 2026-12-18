const test = require("node:test");
const assert = require("node:assert/strict");
const { createLibraryHarness, gameFixture } = require("./use-library-harness.cjs");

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
