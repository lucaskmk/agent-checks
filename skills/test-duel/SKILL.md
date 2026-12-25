---
name: test-duel
description: Measures whether tests catch real bugs, and compares two test suites on exactly the same planted bugs, for example the tests an AI wrote against the ones people wrote. Works with any test command. Use when tests are green but nobody trusts them, after an agent writes its own tests, or before deleting or replacing a test suite.
---

# Test duel

Green tests only say that the code agrees with the tests. This plants small bugs in one file (`>=` becomes `>`, `and` becomes `or`, `10` becomes `11`), runs each suite on each bug and counts what was caught.

## 1. Run it

```
node scripts/test-duel.mjs --root <project> --file src/price.js \
  --suite "ai=node --test tests/ai" \
  --suite "team=node --test tests/team" \
  [--max 40] [--check "syntax command"] [--json]
```

- One suite is enough to measure it. Two or more are compared on the same bugs.
- Everything runs in a temporary copy, so the project files are not changed. `node_modules` and `.venv` are the exception: they are linked, not copied, so a tool that writes a cache there, or a suite that runs `npm ci`, writes to the real ones.
- JavaScript and Python files get a syntax check. For other languages pass `--check` with a command that only compiles (`npx tsc --noEmit`, `go build ./...`); without it, bugs that do not compile count as caught and the numbers look better than they are.
- Cost: bugs x suites x time of one run. Point `--suite` at the tests of that file, and start with `--max 20`.

Do not use it with tests that touch a real database, a paid service or shared files: they run dozens of times, with broken code.

It stops with exit code 2, measuring nothing, when the numbers would be false:

- a suite fails on the original code, or on the restored original at the end;
- a suite still passes when the file is replaced by garbage. It is then testing another copy, which happens in workspaces where `node_modules/<package>` points to the source folder, and with `pip install -e`;
- the file is reached through a link.

## 2. Read the result

Start with `missed by all`. Open each line and decide:

- **Real gap:** a user could notice this change. Write one test for it.
- **Equivalent:** no input can show the difference. Explain why in one sentence. If you cannot, it is a gap.
- **Not worth it:** log text, cosmetic limits. Say so.

Then look at what only one suite caught. That is the reason to keep both, or the list of tests to move before deleting one.

## 3. Improve and measure again

Write the test from the expected behaviour, not from the planted bug. It must pass on the original code. Run the same command again and report both numbers.

## Do not oversell the number

- Report the count with the percentage: "caught 12 of 40", not only "30%".
- One file says nothing about the whole project, and one AI model says nothing about AI tests in general.
- 100% is not the goal: equivalent bugs can never be caught.
- For a full campaign use Stryker (JS/TS), mutmut or cosmic-ray (Python), or PIT (Java). This tool is for a quick answer and for comparing suites.
