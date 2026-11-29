// Turn a definition + call input + config into the child process spec (spec 5).

import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { mcpNamespace } from "xpi-mcp";
import { getAgentDir } from "../../config.ts";
import { findGitPaths } from "../../core/footer-data-provider.ts";
import type { McpServerConfig } from "../../core/mcp-servers.ts";
import { loadMcpConfig } from "../mcp/config.ts";
import type { Config } from "./config.ts";
import type { AgentDefinition } from "./definition.ts";
import { childInvocation } from "./invocation.ts";
import { newAgentId, subagentSessionDir } from "./sessions.ts";
import { findSkill } from "./skills.ts";
import { TEAM_TOOL_NAMES, teammatePrompt } from "./team-text.ts";
import { type WorktreeRef, worktreeCwd } from "./worktree.ts";

export interface CallInput {
	description: string;
	prompt: string;
	subagent_type?: string;
	model?: string;
	effort?: string; // a thinking level: an Effort, or "off" when continuing a stored conversation
	resume?: string;
	schema?: Record<string, unknown>; // a JSON Schema (type "object"): the child returns its result through StructuredOutput
}

export interface ParentContext {
	model?: string; // "provider/id" of the parent session
	thinking: string;
	cwd: string;
	trusted: boolean;
	sessionFile?: string; // undefined when the parent session is in memory
	sessionId: string;
}

export interface ChildSpec {
	command: string;
	args: string[]; // everything except the system prompt files and the prompt, which the runner adds
	env: Record<string, string>;
	cwd: string;
	// Two prompt-cache regions. `head` (--system-prompt) is the same text for every agent type; the child puts the
	// project context after it. `tail` (--system-prompt-tail) is this agent's own, volatile part and comes last.
	// A fork has none: its session holds main's system prompt.
	systemPrompt?: { head: string; tail: string };
	// Children with the same key send the same start of a request (tools, then the head and the project context), so
	// one can read what another wrote to the provider's prompt cache (stagger.ts).
	prefixKey: string;
	prompt: string;
	schema?: Record<string, unknown>; // the parameters of the child's StructuredOutput tool; the runner hands it over
	model: string;
	thinking: string;
	maxTurns?: number;
	agentId: string;
	warnings: string[];
	shutdownGraceMs?: number; // time after SIGTERM before SIGKILL (subagent.shutdownGraceMs)
	worktree?: WorktreeRef; // isolation: the child's cwd is its path; the exchange creates and settles it
	// A shadow-git sandbox: what to start instead of `command` (the sandbox's wrapper). Set by the exchange once the
	// sandbox exists; the runner calls it with the arguments it has built.
	launch?: (
		command: string,
		args: string[],
		env: NodeJS.ProcessEnv,
	) => { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv };
	teamPrompt?: string; // a teammate's frozen prompt section, to store in its meta file (team.ts)
}

// A teammate's launch (agent teams): which team and member it is, and its prompt section when it was written already
// (a continue reuses it, so the history stays cached).
export interface TeamLaunch {
	team: string; // the team's directory name
	dir: string;
	member: string;
	roster: string[]; // for the prompt of a first start
	prompt?: string;
}

// What the caller decided before resolving: the new agent's id (a worktree path needs it) and the worktree to run in.
export interface ResolveOptions {
	agentId?: string;
	worktree?: WorktreeRef;
	memoryRoot?: string; // project/local memory base: the main checkout (git root of the parent's cwd); default the parent's cwd
	claudeDir?: string; // user memory base, default ~/.claude (tests pass a temp dir)
	mcpServers?: string[]; // names of the configured MCP servers; default: read from mcp.json (tests pass a list)
	team?: TeamLaunch; // a teammate: it gets the team's tools, environment and prompt section
}

// The shared head must not name the agent, its directory or the date: those belong to the tail.
const HEAD_PROMPT =
	"You are a subagent: another agent handed you one task. Your role and instructions are in the <instructions> section at the end of this prompt.";
const CODEMODE_PROMPT = "Use the `codemode` tool for all tool calls, and put independent calls in one script.";

// The child's tool for a call with `schema` (registered by the subagent extension in the child, index.ts).
export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
// In the tail: it belongs to this call, and the head must stay the same with and without a schema.
const STRUCTURED_OUTPUT_PROMPT = `Finish by calling the \`${STRUCTURED_OUTPUT_TOOL}\` tool with your result; do not write the result as text.`;

const BUILTIN_TOOL_MAP: Record<string, string> = {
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

// permissionMode "plan": the tools an agent may have (intersected with its `tools` list). With an explicit --tools list
// no other tool registers, extension tools included, so a codemode script cannot reach them either. The child also
// runs with --no-mcp (no server starts, no MCP or resource tool); the exclusions are a second guard.
const PLAN_TOOLS = ["read", "grep", "find", "ls"];
const PLAN_EXCLUDED = ["write", "edit", "bash", "powershell", "mcp__*"];
const PLAN_PROMPT =
	"You are a read-only planning agent (permission mode plan): explore and report. You cannot change files or run commands; do not ask for tools that would.";

// Tools that would let a child spawn agents. Nesting is fixed at one level in v1.
const NESTING_TOOLS = ["Agent", "Task"];

function resolveModel(input: CallInput, def: AgentDefinition, config: Config, parent: ParentContext): string {
	// The parent model is used only for an explicit "inherit"; the default is config.defaultModel ("haiku").
	const choice = input.model ?? def.model ?? config.defaultModel;
	if (choice === "inherit") {
		if (!parent.model) throw new Error("the parent session has no model to inherit");
		return parent.model;
	}
	return config.models[choice] ?? choice;
}

// Map Claude Code tool names to pi names. undefined = no pi equivalent (or nesting).
function mapTool(name: string, toolMap: Record<string, string>): string | undefined {
	if (toolMap[name]) return toolMap[name];
	if (name.startsWith("mcp__")) return name;
	if (/^[a-z][a-z0-9_]*$/.test(name)) return name; // already a pi name
	return undefined;
}

// Claude Code's three memory directories; created here. `name` becomes a path segment.
// Whether a sandboxed child may be told this memory directory (`XPI_SUBAGENT_MEMORY_DIR`): not when the memory is
// read-only, and, inside a shadow-git sandbox, only the directory this process was given or one below it. Otherwise an
// agent file written in a sandbox (`memory: user`, another agent's name) would reach another agent's memory.
export function writableMemory(path: string | undefined, readOnly: MemoryReadOnly): path is string {
	if (path === undefined || readOnly) return false;
	if (!process.env.XPI_SG_SANDBOX) return true;
	const given = process.env.XPI_SUBAGENT_MEMORY_DIR;
	return given !== undefined && (path === given || path.startsWith(given.endsWith(sep) ? given : given + sep));
}

// The child's environment with `XPI_SUBAGENT_MEMORY_DIR` set to the agent's own memory directory (a sandboxed child may
// write there, builtin:shadow-git, and nowhere else in memory), or removed: what this process received is not the child's.
function withMemoryDir(env: Record<string, string>, dir: string | undefined): Record<string, string> {
	if (dir === undefined) delete env.XPI_SUBAGENT_MEMORY_DIR;
	else env.XPI_SUBAGENT_MEMORY_DIR = dir;
	return env;
}

export function memoryDir(def: AgentDefinition, parent: ParentContext, options: ResolveOptions): string {
	if (/[\\/]/.test(def.name) || def.name === "." || def.name === "..") {
		throw new Error(`agent name "${def.name}" cannot be used for memory: it must not contain a path separator`);
	}
	const root = options.memoryRoot ?? parent.cwd;
	const dir = {
		user: join(options.claudeDir ?? join(homedir(), ".claude"), "agent-memory", def.name),
		project: join(root, ".claude", "agent-memory", def.name),
		local: join(root, ".claude", "agent-memory-local", def.name),
	}[def.memory!];
	mkdirSync(dir, { recursive: true });
	return dir;
}

const MEMORY_MAX_LINES = 200;
const MEMORY_MAX_BYTES = 25_000;

// The head of MEMORY.md: the first 200 lines or 25000 bytes, whichever comes first (a cut character is dropped whole).
function memoryHead(dir: string, warnings: string[]): { text: string; cut: boolean } | undefined {
	let raw: Buffer;
	try {
		raw = readFileSync(join(dir, "MEMORY.md"));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT")
			warnings.push(`could not read ${join(dir, "MEMORY.md")} (${(err as Error).message}); treated as empty`);
		return undefined;
	}
	let text = raw.toString("utf8");
	let cut = false;
	const lines = text.split("\n");
	if (lines.length > MEMORY_MAX_LINES + (text.endsWith("\n") ? 1 : 0)) {
		text = lines.slice(0, MEMORY_MAX_LINES).join("\n");
		cut = true;
	}
	if (Buffer.byteLength(text) > MEMORY_MAX_BYTES) {
		text = Buffer.from(text).subarray(0, MEMORY_MAX_BYTES).toString("utf8").replace(/�+$/, "");
		cut = true;
	}
	return { text, cut };
}

// Why an agent's memory is read-only: a deny rule on Write or Edit, or permission mode plan.
type MemoryReadOnly = false | "denied" | "plan";

function memorySection(dir: string, readOnly: MemoryReadOnly, warnings: string[]): string {
	const head = memoryHead(dir, warnings);
	const note = `\n\n(MEMORY.md was truncated here: only its first ${MEMORY_MAX_LINES} lines or ${MEMORY_MAX_BYTES} bytes are shown. Read the file for the rest, and keep it shorter.)`;
	const body = head === undefined ? "MEMORY.md does not exist yet." : head.text.trimEnd() + (head.cut ? note : "");
	return [
		"# Persistent memory",
		`You have a persistent memory directory: ${dir}`,
		readOnly === "plan"
			? "This memory is read-only in plan mode: read it, do not change it."
			: readOnly
				? "Writing to this memory is not allowed for you: read it, do not change it."
				: [
						"It survives between your runs. Save what a later run would want to know (conventions, decisions, user preferences, where things are), not what the code already shows.",
						"Keep `MEMORY.md` there as a short index: one line per memory, pointing to a topic file in the same directory when it needs more. Update an existing memory instead of adding a duplicate, and remove what turned out wrong.",
					].join("\n"),
		"The start of MEMORY.md:",
		body,
	].join("\n");
}

// The MCP servers of the agent dir's mcp.json and, in a trusted project, the project's.
function configuredMcpServers(parent: ParentContext): string[] {
	return loadMcpConfig({ agentDir: getAgentDir(), cwd: parent.cwd, projectTrusted: parent.trusted }).servers.map(
		(s) => s.name,
	);
}

// Whether the session runs the built-in MCP extension, which children have too (same settings); set at session start.
let builtinMcp = true;
export function setBuiltinMcp(loaded: boolean): void {
	builtinMcp = loaded;
}

// Every tool of a server, as the MCP extension names them (mcp__<server>__<tool>, other characters become "_").
const serverTools = (server: string) => `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__*`;

function resolveTools(
	def: AgentDefinition,
	config: Config,
	codemode: boolean,
	structured: boolean,
	configured: () => string[], // the configured MCP server names, read only when needed (`mcpServers`, direct tools)
	trusted: boolean,
	team = false, // a teammate: the team's tools are added to every tool list and never excluded
): {
	args: string[];
	mcpConfig?: string;
	warnings: string[];
	memoryReadOnly: MemoryReadOnly;
	teamCodemode: boolean; // the team's tools have codemode exposure (the child has codemode); else they are direct tools
} {
	const toolMap = { ...BUILTIN_TOOL_MAP, ...config.toolMap };
	const warnings: string[] = [];

	const map = (names: string[]) => {
		const out: string[] = [];
		for (const name of names) {
			if (NESTING_TOOLS.includes(name)) continue;
			if (team && TEAM_TOOL_NAMES.includes(name)) continue; // always there: neither listed nor denied by the file
			const mapped = mapTool(name, toolMap);
			if (mapped === undefined) warnings.push(`tool "${name}" has no pi equivalent`);
			else if (!out.includes(mapped)) out.push(mapped);
		}
		return out;
	};

	// `Bash(git push *)` in a deny list removes the whole tool: pi has no per-command rules.
	const deny = map((def.disallowedTools ?? []).map((t) => t.replace(/\(.*\)$/, "").trim()));
	if (def.permissionMode === "plan") return planTools(def, codemode, structured, deny, map, warnings, team);
	const args: string[] = [];
	// Memory needs Read, Write and Edit; a deny rule on Write or Edit keeps them off and makes the memory read-only.
	const memoryTools = def.memory ? map(["Read", "Write", "Edit"]) : [];
	const memoryReadOnly: MemoryReadOnly =
		!!def.memory && memoryTools.slice(1).some((t) => deny.includes(t)) ? "denied" : false;
	if (memoryReadOnly) {
		const widened = (def.disallowedTools ?? []).filter(
			(t) => t.includes("(") && memoryTools.slice(1).includes(map([t.replace(/\(.*\)$/, "").trim()])[0]),
		);
		warnings.push(
			`memory "${def.memory}" is read-only: disallowedTools denies Write or Edit, so both are removed` +
				(widened.length > 0
					? ` (${widened.map((t) => `"${t}"`).join(", ")} denies the whole tool: pi has no per-path rules)`
					: ""),
		);
		for (const t of memoryTools.slice(1)) if (!deny.includes(t)) deny.push(t); // Write and Edit go together
	}
	// `mcpServers`: the agent gets the tools of the servers it names, and no other server's.
	let servers: string[] | undefined;
	let otherServers: string[] = [];
	let mcpConfig: string | undefined;
	let teamCodemode = codemode;
	if (def.mcpServers !== undefined) {
		const known = configured();
		const inline = inlineServers(def, known, trusted, warnings);
		const isInline = (name: string) => Object.hasOwn(inline, name);
		const skipped = Object.keys(def.inlineMcpServers ?? {}).filter((name) => !isInline(name));
		servers = def.mcpServers.filter((name) => isInline(name) || (known.includes(name) && !skipped.includes(name)));
		otherServers = known.filter((name) => !servers!.includes(name));
		for (const name of def.mcpServers) {
			if (!known.includes(name) && !isInline(name) && !skipped.includes(name)) {
				warnings.push(`mcpServers: server "${name}" is not configured in mcp.json`);
			}
		}
		// The child adds them after its mcp.json: one with a configured server's name replaces that server.
		if (Object.keys(inline).length > 0) mcpConfig = JSON.stringify({ mcpServers: inline });
	}
	if (def.tools !== undefined) {
		const listed = [...map(def.tools), ...(servers ?? []).map(serverTools)];
		const extra = (memoryReadOnly ? memoryTools.slice(0, 1) : memoryTools).filter((t) => !listed.includes(t));
		const allow = [...listed, ...extra].filter((t) => !deny.includes(t));
		if (allow.length === 0 && !team) throw new Error(`agent "${def.name}" has no usable tools`);
		const selected = codemode ? ["codemode", ...allow.filter((t) => t !== "codemode")] : allow;
		args.push(
			"--tools",
			[...selected, ...(team ? TEAM_TOOL_NAMES : []), ...(structured ? [STRUCTURED_OUTPUT_TOOL] : [])].join(","),
		);
		// A --tools list does not drop MCP tools unless an entry starts with mcp__; an agent must not get unlisted ones.
		if (!allow.some((t) => t.startsWith("mcp__"))) deny.push("mcp__*");
	} else {
		// codemode is one of the child's default tools. A child on direct tools takes it out. When the child has MCP
		// servers it is only taken out of the selection: the child's MCP extension turns it on again for servers whose
		// tools are reachable only from scripts. Without servers it is excluded, so nothing can turn it on.
		const hasServers = servers !== undefined ? servers.length > 0 : configured().length > 0;
		// A server's tools reachable only from scripts turn codemode back on in the child: the team's tools are then
		// codemode tools too.
		teamCodemode = codemode || hasServers;
		const changes = [
			...(codemode ? ["+codemode"] : hasServers ? ["-codemode"] : []),
			...(team ? TEAM_TOOL_NAMES.map((t) => `+${t}`) : []),
			...(structured ? [`+${STRUCTURED_OUTPUT_TOOL}`] : []),
		];
		if (changes.length > 0) args.push("--tools", changes.join(","));
		if (!codemode && !hasServers) deny.push("codemode");
		// No tool list to add to: the servers it does not name are taken away instead (all of MCP when it names none).
		if (servers !== undefined) deny.push(...(servers.length === 0 ? ["mcp__*"] : otherServers.map(serverTools)));
	}
	if (deny.length > 0) args.push("--exclude-tools", deny.join(","));
	return { args, ...(mcpConfig ? { mcpConfig } : {}), warnings, memoryReadOnly, teamCodemode };
}

// permissionMode "plan": an explicit --tools list from PLAN_TOOLS (the agent's `tools` narrow it; memory adds `read`,
// as for a read-only memory elsewhere), the write, shell and MCP tools excluded, and codemode excluded unless the child
// is codemode-only (a second guard: it is not in the list). `disallowedTools` still applies.
function planTools(
	def: AgentDefinition,
	codemode: boolean,
	structured: boolean,
	deny: string[],
	map: (names: string[]) => string[],
	warnings: string[],
	team: boolean,
): { args: string[]; warnings: string[]; memoryReadOnly: MemoryReadOnly; teamCodemode: boolean } {
	const listed = def.tools === undefined ? PLAN_TOOLS : map(def.tools).filter((t) => PLAN_TOOLS.includes(t));
	const wanted = def.memory && !listed.includes("read") ? ["read", ...listed] : listed;
	const allow = wanted.filter((t) => !deny.includes(t));
	if (allow.length === 0 && !team) throw new Error(`agent "${def.name}" has no usable tools`);
	const selected = [
		...(codemode ? ["codemode"] : []),
		...allow,
		...(team ? TEAM_TOOL_NAMES : []),
		...(structured ? [STRUCTURED_OUTPUT_TOOL] : []),
	];
	const excluded = [
		...deny.filter((t) => !PLAN_EXCLUDED.includes(t)),
		...PLAN_EXCLUDED,
		...(codemode ? [] : ["codemode"]),
	];
	return {
		args: ["--tools", selected.join(","), "--exclude-tools", [...new Set(excluded)].join(","), "--no-mcp"],
		warnings,
		memoryReadOnly: def.memory ? "plan" : false,
		teamCodemode: codemode,
	};
}

// The agent's `extensions`, by the trust rule of inline MCP servers: a project agent file's load only in a trusted
// project (they run code), those of user files, `--agents` and built-ins always. An agent whose extensions cannot
// load does not run: they may be its guards, and it must not run unguarded (as with --strict-extensions).
function childExtensions(def: AgentDefinition, trusted: boolean): string[] {
	const entries = def.extensions ?? [];
	if (entries.length > 0 && def.scope === "project" && !trusted) {
		throw new Error(
			`agent "${def.name}" has extensions, which a project agent file can load only in a trusted project`,
		);
	}
	return entries;
}

// The agent's inline MCP servers the child may start. A project agent file's load only in a trusted project, as Claude
// Code does for the folder an agent file came from (a repository would otherwise run commands of its choosing). A name
// that collides with another server only in the tool namespace (`a-b` and `a_b`) is skipped: the two would share tools.
function inlineServers(
	def: AgentDefinition,
	configured: string[],
	trusted: boolean,
	warnings: string[],
): Record<string, McpServerConfig> {
	const entries = Object.entries(def.inlineMcpServers ?? {});
	if (entries.length === 0) return {};
	const names = entries.map(([name]) => `"${name}"`).join(", ");
	// The child takes them with the built-in MCP extension's --mcp-config. Without it (`-builtin:mcp` in the
	// `extensions` setting, or an extension that replaces it) the flag would be unknown and the child would not start.
	if (!builtinMcp) {
		warnings.push(
			`mcpServers: inline server${entries.length === 1 ? "" : "s"} ${names} skipped: the built-in MCP extension is not loaded`,
		);
		return {};
	}
	if (def.scope === "project" && !trusted) {
		warnings.push(
			`mcpServers: inline server${entries.length === 1 ? "" : "s"} ${names} skipped: the project is not trusted`,
		);
		return {};
	}
	const accepted = new Map<string, McpServerConfig>();
	for (const [name, config] of entries) {
		const clash = [...configured, ...accepted.keys()].find(
			(other) => other !== name && mcpNamespace(other) === mcpNamespace(name),
		);
		if (clash) {
			warnings.push(`mcpServers: inline server "${name}" skipped: it conflicts with "${clash}"`);
			continue;
		}
		accepted.set(name, config);
	}
	return Object.fromEntries(accepted);
}

// `parentCwd` is where skills are looked up; `cwd` is the child's working directory (a worktree when isolated).
function buildSystemPrompt(
	def: AgentDefinition,
	parentCwd: string,
	cwd: string,
	now: Date,
	codemode: boolean,
	structured: boolean,
	memory?: string,
	team?: string, // a teammate's frozen prompt section
): { head: string; tail: string; warnings: string[] } {
	const parts = [def.prompt];
	const warnings: string[] = [];
	for (const name of def.skills ?? []) {
		const text = findSkill(name, parentCwd);
		if (text === undefined) warnings.push(`skill "${name}" not found`);
		else parts.push(`# Skill: ${name}\n\n${text.trim()}`);
	}
	if (memory) parts.push(memory);
	if (team) parts.push(team);
	parts.push(
		[
			"# Environment",
			`Working directory: ${cwd}`,
			`Platform: ${process.platform}`,
			`Date: ${now.toISOString().slice(0, 10)}`,
		].join("\n"),
	);
	if (def.permissionMode === "plan") parts.push(PLAN_PROMPT);
	if (structured) parts.push(STRUCTURED_OUTPUT_PROMPT);
	const head = codemode ? `${HEAD_PROMPT}\n\n${CODEMODE_PROMPT}` : HEAD_PROMPT;
	return { head, tail: parts.join("\n\n"), warnings };
}

export function resolveChild(
	def: AgentDefinition,
	input: CallInput,
	config: Config,
	parent: ParentContext,
	options: ResolveOptions = {},
): ChildSpec & { systemPrompt: { head: string; tail: string } } {
	const model = resolveModel(input, def, config, parent);
	const thinking = input.effort ?? def.effort ?? parent.thinking;
	const codemode = config.childCodemode === "only" && def.codemode !== false;
	const structured = input.schema !== undefined;
	const tools = resolveTools(
		def,
		config,
		codemode,
		structured,
		() => options.mcpServers ?? configuredMcpServers(parent),
		parent.trusted,
		options.team !== undefined,
	);
	const extensions = childExtensions(def, parent.trusted);
	const cwd = options.worktree ? worktreeCwd(options.worktree) : parent.cwd;
	const memoryPath = def.memory ? memoryDir(def, parent, options) : undefined;
	const memory = memoryPath ? memorySection(memoryPath, tools.memoryReadOnly, tools.warnings) : undefined;
	const teamPrompt = options.team
		? (options.team.prompt ?? teammatePrompt(options.team.team, options.team.member, options.team.roster))
		: undefined;
	const system = buildSystemPrompt(def, parent.cwd, cwd, new Date(), codemode, structured, memory, teamPrompt);
	const teamTools = tools.teamCodemode ? "codemode" : "direct";

	// A resume id was already checked by storedAgent().
	const agentId = input.resume ?? options.agentId ?? newAgentId();
	const session = parent.sessionFile
		? ["--session-dir", subagentSessionDir(parent), "--session-id", agentId]
		: ["--no-session"];

	const invocation = childInvocation(config.piCommand);
	const args = [
		...invocation.args,
		"--mode",
		"rpc",
		"--model",
		model,
		"--thinking",
		thinking,
		...tools.args,
		...(tools.mcpConfig ? ["--mcp-config", tools.mcpConfig] : []),
		// The agent's own extensions. --strict-extensions: one that cannot load stops the child (a `failed` result)
		// instead of running a guarded agent without its guard.
		...extensions.flatMap((e) => ["-e", e]),
		...(extensions.length > 0 ? ["--strict-extensions"] : []),
		...(def.omitClaudeMd ? ["--no-context-files"] : []),
		parent.trusted ? "--approve" : "--no-approve",
		...session,
	];

	return {
		command: invocation.command,
		args,
		// A codemode-only child gets `codemode` in mode "only" from the subagent extension itself (index.ts).
		env: withMemoryDir(
			{
				...(process.env as Record<string, string>),
				XPI_SUBAGENT_DEPTH: "1",
				...(codemode ? { XPI_SUBAGENT_CHILD_CODEMODE: "only" } : {}),
				...(options.team
					? {
							XPI_TEAM: options.team.team,
							XPI_TEAM_MEMBER: options.team.member,
							XPI_TEAM_DIR: options.team.dir,
							XPI_TEAM_TOOLS: teamTools,
						}
					: {}),
			},
			writableMemory(memoryPath, tools.memoryReadOnly) ? memoryPath : undefined,
		),
		cwd,
		systemPrompt: { head: system.head, tail: system.tail },
		prefixKey: [
			model,
			...tools.args,
			tools.mcpConfig ?? "", // the servers' tools are declared before the system prompt
			extensions.join("\n"), // and so are the tools extensions register
			def.omitClaudeMd ? "no context files" : "",
			system.head,
			findGitPaths(parent.cwd)?.repoDir ?? parent.cwd, // the same for a child in a worktree of this checkout
			structured ? JSON.stringify(input.schema) : "", // the tool's parameters come before the system prompt
			options.team ? `team tools: ${TEAM_TOOL_NAMES.join(",")} ${teamTools}` : "", // so do the team's (not the member's name)
		].join("\0"),
		prompt: input.prompt,
		...(structured ? { schema: input.schema } : {}),
		model,
		thinking,
		maxTurns: def.maxTurns,
		agentId,
		warnings: [...tools.warnings, ...system.warnings],
		shutdownGraceMs: config.shutdownGraceMs,
		worktree: options.worktree,
		...(teamPrompt !== undefined ? { teamPrompt } : {}),
	};
}
