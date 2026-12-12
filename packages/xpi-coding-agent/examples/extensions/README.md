# Extension Examples

Examples for [Extensions](../../docs/extensions.md). Run one with `xpi --extension <path>` or copy it to `~/.pi/agent/extensions/`.

| File | Description |
|------|-------------|
| `hello.ts` | Minimal custom tool (start here) |
| `custom-compaction.ts` | Replace the compaction summary with a custom model call |
| `git-merge-and-resolve.ts` | Command that merges and lets the model resolve conflicts |
| `input-transform-streaming.ts` | Input transform that streams a replacement message |
| `jev-router.ts` | Route a prompt to a model by content |
| `trigger-compact.ts` | Trigger compaction from an extension |
| `built-in-tool-renderer.ts` | Custom renderers for built-in tools |
| `minimal-mode.ts` | Collapse built-in tool output to one line |
| `plan-mode/` | Read-only planning mode with todo tracking |
| `subagent/` | Delegate tasks to subagents with isolated context |

Most of these exist because a test imports them; see [`docs/extensions.md`](../../docs/extensions.md) for the full API.
