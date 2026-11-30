# Protected paths

A model can read `.env` or a private key and send it to the provider, or edit `.git/` or `node_modules/` by mistake.
The built-in `protect` extension blocks the file tools from both: secrets cannot be read or written, and a few paths
cannot be written. Before `bash` runs, it also reads the command for the usual ways of writing a file (and, for
secrets, of reading one) and blocks the call if a target is protected ([Bash commands](#bash-commands)). It is on by
default and configured with gitignore patterns.

It prevents mistakes. It is not a sandbox and not a security boundary (see [What it does not cover](#what-it-does-not-cover)):
do not rely on it against a model that is trying to get around it.

Not part of it: parsing `powershell` commands, prompts or approval modes, network or process restrictions.

## What is blocked

Two levels, each a list of patterns:

| Level | Blocks | Default patterns |
|---|---|---|
| `secret` | read and write | `.env`, `.env.*`, `!.env.example`, `!.env.sample`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `!*.pub` |
| `readOnly` | write | `.git/`, `node_modules/`, `codemode-templates/` |

A path in both lists is a secret.

`codemode-templates/` keeps the model from rewriting [codemode templates](codemode-templates.md) (the user's, a project's, a skill's). `read` stays allowed.

Why the pattern has no leading directory: a path inside the project is matched relative to the project (`.pi/codemode-templates/x.js`), but a path outside it, such as the user directory `~/.pi/agent/codemode-templates/x.js`, is matched as the absolute path without its leading `/` (`Users/me/.pi/agent/codemode-templates/x.js`). A gitignore pattern with a trailing `/` and no other slash is unanchored: it matches a directory of that name at any depth. So the one entry covers the user directory, a project's `.pi/codemode-templates/`, a skill's `codemode-templates/` and another agent directory (`XPI_CODING_AGENT_DIR`). A pattern such as `.pi/agent/codemode-templates/` has an inner slash, is anchored to the project, and would miss the absolute path.

Side effects: any directory of that name is protected, even one used for something else, and a skill author who edits their own skill's `codemode-templates/` with the agent must use `/protect off` or add `!codemode-templates/` to the project's `readOnly` list. A trusted project can lift the protection of the template directories for everyone who works in it the same way, `!codemode-templates/` in the `readOnly` list of its `.pi/settings.json` (an untrusted project's settings are not loaded, so it cannot). The `/codemode-template save` command writes the file directly, not through a tool call, so it is not blocked, and neither is editing the file by hand. A `bash` command that writes there is blocked too (see [Bash commands](#bash-commands)).

The check runs at `tool_call`, so codemode's nested calls are covered too. It applies to a tool whose effect is `read` or
`write` and whose input has a string `path`: `read`, `write`, `edit`, `grep`, `find`, `ls`, and any extension or MCP tool
that names its target `path`. `bash` is checked by its `command` ([Bash commands](#bash-commands)). `powershell` and
tools without a `path` are not checked.

A blocked call returns a reason to the model, for example:

```
`.env` is protected (secret): it cannot be read or written. If it is needed, ask the user.
```

or, for a read-only path, `` `.git/config` is protected (read-only): it cannot be written. If a change is needed, ask the user. ``
With a UI you also get a warning notification, `protect: blocked read of .env (secret)`. In print mode and in subagents
only the model is told. There is no prompt, so unattended sessions never wait.

## Bash commands

Before `bash` runs, xpi reads the command text for the usual ways of writing a file and, for secret-level paths,
of reading one. If a target is protected, the call is blocked and the model is told which path and why. This holds for a
direct `bash` call and for `tools.bash(...)` in a codemode script (the check sees the command the script really builds).

Written targets, at both levels (a `secret` or a `readOnly` path blocks):

| Form | Target |
|---|---|
| `>`, `>>`, `>\|`, `<>`, `&>`, `&>>`, `N>`, `N>>`, `>&word` where `word` is not a number or `-` | the file named after the operator |
| `tee [-a] f...` | every file |
| `cp`, `install`, `rsync`, `ln` | the destination (or `-t DIR`); when it is a directory (it exists as one, ends in `/`, or there are several sources), `DIR/<name of each source>` too |
| `mv` | every source (it goes away) and the destination, as `cp` |
| `rm`, `rmdir`, `unlink`, `shred`, `touch`, `mkdir`, `truncate`, `sponge`, `chmod`, `chown`, `chgrp` | every file argument |
| `sed -i[SUFFIX]`, `sed --in-place`, `perl -i`, `perl -pi...`, `ruby -i`, `awk -i inplace` | the files after the script; macOS `sed -i '' s/a/b/ f` works |
| `dd of=F`, `curl -o F`, `curl -c F`, `wget -O F`, `sort -o F`, `base64 -o F`, `find -delete`, `find -fprint F` | `F`; `find -delete` the start paths |

`>&2`, `2>&1`, `/dev/null`, `/dev/stdout`, `/dev/stderr`, `/dev/tty`, `/dev/zero` and `/dev/fd/N` are not written files.

Read targets, **secret level only** (a `readOnly` path may be read, so `cat .git/HEAD` works): the file arguments of `cat`,
`head`, `tail`, `less`, `more`, `nl`, `od`, `xxd`, `hexdump`, `strings`, `base64`, `cut`, `sort`, `uniq`, `diff`, `cmp`,
`paste`, `column`, `jq`, `yq`; the files after the pattern of `grep`, `egrep`, `fgrep`, `rg`, `ag` (and the file of `-f`); the files
of `awk` and `sed` without `-i`; `source F` and `. F`; the sources of `cp`, `install`, `rsync`, `scp`; `curl -d @F`, `-F x=@F`,
`-T F`; and an input redirection `< F`. `.env.example` and `.env.sample` are not secret. `cat .env`, `source .env` and
`cp .env .env.bak` are blocked on purpose.

The reader also follows what it can see in the same command text:

- Quotes, escapes, comments, here-documents (the body is data; an unquoted body still runs its `$(...)` and backticks;
  a here-document that never ends has its body run to the end of the text, and the commands before it are checked).
- Lists and pipelines (`&&`, `||`, `;`, `&`, `|`, `|&`): every member is read, whether or not it would run.
- `(...)`, `{ ...; }`, `$(...)`, backticks, `<(...)`, `>(...)`, `if`, `while`, `for`, function bodies (`f() { ...; }` and
  `function f { ...; }`), a `$(...)` inside `$(( ))` arithmetic, to a depth of 8. A group nested deeper than 8 is skipped
  unread (a best-effort skip that tracks quotes and parentheses only, so it may resume early, which means more
  checking, not less), and the rest of the command line is read as usual.
  `(( ... ))` arithmetic has no redirections and `name=(a b c)` is an array assignment, not a command.
- Wrappers: `env`, `sudo`, `doas`, `command`, `builtin`, `exec`, `nice`, `nohup`, `time`, `timeout`, `stdbuf`, `setsid`, and a path
  to the program (`/bin/rm`). `bash -c '...'`, `sh -c`, `zsh -c`, `eval '...'` with literal text are read in turn.
  `xargs CMD ...` reads `CMD` with its literal arguments; `find ... -exec CMD {} ;` reads `CMD` with the start paths.
- Variables assigned in the same command (`D=.git; rm -rf $D/x`, `export F=.env`, `for f in a .env; do cp x $f; done`, also in a redirection: `for f in a .env; do echo x > $f; done`),
  `~`, `$HOME`, `$PWD`, and `cd`/`pushd` (`cd .git && echo x > config` is `.git/config`). A `cd` inside `( )`, `$( )` or a
  pipeline stage does not carry on. After `cd -`, `popd` or a `cd` to an unknown place, relative targets are skipped and
  absolute ones are still checked. A loop has at most 20 values per variable, and one simple command is read with at most 100
  combinations of the values of its loop variables (nested loops multiply); past that the combinations found so far are
  checked and the rest are not.
- Globs and braces: `rm -rf ./*` is expanded against the file system (one path segment at a time, `**` as `*`, no dotfiles
  for `*`, at most 2000 directory entries read per glob; past that, the matches found so far are checked), `.[a-z]*` finds
  `.git` and `.env`, `{a,b}` and `{1..3}` are expanded (at most 100 results).

A target that cannot be worked out (`$UNKNOWN`, `$(cmd)`, a backtick, arithmetic) is not checked; when it ends in a fixed
tail (`$OUT/.git/config`) the tail is checked as a path in the project. A command that does not parse (an unterminated
quote) is allowed: bash would not run it either.

The reason the model gets names the simple command that matched (cut at 80 characters) and the path:

```
`rm -rf .git` writes `.git`, which is protected (read-only): bash cannot write it. If a change is needed, ask the user.
`cp .env.example .env` writes `.env`, which is protected (secret): bash cannot read or write it. If it is needed, ask the user.
`cat .env` reads `.env`, which is protected (secret): bash cannot read it. If it is needed, ask the user.
```

The first hit is reported, with `(and N more protected paths)` when there are others. With a UI there is also a warning
notification, `protect: blocked bash write of .git (read-only)`.

`rm -rf node_modules`, `mkdir -p node_modules/.cache` and the like are allowed by default (`protect.bashExempt`, below);
`touch .git/x` for a test is blocked, and so is `echo x > codemode-templates/mine.js`.

### What the bash check does not cover

It is a text check. A command goes through when it:

- runs a program that writes files: `python -c "open('.env','w')"`, `node -e`, `perl -e`, `make`, `npm run x`, `git checkout`,
  `git config` (writes `.git/config`), `tar -x`, `unzip`, `cargo`, an editor, a script file the model wrote earlier;
- computes the path: an unresolved variable or a command substitution as the whole target, `eval "$X"`, `bash -c "$X"`, `xargs`
  fed from a pipe, `source` of a file (its text is not read), aliases and shell functions defined elsewhere;
- reads a secret by a way outside the list or by a search over a directory: `grep -r KEY .`, `rg KEY`, `tar c .`, `git show`;
- writes the parent of a protected path: `rm -rf .`, `rm -rf ..`, `mv project project2` (the project root itself is never matched);
- uses a form it reads differently from bash: a macOS `sed -i .bak 's/a/b/' f` (a non-empty suffix as a separate word) takes
  the script for a file; `case` patterns, `[[ ... ]]` and arithmetic are read loosely; text nested more than 8 levels deep is not
  read (the rest of the command line is); more than 100 loop-variable combinations in one command are not read.

`powershell` is not parsed (a different grammar), and a tool that writes files through another route, such as an MCP tool, is
not seen. A graph node's `readOnly` has its own matcher and does not use this reader ([graph.md](graph.md#the-limits-of-a-node)).

## Settings

```json
{
  "protect": {
    "secret": ["config/credentials.json", "!.env.local"],
    "readOnly": ["vendor/"],
    "bash": true,
    "bashExempt": ["vendor/"]
  }
}
```

The settings are in `.pi/settings.json` or `~/.pi/agent/settings.json`; see [Settings](settings.md#protect). The patterns
are gitignore patterns. The effective list of a level is read in order: the defaults, then the user's entries, then the
project's entries. The last match wins and `!pattern` undoes an earlier one, so `!.env.local` above lets `.env.local`
through.

`protect.bash` (default `true`) is the switch of the [bash check](#bash-commands) alone: with `false` the commands are not read
and the file tools stay protected. `protect.bashExempt` (default `["node_modules/"]`) lists read-only paths that a bash
command may write (`rm -rf node_modules` before a reinstall). It lifts the `readOnly` level for bash only, never `secret`
(`node_modules/x/.env` stays blocked), does not change reads, and does not change the file tools: `write` and `edit` still
cannot change `node_modules`. A `!node_modules/` entry takes the default away. Your entries come after the default.

The user's and the project's lists are concatenated, not replaced: a project adds to your entries. A project's
`.pi/settings.json` is loaded only when the project is trusted, so a repository you did not trust adds and removes
nothing. Settings are read at each call, so a change applies to the next one.

An entry of `secret`, `readOnly` or `bashExempt` that is not a string (or a list that is not an array) is skipped, with one warning notification per session; the rest of the list and the
defaults still apply.

## How a path is matched

- The path is resolved the way the tools resolve it (`~`, a leading `@`, relative to the working directory).
- Two forms are tested: the resolved path and its real path (symlinks followed). For a file that does not exist yet,
  the real path is that of its nearest existing ancestor plus the rest. A call is blocked if either form matches, so a
  symlink named `notes.txt` that points to `.env` is a secret.
- Inside the project (the session's working directory) the path is matched relative to it; outside, as the absolute
  path without its leading `/`. A pattern without a slash, such as `id_rsa*`, matches at any depth, so `~/.ssh/id_rsa`
  is a secret too. An anchored pattern such as `config/credentials.json` matches only inside the project.
- The project root itself is never matched: `ls .` and a `grep` without a path are allowed.
- A directory pattern also matches a file of that name: `.git/` blocks writing `.git` when it is a file, as in a git
  worktree, and `vendor/` blocks a file named `vendor`.
- Case does not matter on macOS and Windows, and does on Linux.
- On Windows the drive's colon is dropped (`C:\Users\x\.ssh\id_rsa` is matched as `C/Users/x/.ssh/id_rsa`), UNC paths
  drop their leading `\\`, a `\\?\` path drops its prefix and then its drive colon (`\\?\C:\x` is matched as
  `C/x`), and separators are `/`.
- Gitignore rules hold, including their limit: a file under an excluded directory cannot be re-included, so
  `!node_modules/keep.js` has no effect after `node_modules/`.
- A path with a scheme (`name://...`) is skipped: the scheme's extension owns it.

## What it does not cover

- **`powershell` and codemode `exec`** are not parsed. A `bash` command is read as described in
  [Bash commands](#bash-commands), with the gaps listed there.
- **Searches over a directory.** `grep` and `find` are checked on their `path` like any read: `grep` with
  `path: ".env"` is blocked, but a `grep` over the project is not, even if the project contains a secret. The tool runs
  ripgrep with `--hidden`, and ripgrep applies `.gitignore` only inside a git repository: in a folder that is not a
  repository, or where `.env` is not ignored, a search over the project prints `.env` lines.
- **File-backed schemes.** A scheme can resolve to a local file; the path is skipped before that, so a file-backed scheme
  is a known gap.
- **Extensions that rewrite `input.path`.** Built-in extensions load before yours, so a `tool_call` handler of a user
  extension that changes `input.path` after protect has run gets past it.
- **`--no-extensions`** drops every built-in, protect included.

## /protect

- `/protect` shows whether protection is on for this session and the effective lists of both levels.
- `/protect off` and `/protect on` switch it for this session only, in memory; the bash check goes with it. A new or resumed session, a `/reload` and a fork start with
  protection on again. Subagents and other sessions are not affected; each has its own switch.

Only you can run a command, so the model cannot turn protection off. Turn the extension off for good with
`-builtin:protect` in `extensions`.

Subagents, workflow agents and roost sessions load the built-ins and follow the same rules; see
[Protect in subagents](subagent.md#protect-in-subagents).

Source: `src/extensions/protect/` (`match.ts`, `shell.ts` the command reader, `bash-check.ts` the check and the reason, `index.ts`).
Tests, run singly from `packages/xpi-coding-agent`: `test/protect-match.test.ts`, `test/protect-shell.test.ts`,
`test/protect-bash-check.test.ts` and `test/suite/protect.test.ts`.
