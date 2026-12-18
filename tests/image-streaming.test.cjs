const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadMainHarness } = require("./main-harness.cjs");
function fixture(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-image-stream-test-"));
  return Promise.resolve().then(() => run(directory)).finally(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("reverie-image-stream-test-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
}
test("8MiB本地图只返回小型认证URL，IPC不读取/编码整张图片，协议按需流式读取", () => fixture(async directory => {
  const image = path.join(directory, "private-original.png");
  const bytes = Buffer.alloc(8 * 1024 * 1024, 17); fs.writeFileSync(image, bytes);
  const h = loadMainHarness(directory);
  const originalRead = fs.readFileSync; const originalAsyncRead = fs.promises.readFile;
  let bodyReads = 0;
  fs.readFileSync = function(file, ...args) { if (file === image) bodyReads++; return originalRead.call(this, file, ...args); };
  fs.promises.readFile = function(file, ...args) { if (file === image) bodyReads++; return originalAsyncRead.call(this, file, ...args); };
  let source;
  try { source = await h.call("image:readDataUrl", image); }
  finally { fs.readFileSync = originalRead; fs.promises.readFile = originalAsyncRead; }
  assert.match(source, /^reverie-reader:\/\/media\//); assert.ok(source.length < 2048);
  assert.equal(source.includes("private-original"), false); assert.equal(bodyReads, 0);
  const serve = h.protocols.get("reverie-reader"); assert.equal(typeof serve, "function");
  const response = await serve(new Request(source));
  assert.equal(response.status, 200); assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("content-length"), String(bytes.length));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const broken = source.slice(0, -2) + (source.endsWith("AA") ? "BB" : "AA");
  assert.equal((await serve(new Request(broken))).status, 404);
  h.app.emit("before-quit");
}));
test("缺失路径和目录返回空，显式重选同一图片获得新URL避免缓存失败", () => fixture(async directory => {
  const h = loadMainHarness(directory);
  assert.equal(await h.call("image:readDataUrl", ""), "");
  assert.equal(await h.call("image:readDataUrl", path.join(directory, "missing.png")), "");
  assert.equal(await h.call("image:readDataUrl", directory), "");
  const image = path.join(directory, "cover.webp"); fs.writeFileSync(image, Buffer.from("same path"));
  const first = await h.call("image:readDataUrl", image); const second = await h.call("image:readDataUrl", image);
  assert.notEqual(first, second); const serve = h.protocols.get("reverie-reader");
  const response = await serve(new Request(second));
  assert.equal(response.headers.get("content-type"), "image/webp"); await response.arrayBuffer();
  await (await serve(new Request(first))).arrayBuffer();
  h.app.emit("before-quit");
}));
