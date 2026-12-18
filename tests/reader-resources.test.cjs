const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { createRequire } = require("node:module");
const { createReaderResourceUrls } = require("../electron/reader-resources.cjs");
const { zip } = require("../scripts/reader-fixtures.cjs");

const fileResource = index => ({ kind: "file", filePath: `C:\\漫画\\第${index}页.png`, mime: "image/png" });

test("签发5000页后首、中、末页和其他读物URL都持续有效", () => {
  const resources = createReaderResourceUrls();
  const novel = { kind: "file", filePath: "C:\\书库\\小说.epub", mime: "application/octet-stream" };
  const novelUrl = resources.issue(novel);
  const urls = Array.from({ length: 5000 }, (_, i) => resources.issue(fileResource(i)));
  assert.equal(new Set(urls).size, 5000);
  for (const index of [0, 1999, 2000, 2500, 4999]) assert.deepEqual(resources.resolve(urls[index]), fileResource(index));
  assert.deepEqual(resources.resolve(novelUrl), novel);
  const repeated = resources.issue(fileResource(0));
  assert.notEqual(repeated, urls[0]);
  assert.deepEqual(resources.resolve(urls[0]), resources.resolve(repeated));
});

test("认证资源URL拒绝篡改、截断、未知来源及重启前的令牌", () => {
  const resources = createReaderResourceUrls();
  const url = resources.issue(fileResource(0));
  const prefix = "reverie-reader://media/v1.";
  const bytes = Buffer.from(url.slice(prefix.length), "base64url");
  bytes[bytes.length - 1] ^= 1;
  for (const invalid of [
    prefix + bytes.toString("base64url"), url.slice(0, -3), prefix + "invalid", prefix + "a".repeat(512 * 1024 + 1),
    url.replace("://media/", "://other/"), url.replace("reverie-reader:", "https:"),
    url + "/extra", url + "?path=C:/Windows", url + "#fragment", "not a url"
  ]) assert.equal(resources.resolve(invalid), null);
  assert.equal(createReaderResourceUrls().resolve(url), null);
  resources.clear();
  assert.equal(resources.resolve(url), null);
  assert.deepEqual(resources.resolve(resources.issue(fileResource(0))), fileResource(0));
});

test("支持压缩包条目和长中文路径，不在URL中暴露明文路径", () => {
  const resources = createReaderResourceUrls();
  const descriptor = { kind: "archive", archivePath: "C:\\漫画\\合集.cbz", entryName: "第一章/01.png", mime: "image/png" };
  const url = resources.issue(descriptor);
  assert.deepEqual(resources.resolve(url), descriptor);
  assert.equal(url.includes("合集"), false);
  const longFile = { kind: "file", filePath: "C:\\" + "书库\\".repeat(7000) + "小说.epub", mime: "application/octet-stream" };
  assert.deepEqual(resources.resolve(resources.issue(longFile)), longFile);
  for (const invalid of [null, {}, { ...fileResource(0), mime: "text/html" }, { ...descriptor, entryName: "" }]) {
    assert.throws(() => resources.issue(invalid), /Invalid reader resource/);
  }
});

function loadIsolatedMain(directory) {
  const handlers = new Map();
  const protocols = new Map();
  const app = new EventEmitter();
  const appPaths = { appData: directory, userData: directory };
  let ready;
  let window;
  Object.assign(app, {
    getPath: name => appPaths[name], setPath: (name, value) => { appPaths[name] = value; },
    getAppPath: () => path.resolve(__dirname, ".."),
    whenReady: () => ({ then: callback => { ready = callback; } }),
    quit() {}
  });
  class BrowserWindow extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); window = this; }
    loadFile() {}
    loadURL() {}
  }
  const electron = {
    app, BrowserWindow, Menu: { setApplicationMenu() {} },
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    protocol: { registerSchemesAsPrivileged() {}, handle: (scheme, callback) => protocols.set(scheme, callback) }
  };
  const mainPath = path.resolve(__dirname, "../electron/main.cjs");
  const localRequire = createRequire(mainPath);
  vm.runInNewContext(fs.readFileSync(mainPath, "utf8"), {
    require: name => name === "electron" ? electron : localRequire(name),
    __dirname: path.dirname(mainPath),
    process: { platform: process.platform, env: { ...process.env, VITE_DEV_SERVER_URL: "", PROXY_PORT: "" } },
    console, Buffer, URL, Response, Request, setTimeout, clearTimeout, setInterval, clearInterval
  }, { filename: mainPath });
  ready();
  return { handlers, app, get window() { return window; }, respond: request => protocols.get("reverie-reader")(request) };
}

test("真实主进程链路：2501页CBZ、旧小说及PDF分段读取互不淘汰", async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reverie-resource-test-"));
  const main = loadIsolatedMain(directory);
  context.after(async () => {
    main.app.emit("before-quit");
    await new Promise(setImmediate);
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("reverie-resource-test-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const archivePath = path.join(directory, "长篇.cbz");
  const entries = Object.fromEntries(Array.from({ length: 2501 }, (_, i) => [`第${String(i).padStart(4, "0")}页.png`, `image-${i}`]));
  fs.writeFileSync(archivePath, zip(entries));
  const pdfPath = path.join(directory, "先打开的漫画.pdf");
  fs.writeFileSync(pdfPath, Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(4096, 7)]));
  const novelPath = path.join(directory, "先打开的小说.fb2");
  fs.writeFileSync(novelPath, "<FictionBook>中文正文</FictionBook>");
  const readManga = item => main.handlers.get("reader:readManga")({}, { kind: "manga", title: "漫画测试", ...item });
  const pdf = await readManga({ filePath: pdfPath });
  const novel = await main.handlers.get("reader:readNovel")({}, { kind: "novel", title: "小说测试", filePath: novelPath });
  const manga = await readManga({ filePath: archivePath });
  const pages = manga.chapters[0].pages;
  assert.equal(pages.length, 2501);
  for (const index of [0, 1250, 2000, 2500]) {
    const response = await main.respond(new Request(pages[index].url));
    assert.equal(response.status, 200, `第${index}页`);
    assert.equal(await response.text(), `image-${index}`);
  }
  const response = await main.respond(new Request(pdf.chapters[0].resourceUrl, { headers: { Range: "bytes=0-1023" } }));
  assert.equal(response.status, 206);
  assert.equal((await response.arrayBuffer()).byteLength, 1024);
  const head = await main.respond(new Request(pdf.chapters[0].resourceUrl, { method: "HEAD" }));
  assert.equal(head.headers.get("content-type"), "application/pdf");
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(await (await main.respond(new Request(novel.resourceUrl))).text(), "<FictionBook>中文正文</FictionBook>");
  assert.equal((await main.respond(new Request("reverie-reader://media/v1.invalid"))).status, 404);
  // Closing the window revokes old capabilities and closes archive handles.
  main.window.emit("closed");
  assert.equal((await main.respond(new Request(pages[0].url))).status, 404);
  const reopened = await readManga({ filePath: archivePath });
  assert.equal(await (await main.respond(new Request(reopened.chapters[0].pages[0].url))).text(), "image-0");
});
