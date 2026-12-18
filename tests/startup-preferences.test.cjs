const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const source = ts.transpileModule(fs.readFileSync(path.resolve(__dirname, "../src/startup-preferences.ts"), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;
function preferences(window) {
  const module = { exports: {} };
  vm.runInNewContext(source, { window, module, exports: module.exports });
  return module.exports;
}

test("开屏默认关闭，只有明确的开启值才启用", () => {
  for (const value of [null, "", "0", "true", "invalid"]) {
    const settings = preferences({ localStorage: { getItem: () => value } });
    assert.equal(settings.readStartupAnimationEnabled(), false);
  }
  assert.equal(preferences({ localStorage: { getItem: () => "1" } }).readStartupAnimationEnabled(), true);
});

test("开启和关闭选择均可持久保存", () => {
  const values = new Map();
  const settings = preferences({ localStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) } });
  settings.saveStartupAnimationEnabled(true);
  assert.equal(values.get(settings.STARTUP_ENABLED_KEY), "1");
  assert.equal(settings.readStartupAnimationEnabled(), true);
  settings.saveStartupAnimationEnabled(false);
  assert.equal(values.get(settings.STARTUP_ENABLED_KEY), "0");
  assert.equal(settings.readStartupAnimationEnabled(), false);
});

test("存储不可用时默认关闭，切换不会抛异常", () => {
  const window = { get localStorage() { throw new Error("storage unavailable"); } };
  const settings = preferences(window);
  assert.equal(settings.readStartupAnimationEnabled(), false);
  assert.doesNotThrow(() => settings.saveStartupAnimationEnabled(true));
  assert.doesNotThrow(() => settings.saveStartupAnimationEnabled(false));
});

test("关闭时不访问播放、动态效果或会话状态", () => {
  const settings = preferences({
    matchMedia() { throw new Error("关闭时不应查询播放条件"); },
    get sessionStorage() { throw new Error("关闭时不应读取会话"); }
  });
  assert.equal(settings.shouldPlayStartupAnimation(false), false);
});

test("开启后尊重减少动态效果和会话内不重复播放", () => {
  for (const [reducedMotion, seen, expected] of [[false, null, true], [false, "1", false], [true, null, false]]) {
    const settings = preferences({ matchMedia: () => ({ matches: reducedMotion }), sessionStorage: { getItem: () => seen } });
    assert.equal(settings.shouldPlayStartupAnimation(true), expected);
  }
});
