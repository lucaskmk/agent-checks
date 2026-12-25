#!/usr/bin/env node
// Plants small bugs in one file and counts how many each test suite catches. Works on a temporary copy.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Windows looks for a program in the current folder first, so a repository could bring its own.
// Take the full path from PATH instead.
function findProgram(name) {
  if (process.platform !== "win32") return name;
  const folder = (process.env.PATH ?? "").split(delimiter).find((path) => isAbsolute(path) && existsSync(join(path, `${name}.exe`)));
  return folder ? join(folder, `${name}.exe`) : `${name}-not-found`;
}

const HASH_COMMENTS = new Set([".py", ".rb", ".sh"]);
const LINKED = ["node_modules", ".venv", "venv"];
const SKIPPED = [".git", "__pycache__"];

const SWAPS = [
  [/(?<= )(===|!==|==|!=|<=|>=|<|>)(?= )/g, { "===": "!==", "!==": "===", "==": "!=", "!=": "==", "<=": "<", ">=": ">", "<": "<=", ">": ">=" }],
  [/(?<= )(\+|-|\*|\/)(?= )/g, { "+": "-", "-": "+", "*": "/", "/": "*" }],
  [/(?<= )(&&|\|\|)(?= )/g, { "&&": "||", "||": "&&" }],
  [/\b(and|or)\b/g, { and: "or", or: "and" }, HASH_COMMENTS],
  [/\b(true|false|True|False)\b/g, { true: "false", false: "true", True: "False", False: "True" }],
  [/(?<![\w.])\d+(?![\w.])/g, (number) => String(Number(number) + 1)],
];

// Blanks strings and comments, keeping every position, so that bugs are planted only in code.
// shortcut: a regex literal holding a quote confuses this, use a real parser if that matters for your file
export function codeOnly(source, extension) {
  const hash = HASH_COMMENTS.has(extension);
  const token = hash
    ? /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g
    : /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g;
  return source.replace(token, (text) => text.replace(/[^\n]/g, "\0"));
}

export function makeMutants(source, extension) {
  const code = codeOnly(source, extension);
  const mutants = [];
  for (const [pattern, swap, only] of SWAPS) {
    if (only && !only.has(extension)) continue;
    for (const match of code.matchAll(pattern)) {
      const from = match[0];
      const to = typeof swap === "function" ? swap(from) : swap[from];
      const line = source.slice(0, match.index).split("\n").length;
      const text = source.slice(0, match.index) + to + source.slice(match.index + from.length);
      mutants.push({ line, column: match.index, from, to, text, code: source.split("\n")[line - 1].trim() });
    }
  }
  return mutants.sort((a, b) => a.column - b.column);
}

let running = null;

// a command has children of its own, so stop the whole tree
function stopTree(child) {
  if (process.platform === "win32") spawnSync(findProgram("taskkill"), ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // it has just finished
    }
  }
}

// A string is a command the user wrote and goes through the shell. An array never does.
function run(command, cwd, timeout) {
  return new Promise((done) => {
    const options = { cwd, stdio: "ignore", detached: process.platform !== "win32", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } };
    const child = typeof command === "string" ? spawn(command, { ...options, shell: true }) : spawn(command[0], command.slice(1), options);
    running = child;
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      stopTree(child);
    }, timeout);
    const finish = (code) => {
      clearTimeout(timer);
      running = null;
      done({ passed: code === 0 && !late, late });
    };
    child.on("error", () => finish(1));
    child.on("close", finish);
  });
}

function compileCommand(file) {
  const extension = extname(file);
  if ([".js", ".mjs", ".cjs"].includes(extension)) return [process.execPath, "--check", `./${file}`];
  if (extension !== ".py") return null;
  const python = ["python3", "python"].map(findProgram).find((name) => spawnSync(name, ["-c", ""], { stdio: "ignore" }).status === 0);
  if (!python) throw new Error("no working Python found for the syntax check. Pass one with --check.");
  // ast.parse leaves no .pyc behind, and an old .pyc could hide the next bug
  return [python, "-c", "import ast, sys; ast.parse(open(sys.argv[1], 'rb').read())", file];
}

function isInside(folder, path) {
  const way = relative(folder, path);
  return way !== "" && !way.startsWith("..") && !isAbsolute(way);
}

function pickEvenly(list, max) {
  if (list.length <= max) return list;
  return Array.from({ length: max }, (_, index) => list[Math.floor((index * list.length) / max)]);
}

export async function duel({ root: folder, file, suites, max = 40, check, log = () => {} }) {
  const root = realpathSync(folder);
  const original = resolve(root, file);
  if (!isInside(root, original)) throw new Error("--file must be inside --root");
  const inside = relative(root, original);
  const source = readFileSync(original, "utf8");
  const all = makeMutants(source, extname(inside));
  if (!all.length) throw new Error("no place to plant a bug in this file");
  const compile = check ?? compileCommand(inside);

  const copy = realpathSync(mkdtempSync(join(tmpdir(), "test-duel-")));
  const links = [];
  const cleanUp = () => {
    try {
      // remove the links first, so that deleting the copy can never reach the real folders
      for (const link of links) rmSync(link, { force: true });
      rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.error(`warning: could not delete the temporary copy ${copy} (${error.code})`);
    }
  };
  const interrupted = () => {
    if (running) stopTree(running);
    cleanUp();
    process.exit(130);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.once(signal, interrupted);
  try {
    const filter = (given) => {
      const path = given.replace(/^\\\\\?\\/, ""); // Node 18 on Windows adds this prefix
      if (path === root) return true;
      const name = basename(path);
      if (LINKED.includes(name)) links.push(join(copy, relative(root, path)));
      return !LINKED.includes(name) && !SKIPPED.includes(name);
    };
    // verbatimSymlinks: otherwise a link in the copy would point back to the project
    cpSync(root, copy, { recursive: true, verbatimSymlinks: true, filter });
    for (const link of links) symlinkSync(join(root, relative(copy, link)), link, "junction");
    const target = join(copy, inside);
    if (realpathSync(target) !== target) throw new Error("--file is reached through a link, so a bug planted there would land in the real project");

    if (compile && !(await run(compile, copy, 120_000)).passed) throw new Error("the original does not pass the syntax check");
    const limits = {};
    for (const [name, command] of Object.entries(suites)) {
      const start = Date.now();
      const { passed, late } = await run(command, copy, 600_000);
      if (!passed) throw new Error(`suite "${name}" ${late ? "takes over 10 minutes" : "fails"} on the original code, so nothing can be measured`);
      limits[name] = Math.max(15_000, (Date.now() - start) * 5);
    }

    writeFileSync(target, "((( this is not code\n");
    for (const [name, command] of Object.entries(suites)) {
      if ((await run(command, copy, limits[name])).passed) {
        throw new Error(`suite "${name}" still passes when the file is replaced by garbage, so it does not use the copy of this file`);
      }
    }

    const results = [];
    let broken = 0;
    for (const mutant of pickEvenly(all, max)) {
      writeFileSync(target, mutant.text);
      if (compile && !(await run(compile, copy, 120_000)).passed) {
        broken++;
        continue;
      }
      const caught = {};
      for (const [name, command] of Object.entries(suites)) caught[name] = !(await run(command, copy, limits[name])).passed;
      const { line, from, to, code } = mutant;
      results.push({ line, from, to, code, caught });
      log(`line ${line}: ${from} -> ${to}  ${Object.entries(caught).map(([name, hit]) => `${name}=${hit ? "caught" : "missed"}`).join(" ")}`);
    }

    writeFileSync(target, source);
    for (const [name, command] of Object.entries(suites)) {
      if (!(await run(command, copy, limits[name])).passed) throw new Error(`suite "${name}" fails on the restored original: it is flaky or leaves state behind`);
    }
    return { file: inside, possible: all.length, tried: results.length + broken, broken, checked: Boolean(compile), results };
  } finally {
    for (const signal of signals) process.removeListener(signal, interrupted);
    cleanUp();
  }
}

async function main(args) {
  const options = { root: ".", suites: {}, max: 40 };
  let json = false;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--root") options.root = args.shift();
    else if (arg === "--file") options.file = args.shift();
    else if (arg === "--check") options.check = args.shift();
    else if (arg === "--max") options.max = Number(args.shift());
    else if (arg === "--json") json = true;
    else if (arg === "--suite") {
      const [name, ...command] = args.shift().split("=");
      options.suites[name] = command.join("=");
    } else options.bad = true;
  }
  const names = Object.keys(options.suites);
  if (options.bad || !options.file || !names.length || names.some((name) => !options.suites[name]) || !(options.max >= 1)) {
    console.error('usage: test-duel.mjs --file src/x.js --suite "ai=npm run test:ai" [--suite "ref=npm test"] [--root .] [--max 40] [--check "syntax command"] [--json]');
    return 2;
  }
  let report;
  try {
    report = await duel({ ...options, log: json ? undefined : (line) => console.log(line) });
  } catch (error) {
    console.error(`Not measured: ${error.message}`);
    return 2;
  }
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  const { results } = report;
  const percent = (part) => (results.length ? `${Math.round((100 * part) / results.length)}%` : "-");
  console.log(`\n${report.file}: ${results.length} bugs planted, of ${report.possible} possible${report.broken ? ` (${report.broken} did not compile and were left out)` : ""}`);
  if (!report.checked) console.log("warning: no syntax check for this language, so bugs that do not compile count as caught. Use --check.");
  for (const name of names) {
    const hits = results.filter((result) => result.caught[name]);
    const alone = hits.filter((result) => names.every((other) => other === name || !result.caught[other]));
    console.log(`  ${name}: caught ${hits.length} (${percent(hits.length)})${names.length > 1 ? `, ${alone.length} that no other suite caught` : ""}`);
  }
  const missed = results.filter((result) => !Object.values(result.caught).some(Boolean));
  console.log(`  missed by all: ${missed.length}`);
  for (const { line, from, to, code } of missed) console.log(`    line ${line}: ${from} -> ${to}   ${code.slice(0, 100)}`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
