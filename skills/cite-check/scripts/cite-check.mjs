#!/usr/bin/env node
// Checks the file:line citations of a report against the real code. No dependencies, no network.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Windows looks for a program in the current folder first, so a repository could bring its own.
// Take the full path from PATH instead.
function findProgram(name) {
  if (process.platform !== "win32") return name;
  const folder = (process.env.PATH ?? "").split(delimiter).find((path) => isAbsolute(path) && existsSync(join(path, `${name}.exe`)));
  return folder ? join(folder, `${name}.exe`) : `${name}-not-found`;
}
const GIT = findProgram("git");

const EXTENSION = String.raw`\.\p{L}[\p{L}\p{N}_]{0,14}`;
const PLAIN_NAMES = "Dockerfile|Makefile|Rakefile|Gemfile|Procfile|Justfile|LICENSE|README|CODEOWNERS";
const CHARACTER = String.raw`[\p{L}\p{N}_@.+~\-\\/]`;
// [id] and (group)/ are folder names in web frameworks
const PATH = String.raw`(?:[A-Za-z]:[\\/])?(?:${CHARACTER}|\[[^\]\s]{1,60}\]|\([\p{L}\p{N}_-]{1,60}\)(?=[\\/])){0,300}(?:${EXTENSION}|(?:${PLAIN_NAMES}))`;
// inside backticks a path may have spaces, but not at the start: that is a backtick that closes other text
const QUOTED_PATH = String.raw`(?!\s)[^\x60\n:*?"<>|]{1,300}${EXTENSION}`;
const RANGE = String.raw`(?::|#L)(\d+)(?:-L?(\d+))?`;
const RANGE_IN_WORDS = String.raw`,? \(?(?:l\.|lines?|linhas?) ?(\d+)(?:-(\d+))?`;

// path.ext:12, path.ext:12-20, path.ext#L12-L20 and "path.ext, l. 12-20" / "path.ext, line 12"
const CITATION = new RegExp(
  String.raw`\x60(${QUOTED_PATH})\x60?${RANGE}|(?<!${CHARACTER})(${PATH})\x60?(?:${RANGE}|${RANGE_IN_WORDS})`, "gu");
const HOST = /^[^\\/]+\.(?:com|net|org|io|dev|local|internal|lan|localhost)$/;
const NEARBY = 3;

const squeeze = (text) => text.replace(/\s+/g, " ").trim();

function citationsOf(line) {
  const text = line.replace(/https?:\/\/\S+/g, (url) => " ".repeat(url.length));
  return [...text.matchAll(CITATION)].flatMap((match) => {
    const [path, start, end] = match[1] ? match.slice(1, 4) : [match[4], match[5] ?? match[7], match[6] ?? match[8]];
    if (HOST.test(path)) return [];
    return [{ index: match.index, path: path.replaceAll("\\", "/"), start: Number(start), end: Number(end ?? start) }];
  });
}

// Text in backticks or straight double quotes that can be looked up in the code.
function snippetsOf(line) {
  const found = [];
  for (const match of line.matchAll(/`([^`]+)`|"([^"]+)"/g)) {
    const text = squeeze(match[1] ?? match[2]);
    const isPath = citationsOf(text).length || /^[\p{L}\p{N}_@.+~\-\\/[\]() ]+\.[A-Za-z]\w{0,4}$/u.test(text);
    if (text.length >= 4 && !isPath) found.push({ text, at: match.index });
  }
  return found;
}

export function parseReport(report) {
  const citations = [];
  citations.ignored = 0;
  let fence = null;
  report.split(/\r?\n/).forEach((line, index) => {
    const mark = line.match(/^\s*(`{3,}|~{3,})([^`]*)$/);
    if (fence) {
      const closes = mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim();
      if (closes) fence = null;
      else citations.ignored += citationsOf(line).length;
      return;
    }
    if (mark) {
      fence = mark[1];
      return;
    }
    const matches = citationsOf(line);
    if (!matches.length) return;
    const snippets = snippetsOf(line);
    for (const match of matches) {
      // with several citations in one line, each snippet belongs to the closest one
      const distance = (other, snippet) => Math.abs(other.index - snippet.at);
      const own = snippets.filter((snippet) => matches.every((other) => distance(match, snippet) <= distance(other, snippet)));
      const { path, start, end } = match;
      citations.push({ reportLine: index + 1, path, start, end, snippets: own.map((snippet) => snippet.text) });
    }
  });
  return citations;
}

function loader(folder, ref) {
  if (ref?.startsWith("-")) throw new Error("--ref must be a commit, a branch or a tag");
  const root = realpathSync(folder);
  // settings of the repository must not run commands
  const git = (...args) =>
    execFileSync(GIT, ["-C", root, "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", "-c", "protocol.allow=never", ...args], {
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
    });
  const isInside = (path) => {
    const way = relative(root, path);
    return way !== "" && !way.startsWith("..") && !isAbsolute(way);
  };

  let tracked = [];
  try {
    tracked = git(...(ref ? ["ls-tree", "-r", "--name-only", ref] : ["ls-files"])).split("\n");
  } catch {
    // without git the current files can still be read, a commit cannot
    if (ref) throw new Error(`cannot read ${ref} in ${folder}`);
  }
  const cache = new Map();
  const read = (path) => {
    if (!cache.has(path)) {
      const text = ref ? git("cat-file", "blob", `${ref}:./${path}`) : readFileSync(join(root, path), "utf8");
      cache.set(path, text.split(/\r?\n/));
    }
    return cache.get(path);
  };
  const exists = (path) => (ref ? tracked.includes(path) : existsSync(join(root, path)) && statSync(join(root, path)).isFile());
  const isLinkOutside = (path) => !ref && !isInside(realpathSync(join(root, path)));

  return (cited) => {
    const full = resolve(root, cited);
    if (!isInside(full)) return { problem: "outside the folder" };
    const path = relative(root, full).replaceAll("\\", "/");
    const candidates = exists(path) ? [path] : tracked.filter((file) => file.endsWith(`/${path}`) && exists(file));
    if (candidates.length > 1) return { problem: `ambiguous, matches ${candidates.length} files` };
    if (candidates.length === 1) {
      if (isLinkOutside(candidates[0])) return { problem: "a link to outside the folder" };
      return { path: candidates[0], lines: read(candidates[0]) };
    }
    const sameName = tracked.filter((file) => basename(file) === basename(path));
    return { problem: `file not found${sameName.length ? `; same name at ${sameName.slice(0, 3).join(", ")}` : ""}` };
  };
}

export function checkCitation(citation, load) {
  const { start, end, snippets } = citation;
  const { problem, path, lines } = load(citation.path);
  if (problem) return { status: "wrong", detail: problem };
  const total = lines.at(-1) === "" ? lines.length - 1 : lines.length;
  if (start < 1 || end < start || end > total) return { status: "wrong", detail: `the file has ${total} lines` };
  if (!lines.slice(start - 1, end).some((line) => line.trim())) return { status: "wrong", detail: "the cited line is empty" };
  if (!snippets.length) return { status: "unproven", detail: "no quoted text to compare; read it" };

  const near = squeeze(lines.slice(Math.max(0, start - 1 - NEARBY), end + NEARBY).join(" "));
  const all = squeeze(lines.join(" "));
  const missing = snippets.filter((text) => !near.includes(text));
  if (!missing.length) return { status: "ok", detail: path };
  const elsewhere = missing.find((text) => all.includes(text));
  if (elsewhere) {
    const at = lines.findIndex((line) => squeeze(line).includes(elsewhere)) + 1;
    return { status: "moved", detail: `"${elsewhere}" is ${at ? `at line ${at}` : "elsewhere in the file"}` };
  }
  const status = missing.length < snippets.length ? "partial" : "not-found";
  return { status, detail: `not in the file: "${missing.join('", "')}"` };
}

const USAGE = "usage: cite-check.mjs <report.md | -> [--root folder] [--ref commit] [--json]";

function main(args) {
  let root = ".";
  let ref;
  let json = false;
  const files = [];
  while (args.length) {
    const arg = args.shift();
    if (arg === "--root") root = args.shift();
    else if (arg === "--ref") ref = args.shift();
    else if (arg === "--json") json = true;
    else if (arg.startsWith("--")) {
      console.error(USAGE);
      return 2;
    } else files.push(arg);
  }
  if (files.length !== 1) {
    console.error(USAGE);
    return 2;
  }
  let results;
  let ignored;
  try {
    const load = loader(root, ref);
    const citations = parseReport(readFileSync(files[0] === "-" ? 0 : files[0], "utf8"));
    ignored = citations.ignored;
    results = citations.map((citation) => ({ ...citation, ...checkCitation(citation, load) }));
  } catch (error) {
    console.error(`Not checked: ${error.message}`);
    return 2;
  }
  const count = (status) => results.filter((result) => result.status === status).length;
  if (json) {
    console.log(JSON.stringify({ citations: results, ignoredInCodeBlocks: ignored }, null, 2));
  } else {
    for (const { status, reportLine, path, start, end, detail } of results) {
      if (status !== "ok") console.log(`${status.padEnd(9)} report line ${reportLine}: ${path}:${start}${end > start ? `-${end}` : ""}  ${detail}`);
    }
    console.log(`${results.length} citations: ${["ok", "moved", "partial", "unproven", "not-found", "wrong"].map((status) => `${count(status)} ${status}`).join(", ")}`);
    if (ignored) console.log(`NOT CHECKED: ${ignored} citations inside code blocks`);
  }
  if (count("wrong") + count("not-found") + count("moved")) return 1;
  return results.length && count("ok") === results.length && !ignored ? 0 : 2;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
