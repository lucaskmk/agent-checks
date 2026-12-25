// One test for each defect found in review, so that none of them comes back.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scanText } from "../skills/before-public/scripts/before-public.mjs";
import { parseReport } from "../skills/cite-check/scripts/cite-check.mjs";
import { findLoops, readLog } from "../skills/loop-autopsy/scripts/loop-autopsy.mjs";
import { duel } from "../skills/test-duel/scripts/test-duel.mjs";

const tool = (name, file = `${name}.mjs`) => fileURLToPath(new URL(`../skills/${name}/scripts/${file}`, import.meta.url));
const node = (name, args, options) => spawnSync(process.execPath, [tool(name), ...args], { encoding: "utf8", ...options });
// built in pieces so that this file does not trip the checker itself
const ip = ["192", "168", "7", "31"].join(".");
const email = ["maria.souza", "acme-corp.com"].join("@");

async function inFolder(files, work) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-")));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    return await work(root);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const git = (root, ...args) =>
  execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", ...args], { encoding: "utf8", stdio: "pipe" });
const commit = (root, message = "c") => {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
};
const inRepo = (files, work) => inFolder({ LICENSE: "MIT", ...files }, async (root) => {
  git(root, "init", "-q", "-b", "main");
  return work(root);
});
const scan = (root, ...args) => {
  const run = node("before-public", [root, "--json", ...args]);
  const report = run.status === 2 && !run.stdout ? { findings: [] } : JSON.parse(run.stdout);
  return { ...run, report, kinds: [...new Set(report.findings.map((finding) => finding.kind))].sort() };
};

// ---------- test-duel

test("test-duel never writes through a link into the project", async () => {
  const code = "module.exports = (a, b) => a + b;\n";
  await inFolder({ "node_modules/dep/index.js": code, "t.js": "require('dep')" }, async (root) => {
    await assert.rejects(duel({ root, file: "node_modules/dep/index.js", suites: { a: "node t.js" } }), /link/);
    assert.equal(readFileSync(join(root, "node_modules/dep/index.js"), "utf8"), code);
  });
});

test("test-duel refuses a suite that does not load the file", async () => {
  await inFolder({ "packages/core/index.js": "module.exports = (a, b) => a + b;\n", "t.js": "if (require('core')(1, 2) !== 3) process.exit(1)" }, async (root) => {
    mkdirSync(join(root, "node_modules"));
    symlinkSync(join(root, "packages/core"), join(root, "node_modules/core"), "junction");
    await assert.rejects(duel({ root, file: "packages/core/index.js", suites: { a: "node t.js" } }), /does not use/);
  });
});

test("test-duel links nested node_modules", async () => {
  const files = {
    "pkg/node_modules/dep/index.js": "module.exports = 3;",
    "pkg/sum.js": "module.exports = (a, b) => a + b;\n",
    "pkg/t.js": "if (require('./sum')(1, 2) !== require('dep')) process.exit(1)",
  };
  await inFolder(files, async (root) => {
    const { results } = await duel({ root, file: "pkg/sum.js", suites: { a: "node pkg/t.js" } });
    assert.deepEqual(results.map((result) => result.caught.a), [true]);
    assert.ok(existsSync(join(root, "pkg/node_modules/dep/index.js")));
  });
});

test("test-duel cleans up when it is interrupted", () => inFolder({
  "p/sum.js": "module.exports = (a, b) => a + b;\n",
  "p/slow.js": "setTimeout(() => {}, 20000)",
}, (root) => {
  // the signal is raised from inside, because Windows cannot send one to a single process
  const url = new URL("../skills/test-duel/scripts/test-duel.mjs", import.meta.url).href;
  const temp = join(root, "temp");
  mkdirSync(temp);
  const code = `import { duel } from ${JSON.stringify(url)};
    setTimeout(() => process.emit("SIGINT"), 1500);
    await duel({ root: ".", file: "sum.js", suites: { a: "node slow.js" } });`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: join(root, "p"), encoding: "utf8", env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp } });
  assert.equal(run.status, 130, run.stderr);
  assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("test-duel-")), []);
}));

test("a git.exe planted in the repository is not used", { skip: process.platform !== "win32" && "only Windows looks in the current folder" }, () => inRepo({ "a.txt": "a\n" }, (root) => {
  commit(root);
  copyFileSync(join(process.env.SystemRoot, "System32", "whoami.exe"), join(root, ".git", "git.exe"));
  const cwd = join(root, ".git");
  assert.equal(node("cite-check", ["-", "--root", root, "--ref", "HEAD"], { cwd, input: "`LICENSE` `a` see a.txt:1" }).stdout.includes("1 citations"), true);
  assert.match(node("before-public", [root], { cwd }).stdout, /branches and tags checked: main/);
}));

const python = ["python3", "python"].find((name) => spawnSync(name, ["-c", ""]).status === 0);

test("test-duel measures Python, and checks the syntax first", { skip: !python && "needs Python" }, () => inFolder({
  "calc.py": "def add(a, b):\n    return a + b\n\n\ndef is_free(price):\n    return price == 0\n",
  "t.py": "import sys\nfrom calc import add\nsys.exit(0 if add(1, 2) == 3 else 1)\n",
}, async (root) => {
  const { results, broken, checked } = await duel({ root, file: "calc.py", suites: { a: `${python} t.py` } });
  assert.deepEqual(results.map(({ from, to, caught }) => [from, to, caught.a]), [["+", "-", true], ["==", "!=", false], ["0", "1", false]]);
  assert.deepEqual([broken, checked], [0, true]);
}));

// ---------- before-public

test("before-public does not call an empty history clean", () => inRepo({ "a.txt": ip }, (root) => {
  git(root, "add", "-A");
  assert.equal(scan(root).status, 2);
}));

for (const [name, files, kind] of [
  ["UTF-16 text", { "a.txt": Buffer.from(`\uFEFFserver ${ip}\n`, "utf16le") }, "internal-ip"],
  ["text marked -diff", { ".gitattributes": "*.txt -diff\n", "a.txt": `server ${ip}\n` }, "internal-ip"],
  ["text after a lone carriage return", { "a.txt": `one\rserver ${ip}\n` }, "internal-ip"],
  ["the end of a very long line", { "a.txt": `${"x ".repeat(60000)}${ip}\n` }, "internal-ip"],
  ["a path inside a lock file", { "package-lock.json": '{"x":"file:/home/maria/lib"}\n' }, "home-path"],
]) {
  test(`before-public reads ${name}`, () => inRepo(files, (root) => {
    commit(root);
    const { kinds, status, report } = scan(root);
    assert.deepEqual(kinds, [kind]);
    assert.equal(report.findings[0].onlyInHistory, false);
    assert.equal(status, 1);
  }));
}

test("before-public reads commit messages and tags", () => inRepo({ "a.txt": "a" }, (root) => {
  commit(root, `deploy to ${ip}`);
  git(root, "tag", "-a", "v1", "-m", `ask ${email}`);
  assert.deepEqual(scan(root).kinds, ["email", "internal-ip"]);
}));

test("before-public sees what entered in a merge or in the first commit", () => inRepo({ "a.txt": `${ip}\n` }, (root) => {
  commit(root);
  git(root, "config", "log.showRoot", "false");
  git(root, "checkout", "-qb", "side");
  writeFileSync(join(root, "b.txt"), "b");
  commit(root);
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--no-ff", "--no-commit", "side");
  writeFileSync(join(root, ".env"), "A=1");
  commit(root, "merge");
  git(root, "rm", "-q", ".env");
  git(root, "commit", "-qm", "clean");
  assert.deepEqual(scan(root).kinds, ["internal-ip", "risky-file"]);
}));

test("before-public masks names of files and branches, and lines that look like headers", () => inRepo({
  [`cv ${email}.txt`]: `${ip}\n`,
  [`${email}/.env`]: "A=1\n",
  "list.txt": `++ ${email}\n`,
}, (root) => {
  commit(root);
  git(root, "branch", email);
  for (const args of [[root], [root, "--json"]]) {
    const { stdout } = node("before-public", args);
    for (const secret of [email, "maria", ip]) assert.ok(!stdout.includes(secret), `${args[1] ?? "text"} shows ${secret}`);
  }
  assert.ok(scan(root).kinds.includes("email"));
}));

test("before-public is right about old commits, also from a subfolder", () => inRepo({ "sub/a.txt": `${ip}\n`, ".env": "A=1" }, (root) => {
  commit(root);
  git(root, "config", "grep.lineNumber", "true");
  const { report } = scan(join(root, "sub"));
  const by = Object.fromEntries(report.findings.map((finding) => [finding.kind, finding]));
  assert.equal(by["internal-ip"].onlyInHistory, false);
  assert.doesNotMatch(by["risky-file"].places[0], /deleted/);
  assert.equal(report.license, true);
}));

test("before-public says what it could not read, and does not return 0", () => inRepo({ "photo.heic": "x", "doc.pdf": "x" }, (root) => {
  commit(root);
  const { report, status } = scan(root);
  assert.equal(report.unread.length, 2);
  assert.equal(status, 2);
}));

test("before-public refuses unknown options", () => {
  assert.equal(node("before-public", ["--shwo"]).status, 2);
  assert.equal(node("before-public", [".", "other"]).status, 2);
});

test("before-public patterns: end of sentence, lists and accents", () => {
  const kinds = (text) => scanText(text).map((finding) => finding.value).sort();
  assert.deepEqual(kinds(`The server is ${ip}.`), [ip]);
  assert.deepEqual(kinds("db1.prod.internal, db2.prod.internal"), ["db1.prod.internal", "db2.prod.internal"]);
  assert.deepEqual(kinds("C:\\Users\\Átila\\x /home/érica/x"), ["Átila", "érica"]);
  assert.deepEqual(kinds("https://site.com/home/news"), []);
});

test("a repository cannot run its own commands", () => inRepo({ "a.txt": "a\n" }, (root) => {
  commit(root);
  const mark = join(root, "..", `mark-${process.pid}`).replaceAll("\\", "/");
  writeFileSync(join(root, ".git", "evil.sh"), `#!/bin/sh\ntouch "${mark}"\n`, { mode: 0o755 });
  git(root, "config", "core.fsmonitor", ".git/evil.sh");
  try {
    scan(root);
    node("cite-check", ["-", "--root", root], { input: "a.txt:1 `a`" });
    assert.equal(existsSync(mark), false);
  } finally {
    rmSync(mark, { force: true });
  }
}));

// ---------- cite-check

const cite = (root, input, ...args) => {
  const run = node("cite-check", ["-", "--root", root, "--json", ...args], { input });
  return { status: run.status, results: JSON.parse(run.stdout || "{}").citations?.map((result) => result.status) };
};

test("cite-check never reads outside the root", () => inFolder({ "in/src/a.js": "x", "outside.txt": "`outside-value`" }, (root) => {
  const inside = join(root, "in");
  assert.deepEqual(cite(inside, "`outside-value` in src/../../outside.txt:1").results, ["wrong"]);
  symlinkSync(root, join(inside, "link"), "junction");
  assert.deepEqual(cite(inside, "`outside-value` in link/outside.txt:1").results, ["wrong"]);
}));

test("cite-check returns 0 only when everything is proven", () => inFolder({ "a.js": "login()\n", Dockerfile: "FROM x\n" }, (root) => {
  assert.equal(cite(root, "`login()` at a.js:1").status, 0);
  assert.equal(cite(root, "see a.js:1").status, 2);
  assert.equal(cite(root, "`login()` and `made_up()` at a.js:1").status, 2);
  assert.deepEqual(cite(root, "`made_up` in Dockerfile:99"), { status: 1, results: ["wrong"] });
  assert.equal(cite(root, "`login()` at a.js:1\n```\na.js:77\n```").status, 2);
  assert.deepEqual(cite(root, "```npm test```\n`login()` at a.js:1"), { status: 0, results: ["ok"] });
}));

test("cite-check understands real file names", () => {
  const paths = (text) => parseReport(text).map((citation) => citation.path);
  assert.deepEqual(paths("app/[id]/page.tsx:1 src/+page.svelte:1 (src/ação.js:1) app/(shop)/x.ts:3 [a](b/c.js#L4)"),
    ["app/[id]/page.tsx", "src/+page.svelte", "src/ação.js", "app/(shop)/x.ts", "b/c.js"]);
  assert.deepEqual(paths("`src/my file.js:1` and .gitignore:2"), ["src/my file.js", ".gitignore"]);
  assert.deepEqual(paths("redis.internal:6379 db.example.com:5432"), []);
});

test("cite-check reads a commit from a subfolder", () => inRepo({ "src/a.js": "root", "p/src/a.js": "inner" }, (root) => {
  commit(root);
  assert.deepEqual(cite(join(root, "p"), "`inner` at src/a.js:1", "--ref", "HEAD").results, ["ok"]);
  assert.equal(cite(root, "`root` at src/a.js:1", "--ref", "--output=x").status, 2);
}));

test("cite-check is fast on a very long line", () => {
  const start = Date.now();
  parseReport("a".repeat(100000));
  parseReport("a/".repeat(50000));
  assert.ok(Date.now() - start < 2000);
});

// ---------- loop-autopsy

const row = (value) => JSON.stringify(value);

test("loop-autopsy: every usage error is 2, never 1", () => inFolder({
  "ok.jsonl": row({ kind: "approve", item: "a" }),
  "null.jsonl": "null\n",
  "map.json": '{"event":"e","item":"i","kinds":{"no":"rejected"}}',
}, (root) => {
  const run = (...args) => node("loop-autopsy", args, { cwd: root }).status;
  assert.equal(run("missing.jsonl"), 2);
  assert.equal(run("ok.jsonl", "--map", "missing.json"), 2);
  assert.equal(run("ok.jsonl", "--mni", "2"), 2);
  assert.equal(run("ok.jsonl", "--map", "map.json"), 2);
  assert.equal(run("null.jsonl"), 2);
  assert.equal(run("ok.jsonl"), 0);
}));

test("loop-autopsy: unreadable parts are never 'no loop found'", () => inFolder({
  "cut.jsonl": `${row({ kind: "approve", item: "a" })}\n{"kind": "app\n`,
  "noresult.jsonl": row({ kind: "run", item: "a", text: "x" }),
}, (root) => {
  assert.equal(node("loop-autopsy", ["cut.jsonl"], { cwd: root }).status, 2);
  assert.equal(node("loop-autopsy", ["noresult.jsonl"], { cwd: root }).status, 2);
  const failed = row({ kind: "run", item: "b", ok: "false", text: "same error text" });
  assert.equal(findLoops(readLog([failed, failed, failed].join("\n")).events).length, 1);
}));

test("loop-autopsy is fast with many long failures", () => {
  const text = Array.from({ length: 800 }, (_, index) => `word${String.fromCharCode(97 + (index % 26))}${"x".repeat(index % 31)}`).join(" ");
  const events = Array.from({ length: 600 }, (_, index) => ({ at: index, kind: "run", item: "a", ok: false, text }));
  const start = Date.now();
  assert.equal(findLoops(events)[0].count, 600);
  assert.ok(Date.now() - start < 3000);
});

// ---------- ps51-check

test("ps51-check: locked files, classes and new encodings", { skip: process.platform !== "win32" && "needs Windows PowerShell 5.1" }, () => inFolder({
  "Base.psm1": "class Base { [int]$x }",
  "child.ps1": "using module .\\Base.psm1\nclass Child : Base { [void]Clear() { } [void]Start() { } }",
  "enc.ps1": "'a' | Out-File x.txt -Encoding utf8NoBOM",
}, (root) => {
  const check = (...args) => spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], { encoding: "utf8" });
  const script = tool("ps51-check", "ps51-check.ps1");
  const good = check("-File", script, join(root, "child.ps1"));
  assert.equal(good.status, 0, good.stdout);
  assert.match(check("-File", script, join(root, "enc.ps1")).stdout, /new-parameter.*utf8NoBOM/);
  const file = join(root, "enc.ps1");
  const locked = check("-Command", `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'None'); powershell.exe -NoProfile -ExecutionPolicy Bypass -File '${script}' '${file}'; $code = $LASTEXITCODE; $f.Close(); exit $code`);
  assert.equal(locked.status, 2);
}));
