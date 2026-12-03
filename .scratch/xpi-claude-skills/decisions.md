# xpi-claude-skills: decisions

Read the user's Claude Code skills in xpi. Research: `research/01-claude-skills.md`. The owner's answers to the grill of
2026-12-03, with the recommendations they accepted. Spec: `01-claude-skills.md`.

## Grill 1 (2026-12-03)

1. **Scope.** The user's `~/.claude/skills` plus the skills of enabled Claude Code plugins. Project `.claude/skills` comes
   later, behind project trust, and is not part of this feature. `~/.claude/skills/synced/` (claude.ai account skills) is
   never read.
2. **Setting.** A new core setting, default off, with a switch per source (user, plugins) and an `exclude` list by skill
   name. The concrete name and shape are a spec detail (spec proposes `claudeSkills: { user, plugins, exclude }`).
3. **Collisions.** Native xpi skills win over Claude ones; one startup diagnostic. Dedupe by real path already exists.
4. **Plugin skill names.** A plugin skill keeps its plain name. On a collision it falls back to `<plugin>-<name>` and the
   original name is noted in the description prefix. The name validator does not change.
5. **Plugin discovery.** `~/.claude/plugins/installed_plugins.json` (`installPath` is authoritative), honouring
   `enabledPlugins` in `~/.claude/settings.json`. The rule shape is read from omp's `claude-plugins` provider
   (`~/Developer/oh-my-pi`).
6. **Frontmatter.** Honour `user-invocable`, `when_to_use`, `argument-hint`. Substitute `$ARGUMENTS`, `$N`,
   `${CLAUDE_SKILL_DIR}`, `${CLAUDE_SESSION_ID}`, `${CLAUDE_PROJECT_DIR}`, `${CLAUDE_PLUGIN_ROOT}` in the `/skill:`
   expansion. Never implement `` !`cmd` `` injection. Warn once per skill for unsupported fields (`context: fork`, `hooks`,
   `model`, `paths`, `shell`, `disallowed-tools`, `effort`).
7. **Model reads SKILL.md itself.** The skill listing notes what `${CLAUDE_SKILL_DIR}` means for skills that use it. No
   `Skill` tool.
8. **System prompt.** When Claude skills are on, append one short paragraph: how to use a skill (read its SKILL.md or
   `/skill:<name>`) and Claude Code tool names mapped to xpi tools, generated from the existing map
   (`claude-tool-names.ts`), naming the tools that do not exist in xpi. Add a `Skill` tool only if a real Haiku check shows
   models ignore this.
9. **Command.** Stays `/skill:<name>`. No bare aliases.
10. **Validation warnings.** Warnings about foreign skills are aggregated into one line per source.
11. **No file watcher.** `/reload` re-reads.
12. **Manual links.** Docs suggest removing the 4 manual links in `~/.pi/agent/skills` once the switch is on.
13. **Docs, same PR.** `docs/skills.md` (new section with a fields table honoured/warned/ignored), `docs/settings.md`,
    the porting-guide menu entry (Linux reference platform), README if relevant.
14. **Acceptance.** A real Haiku check (a Claude-only skill is visible in the available skills and loaded by `read`;
    `/skill:` expansion with variables is correct) plus unit tests with fixtures (`synced/` excluded, a symlinked
    root-`SKILL.md` repo, plugin dirs from a fake `installed_plugins.json` + `enabledPlugins`, collisions).
15. **Process.** One implementation PR after the spec (it is small); the spec PR comes first.

Cache safety (owner's constraint): the skill list is part of the system prompt. It must be stable across a session and
change only on `/reload` or a new session. The tool-name paragraph is static text.

Approved by the owner on 2026-12-03 (after two independent Opus reviews of the spec).
