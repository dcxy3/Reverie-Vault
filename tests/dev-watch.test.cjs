const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
function ignoredPatterns() {
  const file = path.resolve(__dirname, "../vite.config.ts");
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const assignment = source.statements.find(ts.isExportAssignment);
  const config = assignment.expression.arguments[0];
  const property = (node, name) => node.properties.find(item => item.name?.getText(source) === name).initializer;
  return vm.runInNewContext(property(property(property(config, "server"), "watch"), "ignored").getText(source));
}
test("开发监听忽略Windows/Linux原子编辑临时目录及临时文件，最终源码仍可HMR", () => {
  const ignored = value => ignoredPatterns().some(pattern => pattern.test(value));
  for (const value of [
    "D:\\project\\src\\.useLibrary.ts.33220.c6aaec95.tmpdir",
    "D:\\project\\src\\.useLibrary.ts.33220.c6aaec95.tmpdir\\useLibrary.ts.tmp",
    "/project/src/.CinemaLayout.tsx.123.uuid.tmpdir/CinemaLayout.tsx.tmp",
    "/project/src/settings.json.123.tmp"
  ]) assert.equal(ignored(value), true, value);
  for (const value of ["D:\\project\\src\\useLibrary.ts", "/project/src/network.tsx", "/project/src/components/VirtualGameList.tsx", "/project/src/styles.css"]) assert.equal(ignored(value), false, value);
});
