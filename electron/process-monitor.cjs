const path = require("node:path");

function buildProcessQuery(root) {
  // Construct the separator in JavaScript: PowerShell single-quoted strings
  // treat backslashes literally, unlike JavaScript string literals.
  const normalized = path.win32.resolve(root);
  const prefix = normalized.endsWith("\\") ? normalized : normalized + "\\";
  const quoted = prefix.replace(/'/g, "''");
  return [
    `$root = '${quoted}'`,
    "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } | Select-Object -ExpandProperty ProcessId"
  ].join("; ");
}

function parseProcessIds(stdout) {
  const pids = String(stdout || "").split(/\r?\n/).map(line => line.trim())
    .filter(line => /^\d+$/.test(line)).map(Number)
    .filter(pid => Number.isSafeInteger(pid) && pid > 0);
  return [...new Set(pids)];
}

module.exports = { buildProcessQuery, parseProcessIds };
