import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseReport } from "../skills/cite-check/scripts/cite-check.mjs";

const script = fileURLToPath(new URL("../skills/cite-check/scripts/cite-check.mjs", import.meta.url));

function check(report) {
  const root = mkdtempSync(join(tmpdir(), "cite-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "auth.js"), ["function login(user) {", "  return check(user);", "}", "", "", "", "", "", "function logout() {", "  clear();", "}", ""].join("\n"));
    const run = spawnSync(process.execPath, [script, "-", "--root", root, "--json"], { input: report, encoding: "utf8" });
    return { status: run.status, results: JSON.parse(run.stdout).citations.map((result) => result.status), err: run.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("each kind of citation gets its own answer", () => {
  const { results, status } = check([
    "`login` calls `check(user)` in src/auth.js:1-2.",
    "`logout` is at src/auth.js:1.",
    "`resetPassword` is at src/auth.js:2.",
    "See src/auth.js:2.",
    "`login` is at src/auth.js:99.",
    "`login` is at src/session.js:1.",
    "The cited line is blank: src/auth.js:6 `login`.",
    "`login` and `signup` are in src/auth.js:1.",
  ].join("\n"));
  assert.deepEqual(results, ["ok", "moved", "not-found", "unproven", "wrong", "wrong", "wrong", "partial"]);
  assert.equal(status, 1);
});

test("a correct report passes", () => {
  assert.equal(check("`login` is at [auth](src/auth.js#L1-L3).").status, 0);
});

test("a report without citations is not a pass", () => {
  assert.equal(check("All good, trust me.").status, 2);
});

test("citations are read in several styles, but not from urls or code blocks", () => {
  const report = "a.py:3\n`b/c.py`, l. 10-12\nd.ts, line 7\nhttps://x.dev/e.js:80/\n```\nf.js:1\n```\nat 12:30 v1.2:3";
  assert.deepEqual(parseReport(report).map(({ path, start, end }) => [path, start, end]), [["a.py", 3, 3], ["b/c.py", 10, 12], ["d.ts", 7, 7]]);
});

test("in a line with two citations each quote goes to the closest", () => {
  const [first, second] = parseReport("`alpha` at a.js:1, and `beta` at b.js:2");
  assert.deepEqual([first.snippets, second.snippets], [["alpha"], ["beta"]]);
});
