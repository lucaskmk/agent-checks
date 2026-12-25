#!/usr/bin/env node
// Looks for what a git repository would expose if it became public, in every commit and not only in the current files.
// Reads only. No network. Values are masked unless --show is used.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const PATTERNS = [
  ["private-key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g],
  ["home-path", /(?:[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}|(?<![\w.])\/(?:home|Users)\/)([\p{L}\p{N}_.-]+)/gu],
  ["internal-ip", /(?<![\d.])(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})(?!\.?\d)/g],
  ["internal-host", /(?<=^|[\s"'`/@=<(])(?!this\.)[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:internal|intranet|corp|lan|ts\.net)(?=$|[\s"'`/:>]|\.(?:\s|$))/gi],
  // before a comma it could be a property in code, so ask for three parts with real names
  ["internal-host", /(?<=^|[\s"'`/@=<(])(?!this\.)(?:[a-z0-9][a-z0-9-]+\.){2,}(?:internal|intranet|corp|lan|ts\.net)(?=[,;)])/gi],
  // the lookbehind and the limit keep this fast on long lines without spaces
  ["email", /(?<![\w.+-])[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi],
];

const PLACEHOLDER = {
  "home-path": /^(?:user|username|you|yourname|your-?user|name|me|runner|node|app|ubuntu|vscode|public|default|example|alice|bob|john|foo|test)$/i,
  "internal-host": /^(?:(?:host|gateway|kubernetes)\.docker|metadata\.google)\.internal$/i,
  email: /@(?:[\w-]+\.)*(?:example|test|invalid|localhost)(?:\.\w+)?$|@(?:users\.noreply\.github\.com|email\.com|domain\.com)$|^(?:git|user|you|noreply|no-reply)@/i,
};

const RISKY_FILES = [
  [/(^|\/)\.env(\.(?!example$|sample$|template$)[^/]+)?$/i, "environment file"],
  [/\.(pem|key|p12|pfx|jks|keystore|ppk)$/i, "key or certificate"],
  [/(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/, "SSH private key"],
  [/\.(sqlite3?|db|dump|bak)$/i, "database or backup"],
  [/(^|\/)(\.npmrc|\.pypirc|\.netrc|credentials(\.json)?|service-?account[^/]*\.json)$/i, "credentials file"],
  [/(^|\/)(\.claude\/settings\.local\.json|CLAUDE\.local\.md|\.mcp\.json)$/, "personal agent settings"],
  [/(^|\/)\.(bash|zsh|python)_history$/, "command history"],
  [/\.tfstate(\.backup)?$/, "Terraform state"],
];

// full of public e-mails of package authors
const LOCK_FILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|composer\.lock|poetry\.lock|uv\.lock)$/;
const BINARY_FILES = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|zip|gz|tgz|bz2|xz|7z|rar|jar|exe|dll|so|dylib|bin|class|pyc|wasm|woff2?|ttf|otf|eot|ico|gif|bmp|tiff?|jpe?g|png|webp|avif|heic|heif|psd|mp3|wav|ogg|flac|m4a|mp4|mov|avi|mkv|webm|sqlite3?|db|pt|onnx|gguf|safetensors|npy|npz|parquet)$/i;
const JPEG = /\.jpe?g$/i;
// nothing personal is expected inside these
const HARMLESS_BINARY = /\.(woff2?|ttf|otf|eot|ico|gif)$/i;

// Settings of the repository must not run commands, hide commits or change the output that is parsed here.
const GIT_SETTINGS = {
  "core.fsmonitor": "false",
  "core.quotePath": "false",
  "log.showSignature": "false",
  "log.showRoot": "true",
  "grep.lineNumber": "false",
  "grep.column": "false",
  "color.ui": "false",
  "protocol.allow": "never",
  "i18n.logOutputEncoding": "UTF-8",
};
const ENV = {
  ...process.env,
  NoDefaultCurrentDirectoryInExePath: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_CONFIG_COUNT: String(Object.keys(GIT_SETTINGS).length),
};
Object.entries(GIT_SETTINGS).forEach(([key, value], index) => {
  ENV[`GIT_CONFIG_KEY_${index}`] = key;
  ENV[`GIT_CONFIG_VALUE_${index}`] = value;
});

// Windows looks for a program in the current folder first, so a repository could bring its own.
// Take the full path from PATH instead.
function findProgram(name) {
  if (process.platform !== "win32") return name;
  const folder = (process.env.PATH ?? "").split(delimiter).find((path) => isAbsolute(path) && existsSync(join(path, `${name}.exe`)));
  return folder ? join(folder, `${name}.exe`) : `${name}-not-found`;
}
const GIT = findProgram("git");

export function mask(value) {
  if (value.length <= 4) return "*".repeat(value.length);
  const at = value.indexOf("@");
  if (at > 0) return `${value[0]}***@${value[at + 1]}***`;
  return `${value.slice(0, 2)}***${value.slice(-1)}`;
}

export function scanText(text) {
  const found = [];
  for (const [kind, pattern] of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const value = match[1] ?? match[0];
      if (!PLACEHOLDER[kind]?.test(value)) found.push({ kind, value });
    }
  }
  return found;
}

// For names of files and branches, which can hold personal data too.
function maskInside(text) {
  let clean = text.replace(/[\x00-\x1f\x7f]/g, "?");
  for (const { value } of scanText(clean)) clean = clean.replaceAll(value, mask(value));
  return clean;
}

// True when a JPEG carries GPS coordinates in its EXIF block.
export function hasGps(bytes) {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return false;
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] !== 0xda) {
    const size = bytes.readUInt16BE(at + 2);
    const isExif = bytes[at + 1] === 0xe1 && bytes.toString("latin1", at + 4, at + 10) === "Exif\0\0";
    if (isExif) {
      const tiff = bytes.subarray(at + 10, at + 2 + size);
      if (tiff.length < 8) return false;
      const little = tiff.toString("latin1", 0, 2) === "II";
      const u16 = (offset) => (little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
      const u32 = (offset) => (little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));
      const entries = (offset) => {
        if (offset + 2 > tiff.length) return [];
        const count = Math.min(u16(offset), Math.floor((tiff.length - offset - 2) / 12));
        return Array.from({ length: count }, (_, index) => offset + 2 + index * 12);
      };
      const gps = entries(u32(4)).find((entry) => u16(entry) === 0x8825);
      // tag 2 is the latitude; a GPS block without it says nothing about the place
      return gps !== undefined && entries(u32(gps + 8)).some((entry) => u16(entry) === 2);
    }
    at += 2 + size;
  }
  return false;
}

const git = (repo, ...args) =>
  execFileSync(GIT, ["-C", repo, ...args], { env: ENV, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const gitLines = (repo, ...args) => git(repo, ...args).toString("utf8").split("\n").filter(Boolean);
const gitNames = (repo, ...args) => git(repo, ...args).toString("utf8").split(/[\0\n]/).filter(Boolean);

// Reads many objects with one git process.
async function* readBlobs(repo, ids) {
  const child = spawn(GIT, ["-C", repo, "cat-file", "--batch"], { env: ENV, stdio: ["pipe", "pipe", "ignore"] });
  const chunks = child.stdout[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  const need = async (ready) => {
    while (!ready()) {
      const { value, done } = await chunks.next();
      if (done) throw new Error("git cat-file stopped early, so the photos were not checked");
      buffer = Buffer.concat([buffer, value]);
    }
  };
  for (const id of ids) {
    child.stdin.write(`${id}\n`);
    await need(() => buffer.includes(10));
    const end = buffer.indexOf(10);
    const size = Number(buffer.toString("latin1", 0, end).split(" ")[2]);
    await need(() => buffer.length >= end + size + 2);
    yield buffer.subarray(end + 1, end + 1 + size);
    buffer = buffer.subarray(end + size + 2);
  }
  child.stdin.end();
}

// Splits only at \n. Very long lines come in pieces that overlap, so that no value is cut in half.
async function* readPieces(stream) {
  const LIMIT = 1 << 16;
  const OVERLAP = 512;
  let rest = Buffer.alloc(0);
  let first = true;
  for await (const chunk of stream) {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    for (;;) {
      const end = rest.indexOf(10);
      if (end >= 0 && end <= LIMIT) {
        yield { first, text: rest.toString("utf8", 0, end) };
        rest = rest.subarray(end + 1);
        first = true;
      } else if (rest.length > LIMIT) {
        yield { first, text: rest.toString("utf8", 0, LIMIT) };
        rest = rest.subarray(LIMIT - OVERLAP);
        first = false;
      } else break;
    }
  }
  if (rest.length) yield { first, text: rest.toString("utf8") };
}

async function scanHistory(repo, report, unread) {
  const child = spawn(GIT, ["-C", repo, "log", "--all", "-p", "--text", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv",
    "--diff-merges=first-parent", "--src-prefix=a/", "--dst-prefix=b/", "--format=commit %h"], { env: ENV, stdio: ["ignore", "pipe", "ignore"] });
  const finished = new Promise((resolve) => child.on("close", resolve));
  let commit = "";
  let file = "";
  let inHeader = true;
  let added = false;
  for await (const { first, text } of readPieces(child.stdout)) {
    if (first) {
      added = false;
      if (text.startsWith("commit ")) commit = text.slice(7);
      else if (text.startsWith("diff --git ")) inHeader = true;
      else if (text.startsWith("@@")) inHeader = false;
      else if (inHeader && text.startsWith("+++ ")) file = text.slice(4).replace(/^"?b\//, "").replace(/["\t]$/, "");
      else added = !inHeader && text.startsWith("+");
    }
    if (!added || BINARY_FILES.test(file) || unread.has(file)) continue;
    const isWide = text.includes("\0");
    const line = (first ? text.slice(1) : text).replaceAll("\0", "").replace(/^\uFFFD\uFFFD/, "");
    if (/^version https:\/\/git-lfs\.github\.com\/spec/.test(line)) unread.set(file, "in Git LFS");
    const strange = line.match(/[\x01-\x08\x0e-\x1f\uFFFD]/g)?.length ?? 0;
    if (strange > 8 && strange > line.length / 10) {
      unread.set(file, "binary file");
      continue;
    }
    for (const { kind, value } of scanText(line.replace(/\r$/, ""))) {
      if (kind !== "email" || !LOCK_FILES.test(file)) report(kind, value, file, commit, isWide);
    }
  }
  if ((await finished) !== 0) throw new Error("git log failed, so the history was not checked");
}

function scanMessages(repo, report) {
  for (const entry of git(repo, "log", "--all", "--format=%h%x00%B%x00%x00").toString("utf8").split("\0\0")) {
    const [commit, message = ""] = entry.trimStart().split("\0");
    for (const { kind, value } of scanText(message)) report(kind, value, "(commit message)", commit, true);
  }
  for (const entry of git(repo, "for-each-ref", "refs/tags", "--format=%(refname:short)%00%(taggeremail)%00%(contents)%00%00").toString("utf8").split("\0\0")) {
    for (const { kind, value } of scanText(entry.replaceAll("\0", " "))) report(kind, value, "(tag)", "", true);
  }
}

function runGitleaks(repo, report) {
  const run = spawnSync(findProgram("gitleaks"), ["git", repo, "--log-opts=--all --diff-merges=first-parent", "--redact", "--no-banner", "--exit-code", "0", "--report-format", "json", "--report-path", "-"],
    { env: ENV, encoding: "utf8", maxBuffer: 1 << 28 });
  if (run.error || run.status !== 0) return false;
  for (const leak of JSON.parse(run.stdout || "[]") ?? []) {
    const place = `${leak.File}:${leak.StartLine}`;
    report("secret", leak.RuleID, place, leak.Commit.slice(0, 7), true, `${leak.RuleID} ${place}`);
  }
  return true;
}

export async function inspect(folder) {
  const repo = git(folder, "rev-parse", "--show-toplevel").toString("utf8").trim();
  if (!gitLines(repo, "rev-list", "--all", "--max-count=1").length) {
    throw new Error("there are no commits yet. Commit first, without pushing, and run again.");
  }
  if (git(repo, "rev-parse", "--is-shallow-repository").toString().trim() === "true") {
    throw new Error("shallow clone: the old history is not here. Run git fetch --unshallow first.");
  }
  const found = new Map();
  const unread = new Map();
  // unsure: git grep cannot tell whether the value is still in the current files
  const report = (kind, value, place, commit, unsure = false, id = value) => {
    const key = `${kind}\0${id}`;
    if (!found.has(key)) found.set(key, { kind, value, places: new Set(), commit, unsure: false });
    const finding = found.get(key);
    finding.places.add(place);
    finding.commit = commit;
    finding.unsure ||= unsure;
  };

  for (const person of new Set(gitLines(repo, "log", "--all", "--format=%ae%n%ce%n%(trailers:key=Co-authored-by,valueonly)"))) {
    const email = person.match(/[^\s<>]+@[^\s<>]+/)?.[0];
    if (email && !PLACEHOLDER.email.test(email)) report("author-email", email.toLowerCase(), "(commit data)", "");
  }
  scanMessages(repo, report);

  const tracked = new Set(gitNames(repo, "ls-files", "-z"));
  const everything = new Set([...tracked,
    ...gitNames(repo, "log", "--all", "-z", "--name-only", "--diff-filter=AR", "--diff-merges=first-parent", "--format=")]);
  for (const file of everything) {
    const rule = RISKY_FILES.find(([pattern]) => pattern.test(file));
    if (rule) report("risky-file", file, tracked.has(file) ? rule[1] : `${rule[1]}, deleted but still in the history`, "");
    if (BINARY_FILES.test(file) && !JPEG.test(file) && !HARMLESS_BINARY.test(file)) unread.set(file, "binary file");
  }
  for (const line of gitLines(repo, "ls-files", "-s")) {
    if (line.startsWith("160000 ")) unread.set(line.split("\t")[1], "submodule");
  }
  const pending = gitNames(repo, "status", "--porcelain", "-z").length;
  if (pending) unread.set(`${pending} changed or new files`, "not committed");

  const photos = gitLines(repo, "rev-list", "--objects", "--all").filter((line) => JPEG.test(line));
  let photo = 0;
  for await (const bytes of readBlobs(repo, photos.map((line) => line.split(" ")[0]))) {
    const name = photos[photo++].replace(/^\S+ /, "");
    if (hasGps(bytes)) report("photo-location", name, "GPS position inside the photo", "");
    else if (bytes.length < 2 || bytes.readUInt16BE(0) !== 0xffd8) unread.set(name, "not a real JPEG, or in Git LFS");
  }

  await scanHistory(repo, report, unread);
  const gitleaks = runGitleaks(repo, report);
  for (const file of [".gitleaks.toml", ".gitleaksignore"]) {
    if (tracked.has(file)) unread.set(file, "can hide secrets from gitleaks, read it");
  }

  const isPattern = (finding) => PATTERNS.some(([name]) => name === finding.kind);
  const values = [...found.values()].filter(isPattern).map((finding) => finding.value);
  const current = values.length
    ? spawnSync(GIT, ["-C", repo, "grep", "-ahioF", "--no-color", "-f", "-"], { env: ENV, input: values.join("\n"), encoding: "utf8", maxBuffer: 1 << 28 })
    : { status: 0, stdout: "" };
  if (current.error || current.status > 1) throw new Error("git grep failed, so the current files were not checked");
  const inFiles = new Set(current.stdout.toLowerCase().split(/\r?\n/));
  return {
    findings: [...found.values()].map(({ kind, value, places, commit, unsure }) => ({
      kind,
      value,
      places: [...places],
      commit,
      onlyInHistory: isPattern({ kind }) && !unsure && !inFiles.has(value.toLowerCase()),
    })),
    unread: [...unread].map(([file, reason]) => ({ file, reason })),
    gitleaks,
    license: [...tracked].some((file) => /^(licen[cs]e|copying)(\.\w+)?$/i.test(file)),
    branches: gitLines(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/tags"),
  };
}

const WHOLE_VALUE_IS_PERSONAL = new Set(["author-email", ...PATTERNS.map(([kind]) => kind)]);
const SEVERE = ["secret", "private-key", "risky-file", "photo-location"];

function hidePersonalData(result) {
  return {
    ...result,
    findings: result.findings.map((finding) => ({
      ...finding,
      value: WHOLE_VALUE_IS_PERSONAL.has(finding.kind) ? mask(finding.value) : maskInside(finding.value),
      places: finding.places.map(maskInside),
    })),
    unread: result.unread.map(({ file, reason }) => ({ file: maskInside(file), reason })),
    branches: result.branches.map(maskInside),
  };
}

function print({ findings, unread, license, gitleaks, branches }) {
  const kinds = [...new Set(findings.map((finding) => finding.kind))].sort((a, b) => SEVERE.includes(b) - SEVERE.includes(a));
  for (const kind of kinds) {
    const group = findings.filter((finding) => finding.kind === kind);
    console.log(`\n${kind}: ${group.length}`);
    for (const { value, places, commit, onlyInHistory } of group.slice(0, 15)) {
      const more = places.length > 2 ? ` and ${places.length - 2} more` : "";
      console.log(`  ${value}  ${places.slice(0, 2).join(", ")}${more}${commit ? ` @${commit}` : ""}${onlyInHistory ? "  (only in old commits)" : ""}`);
    }
    if (group.length > 15) console.log(`  ... ${group.length - 15} more, use --json`);
  }
  if (unread.length) console.log(`\nNOT CHECKED: ${unread.length}`);
  for (const reason of new Set(unread.map((item) => item.reason))) {
    const files = unread.filter((item) => item.reason === reason).map((item) => item.file);
    console.log(`  ${reason}: ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}`);
  }
  console.log(`\nlicense: ${license ? "found" : "missing, so nobody has permission to use the code"}`);
  console.log(`gitleaks: ${gitleaks ? "ran" : "NOT RUN (missing or failed), so tokens and passwords were not checked"}`);
  console.log(`local branches and tags checked: ${branches.join(", ")}`);
}

async function main(args) {
  const options = args.filter((arg) => arg.startsWith("--"));
  const folders = args.filter((arg) => !arg.startsWith("--"));
  if (folders.length > 1 || options.some((option) => !["--show", "--json"].includes(option))) {
    console.error("usage: before-public.mjs [repo] [--json] [--show]");
    return 2;
  }
  const show = options.includes("--show");
  let result;
  try {
    result = await inspect(folders[0] ?? ".");
  } catch (error) {
    const message = error.stderr?.toString().trim() || error.message;
    console.error(`Not checked: ${show ? message : maskInside(message)}`);
    return 2;
  }
  const output = show ? result : hidePersonalData(result);
  if (options.includes("--json")) console.log(JSON.stringify(output, null, 2));
  else print(output);
  if (result.findings.length || !result.license) return 1;
  return result.gitleaks && !result.unread.length ? 0 : 2;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
