# agent-checks

[![test](https://github.com/lucaskmk/agent-checks/actions/workflows/test.yml/badge.svg)](https://github.com/lucaskmk/agent-checks/actions/workflows/test.yml)

Five skills for coding agents. Each one comes with a script that checks something the agent would otherwise guess.

| Skill | The question it answers |
|---|---|
| [loop-autopsy](skills/loop-autopsy/SKILL.md) | My agent ran for an hour and finished nothing. Where did it get stuck? |
| [cite-check](skills/cite-check/SKILL.md) | The report says `src/auth.js:120`. Is that really there? |
| [test-duel](skills/test-duel/SKILL.md) | The AI wrote the tests and they are green. Do they catch bugs? |
| [before-public](skills/before-public/SKILL.md) | What will people see in the old commits if I open this repository? |
| [ps51-check](skills/ps51-check/SKILL.md) | It works in PowerShell 7. Will it run on a normal Windows? |

No dependencies and no network calls. The scripts do not change your files. When something could not be checked, they say so and never report it as clean.

## Install

```
npx skills add lucaskmk/agent-checks
```

Or copy a folder from `skills/` to `~/.claude/skills/`. The scripts also work alone, without any agent.

Needs Node 18 or later. `before-public` also needs git, and uses [gitleaks](https://github.com/gitleaks/gitleaks) if it is installed. `ps51-check` needs only Windows.

## What it looks like

**loop-autopsy**, on a public log where the agent repeated a broken edit 17 times in a row:

```
django__django-13158.traj: loop (swe-agent, 89 events read)
  [same-failure] edit /django__django/reproduce.py: 17x at 52, 53, 54, 55, ...
    last: Your proposed edit has introduced new syntax error(s). Please understand the fixes and retry...
    rule: The changes in between did not touch the cause. After the second equal failure, stop and read the full error again.
```

In a sample of 53 public logs from [CodeR](https://github.com/NL2Code/CodeR), it found a loop in 20.

**cite-check**:

```
moved     report line 2: src/auth.js:1  "logout" is at line 9
not-found report line 3: src/auth.js:2  not in the file: "resetPassword"
wrong     report line 5: src/auth.js:99  the file has 11 lines
```

**test-duel**, on an early version of the `loop-autopsy` tests in this repository. All of them were green:

```
loop-autopsy.mjs: 40 bugs planted, of 77 possible
  own: caught 21 (53%)
  missed by all: 19
```

The 19 showed that one log format and the exit codes had no test at all. With five more tests, the same 40 bugs: caught 36 (90%).

**before-public** (values are masked, so the output can go to an agent):

```
risky-file: 1
  .env  environment file, deleted but still in the history
internal-ip: 1
  19***1  notes.md @3f2a91c  (only in old commits)
license: missing, so nobody has permission to use the code
```

**ps51-check**:

```
build.ps1:4 [error] syntax: The token '&&' is not a valid statement separator in this version.
build.ps1:9 [error] new-parameter: ConvertFrom-Json has no -AsHashtable in 5.1.
```

## What it does not do

Each `SKILL.md` ends with its limits. In short: a clean result means that these checks found nothing. It is not a guarantee.

## Tests

```
node --test tests/
```

The PowerShell tests are skipped outside Windows. Every change is tested on Windows, Linux and macOS, with Node 18 and 26.

## License

MIT
