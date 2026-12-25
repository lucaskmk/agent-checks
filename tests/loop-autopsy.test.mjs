import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { findLoops, readLog } from "../skills/loop-autopsy/scripts/loop-autopsy.mjs";

const lines = (...rows) => rows.map((row) => JSON.stringify(row)).join("\n");
const signals = (source, map) => findLoops(readLog(source, map).events).map((loop) => loop.signal);

const call = (id, name, input, error = false, content = "ok") => [
  { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: error, content }] } },
];

test("rejected three times and never edited", () => {
  const reject = { kind: "reject", item: "api.md", text: "table 2 contradicts the parser" };
  assert.deepEqual(signals(lines(reject, reject, reject)), ["rejected-not-edited"]);
});

test("same complaint survives real edits", () => {
  const reject = (n) => ({ kind: "reject", item: "api.md", text: `row ${n} of table contradicts the parser` });
  const edit = { kind: "edit", item: "api.md" };
  assert.deepEqual(signals(lines(reject(1), edit, reject(2), edit, reject(3))), ["same-complaint"]);
});

test("different complaints are progress, not a loop", () => {
  const edit = { kind: "edit", item: "a" };
  const log = lines({ kind: "reject", item: "a", text: "missing title" }, edit,
    { kind: "reject", item: "a", text: "wrong port number" }, edit,
    { kind: "reject", item: "a", text: "no example given" }, edit, { kind: "approve", item: "a" });
  assert.deepEqual(signals(log), []);
});

test("item approved again and again", () => {
  const approve = { kind: "approve", item: "alu" };
  assert.deepEqual(signals(lines(approve, approve, approve)), ["re-approved"]);
});

test("claude code: the same failing command", () => {
  const fail = (id) => call(id, "Bash", { command: "npm test" }, true, "2 tests failed: login");
  assert.deepEqual(signals(lines(...fail("1"), ...fail("2"), ...fail("3"))), ["same-failure"]);
});

test("claude code: a success in between resets the count", () => {
  const run = (id, error) => call(id, "Bash", { command: "npm test" }, error, "2 tests failed: login");
  assert.deepEqual(signals(lines(...run("1", true), ...run("2", true), ...run("3", false), ...run("4", true))), []);
});

test("claude code: edits that undo each other", () => {
  const edit = (id, from, to) => call(id, "Edit", { file_path: "a.js", old_string: from, new_string: to });
  assert.deepEqual(signals(lines(...edit("1", "x", "y"), ...edit("2", "y", "x"))), []);
  assert.deepEqual(signals(lines(...edit("1", "x", "y"), ...edit("2", "y", "x"), ...edit("3", "x", "y"))), ["undo-redo"]);
});

test("a custom log is read through a map", () => {
  const map = { event: "evt", item: ["block", "file"], text: "why", kinds: { refused: "reject" } };
  const row = { evt: "refused", file: "b", why: "same reason here" };
  assert.deepEqual(signals(lines(row, row, row), map), ["rejected-not-edited"]);
});

test("unknown log gives no events, and broken lines are counted", () => {
  const { events, skipped } = readLog('{"foo":1}\nnot json\n');
  assert.equal(events.length, 0);
  assert.equal(skipped, 1);
});

test("swe-agent: failed edits are counted by step, and a good edit ends the streak", () => {
  const edit = (observation) => ({ action: "edit 1:2\nx\nend_of_edit", observation, state: '{"open_file": "/a.py"}' });
  const bad = edit("Your proposed edit has introduced new syntax error(s).");
  const good = edit("[File: /a.py (3 lines total)]");
  const loops = (...trajectory) => findLoops(readLog(JSON.stringify({ trajectory })).events);
  const [loop, ...others] = loops({ action: "ls", observation: "a.py" }, bad, bad, bad);
  assert.equal(others.length, 0);
  assert.deepEqual([loop.signal, loop.item, loop.at], ["same-failure", "edit /a.py", [2, 3, 4]]);
  assert.deepEqual(loops(bad, bad, good, bad), []);
});

test("positions are line numbers, and empty lines count", () => {
  const reject = JSON.stringify({ kind: "reject", item: "a", text: "same reason here" });
  const [loop] = findLoops(readLog(`\n${reject}\n${reject}\n\n${reject}`).events);
  assert.deepEqual([loop.at, loop.text], [[2, 3, 5], "same reason here"]);
});

test("failures with no text or with other errors are not the same failure", () => {
  const run = (text) => ({ kind: "run", item: "build", ok: false, text });
  assert.deepEqual(signals(lines(run(""), run(""), run(""))), []);
  assert.deepEqual(signals(lines(run("missing comma"), run("unknown type"), run("disk is full"))), []);
  // four of five words in common is exactly the limit
  assert.deepEqual(signals(lines(run("a b c d"), run("a b c d e"), run("a b c d"))), ["same-failure"]);
});

test("only an exact undo counts", () => {
  const edit = (id, from, to) => call(id, "Edit", { file_path: "a.js", old_string: from, new_string: to });
  assert.deepEqual(signals(lines(...edit("1", "x", "y"), ...edit("2", "y", "z"), ...edit("3", "z", "y"), ...edit("4", "y", "w"))), []);
});

test("command line: exit codes, --min, --map and --json", () => {
  const script = fileURLToPath(new URL("../skills/loop-autopsy/scripts/loop-autopsy.mjs", import.meta.url));
  const folder = mkdtempSync(join(tmpdir(), "loop-"));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: folder, encoding: "utf8" });
  try {
    const reject = { kind: "reject", item: "a", text: "same reason here" };
    writeFileSync(join(folder, "two.jsonl"), lines(reject, reject));
    writeFileSync(join(folder, "other.jsonl"), lines({ evt: "no", id: "a" }, { evt: "no", id: "a" }));
    writeFileSync(join(folder, "map.json"), '{"event":"evt","item":"id","kinds":{"no":"reject"}}');
    assert.equal(run("two.jsonl").status, 0);
    assert.equal(run("two.jsonl", "--min", "2").status, 1);
    assert.equal(run("other.jsonl").status, 2);
    assert.equal(run("other.jsonl", "--map", "map.json", "--min", "2").status, 1);
    assert.equal(run("two.jsonl", "--min", "1").status, 2);
    assert.equal(run().status, 2);
    assert.match(run("two.jsonl").stdout, /^two\.jsonl: no loop found \(plain, 2 events read\)/);
    assert.equal(JSON.parse(run("two.jsonl", "--min", "2", "--json").stdout)[0].loops[0].signal, "rejected-not-edited");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
