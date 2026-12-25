import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../skills/ps51-check/scripts/ps51-check.ps1", import.meta.url));
const skip = process.platform !== "win32" && "needs Windows PowerShell 5.1";
const BOM = "\uFEFF";

function check(files) {
  const folder = mkdtempSync(join(tmpdir(), "ps51-"));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
    const run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, folder, "-Json"], { encoding: "utf8" });
    const rules = {};
    for (const finding of JSON.parse(run.stdout || "[]")) (rules[finding.file.split("\\").pop()] ??= []).push(finding.rule);
    return { rules, status: run.status };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("every trap is found and good code stays quiet", { skip }, () => {
  const { rules, status } = check({
    "and.ps1": "npm test && npm run build",
    "ternary.ps1": "$a = $true ? 1 : 2",
    "accent.ps1": "Write-Output 'Olá'",
    "accent-bom.ps1": `${BOM}Write-Output 'Olá'`,
    "hashtable.ps1": "$x = '{}' | ConvertFrom-Json -AsHashtable",
    "parallel.ps1": "1..3 | ForEach-Object -Parallel { $_ }",
    "platform.ps1": "if ($IsWindows) { 'yes' }",
    "json.ps1": "Test-Json '{}'",
    "alias.ps1": "function sc($x) { $x }",
    "ansi.ps1": "Set-Content out.txt 'a'",
    "arrow.ps1": "git log > log.txt",
    "native.ps1": "git fetch 2>&1",
    "good.ps1": [
      "param([string]$Name)",
      "$ErrorActionPreference = 'Stop'",
      "git fetch 2>$null",
      "if ($LASTEXITCODE -ne 0) { throw 'fetch failed' }",
      "Get-Content a.txt -Raw -Encoding UTF8 | Set-Content b.txt -Encoding UTF8 -NoNewline",
      "Get-ChildItem -Recurse -File -EA SilentlyContinue | Where-Object Length -gt 5 | Select-Object -First 3",
      "$options = @{ Path = 'c.txt'; Encoding = 'UTF8' }",
      "'x' | Set-Content @options",
      "Get-Thing 2>&1",
    ].join("\n"),
  });
  assert.deepEqual(rules, {
    "accent.ps1": ["no-bom"],
    "alias.ps1": ["alias-wins"],
    "and.ps1": ["syntax"],
    "ansi.ps1": ["ansi-output"],
    "arrow.ps1": ["redirect-utf16"],
    "hashtable.ps1": ["new-parameter"],
    "json.ps1": ["new-command"],
    "native.ps1": ["native-stderr"],
    "parallel.ps1": ["new-parameter"],
    "platform.ps1": ["new-variable"],
    "ternary.ps1": rules["ternary.ps1"],
  });
  assert.ok(rules["ternary.ps1"].every((rule) => rule === "syntax"));
  assert.equal(status, 1);
});

test("warnings alone do not fail, and an empty folder does", { skip }, () => {
  assert.equal(check({ "a.ps1": "Set-Content out.txt 'a'" }).status, 0);
  assert.equal(check({ "a.txt": "nothing" }).status, 2);
});

test("the ? and % shorthands are understood", { skip }, () => {
  const { rules } = check({ "a.ps1": "Get-Process | ? Name -match 'a' | % { $_.Id }\n1 | % -Parallel { 1 }" });
  assert.deepEqual(rules, { "a.ps1": ["new-parameter"] });
});
