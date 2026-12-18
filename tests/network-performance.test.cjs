const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
function harness({ server = false } = {}) {
  const events = new Map(); const subscriptions = []; const notifications = [];
  const navigator = { onLine: true };
  const window = {
    addEventListener(type, callback) { if (!events.has(type)) events.set(type, new Set()); events.get(type).add(callback); },
    removeEventListener(type, callback) { events.get(type)?.delete(callback); }
  };
  const React = { useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot) {
    const index = subscriptions.length;
    subscriptions.push(subscribe(() => notifications.push(index)));
    return server ? getServerSnapshot() : getSnapshot();
  } };
  const module = { exports: {} };
  const file = path.resolve(__dirname, "../src/network.tsx");
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  vm.runInNewContext(code, { module, exports: module.exports, require: name => { assert.equal(name, "react"); return React; }, ...(server ? {} : { window, navigator }) }, { filename: file });
  return { api: module.exports, events, subscriptions, notifications, navigator,
    emit(type) { for (const callback of events.get(type) || []) callback(); }
  };
}
test("5000个封面共享一对在线监听器，重复事件不通知，全部卸载释放", () => {
  const h = harness();
  for (let index = 0; index < 5000; index++) assert.equal(h.api.useOnlineStatus(), true);
  assert.equal(h.events.get("online").size, 1); assert.equal(h.events.get("offline").size, 1);
  h.emit("online"); assert.equal(h.notifications.length, 0);
  h.navigator.onLine = false; h.emit("offline"); assert.equal(h.notifications.length, 5000);
  h.emit("offline"); assert.equal(h.notifications.length, 5000);
  for (const unsubscribe of h.subscriptions) unsubscribe();
  assert.equal(h.events.get("online").size, 0); assert.equal(h.events.get("offline").size, 0);
});
test("无订阅期间网络变化后重新挂载能读取当前状态并继续通知", () => {
  const h = harness(); assert.equal(h.api.useOnlineStatus(), true); h.subscriptions[0]();
  h.navigator.onLine = false; assert.equal(h.api.useOnlineStatus(), false);
  h.navigator.onLine = true; h.emit("online"); assert.deepEqual(h.notifications, [1]);
  h.subscriptions[1]();
});
test("SSR无navigator/window时稳定返回在线，不安装浏览器监听", () => {
  const h = harness({ server: true }); assert.equal(h.api.useOnlineStatus(), true); h.subscriptions[0](); assert.equal(h.events.size, 0);
});
