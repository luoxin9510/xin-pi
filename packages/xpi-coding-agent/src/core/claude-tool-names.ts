// Claude Code tool names and their pi equivalents. Shared by the subagent extension (tools lists) and skills (`allowed-tools`).

export const BUILTIN_TOOL_MAP: Record<string, string> = {
	Read: "read",
	Write: "write",
	Edit: "edit",
	Bash: "bash",
	Grep: "grep",
	Glob: "find",
	LS: "ls",
	// builtin:web (spec 01, section 8). When that extension is off the tools do not exist and the child runs without them.
	WebSearch: "web_search",
	WebFetch: "web_fetch",
};

// Map Claude Code tool names to pi names. undefined = no pi equivalent (or nesting).
function mapTool(name: string, toolMap: Record<string, string>): string | undefined {
	if (toolMap[name]) return toolMap[name];
	if (name.startsWith("mcp__")) return name;
	if (/^[a-z][a-z0-9_]*$/.test(name)) return name; // already a pi name
	return undefined;
}

/** A pi tool name for a Claude Code one, or undefined when there is none. `extraMap` (`subagent.toolMap`) wins over the built-in map. */
export function mapClaudeToolName(name: string, extraMap: Record<string, string> = {}): string | undefined {
	return mapTool(name, { ...BUILTIN_TOOL_MAP, ...extraMap });
}

/** Claude Code tools that have no equivalent here. No key of `BUILTIN_TOOL_MAP`. */
export const CLAUDE_ONLY_TOOLS: readonly string[] = [
	"AskUserQuestion",
	"TaskCreate",
	"TaskUpdate",
	"TaskList",
	"TaskOutput",
	"TaskStop",
	"TodoWrite",
	"BashOutput",
	"KillShell",
	"Skill",
	"NotebookEdit",
	"ExitPlanMode",
];

/**
 * The part of the system-prompt paragraph for Claude Code skills that explains tool names, generated from
 * `BUILTIN_TOOL_MAP` and `CLAUDE_ONLY_TOOLS`. Static: the same text in every session.
 */
export function claudeToolNamesParagraph(): string {
	const mapping = Object.entries(BUILTIN_TOOL_MAP)
		.map(([claude, pi]) => `${claude} = ${pi}`)
		.join(", ");
	return `Claude Code tool names in skills mean: ${mapping}. These Claude Code tools do not exist here: ${CLAUDE_ONLY_TOOLS.join(", ")}; do the step another way or ask the user in plain text. Task and Agent mean the Agent tool, and SendMessage the SendMessage tool, when they are available; WebSearch and WebFetch only when the web tools are on.`;
}
