import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { duel, makeMutants } from "../skills/test-duel/scripts/test-duel.mjs";

const SOURCE = `// a > b && 7
export const price = (n) => {
  if (n >= 10) return n * 9;
  return n * 10;
};
`;

async function inProject(work) {
  const root = mkdtempSync(join(tmpdir(), "duel-src-"));
  try {
    writeFileSync(join(root, "price.mjs"), SOURCE);
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "keep.txt"), "still here");
    writeFileSync(join(root, "weak.mjs"), 'import { price } from "./price.mjs";\nif (price(1) === undefined) process.exit(1);\n');
    writeFileSync(join(root, "strong.mjs"), 'import { price } from "./price.mjs";\nif (price(1) !== 10 || price(10) !== 90 || price(9) !== 90 || price(11) !== 99) process.exit(1);\n');
    writeFileSync(join(root, "red.mjs"), "process.exit(1);\n");
    await work(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("bugs are planted in code, never in strings or comments", () => {
  const changes = (source, extension) => makeMutants(source, extension).map(({ from, to }) => `${from}${to}`);
  assert.deepEqual(changes(SOURCE, ".mjs"), [">=>", "1011", "*/", "910", "*/", "1011"]);
  assert.deepEqual(changes('x = "a and 1" # b or 2\ny = p and q\n', ".py"), ["andor"]);
  assert.deepEqual(changes("const f = (a) => a.v2 >> 1.5;", ".js"), []);
});

test("a strong suite beats a weak one, and the project is untouched", async () => {
  await inProject(async (root) => {
    const { results, possible } = await duel({ root, file: "price.mjs", suites: { weak: "node weak.mjs", strong: "node strong.mjs" } });
    assert.equal(possible, 6);
    assert.equal(results.filter((result) => result.caught.weak).length, 0);
    // price(1) and price(10) alone already give a different value for each of the six bugs
    assert.equal(results.filter((result) => result.caught.strong).length, 6);
    assert.equal(readFileSync(join(root, "price.mjs"), "utf8"), SOURCE);
    assert.ok(existsSync(join(root, "node_modules", "keep.txt")));
  });
});

test("a suite that is already red measures nothing", async () => {
  await inProject(async (root) => {
    await assert.rejects(duel({ root, file: "price.mjs", suites: { red: "node red.mjs" } }), /fails on the original/);
    await assert.rejects(duel({ root, file: "../x.mjs", suites: { red: "node red.mjs" } }), /inside --root/);
  });
});
