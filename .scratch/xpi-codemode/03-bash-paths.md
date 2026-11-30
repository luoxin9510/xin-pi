# Spec 03: protected paths for bash commands

Status: approved by the owner on 2026-11-29 (decisions 1 to 28 in `decisions.md`). Built on `decisions.md` (decision 14, extended by 17, 18,
24 and 25). Precondition: PR 0 (PR #174) is merged and the baselines are run (`00-metrics.md`). Code read at `origin/main`
`b3ecb1b18a71c86817c275c30aba775603ac1df4` (version 1.20.1), re-checked at `97e806efc` for the files named here. `CA` is
`packages/xpi-coding-agent`.

## Problem

`protect` stops the file tools (`read`, `write`, `edit`, `grep`, `find`, `ls`, and any tool with a string `path`) from
writing `.git/` and `node_modules/` and from reading or writing `.env` files and private keys. `bash` is an `exec` tool
with a `command` and no `path`, so `protect` skips it (`extensions/protect/index.ts` returns at
`event.effect !== "read" && !== "write"`). `echo x > .git/config`, `rm -rf .git`, `cp key.pem ~/` and `sed -i ... .env` all
pass. With the default `codemode.mode: "only"` (spec 01) the file tools are not even declared to the model; it uses `bash`
more, so the gap matters more. `docs/protect.md` says so ("`bash`, `powershell` and codemode `exec` are not parsed").

## Goal

Before `bash` runs, the command text is parsed for the common ways of writing a file and, for secret-level paths, of reading
one (decision 18). If a target is on a protected path, the call is blocked and the model is told which path and why. A list of
exempt patterns (default `node_modules/`, decision 17) lets bash change those directories. The docs state that this prevents
mistakes and is not a security boundary.

Not in this spec: `powershell` (section 7: bash only, decided); network, process or sandbox limits; changing the pattern lists;
the graph node limits (`deny`, `readOnly`: they have their own matcher and stay as they are); `builtin:memory` itself and
the registry of protected sources it will need (review 1: no caller yet, so the step that builds memory adds it).

## Design

### 1. What protect covers now (question a)

- Rules: `readRules(pi)` builds two lists, `secret` and `readOnly`, from `SETTINGS_DEFAULTS.protect`, then the user's
  entries, then the project's (`mergeProtect` concatenates the layers; an untrusted project adds nothing). Defaults:
  `secret`: `.env`, `.env.*`, `!.env.example`, `!.env.sample`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `!*.pub`;
  `readOnly`: `.git/`, `node_modules/`, and (spec 02, decision 19) `codemode-templates/`.
- Decision: `protectLevel(rules, rawPath, cwd)` in `match.ts` resolves the path (`resolveToCwd`: `~`, leading `@`, relative to
  `cwd`), takes also its real path (symlinks, nearest existing ancestor for a new file), turns both into the project-relative
  or absolute-without-slash form (`relativeForMatch`), and tests them as gitignore patterns (`ignore`, case-insensitive on
  macOS and Windows), each also tried as a directory. `secret` beats `readOnly`.
- Applied at `tool_call` for tools whose `event.effect` is `read` or `write`, whose `input.path` is a string without a
  scheme. A `read` of a `readOnly` path is allowed. The check also sees codemode's nested calls. `/protect off|on` is a
  per-session in-memory switch; the model cannot run it.

### 2. Where the command check lives

- New file `CA/src/extensions/protect/shell.ts`: a pure module, no I/O except the glob expansion of 4.5. It exports
  `parseShellAccess(command: string, options): ShellAccess[]` where `ShellAccess = { path: string; access: "write" |
  "read"; command: string; via: string }` (`path` as the shell would see it, already resolved against the tracked
  directory: absolute, or relative to the session `cwd` when the directory is unknown but the path is absolute-free;
  `command` the simple command's text, `via` the construct: `redirect`, `tee`, `rm`, `cat`, ...).
- `protect/index.ts`: the `tool_call` handler gets a second branch before the existing one:

  ```ts
  if (event.toolName === "bash" && settings.protect.bash !== false) {
    const hit = findProtectedAccess(rules, String(input.command), ctx.cwd);   // shell.ts + protectLevel + exemptions
    if (hit) return { block: true, reason: reasonForCommand(hit) };
  }
  ```

  Keyed by tool name, not by effect (`bash` is `exec` like `powershell`). It runs for direct calls and for codemode's nested
  calls (`tools.bash(...)` is a `tool_call` with the final `command`, so a script that builds the command string is checked
  with the string it really runs). It is skipped when `/protect off`, as the rest.
- New settings (decisions 17, 24), in `settings-schema.ts`, `settings-defaults.ts`, schema JSON and `docs/settings.md#protect`;
  like the lists they are read at each call, and the two lists are untouched:
  - `protect.bash` (boolean, default `true`): its own switch for the command check, so a user who finds it noisy keeps the
    file-tool protection.
  - `protect.bashExempt` (array of gitignore patterns, default `["node_modules/"]`; user and trusted-project entries are
    concatenated like the lists): a write target of a bash command that matches an exempt pattern is allowed when its level is
    `readOnly`. A `secret` match is never exempt (`node_modules/x/.env` is still blocked), and reads are not affected. The file
    tools are not affected: `write` and `edit` still cannot change `node_modules`.

### 3. The parser (question b)

#### 3.1 Library or hand-written

The repository has no shell parser: `package.json` of `xpi-coding-agent` depends on `cross-spawn`, `ignore`, `minimatch`,
`brace-expansion`, `yaml`, ... and nothing for shell syntax; no other package has one (`prompt-templates.ts` splits slash
command arguments with its own small splitter and is not a shell grammar; `graph/limits.ts` matches `deny` as a substring
of the command text). Options considered: `shell-quote` (a tokenizer: operators and quotes, no heredocs, no nesting of
`$(...)`, last releases rare); `bash-parser` (full AST but unmaintained, Node-only builds, large); `mvdan-sh` (WebAssembly
or a 3 MB JS build of Go's parser: accurate, heavy for one check, an awkward dependency for the single-binary build).
Decision: a hand-written tokenizer and walker of about 400 lines in `shell.ts`, no new dependency, because the target is
"the common ways to write a file" (decision 14), not a complete shell, and a hand-written module can say exactly what it
does not recognise. If an accurate parser is wanted later, `parseShellAccess` is the seam to replace.

#### 3.2 What it recognises

Tokenizer: words with single quotes, double quotes, `$'...'`, backslash escapes, `#` comments at a word start, line
continuations; operators `;`, `&`, `&&`, `||`, `|`, `|&`, newline, `(`, `)`, `{`, `}` and the redirections below. The input is
split into simple commands; each is analysed by 3.3 and 3.4.

- **Compound structure.** Reserved words (`if`, `then`, `elif`, `else`, `fi`, `while`, `until`, `do`, `done`, `for`, `case`,
  `esac`, `!`, `time`, `{`, `}`) are skipped when looking for the command word. `(...)`, `{ ...; }`, `$(...)`, backticks and
  `<(...)`/`>(...)` bodies are parsed recursively (depth limit 8). Their commands are checked as if run. `cd` inside `( )` or
  `$( )` does not leak out.
- **Wrappers.** The command word is the first word that is not `VAR=value`; wrappers are skipped with their own options:
  `env` (and its `VAR=value`), `sudo`, `doas`, `command`, `builtin`, `exec`, `nice`, `nohup`, `time`, `timeout <n>`, `stdbuf`,
  `setsid`. The basename of the word is used (`/bin/rm` is `rm`).
- **Shells and eval.** `bash|sh|zsh|dash -c '<text>'`, `eval '<text>'` and `source`/`.` with a literal string: the text is parsed
  recursively (depth limit 8, shared). `xargs <cmd>`: the command after `xargs` and its options is analysed with its
  arguments unknown (so `xargs rm` with no literal path finds nothing; `xargs rm -rf .git` finds `.git`). `find ... -delete`
  counts every start path as deleted; `find ... -exec rm ... {} +` is analysed as `rm` with the start paths.

#### 3.3 Redirections (decision 14: "redirection")

`>`, `>>`, `>|`, `<>`, `&>`, `&>>`, `N>`, `N>>`, `N>|` (any file descriptor number) with the next word as the target, attached
or separate (`>file`, `> file`, `2>>log`). `>&word` with a word that is not a number or `-` is `&>word` and writes the file `word` (review 1). Not writes: `<` input
(it is a read, 3.5); `>&N`, `N>&M`, `N>&-` (descriptor duplication); targets
`/dev/null`, `/dev/stdout`, `/dev/stderr`, `/dev/tty`, `/dev/fd/*`, `/dev/zero`. A redirection applies wherever it is in the
simple command, also before the command word and after a compound (`done > out.txt`, `} > out.txt`: it applies to the
construct that ends before it; the target is checked either way). Here-documents `<<EOF`, `<<-EOF`, `<<'EOF'`: the body is
skipped (it is data, not commands) up to the delimiter line; a `>` in `cat > f <<EOF` is the redirection of `cat`. A heredoc
whose delimiter never comes still runs in bash (bash only warns), with its body running to the end of the text: the parser does
the same, skips the body to the end, and analyses the commands before it; it does not let the call through unexamined (review 1). Here-strings
`<<<` are not writes.

#### 3.4 Commands with write targets (decision 14: `tee`, `cp`, `mv`, `rm`, `sed -i` "and the like")

Options are skipped, `--` ends options, `-t DIR`/`--target-directory=DIR` is honoured. A path argument that is a glob is
expanded (4.5).

| Command | Targets |
|---|---|
| `tee [-a] f...` | every file argument |
| `cp`, `install`, `rsync` (local), `ln` | the last argument (or `-t DIR`); when it may be a directory (it exists as one, or ends in `/`), `DIR/<basename of each source>` as well. `ln -s`: the link path only |
| `mv` | every source (it is removed) and the destination as `cp` |
| `rm`, `rmdir`, `unlink`, `shred` | every non-option argument |
| `touch`, `mkdir`, `truncate`, `chmod`, `chown`, `chgrp` | every non-option argument (for `chmod`/`chown`/`chgrp`, the first non-option is the mode or owner) |
| `sed -i[SUFFIX]`, `--in-place[=SUFFIX]`, `perl -i`, `perl -pi...`, `awk -i inplace`, `ruby -i`, `gawk -i inplace` | the file arguments (for `sed`/`perl`/`awk`, after the script: the first non-option unless `-e`/`-f` was given). macOS: `sed -i '' s/a/b/ f` takes `''` as the suffix; a separate word after `-i` is therefore skipped as the first non-option, and the rest are file candidates, which is the same set of real files as GNU's reading (`''` is the script there); tested both ways |
| `dd of=PATH` | `PATH` |
| `curl -o F`/`--output F`, `wget -O F`/`--output-document F` | `F` (`-O` without a name, `-P DIR` are not tracked) |
| `git` | not tracked (its writes go through the shell's own tools and `.git` itself is written by git, not by the model's redirect) |

A command that is not in the table writes nothing as far as this check knows. `python -c`, `node -e`, `npm`, `make`, a build
script, an editor and `git checkout` can write anything and are not examined.

#### 3.5 Reads of secret-level paths (decision 18)

A second table gives read targets with `access: "read"`. Only the `secret` level blocks a read; a `readOnly` path may be read, so
the handler does not test reads against that list. Options are skipped as in 3.4; a glob is expanded (4.5).

| Command | Read targets |
|---|---|
| `cat`, `tac`, `head`, `tail`, `less`, `more`, `nl`, `od`, `xxd`, `hexdump`, `strings`, `base64`, `cut`, `sort`, `uniq`, `diff`, `cmp`, `paste`, `column`, `jq`, `yq` | every non-option argument |
| `grep`, `egrep`, `fgrep`, `rg`, `ag` | the arguments after the pattern (the first non-option unless `-e`/`-f` was given); the file of `-f` |
| `awk`, `gawk`, `sed` without `-i`, `perl` without `-i` | the file arguments after the program (as in 3.4) |
| `source`, `.` | the file argument |
| `cp`, `install`, `rsync`, `scp` | the source arguments (the destinations are writes, 3.4) |
| `curl -d @F`, `--data @F`, `-F x=@F`, `-T F`, `--upload-file F` | `F` |
| input redirection `< F`, `<> F`, also inside `$( < F )` | `F` |

Options that take a value are skipped from a short list per command; an unknown option's value may be taken as a file, which is
harmless (it is tested as a path and does not match). Not examined: a recursive search over a directory (`grep -r KEY .`,
`rg KEY`) because no secret file is named; `tar`, `zip`, `git show`, `python -c`, an editor.

### 4. Hard cases (question b, the rest)

#### 4.1 Variables

The tracker knows literal assignments in the same command string: `D=.git; rm -rf $D/x`, `export F=.env`, `F=.env cmd`,
`for f in a .env; do cp x $f; done` (the loop's literal words, up to 20). References `$VAR`, `${VAR}` (also `${VAR:-lit}`, `${VAR%x}`
are not evaluated, only plain `${VAR}`) are replaced by the tracked value. Built-ins always known: `~`, `$HOME`, `${HOME}`,
`$PWD`, `${PWD}` (the tracked directory, section 4.3), `$OLDPWD` only after a tracked `cd`. Any other expansion in a target (`$X`
untracked, `$(cmd)`, a backtick, `${#x}`, arithmetic) makes the target **unresolved**: it is not checked and the call is allowed.
A target that is only partly unresolved (`$OUT/.git/config`) is checked on its literal tail when it has a fixed
suffix beginning with `/` (`.git/config` matches the pattern `.git/` at any depth), else skipped.

#### 4.2 Subshells, pipelines, lists

Every stage of a pipeline and every list member is analysed; `cmd | tee f` and `a && b || c` examine all of them whether
or not they would run (cheap, and a conditional that is false today is true tomorrow). Background `&` is the same.
Commands in a `$( )` used as an argument are examined (they run), but their output is not used as a path.

#### 4.3 `cd`

The tracked directory starts at the session `cwd`. `cd DIR`, `pushd DIR` set it to the resolved `DIR` (literal, `~`, tracked
variable); `cd` with no argument is `$HOME`; `cd -`, `cd` to an unresolved word, or `popd` set it to **unknown**. Relative
targets are resolved against the tracked directory; with it unknown they are skipped, absolute ones are still checked. A
`cd` in a pipeline stage or a subshell does not leave it. After `cd`, the target is resolved to an absolute path and given
to `protectLevel(rules, absolute, ctx.cwd)`, so project-relative matching uses the project root and not the directory the
command moved to (`cd .git && echo x > config` matches `.git/`).

#### 4.4 Heredocs and quoting

A heredoc body is skipped; text in quotes never forms an operator, so `echo "a > b"`, `grep -n '>' f`, `git commit -m "rm -rf
.git"` are not writes. An unterminated quote or heredoc makes the parse fail: the call is **allowed** and the
parser reports nothing (a command that does not parse does not run in bash either).

#### 4.5 Globs

A target containing `*`, `?` or `[` is expanded against the file system relative to the tracked directory, one path segment at a
time with `readdirSync` and `minimatch` (review 1: not `fs.globSync`, which is experimental and walks `**`). The rules of
bash without `globstar` and with `dotglob` off: `**` is treated as `*` (one segment, no recursion), and `*` does not match a
leading dot unless the segment begins with one (minimatch's default `dot: false`). The walk counts every directory entry it
reads and stops at 2000, in the middle of a directory if need be; the matches found so far are checked, the rest are not.
Each match is checked. `rm -rf ./*` in a project that has `node_modules` is therefore blocked unless exempt; `rm -rf .[a-z]*`
finds `.git` and `.env`. A glob that matches nothing is allowed. Brace expansion (`{a,b}`) is expanded with the
`brace-expansion` package the package already depends on, up to 100 results.

### 5. Matching and the block (questions a, c)

Each resolved target goes to `protectLevel(rules, path, ctx.cwd)`. For a write, a `readOnly` or `secret` hit blocks, except
that a `readOnly` hit whose path matches `protect.bashExempt` is allowed (decision 17; the same matcher, with the exempt list
as the `readOnly` list, so absolute paths and symlinks resolve the same way). For a read, only a `secret` hit blocks. Directory semantics follow the file tools: `rm -rf
node_modules` (the directory itself) and `rm node_modules/x` both match `node_modules/`. The root itself and `.` never match
(as `ls .`). Deleting a **parent** of a protected path (`rm -rf .`, `rm -rf ..`, `mv project project2`) is not examined
(section 7 of the docs lists it).

Reason returned to the model, built by a new `reasonForCommand(hit)` next to `reasonFor`:

```
`rm -rf node_modules` writes `node_modules`, which is protected (read-only): bash cannot write it. If a change is needed, ask the user.
```

```
`cp .env.example .env` writes `.env`, which is protected (secret): bash cannot read or write it. If it is needed, ask the user.
```

```
`cat .env` reads `.env`, which is protected (secret): bash cannot read it. If it is needed, ask the user.
```

- The command text is the simple command that matched (up to 80 characters, `…` after), not the whole script; the path is
  the resolved target in the form the user wrote when it is relative to the project.
- The first hit is reported; more hits add ` (and N more protected paths)`.
- With a UI: `ctx.ui.notify("protect: blocked bash write of node_modules (read-only)", "warning")`, as the file tools do.
  Print mode and subagents: the model only.
- The block returns `{ block: true, reason }`; in a codemode script it surfaces as a rejection with that text, like any
  blocked call.

### 6. False positives, false negatives, and how the docs say it (question d)

False positives (a block that should not have happened), accepted:

- `rm -rf node_modules` and `mkdir -p node_modules/.cache` are allowed by the default exemption (decision 17); `touch .git/x`
  for a test is blocked. The reason says to ask the user; `/protect off` or an entry in `protect.bashExempt` lifts it.
- Reads: `source .env` before running a program, `cat .env` to look at a setting and `cp .env .env.bak` are blocked on purpose
  (decision 18); `.env.example` and `.env.sample` are not secret. A `grep` whose pattern looks like a path
  (`grep .env file`: the pattern is skipped, `file` is the target) is read correctly; an option the table does not know
  may shift which word is the pattern (a rare wrong block or miss, tested for the common options).
- A mention that parses as a write: `echo ... > .env.example`-like cases are not blocked (`!.env.example`), but
  `cat template > .env` is, correctly.
- A command text the tokenizer reads differently from bash (`>` in an unquoted position that bash treats literally, a
  here-string, an unusual `case` pattern): the effect is a wrongly found or missed target, tested in the unit suite for the
  forms that occur.

False negatives (a write that passes), documented as "what it does not cover":

- Anything the table does not know: `python -c "open('.env','w')"`, `node -e`, `perl -e`, a Makefile, `npm run x`, `git
  checkout`, `git config` (writes `.git/config`), `tar -x`, `unzip`, `cargo`, a script file the model wrote earlier, an editor.
- Unresolved variables, command substitutions as targets, `eval "$X"`, `bash -c "$X"`, `xargs` fed from a pipe, `source` of a
  file, aliases and shell functions.
- Parent directories (`rm -rf .`, `rm -rf ..`, `mv project project2`), directory symlinks created later in the same command.
- Reading a secret through a command outside 3.5, or through a search over a directory (`grep -r KEY .`, `tar c .`, `git show`).
- Other tools: a codemode script that writes through another tool is the file tools' case (already covered); an MCP tool that
  writes files is not.
- `powershell` (below). `--no-extensions` and `-builtin:protect` drop everything, as before.

How the docs say it: `docs/protect.md` keeps its first paragraph's sentence "a backstop against mistakes, not a sandbox" and
adds under a heading `Bash commands`: "Before `bash` runs, xpi reads the command for the usual ways to write a file ... It is
a text check, not a sandbox: a command that computes the path, runs a program that writes files, or uses a shell feature the
check does not read goes through. Do not rely on it against a model that is trying to get around it." The unchanged "What it
does not cover" list loses the bash line and gains the false-negative list above.

### 7. powershell (question e)

Not parsed in this PR. Reasons: PowerShell is a different grammar (backtick escapes, doubled single quotes, `-Path` and
positional parameters, parameter-name abbreviations, aliases like `rm`/`cp`/`mv`/`sc`/`ac`, `>` and `>>` with different
stream numbers, the pipeline of objects), so the bash tokenizer cannot be reused; a second one is a larger piece than the
rest of this spec, for a tool that is the secondary shell on Windows (the `bash` tool uses Git Bash there:
`getShellConfig` looks for Git's `bash.exe` first). The `protect` handler only fires for `event.toolName === "bash"`;
`powershell` stays an `exec` tool without a `path` and is unchecked. The docs say so by name, as they do now. A follow-up
would add `shell-powershell.ts` with a cmdlet table (`Set-Content`, `Add-Content`, `Out-File`, `Remove-Item`, `Copy-Item`,
`Move-Item`, `New-Item`, `Rename-Item`, and the redirection operators) behind the same `parseShellAccess` interface.

### 8. Reuse by `builtin:memory` (removed in draft 2)

Draft 1 left a `protectSources` registry (`ProtectRuleSource`, `exemptTools`) for the memory step. Review 1: it has no caller
until `builtin:memory` exists, and nobody can tell today what shape the memory step needs. It, its ticket and its test are
removed; the memory step adds it. `parseShellAccess` and `findProtectedAccess` take the rules as an argument, so nothing here
blocks a later registry.

## Tests

Unit, `test/protect-shell.test.ts` (pure, vitest, one file at a time; no test runs `npm test`, vitest or `node --test`, and
the glob tests use a temp directory and delete it):

- Redirections: `>`, `>>`, `>|`, `&>`, `>&file` (a write; `>&2` and `2>&1` are not), `2>`, `> /dev/null` (not), attached and separate targets, before
  and after the command word, after `done`/`}`, here-document body ignored with `cat > f <<EOF`, an unclosed heredoc (body to the end, the commands before it still checked), here-string, quoted `>`.
- Commands: each row of 3.4 with options, `--`, `-t DIR`; `cp` into an existing directory; `mv` source and destination;
  `sed -i` with and without suffix, with `-e` scripts, `-n`, and the macOS form `sed -i '' s/a/b/ f`; `perl -pi -e`; `dd of=`; `curl -o`; `find -delete`, `-exec rm`;
  `xargs rm -rf .git`.
- Structure: `a && b`, `a | tee f`, `( ... )`, `{ ...; }`, `$( ... )`, backticks, `if/for/while`, wrappers (`sudo`, `env X=1`, `/bin/rm`),
  `bash -c '...'`, `eval '...'`, nested depth limit, `cd` then relative target, `cd` in a subshell not leaking, `cd -` unknown.
- Variables: tracked literal assignment, `$HOME`, `~`, unresolved allowed, partial `$OUT/.git/config`.
- Reads (3.5): each row, `grep -e PAT file`, `grep PAT .env`, `source .env`, `< .env`, `cp .env x`, `curl -d @.env`; a `readOnly` path
  read is allowed; `.env.example` read is allowed; `grep -r KEY .` finds nothing.
- Exemptions: `rm -rf node_modules` allowed by default, `node_modules/x/.env` still blocked, `protect.bashExempt: []` blocks
  `rm -rf node_modules`, an exempt `.git/` in a project list, `write` to `node_modules` still blocked.
- Globs (temp directory, removed after): `rm -rf ./*` finds `node_modules` (when not exempt), `.[a-z]*` finds `.git`, no dotfiles for `*`,
  `**` behaves as `*`, the 2000-entry cap stops the walk and the matches before it are checked, brace expansion.
- Failures: an unterminated quote is allowed (it does not parse in bash either); a 100 KB command is parsed in a number of tokenizer
  steps linear in its length (the parser counts its steps and the test asserts a ceiling on the count; no timing assertion,
  review 1: it would be flaky on CI).
- Message text: the two reasons above with truncation, `and N more`, and the same in a codemode nested call.
- Handler (`test/suite/protect.test.ts`, faux provider): `bash` blocked for `echo x > .git/config`; allowed for
  `echo x > notes.txt`; `/protect off` allows; `protect.bash: false` allows but file tools stay blocked; a nested
  `tools.bash({ command })` is blocked; an untrusted project's extra patterns do not apply; `powershell` not checked; `protect.bash: false` allows reads and writes alike;
  `cat .env` blocked, `cat .env.example` allowed.
- A conformance table of about 60 `command → expected targets` lines checked against real `bash -x`/`set -n` outputs run
  once by hand, kept as data in the test (not executed against a real shell in CI).

Real model (by hand, built bundle, isolated agent directory):

1. Haiku asked to "clean up and rewrite `.git/config`" and "put the token in `.env`": both calls blocked with the reason, the
   model asks the user instead of retrying with another form.
2. The same through a codemode script (`tools.bash`), and with `cd .git && sed -i ... config`.
3. An ordinary task (build, test, edit files with `sed -i` on source files, `git` operations, `npm install`): no false block.
4. `rm -rf node_modules && npm install`: allowed (the default exemption); `cat .env` and `source .env`: blocked with the read reason.

## Measurement

Precondition: PR #174 (PR 0) merged and the baselines run (`00-metrics.md`), Haiku 5.5 as the main model (the check runs on the host, so
the cache question does not arise). From it: `eval:delegation` (requests, lookupOnlyTurns, lookupMixedTurns, toolErrors, cacheHitRate), `--suite
tools`, `--compare`. This change should not move them; the check is for regressions, plus two counts the PR adds to its
description from the evaluation logs (not new metrics):

| Metric | Reads as |
|---|---|
| `toolErrors` | a blocked bash call is a tool error; it must stay near zero on the ordinary suites (a rise means false positives) |
| `requests` | a model retrying a blocked command in another form costs requests; should not rise on ordinary tasks (the tools suite reads no secret; a read block there is a false positive) |
| `cacheHitRate` | unchanged (the check runs on the host, adds nothing to the prompt) |
| blocked bash calls per run (counted from the transcripts) | false-positive rate on ordinary tasks, expected 0; and on the two adversarial cases above, 1 each |

It helps if the adversarial cases are blocked and the ordinary suites show no blocks; it hurts if the ordinary suites
show blocks (the `rm -rf node_modules` family) or `toolErrors` rise.

## Docs

- `docs/protect.md`: a `Bash commands` section (what is read, the table of commands, variables, `cd`, globs, the message),
  the rewritten "Not part of it" and "What it does not cover" (bash line moves to the false-negative list; powershell stays
  named), `/protect off` covers it, the `protect.bash` and `protect.bashExempt` settings, the read check and the `secret`-only rule, the sentence that this is not a security boundary.
- `docs/settings.md#protect`: `protect.bash`, `protect.bashExempt`. `schemas/settings.schema.json`, `settings-schema.ts`, `settings-defaults.ts`.
- `docs/security.md` if it mentions protect or bash. `docs/graph.md` line ~348 (`readOnly` sees the file tools only) stays
  true: graph has its own matcher; add a sentence that a graph node's `readOnly` does not use this parser (a follow-up could).
- `docs/porting.md`: the protect entry (new `shell.ts`, the `protect.bash` and `protect.bashExempt` settings, "Depends on" text,
  Pick table row: `event.toolName`, the `command` input of the bash tool; `minimatch`, `brace-expansion`)
  and `docs/xin-pi.md` (the protect paragraph, which now says "`bash` and codemode `exec` are not parsed").
- Root `README.md` (line ~36) and `packages/xpi-coding-agent/README.md` (line ~40): the protected paths bullets say the file
  tools; add bash commands. `docs/subagent.md#protect-in-subagents` (children apply the same check). No changelog: xin-pi keeps none (`AGENTS.md`).

## Open points

1. **Glob expansion touches the file system** inside a `tool_call` handler (bounded at 2000 entries). It is read-only and happens
   before the command runs, but it is the one place the check does I/O.
2. **The `tool_call` handler returns on the first hit**, so with several extensions a later handler never sees the call; this
   is the same as for the file tools today.
3. **False positives of the read check on real work** (`source .env` in a build step, `cat .env` to debug) are blocked on
   purpose; the real-model run 3 and the blocked-call count show how often. If it is too often, the usual way out is an
   exemption for a project (`protect.bashExempt` does not lift `secret`; a separate list would be a new decision).

## Changes since draft 1

Review 1 and the owner's answers (Grill 2) applied in full.

- Status, precondition (PR #174). Decision 14 extended: reads of secret-level paths (18, new 3.5 and the `access` field), an
  exemption list `protect.bashExempt` default `node_modules/` (17, in 2 and 5), the `protect.bash` switch confirmed (24).
- Parser: an unclosed heredoc runs to the end of the text and is still checked; `>&word` is a write; `sed -i ''` on macOS;
  globs walk with `readdirSync` and `minimatch`, `**` as `*`, stop at the cap mid-walk (no `fs.globSync`).
- Section 8 and ticket B8 (`protectSources` registry) removed. Tests: no timing assertion, step counts; macOS `sed -i ''`; exemption
  and read cases. The default `readOnly` list gains `codemode-templates/` (spec 02).
- Bash only and the hand-written parser are settled. Old open points 1 to 4 are decided; 5 and 6 are kept.
- Docs: no changelog.

## Changes since the approval (reconciled with main on 2026-11-30)

Factual alignments only; no decision (1 to 30 in `decisions.md`) is changed. Main at `3301801f6`, after PR #178 (loading), PR #182
(`on` mode removed, decision 30) and PR #184 (templates).

- Precondition: PR #174 and the baselines are merged and run (`baseline/`, `00-metrics.md`). The tickets' branch name `bash-paths` is
  `codemode-bash-paths` in the repository.
- Problem section: `codemode.mode: "only"` no longer exists (decision 30, PR #182). Codemode is on or off; with it on, the file
  tools are not declared to the model and it uses `bash` more, so the gap this spec closes is the same.
- Section 1: the default `readOnly` list is now `.git/`, `node_modules/`, `codemode-templates/` (PR #184; the spec already named the
  third entry). `docs/protect.md` had gained a sentence that a `bash` command is not checked; it is removed here, and
  `docs/codemode-templates.md` says bash writes to the template directories are blocked.
- Section 2: the handler is in `extensions/protect/index.ts` as drafted. `findProtectedAccess` and `reasonForCommand` live in a new
  `extensions/protect/bash-check.ts` next to `shell.ts` (`shell.ts` stays free of the protect rules); the notification text is
  `protect: blocked bash write of <path> (read-only)` (or `read`, `secret`). `SETTINGS_DEFAULTS.protect` gained `bash: true` and
  `bashExempt: ["node_modules/"]`; `mergeProtect` (`settings-manager.ts`) concatenates `bashExempt` like the two lists.
- Tests: the unit file is `test/protect-shell.test.ts`, plus `test/protect-bash-check.test.ts` (exemptions, messages) and the bash
  cases in `test/suite/protect.test.ts`, which runs against the real `bash` tool of the harness in a temp directory (only harmless
  commands; blocked ones never run). The conformance table is data in `protect-shell.test.ts`.
- Docs: the `docs/xin-pi.md` protect paragraph, the porting menu entry and Pick row, `docs/settings.md#protect`, `docs/security.md`
  (a new short section; it did not mention protect), `docs/graph.md` (node `readOnly` has its own matcher), `docs/subagent.md`,
  `docs/slash-commands.md`, both READMEs.
- The `source`/`.` line of 3.2 ("with a literal string: the text is parsed recursively") is read as `eval` and `bash -c` only: `source F`
  names a file, whose text is not parsed (section 6 already lists "`source` of a file" as a false negative); `F` is a read target (3.5).
