---
name: before-public
description: Checks what a git repository would expose if it became public, looking at every commit and not only the current files. Finds personal e-mails in commits, home folder names, internal addresses and hosts, .env and key files deleted but still in the history, GPS position in photos, secrets (through gitleaks) and a missing license. Use before making a private repository public, before publishing code for the first time, or to review one that is already public.
---

# Before public

Deleting a file does not remove it from the history. When a repository becomes public, every old commit becomes public with it.

## 1. Run it

```
node scripts/before-public.mjs <repo> [--json] [--show]
```

Reads only, no network. Needs git and Node 18 or later. If `gitleaks` is installed it also looks for tokens and passwords; if not, the result says so, and secrets were **not** checked: install it before giving a verdict.

Personal values come out masked. Use `--show` only if the person asks to see them on their own screen, and never copy the values into a report, issue, commit or web search.

It reads every commit, so a history with large logs or data files takes minutes.

Exit code: 0 nothing found and everything was read, 1 something found or no license, 2 not checked, or nothing found but part of it could not be read.

## 2. Judge each finding

| Finding | Question |
|---|---|
| `secret`, `private-key`, `risky-file` | Was it ever real? Then it must be **revoked first**. Removing it from git comes second. |
| `photo-location` | Was the photo taken at home, at work or at a client? |
| `internal-ip`, `internal-host` | Is it from a real network or an example? |
| `home-path` | Does the folder name identify a person? |
| `author-email`, `email` | Does each person accept this address in public? Colleagues have to answer for themselves. |
| `NOT CHECKED` | Open these files yourself, or say that nobody did. |
| `license: missing` | Without one, nobody may legally reuse the code. The owner chooses, and coauthors must agree. |

`(only in old commits)` means the current files are clean and the history is not.

## 3. Propose a fix, and wait for a yes

- **History does not matter:** a new repository with a single clean commit is the simplest and safest way out.
- **History matters:** `git filter-repo` on a fresh copy, then run this again. It rewrites every commit, so everyone needs a new clone.
- **Already public:** treat it as already copied. Revoke first. Forks and caches keep old commits even after a rewrite.
- **E-mail:** set the GitHub `noreply` address for the next commits. That does not change the old ones.

Never rewrite history, push, delete or change the visibility without an explicit yes for that action.

## 4. Check by hand, because the script cannot

- Issues, pull requests, comments, the wiki, releases and Actions logs also become public.
- Names of clients, colleagues, students or employers written in plain text.
- Text inside images, PDFs, Office files and archives. GPS is checked only in JPEG photos, not in HEIC, PNG or video.
- Submodules, files in Git LFS and work not committed yet. The result lists them.
- Folder names that look like examples (`user`, `john`, `alice`, `app`, `test`) are ignored, even if one is a real person.
- Data that belongs to others: datasets, course material, copied code and its license.
- Branches that exist only on the server. Run `git fetch --all` first.

Never say "it is safe to publish". Say what was checked, what was found and what was not checked.
