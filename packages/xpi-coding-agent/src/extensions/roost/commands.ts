/**
 * T18 (decision 4): xpi's slash commands and how the hub's peek runs each in a background session. The table is
 * builtin:roost's because it knows xpi; xpi-roost only knows the classes. `test/roost-commands.test.ts` fails when a
 * command in `BUILTIN_SLASH_COMMANDS` or one a built-in extension registers has no row, so a new command cannot be
 * forgotten.
 *
 * - hub: the hub has its own (model, thinking, name, compact).
 * - screen: runs and shows something; the peek types it into the session and shows its screen.
 * - picker: opens a picker, a dialog or a screen; the peek types it in and attaches.
 * - confirm: ends the session (asked twice).
 * - reply: sent to the session as a reply; its worker runs it like a typed prompt.
 */

import type { BuiltinCommand } from "xpi-roost/hub";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";

type How = Pick<BuiltinCommand, "how" | "args" | "argumentHint">;

/** xpi's own commands (BUILTIN_SLASH_COMMANDS), which a session's worker never sees: the editor runs them. */
const CORE: Record<string, How> = {
	settings: { how: "picker" },
	model: { how: "hub", args: "optional" },
	tree: { how: "picker" },
	thinking: { how: "hub", args: "optional" },
	"scoped-models": { how: "picker" },
	export: { how: "screen", args: "optional" },
	import: { how: "picker", args: "required", argumentHint: "<file>" },
	share: { how: "picker" },
	bug: { how: "picker", args: "optional" },
	copy: { how: "screen" },
	name: { how: "hub", args: "optional" },
	session: { how: "screen" },
	changelog: { how: "screen" },
	hotkeys: { how: "screen" },
	fork: { how: "picker" },
	clone: { how: "screen" },
	trust: { how: "picker" },
	login: { how: "picker", args: "optional" },
	logout: { how: "picker" },
	new: { how: "screen" },
	compact: { how: "hub", args: "optional" },
	continue: { how: "reply" },
	resume: { how: "picker" },
	reload: { how: "screen" },
	quit: { how: "confirm" },
};

/**
 * The commands xpi's built-in extensions register, by what each does:
 * - /memory (list, show, edit, undo, review, restore, tidy, promote, adopt) asks or opens an editor in the session: picker.
 * - /commit asks to confirm the message, /mcp (bare) and /llama open their managers, /workflows and /subagents (bare)
 *   open a list, /tasks opens the agent team's task overlay, /agents opens the hub inside the session: picker.
 * - /restart is the hub's own in a peek (it asks the daemon to restart that session): hub.
 * - /inbox lists the session's held, dropped and sent messages or releases or refuses held ones: a notice on the
 *   session's screen: screen.
 * - /codemode-template save asks in the session (an editor, a few questions), so a peek shows the session's screen;
 *   /relay only says where the work stands, /protect shows or switches the protected paths, /wait shows or cancels the
 *   pending wait (a notice on the session's screen): screen.
 * - /handover, /handback, /subtask, /upstream, /graph (start begins the first node's turn) and the built-in /review
 *   workflow start or steer work: reply.
 */
export const EXTENSION_COMMANDS: Record<string, How & { description: string; argumentHint?: string }> = {
	commit: { how: "picker", args: "optional", description: "Draft a commit message and commit after you confirm it" },
	mcp: { how: "picker", args: "optional", description: "Manage MCP servers" },
	llama: { how: "picker", description: "Manage llama.cpp router models" },
	workflows: { how: "picker", description: "Saved workflows and this session's workflow runs" },
	subagents: { how: "picker", args: "optional", description: "This session's subagents" },
	tasks: { how: "picker", description: "The agent team's task list" },
	agents: { how: "picker", description: "The hub, inside the session" },
	restart: {
		how: "hub",
		args: "optional",
		description: "Restart on the installed build (all: the service and every session)",
	},
	inbox: {
		how: "screen",
		args: "optional",
		argumentHint: "show <id> | release <id|all> | refuse <id|all>",
		description: "Messages from other sessions: held, dropped and sent; release or refuse held ones",
	},
	relay: { how: "screen", description: "Relay: who has the work, the round and the two models" },
	graph: {
		how: "reply",
		args: "optional",
		argumentHint: "--json | start <name> | goto <node> | stop",
		description: "Flow control by a graph: the report of the last run, start a graph, jump to a node or stop it",
	},
	protect: {
		how: "screen",
		args: "optional",
		argumentHint: "off | on",
		description: "Show the protected paths, or turn the protection off or on for this session",
	},
	memory: {
		how: "picker",
		args: "optional",
		argumentHint:
			"list | show <name> | edit <name> | undo [<commit>] | log [n] | purge <layer/name> | review | restore <layer/name> | tidy | promote <name> | adopt",
		description:
			"Long-term memory: list, show, edit, undo, log, purge, review pending and stale items, restore an archived memory, tidy (propose merges and removals), promote a memory to AGENTS.md, adopt an old project layer",
	},
	wait: {
		how: "screen",
		args: "optional",
		argumentHint: "cancel",
		description: "Show the pending wait, or end it without starting a run",
	},
	loop: {
		how: "screen",
		args: "optional",
		argumentHint: "<interval> <prompt> | list | stop",
		description:
			"Run a prompt again on an interval in this session, list loops, or stop one; the peek shows the notice",
	},
	"codemode-template": {
		how: "screen",
		args: "optional",
		argumentHint: "save [name] [--project] [--namespace <ns>] | list",
		description: "Save a codemode script of this session as a template, or list the templates",
	},
	handover: { how: "reply", args: "optional", description: "Relay: give the work to the worker model now" },
	handback: { how: "reply", description: "Relay: wake the lead now" },
	subtask: { how: "reply", args: "required", argumentHint: "<task>", description: "Start a fork for a side task" },
	upstream: { how: "reply", description: "Compare upstream pi with xin-pi and write a report" },
	review: { how: "reply", args: "optional", description: "Review a diff with parallel reviewers (workflow)" },
};

/** The table the hub gets: xpi's own commands with their descriptions, then the built-in extensions'. */
export function builtinCommands(): BuiltinCommand[] {
	const out: BuiltinCommand[] = [];
	for (const c of BUILTIN_SLASH_COMMANDS) {
		const row = CORE[c.name];
		if (!row) continue; // the test fails first
		out.push({
			name: c.name,
			description: c.description,
			...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
			...row,
		});
	}
	for (const [name, row] of Object.entries(EXTENSION_COMMANDS)) out.push({ name, ...row });
	return out;
}

/** The names of xpi's own commands with no row (the test asserts none). */
export function unclassifiedCore(): string[] {
	return BUILTIN_SLASH_COMMANDS.map((c) => c.name).filter((n) => !CORE[n]);
}
