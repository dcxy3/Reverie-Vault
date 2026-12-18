const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { buildProcessQuery, parseProcessIds } = require("../electron/process-monitor.cjs");

test("空进程输出不能产生假PID 0", () => {
  for (const output of ["", "\r\n", "   \n\t\n", undefined, null]) assert.deepEqual(parseProcessIds(output), []);
});

test("只接受有效的正整数PID，忽略尾换行、噪声、重复和越界值", () => {
  assert.deepEqual(parseProcessIds("123\r\n456\r\n"), [123, 456]);
  assert.deepEqual(parseProcessIds("0\n-1\n1.5\n1e3\nInfinity\nNaN\n9007199254740992\nwrong\n 123 \n123\n456\n"), [123, 456]);
});

test("Windows目录前缀只有一个末尾分隔符且正确转义单引号", () => {
  assert.equal(buildProcessQuery("C:\\Games\\Demo").split("; ")[0], "$root = 'C:\\Games\\Demo\\'");
  assert.equal(buildProcessQuery("C:\\Games\\Demo\\"), buildProcessQuery("C:\\Games\\Demo"));
  assert.equal(buildProcessQuery("C:\\Games\\O'Brien").split("; ")[0], "$root = 'C:\\Games\\O''Brien\\'");
});

test("实际PowerShell匹配游戏和子目录，不误匹配相邻目录或空进程", { skip: process.platform !== "win32" }, () => {
  const quote = value => "'" + value.replace(/'/g, "''") + "'";
  for (const root of ["C:\\Games\\Demo", "C:\\Games\\Demo\\", "C:\\游戏\\O'Brien", "\\\\server\\share\\游戏"]) {
    const directory = root.replace(/\\$/, "");
    const candidates = [
      [directory + "\\game.exe", 123],
      [directory.toLowerCase() + "\\bin\\child.exe", 456],
      [directory + "2\\other.exe", 789],
      ["", 999]
    ].map(([file, pid]) => `[PSCustomObject]@{ExecutablePath=${quote(file)};ProcessId=${pid}}`).join(",");
    const script = buildProcessQuery(root).replace("Get-CimInstance Win32_Process", `@(${candidates})`);
    const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 10000 });
    assert.deepEqual(parseProcessIds(output), [123, 456], root);
  }
  const noMatch = buildProcessQuery("C:\\Games\\Demo").replace("Get-CimInstance Win32_Process", "@()");
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", noMatch], { encoding: "utf8", windowsHide: true, timeout: 10000 });
  assert.deepEqual(parseProcessIds(output), []);
});
