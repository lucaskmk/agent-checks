import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hasGps, inspect, mask, scanText } from "../skills/before-public/scripts/before-public.mjs";

const script = fileURLToPath(new URL("../skills/before-public/scripts/before-public.mjs", import.meta.url));
// built in pieces so that this file does not trip the checker itself
const ip = ["192", "168", "7", "31"].join(".");
const email = ["maria.souza", "acme-corp.com"].join("@");
const path = ["C:", "Users", "maria", "x"].join("\\");

function gpsPhoto(tag) {
  const tiff = Buffer.alloc(44);
  tiff.write("II*\0", 0, "latin1");
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(tag, 10);
  tiff.writeUInt32LE(26, 18);
  tiff.writeUInt16LE(1, 26);
  tiff.writeUInt16LE(2, 28);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, body.length + 2]);
  return Buffer.concat([head, body, Buffer.from([0xff, 0xda])]);
}

function makeRepo(steps) {
  const folder = mkdtempSync(join(tmpdir(), "public-"));
  const git = (...args) => execFileSync("git", ["-C", folder, "-c", `user.name=T`, "-c", `user.email=${email}`, "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  git("init", "-q");
  steps(folder, git);
  return folder;
}

test("finds what was deleted but is still in the history", async () => {
  const repo = makeRepo((folder, git) => {
    writeFileSync(join(folder, "notes.md"), `server ${ip}\npath ${path}\n`);
    writeFileSync(join(folder, ".env"), "A=1\n");
    writeFileSync(join(folder, "p.jpg"), gpsPhoto(0x8825));
    git("add", ".");
    git("commit", "-qm", "one");
    writeFileSync(join(folder, "notes.md"), `path ${path}\n`);
    git("rm", "-q", "--cached", ".env", "p.jpg");
    git("add", "notes.md");
    git("commit", "-qm", "two");
  });
  try {
    const { findings, license } = await inspect(repo);
    const by = Object.fromEntries(findings.map((finding) => [finding.kind, finding]));
    assert.deepEqual(Object.keys(by).sort(), ["author-email", "home-path", "internal-ip", "photo-location", "risky-file"]);
    assert.equal(by["internal-ip"].onlyInHistory, true);
    assert.equal(by["home-path"].onlyInHistory, false);
    assert.match(by["risky-file"].places[0], /still in the history/);
    assert.equal(license, false);

    const run = spawnSync(process.execPath, [script, repo], { encoding: "utf8" });
    assert.equal(run.status, 1);
    for (const secret of [ip, email, "maria"]) assert.ok(!run.stdout.includes(secret), "values must be masked");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a folder that is not a repository is never reported as clean", () => {
  const folder = mkdtempSync(join(tmpdir(), "public-"));
  try {
    assert.equal(spawnSync(process.execPath, [script, folder]).status, 2);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("placeholders, versions and public addresses are ignored", () => {
  assert.deepEqual(scanText("/home/user/x C:\\Users\\you a@example.com 8.8.8.8 v10.2.3 1.10.0.0.1 git@github.com:a/b"), []);
});

test("a host name is told apart from a property in code", () => {
  const host = ["db1", "prod", "internal"].join(".");
  assert.deepEqual(scanText(`url = https://${host}:5432/x`), [{ kind: "internal-host", value: host }]);
  assert.deepEqual(scanText("a=n.internal.b,this.internal;f(t.internal)&&e.internal"), []);
  assert.deepEqual(scanText("curl http://host.docker.internal:8080"), []);
});

test("a very long line does not freeze the scan", () => {
  const start = Date.now();
  scanText("a1b2".repeat(5000));
  scanText("a.b-".repeat(5000));
  assert.ok(Date.now() - start < 1000);
});

test("gps needs a latitude, and masks hide the middle", () => {
  assert.equal(hasGps(gpsPhoto(0x8825)), true);
  assert.equal(hasGps(gpsPhoto(0x0110)), false);
  assert.equal(hasGps(Buffer.from("not a photo")), false);
  assert.equal(mask("maria"), "ma***a");
});
