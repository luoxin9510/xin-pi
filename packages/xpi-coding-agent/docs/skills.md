# Skills

Skills give Pi specialized instructions and supporting files for a particular kind of work. Pi advertises each available skill by name and description, then loads its full instructions only when the task calls for them.

Use a skill when a workflow needs more context than a prompt template but does not need a new executable integration point. Skills can bundle scripts, references, and assets alongside their instructions.

Pi implements the [Agent Skills specification](https://agentskills.io/specification). Most invalid fields produce warnings rather than stopping startup.

## Create a skill

A skill is a directory containing `SKILL.md`:

```text
pdf-tools/
├── SKILL.md
├── scripts/
│   └── extract.sh
├── references/
│   └── formats.md
└── assets/
    └── template.json
```

Start `SKILL.md` with frontmatter followed by direct instructions:

```markdown
---
name: pdf-tools
description: Extract text and tables from PDF files. Use when reading, converting, or inspecting PDFs.
---

# PDF tools

Read `references/formats.md` before converting a document. Run scripts relative to this skill directory.
```

The description determines when the model considers loading the skill. State both what the skill does and when it applies. Avoid descriptions such as “Helps with PDFs,” which do not provide enough routing information.

Use relative paths from the skill directory when referring to bundled files. Pi tells the model where the skill lives so it can resolve those paths.

## Understand how skills load

At startup, Pi scans configured skill locations and adds each skill’s name, description, and path to the system prompt. It does not add the full instructions.

When a task matches, the model reads `SKILL.md` and follows its instructions. This keeps detailed guidance out of context until it is needed. A model might fail to load a relevant skill, so use `/skill:name` when you need to force it.

Arguments after `/skill:name` are appended to the loaded instructions as a user request:

```text
/skill:pdf-tools extract report.pdf
```

Set `disable-model-invocation: true` in frontmatter when a skill should be available only through its explicit command. The `enableSkillCommands` [setting](settings.md) controls whether skill commands appear in interactive command discovery; manually entered `/skill:name` commands still work.

<a id="choose-where-it-loads"></a>

## Add it to Pi

Place the skill in your user or project skills directory. Directories containing `SKILL.md` are discovered recursively.

Pi also supports the Agent Skills locations `~/.agents/skills/` and `.agents/skills/`. Project `.agents/skills/` directories are discovered from the working directory through its ancestors, stopping at the repository root when one exists.

Pi accepts some standalone Markdown skills, but a directory containing `SKILL.md` is the portable form and should be preferred. See [Settings](settings.md#resources) and [Pi Packages](packages.md) for additional locations.

Project skills can instruct the model to run scripts or modify files. Review unfamiliar skills and their supporting files before granting project trust.

## Write portable frontmatter

The Agent Skills specification defines these fields:

| Field | Purpose |
|---|---|
| `name` | Command and display name |
| `description` | Routing description shown to the model |
| `license` | License name or bundled license file |
| `compatibility` | Environment requirements |
| `metadata` | Additional key-value metadata |
| `allowed-tools` | Experimental tool list. Pi reads it for `loadSkill` only, see [allowed-tools](#allowed-tools) |
| `disable-model-invocation` | Hide the skill from automatic model selection |

Names use lowercase letters, numbers, and hyphens, with no leading, trailing, or consecutive hyphens. They can contain at most 64 characters; descriptions can contain at most 1024.

Pi neither requires nor warns when the declared name differs from the parent directory. Other Agent Skills implementations may enforce that requirement, so matching names remain the portable choice.

Malformed `SKILL.md` files and declared skills without descriptions are not loaded. Name collisions keep the first discovered skill and produce a warning.

<a id="allowed-tools"></a>

## Declare the tools a skill uses

Pi reads `allowed-tools` to tell a codemode script which tools a skill uses. `await loadSkill(name)` in a [codemode](codemode.md#load-a-skill) script returns the skill's instructions with the signatures of those tools, so the model does not have to look them up. The field is written in Claude Code's spelling, a string split on whitespace and commas, or a YAML list:

```yaml
---
name: ticket-triage
description: Triage open tickets and report. Use when asked for a ticket summary.
allowed-tools: Read Bash(git:*) mcp__tickets__*
---
```

- Names map to pi's tools: `Read` to `read`, `Write` to `write`, `Edit` to `edit`, `Bash` to `bash`, `Grep` to `grep`, `Glob` to `find`, `LS` to `ls`, `WebSearch` to `web_search`, `WebFetch` to `web_fetch`. A name that starts with `mcp__` or is already a pi tool name is kept. The `subagent.toolMap` [setting](settings.md#subagents) is merged over the built-in map.
- An entry can also be a namespace (`mcp__tickets`, all its tools) or a pattern with `*` (`mcp__tickets__*`).
- A qualifier in parentheses (`Bash(git:*)`) is dropped: pi has no per-command rules, so the whole tool's signature is shown.
- An entry that maps to nothing registered in the session (`Task`, `TodoWrite`, a server that is not connected) is listed as not available. It is not an error.
- **The field grants and restricts nothing.** Claude Code treats it as a pre-approval. In pi it only decides which signatures `loadSkill` returns. The tools a script may call, [protect](protect.md), permissions and `--tools` are the same with or without it, and `/skill:name` and reading `SKILL.md` are unaffected.

<a id="ship-codemode-templates"></a>

## Ship codemode templates

A `codemode-templates/` directory next to `SKILL.md` holds [codemode templates](codemode-templates.md) that belong to the skill. Only a skill in its own directory (`<dir>/SKILL.md`) has one: a root-level `foo.md` skill shares its directory with other skills, so a `codemode-templates/` next to it is not read for it.

```text
ticket-triage/
├── SKILL.md
└── codemode-templates/
    ├── summarize.js            # templates.skill__ticket_triage.summarize
    └── mcp__tickets/
        └── triage.js           # attaches to the mcp__tickets server
```

Files directly in it are in the namespace `skill__<skill name as identifier>`. A subdirectory attaches to the namespace of that name, as in the other template directories. `loadSkill` lists the skill's templates, and the templates kept for each namespace the skill declares. Templates of a skill with `disable-model-invocation: true` are not loaded. Skills of an untrusted project are not loaded, so neither are their templates.

## Validate and share a skill

Run Pi from a location where the skill is discoverable, then inspect the startup diagnostics and `/skill:name` command. Run `/reload` after editing a skill during an active session.

Use a [Pi package](packages.md) to distribute one or more skills through npm or git. Keep environment setup inside the skill and declare any required runtime dependencies in the package.

For examples, see the [Anthropic skills collection](https://github.com/anthropics/skills) and [Pi skills collection](https://github.com/badlogic/pi-skills).
