---
name: ps51-check
description: Checks PowerShell scripts for what breaks in Windows PowerShell 5.1, the version that ships with Windows. Finds PowerShell 7 syntax and parameters, accents corrupted by a missing BOM, UTF-16 and ANSI output, functions hidden by built-in aliases and stderr that kills the script. Use after writing or editing any .ps1 or .psm1 that must run on a stock Windows, or when a script works in pwsh but fails in powershell.exe.
---

# PowerShell 5.1 check

`powershell.exe` on Windows is still 5.1. Code written from PowerShell 7 habits often fails there, and some of it fails silently.

## Run it

On Windows, with 5.1 itself, because the script uses the real 5.1 parser and cmdlets as the reference:

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/ps51-check.ps1 <file or folder>... [-Json]
```

It only reads the files. Exit code: 0 no errors (there may be warnings), 1 errors, 2 not checked: a file that cannot be read, nothing found to check, or wrong version.

## What it finds and how to fix it

| Rule | Problem | Fix |
|---|---|---|
| `syntax` | `&&`, `\|\|`, `? :`, `??`, `?.` do not parse | `if ($LASTEXITCODE -eq 0) { }`, `if`/`else` |
| `no-bom` | Accents, dashes or emoji in UTF-8 without BOM turn into garbage | Save with BOM, or keep the file ASCII and build the character with `[char]0xE1` |
| `new-parameter` | The parameter or encoding does not exist in 5.1 (`-AsHashtable`, `-Parallel`, `-Encoding utf8NoBOM`) | Convert or loop by hand |
| `new-command` | The command does not exist in 5.1 (`Test-Json`) | `try { ConvertFrom-Json } catch { }` and similar |
| `new-variable` | `$IsWindows` and others are empty, so the `if` is silently false | Test `$env:OS -eq 'Windows_NT'` |
| `alias-wins` | A function named like a built-in alias (`sc`, `rm`, `curl`) never runs | Rename to Verb-Noun |
| `redirect-utf16` | `>` and `Out-File` write UTF-16 | `Out-File -Encoding`, or `[IO.File]::WriteAllText($path, $text)` for UTF-8 without BOM |
| `ansi-output` | `Set-Content` and `Add-Content` write in the system code page | State `-Encoding` |
| `ansi-file` | The script itself is saved in an ANSI code page | Save as UTF-8 with BOM |
| `native-stderr` | `git ... 2>&1` turns stderr into errors; with `Stop` the script dies even on success | Do not merge; check `$LASTEXITCODE` |

`-Encoding UTF8` in 5.1 writes a BOM. JSON, `.env` and shell files read by other tools often reject it: use `[IO.File]::WriteAllText`.

After editing a file that needs a BOM, check it is still there. Many editors and agent tools remove it when saving.

## Limits

- Fix the errors. Judge the warnings: `Set-Content` with pure ASCII text is harmless.
- It does not run the script, so it does not see commands built from strings (`Invoke-Expression`, `& $name`) or wrong logic.
- A clean result means these ten rules did not fire. Run the script in 5.1 before saying it works.
