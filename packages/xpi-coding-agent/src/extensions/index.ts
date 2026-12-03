import type { InlineExtension } from "../core/extensions/types.ts";
import checksExtension from "./checks/index.ts";
import codemodeExtension from "./codemode/index.ts";
import commitExtension from "./commit/index.ts";
import graphExtension from "./graph/index.ts";
import llamaExtension from "./llama/index.ts";
import loopExtension from "./loop/index.ts";
import mcpExtension from "./mcp/index.ts";
import memoryExtension from "./memory/index.ts";
import protectExtension from "./protect/index.ts";
import relayExtension from "./relay/index.ts";
import roostExtension from "./roost/index.ts";
import subagentExtension from "./subagent/index.ts";
import toolSearchExtension from "./tool-search/index.ts";
import upstreamExtension from "./upstream/index.ts";
import waitExtension from "./wait/index.ts";
import webExtension from "./web/index.ts";
import xsessionExtension from "./xsession/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "llama.cpp", factory: llamaExtension, builtin: true },
	// Replaceable: an extension that registers `codemode`, `tool_search`, or `/mcp` (such as a third-party
	// MCP extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
	// Not replaceable: subagent must never be silently dropped. Disable it with `-builtin:subagent`.
	{ name: "subagent", factory: subagentExtension, builtin: true },
	// Not replaceable. Messages between this user's xpi sessions (`ListAgents`, the session branch of `SendMessage`, `/inbox`).
	// Before relay: the relay's context handler replaces the message list with a quote, so xsession's escape must run
	// first. Disable it with `-builtin:xsession` (or `--no-xsession`, `xsession.enabled: false`).
	{ name: "xsession", factory: xsessionExtension, builtin: true },
	// Not replaceable. Disable it with `-builtin:relay`.
	{ name: "relay", factory: relayExtension, builtin: true },
	// Not replaceable. Waits that do not hold a process (`tools.wait`, `/wait`). Before graph: graph reads the wait it
	// writes at the end of a run. Disable it with `-builtin:wait`.
	{ name: "wait", factory: waitExtension, builtin: true },
	// Not replaceable. `/loop`: a prompt run again and again inside this session (fixed intervals; self-paced and
	// `--until` come later). After wait: it holds its ticks while a wait is pending. Disable it with `-builtin:loop`
	// (or `loop.enabled: false`).
	{ name: "loop", factory: loopExtension, builtin: true },
	// Not replaceable. Flow control by a graph (`/graph`, the `graph/auto` model). It does nothing until `/graph start`.
	// Disable it with `-builtin:graph`.
	{ name: "graph", factory: graphExtension, builtin: true },
	// Not replaceable. Disable it with `-builtin:upstream`.
	{ name: "upstream", factory: upstreamExtension, builtin: true },
	// Not replaceable. Disable it with `-builtin:commit`.
	{ name: "commit", factory: commitExtension, builtin: true },
	// Not replaceable. Runs the `checks.commands` settings after a turn that changed something. Off without commands.
	// Disable it with `-builtin:checks`.
	{ name: "checks", factory: checksExtension, builtin: true },
	// Not replaceable. Blocks the file tools from reading secrets and writing protected paths (the `protect` settings).
	// On by default. Disable it with `-builtin:protect`.
	{ name: "protect", factory: protectExtension, builtin: true },
	// Not replaceable. Long-term memory: the `memory` codemode namespace, the frozen index message, `/memory`. On by default.
	// Disable it with `-builtin:memory` (or `memory.enabled: false`); `--no-memory` turns it off for one run.
	{ name: "memory", factory: memoryExtension, builtin: true },
	// Not replaceable. Background sessions (xpi roost): the session write lock, `--bg`, the worker role in a session the
	// daemon runs. Disable it with `-builtin:roost`.
	{ name: "roost", factory: roostExtension, builtin: true },
	// Replaceable: an extension that registers `web_search`, `web_fetch` or `web_read` (such as pi-web-access, which also
	// registers `web_search`) takes over instead of failing on a duplicate name. Not registered under --offline. Disable
	// it with `-builtin:web`.
	{ name: "web", factory: webExtension, replaceable: true, builtin: true },
];
