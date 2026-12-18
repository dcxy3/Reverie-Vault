const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const file = path.resolve(__dirname, "../src/components/virtual-game-layout.ts");
const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;
const compiled = { exports: {} };
vm.runInNewContext(code, { exports: compiled.exports, module: compiled }, { filename: file });
const { gameListGeometry, gameListItemBox, gameListRange, gameListScrollTarget, gameListKeyboardIndex } = compiled.exports;
const shelf = (overrides = {}) => ({
  width: 534, height: 158 * 4 / 3 + 24, left: 0, top: 0,
  paddingLeft: 4, paddingRight: 24, paddingTop: 8, paddingBottom: 16,
  columnGap: 16, rowGap: 16, columnWidths: [158], ...overrides
});
const wall = (overrides = {}) => ({
  width: 1140, height: 720, left: 0, top: 0,
  paddingLeft: 36, paddingRight: 36, paddingTop: 42, paddingBottom: 64,
  columnGap: 26, rowGap: 30, columnWidths: [247.5, 247.5, 247.5, 247.5], ...overrides
});
const plain = value => JSON.parse(JSON.stringify(value));

test("horizontal extent includes every game and retains exact card size/gaps", () => {
  const viewport = shelf();
  const layout = gameListGeometry("shelf", 5000, viewport);
  assert.equal(layout.width, 5000 * 174 - 16);
  assert.equal(layout.height, 158 * 4 / 3);
  assert.deepEqual(plain(gameListItemBox("shelf", 4999, 5000, viewport)), {
    left: 4999 * 174, top: 0, width: 158, height: 158 * 4 / 3
  });
});

test("shelf mounts only the viewport plus overscan for 1k and 5k libraries", () => {
  for (const count of [1000, 5000]) {
    const initial = gameListRange("shelf", count, shelf());
    assert.equal(initial.start, 0);
    assert.ok(initial.end <= 10);
    const width = gameListGeometry("shelf", count, shelf()).width;
    const endViewport = shelf({ left: width + 4 + 24 - 534 });
    const end = gameListRange("shelf", count, endViewport);
    assert.equal(end.end, count);
    assert.ok(end.end - end.start <= 10);
    assert.ok(end.start > count - 15);
  }
});

test("all 5000 horizontal indices are reachable without truncation", () => {
  const count = 5000;
  for (let index = 0; index < count; index++) {
    const viewport = shelf();
    viewport.left = gameListScrollTarget("shelf", index, count, viewport);
    const range = gameListRange("shelf", count, viewport);
    assert.ok(index >= range.start && index < range.end, `Missing shelf index ${index}`);
  }
});

test("collection preserves computed fractional columns, title height and 3D padding", () => {
  const viewport = wall({ columnWidths: [247.5, 247.484375, 247.5, 247.5] });
  const layout = gameListGeometry("collection", 5000, viewport);
  assert.equal(layout.columns, 4);
  assert.equal(layout.cardHeight, 247.5 * 1.5 + 42);
  assert.equal(layout.height, 1250 * (247.5 * 1.5 + 42 + 30) - 30);
  const box = gameListItemBox("collection", 6, 5000, viewport);
  assert.equal(box.left, 247.5 + 247.484375 + 2 * 26);
  assert.equal(box.top, layout.cardHeight + 30);
  assert.equal(box.width, 247.5);
  assert.equal(viewport.paddingTop, 42);
  assert.equal(viewport.paddingBottom, 64);
});

test("collection reaches partial final rows and never mounts the whole library", () => {
  for (const count of [1000, 4999, 5000]) {
    const viewport = wall();
    const initial = gameListRange("collection", count, viewport);
    assert.ok(initial.end <= 80);
    const layout = gameListGeometry("collection", count, viewport);
    viewport.top = layout.height + viewport.paddingTop + viewport.paddingBottom - viewport.height;
    const final = gameListRange("collection", count, viewport);
    assert.equal(final.end, count);
    assert.ok(final.end - final.start <= 80);
    assert.ok(final.start > count - 30);
  }
});

test("responsive collection follows measured tracks rather than a fixed column assumption", () => {
  for (const widths of [[180], [190, 190], [240.25, 240.25, 240.25], Array(7).fill(245)]) {
    const viewport = wall({ width: widths.reduce((a, b) => a + b, 0) + 26 * (widths.length - 1) + 72, columnWidths: widths });
    assert.equal(gameListGeometry("collection", 5000, viewport).columns, widths.length);
    const box = gameListItemBox("collection", widths.length, 5000, viewport);
    assert.equal(box.left, 0);
    assert.equal(box.top, Math.max(...widths) * 1.5 + 42 + 30);
    viewport.top = gameListScrollTarget("collection", 4999, 5000, viewport);
    const range = gameListRange("collection", 5000, viewport);
    assert.ok(range.start <= 4999 && range.end === 5000);
  }
});

test("selection reveals distant shelf items but keeps an already visible item still", () => {
  const viewport = shelf({ left: 1740 });
  assert.equal(gameListScrollTarget("shelf", 10, 5000, viewport), viewport.left);
  assert.equal(gameListScrollTarget("shelf", 0, 5000, viewport), 0);
  const tail = gameListScrollTarget("shelf", 4999, 5000, viewport);
  const range = gameListRange("shelf", 5000, { ...viewport, left: tail });
  assert.equal(range.end, 5000);
});

test("empty and single game collections have no phantom cards or extra rows", () => {
  for (const mode of ["shelf", "collection"]) {
    assert.deepEqual(plain(gameListRange(mode, 0, wall())), { start: 0, end: 0 });
    assert.equal(gameListGeometry(mode, 0, wall()).height, 0);
    assert.deepEqual(plain(gameListRange(mode, 1, wall())), { start: 0, end: 1 });
  }
});

test("Home/End and arrows navigate every virtual game, clamping at endpoints", () => {
  for (const mode of ["shelf", "collection"]) {
    assert.equal(gameListKeyboardIndex("Home", 4999, 5000, 4, mode), 0);
    assert.equal(gameListKeyboardIndex("End", 0, 5000, 4, mode), 4999);
    assert.equal(gameListKeyboardIndex("ArrowLeft", 0, 5000, 4, mode), 0);
    assert.equal(gameListKeyboardIndex("ArrowRight", 4999, 5000, 4, mode), 4999);
    assert.equal(gameListKeyboardIndex("ArrowRight", 42, 5000, 4, mode), 43);
    assert.equal(gameListKeyboardIndex("Tab", 42, 5000, 4, mode), null);
  }
  assert.equal(gameListKeyboardIndex("ArrowDown", 42, 5000, 4, "collection"), 46);
  assert.equal(gameListKeyboardIndex("ArrowUp", 42, 5000, 4, "collection"), 38);
  assert.equal(gameListKeyboardIndex("ArrowDown", 42, 5000, 4, "shelf"), 43);
  assert.equal(gameListKeyboardIndex("End", 0, 0, 4, "shelf"), null);
});
