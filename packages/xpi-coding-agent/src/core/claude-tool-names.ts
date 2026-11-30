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
