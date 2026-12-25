---
name: cite-check
description: Verifies that every file:line citation in a report, code review, audit or agent answer points to code that exists and says what is claimed. Catches invented files, wrong line numbers and quotes that are not in the code. Use before delivering or trusting any text that cites code locations, especially when it came from a subagent.
---

# Cite check

Agents write `src/auth.js:120` with full confidence even when the line is wrong. This opens every one.

## 1. Write claims so they can be checked

One claim per line, `path:line` or `path:start-end`, with a short exact piece of the code in backticks:

```
- `login` accepts an empty password: `if (!password) return true` at src/auth.js:42
```

If the report uses another style, such as the path in one sentence and the line in another, make a temporary copy in this style. Do not correct any number while copying.

## 2. Run it

```
node scripts/cite-check.mjs <report.md> --root <repo> [--ref <commit>] [--json]
```

Use `-` to read the report from standard input. Use `--ref` when the report is about a commit or branch and not the current files. Node 18 or later, no dependencies, reads only.

Exit code: 0 every citation proven, 1 something wrong, 2 something not proven (no citation found, nothing quoted, a quote only partly found, citations inside code blocks, or bad usage).

## 3. Act on each answer

| Status | Meaning | Do |
|---|---|---|
| `ok` | The quoted text is within 3 lines of the citation | Nothing |
| `moved` | The text is in the file, at another line | Read both places, then correct the number |
| `partial` | Part of the quoted text is not in the file | Read it: a name of your own is fine, invented code is not |
| `not-found` | None of the quoted text is in the file | Treat the claim as false until you find the evidence |
| `wrong` | The file or line does not exist, or the line is empty | Same as above |
| `unproven` | The line exists, but nothing was quoted | Read it and add a quote |

Never fix a citation by only changing the number until it passes. Read the code and check that the claim still holds. If it does not, remove the claim and say so.

## Limits

- `ok` proves the text is there. It does not prove that the conclusion about it is right.
- Citations inside fenced code blocks are not checked, only counted.
- A path with spaces must be inside backticks. Files without an extension are recognised only by common names, such as `Dockerfile` and `Makefile`.
- Links that lead outside the folder are refused.
- A short name that appears many times in a file can match by accident. Quote something longer.
