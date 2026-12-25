#!/usr/bin/env node
// Reads an agent log and reports what went round in circles. No dependencies, no network.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const RULES = {
  "re-approved": "Freeze an item once it is approved. Reopen it only with new evidence, and only a fixed number of times.",
  "rejected-not-edited": "A rejection must lead to an edit of the rejected item. If it does not, stop and hand it to a person.",
  "same-complaint": "After the second equal complaint, stop retrying: change the approach or check whether the reviewer is wrong.",
  "same-failure": "The changes in between did not touch the cause. After the second equal failure, stop and read the full error again.",
  "undo-redo": "Two fixes are fighting. Write down both requirements and solve them in one change.",
};

const ERROR_TEXT = /Traceback \(most recent call last\)|introduced new syntax error|command not found|No such file or directory|^\s*\w*(Error|Exception)\b/m;

const asText = (value) => {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((part) => part?.text ?? "").join("\n");
  return value == null ? "" : JSON.stringify(value);
};

// Every reader returns events: { at, kind: edit|approve|reject|run, item, text, ok, before, after }

function readClaudeCode(rows) {
  const calls = new Map();
  const events = [];
  for (const { at, row } of rows) {
    const content = row?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type === "tool_use") calls.set(part.id, { at, name: part.name, input: part.input ?? {} });
      if (part?.type !== "tool_result") continue;
      const call = calls.get(part.tool_use_id);
      if (!call) continue;
      const file = call.input.file_path ?? call.input.notebook_path;
      const isEdit = ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(call.name);
      const text = asText(part.content);
      if (isEdit) events.push({ at: call.at, kind: "run", item: `${call.name} ${file}`, ok: !part.is_error, text });
      if (isEdit && !part.is_error) {
        events.push({ at: call.at, kind: "edit", item: file, before: call.input.old_string, after: call.input.new_string });
      }
      if (!isEdit) {
        const item = call.input.command ?? `${call.name} ${JSON.stringify(call.input)}`;
        events.push({ at: call.at, kind: "run", item, ok: !part.is_error, text });
      }
    }
  }
  return events;
}

function readSweAgent(log) {
  const events = [];
  log.trajectory.forEach((step, index) => {
    const at = index + 1;
    const action = asText(step.action).trim();
    const text = asText(step.observation);
    if (!action) return;
    const ok = !ERROR_TEXT.test(text);
    if (/^edit\s/.test(action)) {
      let file = "";
      try {
        file = JSON.parse(step.state).open_file ?? "";
      } catch {
        // older logs have no state; the edit still counts, without a file name
      }
      events.push({ at, kind: "run", item: `edit ${file}`, ok, text });
      if (ok) events.push({ at, kind: "edit", item: file });
    } else {
      events.push({ at, kind: "run", item: action, ok, text });
    }
  });
  return events;
}

const KINDS = ["edit", "approve", "reject", "run"];
const RESULTS = new Map([[true, true], [false, false], ["true", true], ["false", false]]);

function checkMap(map) {
  if (!map?.event || !map.item || !map.kinds) throw new Error("the map needs event, item and kinds");
  const wrong = Object.values(map.kinds).find((kind) => !KINDS.includes(kind));
  if (wrong !== undefined) throw new Error(`unknown kind "${wrong}" in the map, use ${KINDS.join(", ")}`);
}

function readMapped(rows, map) {
  const first = (row, keys) => [keys].flat().map((key) => row?.[key]).find((value) => value != null);
  let unclear = 0;
  const events = rows.flatMap(({ at, row }) => {
    const kind = Object.hasOwn(map.kinds, row?.[map.event]) ? map.kinds[row[map.event]] : undefined;
    if (!kind) return [];
    const item = first(row, map.item);
    const ok = RESULTS.get(row[map.ok ?? "ok"]);
    if (item == null || (kind === "run" && ok === undefined)) {
      unclear++;
      return [];
    }
    return [{ at, kind, item: String(item), text: asText(first(row, map.text ?? [])), ok }];
  });
  return { events, unclear };
}

const PLAIN_MAP = {
  event: "kind",
  item: "item",
  text: "text",
  kinds: { edit: "edit", approve: "approve", reject: "reject", run: "run" },
};

export function readLog(source, map) {
  if (map) checkMap(map);
  else {
    try {
      const whole = JSON.parse(source);
      if (Array.isArray(whole?.trajectory)) return { format: "swe-agent", events: readSweAgent(whole), skipped: 0 };
    } catch {
      // not one JSON document, so read it line by line
    }
  }
  let skipped = 0;
  const rows = source.split("\n").flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      return [{ at: index + 1, row: JSON.parse(line) }];
    } catch {
      skipped++;
      return [];
    }
  });
  const mapped = (format, chosen) => {
    const { events, unclear } = readMapped(rows, chosen);
    return { format, events, skipped: skipped + unclear };
  };
  if (map) return mapped("mapped", map);
  if (rows.some(({ row }) => Array.isArray(row?.message?.content))) {
    return { format: "claude-code", events: readClaudeCode(rows), skipped };
  }
  return mapped("plain", PLAIN_MAP);
}

const words = (text) => new Set((text ?? "").toLowerCase().replace(/\d+/g, "#").match(/[\p{L}_#]+/gu) ?? []);

function alike(a, b) {
  if (!a.size || !b.size) return false;
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared / (a.size + b.size - shared) >= 0.8;
}

// Puts events with nearly the same text together, and keeps the biggest group seen.
function makeGroups() {
  let groups = [];
  let biggest = [];
  return {
    add(event) {
      const set = words(event.text);
      let group = groups.find((candidate) => alike(candidate.set, set));
      if (!group) groups.push((group = { set, events: [] }));
      group.events.push(event);
      if (group.events.length > biggest.length) biggest = [...group.events];
    },
    restart: () => (groups = []),
    biggest: () => biggest,
  };
}

export function findLoops(events, min = 3) {
  const items = new Map();
  for (const event of events) {
    const key = `${event.kind === "run" ? "run" : "item"}:${event.item}`;
    if (!items.has(key)) items.set(key, []);
    items.get(key).push(event);
  }
  const loops = [];
  const add = (signal, item, list) =>
    loops.push({ signal, item, count: list.length, at: list.map((event) => event.at), text: list.at(-1).text ?? "", rule: RULES[signal] });

  for (const list of items.values()) {
    const { item } = list[0];
    if (list[0].kind === "run") {
      const failures = makeGroups();
      for (const event of list) {
        if (event.ok === false) failures.add(event);
        else failures.restart();
      }
      if (failures.biggest().length >= min) add("same-failure", item, failures.biggest());
      continue;
    }

    const approvals = list.filter((event) => event.kind === "approve");
    if (approvals.length >= min) add("re-approved", item, approvals);

    let streak = [];
    let longest = [];
    for (const event of list) {
      if (event.kind === "edit" || event.kind === "approve") streak = [];
      if (event.kind === "reject") streak = [...streak, event];
      if (streak.length > longest.length) longest = streak;
    }
    if (longest.length >= min) add("rejected-not-edited", item, longest);

    const complaints = makeGroups();
    for (const event of list) if (event.kind === "reject") complaints.add(event);
    if (complaints.biggest().length >= min && longest.length < min) add("same-complaint", item, complaints.biggest());

    const edits = list.filter((event) => event.kind === "edit" && event.before && event.after);
    const undone = edits.filter((event, index) =>
      edits.slice(0, index).some((old) => old.before === event.after && old.after === event.before));
    // one undo is normal work; an undo of the undo is a loop
    if (undone.length >= 2) add("undo-redo", item, undone);
  }
  return loops.sort((a, b) => b.count - a.count);
}

const short = (text, size) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > size ? `${line.slice(0, size)}...` : line;
};

function analyse(args) {
  const files = [];
  let min = 3;
  let map;
  let json = false;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--min") min = Number(args.shift());
    else if (arg === "--map") map = JSON.parse(readFileSync(args.shift(), "utf8"));
    else if (arg === "--json") json = true;
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else files.push(arg);
  }
  if (!files.length || !Number.isInteger(min) || min < 2) {
    console.error("usage: loop-autopsy.mjs <log>... [--map map.json] [--min 3] [--json]");
    return 2;
  }
  const reports = files.map((file) => {
    const { format, events, skipped } = readLog(readFileSync(file, "utf8"), map);
    const loops = findLoops(events, min);
    const verdict = loops.length ? "loop" : events.length && !skipped ? "no loop found" : "inconclusive";
    return { file, format, events: events.length, skipped, verdict, loops };
  });
  if (json) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const report of reports) {
      console.log(`${report.file}: ${report.verdict} (${report.format}, ${report.events} events read)`);
      if (report.skipped) console.log(`  warning: ${report.skipped} lines could not be understood and were skipped`);
      if (!report.events) console.log("  no known event in this log; describe its format with --map");
      for (const loop of report.loops) {
        console.log(`  [${loop.signal}] ${short(loop.item, 100)}: ${loop.count}x at ${loop.at.join(", ")}`);
        if (loop.text) console.log(`    last: ${short(loop.text, 160)}`);
        console.log(`    rule: ${loop.rule}`);
      }
    }
  }
  if (reports.some((report) => report.verdict === "loop")) return 1;
  return reports.some((report) => report.verdict === "inconclusive") ? 2 : 0;
}

function main(args) {
  try {
    return analyse(args);
  } catch (error) {
    console.error(`Not checked: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
