---
name: loop-autopsy
description: Finds out why an AI agent run went round in circles. Reads the log after the fact and points to the item that was approved again and again, rejected but never edited, failed the same way many times, or edited back and forth. Use when an agent run burned money or time without finishing, when a generate-review-fix loop does not converge, or when someone asks "why did the agent get stuck?".
---

# Loop autopsy

The script counts; you explain. Do not guess a loop from reading a long log by eye.

## 1. Run it

```
node scripts/loop-autopsy.mjs <log> [more logs] [--min 3] [--json]
```

Node 18 or later, no dependencies, nothing leaves the computer. Formats it knows:

- Claude Code session files (`.jsonl`)
- SWE-agent trajectories (`.traj`)
- Plain JSONL: `{"kind": "edit|approve|reject|run", "item": "...", "text": "...", "ok": true}`

For any other JSONL log, look at a few lines, write a map and pass it with `--map map.json`:

```json
{
  "event": "event_name",
  "item": ["block", "file"],
  "text": "reason",
  "ok": "passed",
  "kinds": { "spec_approved": "approve", "spec_refused": "reject", "spec_changed": "edit" }
}
```

`event`, `item`, `text` and `ok` are field names in the log. `kinds` translates the log's event names. A `run` event needs `ok` as true or false.

Exit code: 0 no loop found, 1 loop found, 2 inconclusive or wrong usage. A log with lines that could not be read is never "no loop found". One bad line at the end is normal in a run that is still going or was killed.

## 2. Read the result

| Signal | What happened |
|---|---|
| `re-approved` | An item already approved was reopened and approved again |
| `rejected-not-edited` | Rejected several times in a row, and nobody edited it |
| `same-complaint` | Edited after each rejection, and the same complaint came back |
| `same-failure` | The same command failed with nearly the same output, with no success in between |
| `undo-redo` | Edits keep reverting each other |

The numbers after `at` are line numbers (step numbers for `.traj`). Open the first, one in the middle and the last before saying anything.

## 3. Report

For each loop write three separate things:

1. **Seen:** what the log shows, with the line numbers.
2. **Cause:** only if a line of the log or of the agent's code shows it. Otherwise write "cause not proven" and what would prove it.
3. **Stop rule:** one rule that would have cut this loop, and where to put it. The script suggests one; adapt it to the code.

Before proposing a retry limit, check who decides what gets retried. A common cause is code that guesses the guilty item from the reviewer's free text and sends the fix to the wrong place. A limit hides that; an explicit verdict (`approve`, `revise this`, `revise <item>`) fixes it.

## Limits

- "No loop found" means these five signals did not fire. It does not mean the run was efficient.
- An item approved many times can be legitimate if the requirements changed in between. Check.
- In `.traj` files failures are recognised by common error text, so some can be missed.
- Logs may hold private code, paths and keys. Do not paste them anywhere; quote only the lines needed.
