# xin-pi

xin-pi is an independent fork of [pi](https://github.com/earendil-works/pi) by earendil-works (MIT). It is a minimal,
extensible coding agent harness: you adapt it with [extensions](packages/xpi-coding-agent/docs/extensions.md),
[skills](packages/xpi-coding-agent/docs/skills.md), [prompt templates](packages/xpi-coding-agent/docs/prompt-templates.md)
and [themes](packages/xpi-coding-agent/docs/themes.md), and use it [interactively](packages/xpi-coding-agent/docs/usage.md),
in [print or JSON mode](packages/xpi-coding-agent/docs/cli.md), over [RPC](packages/xpi-coding-agent/docs/rpc.md), or from
the [TypeScript SDK](packages/xpi-coding-agent/docs/sdk.md).

This is a personal project, made in my own time. I use it for two things: making games with
[Godot](https://godotengine.org/), and exploring how the pi agent works by changing it. It is not connected to any
company or employer.

What differs from pi: the command is `xpi`, packages are named `xpi-*` (only the CLI, `xpi-coding-agent`, is published
to npm), environment variables are `XPI_*`, and these built-in extensions are added:

- [codemode](packages/xpi-coding-agent/docs/codemode.md) on by default (or off, with direct tools): the description declares the core tools and gives every other namespace one line, frozen for the session, with late servers announced by a message.
- [codemode templates](packages/xpi-coding-agent/docs/codemode-templates.md): saved scripts that codemode scripts call as `templates.<namespace>.<name>(params)`, from user, project, skill and extension directories, saved with `/codemode-template save`; `loadSkill()` loads a skill with its templates and tools.
- [subagent](packages/xpi-coding-agent/docs/subagent.md): Claude Code-compatible agents called from codemode scripts
  (`Agent`, with structured output, worktree isolation, memory and names), a `fork` that starts with the whole
  conversation (`/subtask`), `SendMessage` to steer or continue one,
  background scripts, saved [workflows](packages/xpi-coding-agent/docs/subagent.md#workflows) run as `/name` or by the
  model (with relaunch from saved results, and pause), a built-in `/review` workflow (parallel read-only `reviewer`
  agents and a verifier return ranked findings for your uncommitted changes, a branch, a commit or a PR), and a panel and
  full-screen view to watch and talk to subagents.
- [relay](packages/xpi-coding-agent/docs/relay.md): the model `relay/auto`. A strong model explores, plans and reviews;
  a cheap one builds; the strong model reads a record of the result instead of the cheap one's transcript. Both work in
  one session, and every phase change and repair is an entry and a line on screen.
- [graph](packages/xpi-coding-agent/docs/graph.md): a flow as nodes and edges in a file, run with `/graph start`. The
  model can leave a node only by a declared edge, so a step cannot be skipped, and each node can have its own model.
  A check or a merge is a command node that xpi runs itself, an edge can ask for your approval, and a node can carry
  the commands it may not run and the paths it may not write. `/graph` shows what each visit of a node took and cost,
  while the graph runs and after it ended.
- `upstream`: `/upstream` reports what upstream pi has that is worth porting.
- `commit`: `/commit` drafts a commit message for the staged changes with a small model (setting `commit.model`,
  default `haiku`), opens it in an editor, and commits; hooks run and nothing is pushed or amended.
- [protect](packages/xpi-coding-agent/docs/protect.md): the file tools cannot read `.env` files and private keys or write
  `.git/` and `node_modules/`, and `bash` commands that write a protected path (`> .git/config`, `rm`, `cp`, `sed -i`) or read a
  secret (`cat .env`) are blocked before they run; your own gitignore patterns go in the `protect` setting, `/protect off`
  lifts it for a session. A guard against mistakes, not a security boundary. On by default.
- [memory](packages/xpi-coding-agent/docs/memory.md): long-term memory. Say "remember that ..." and a file is committed to
  a git store in `~/.pi/agent/memory/`, shown as one line with your quote, undoable with `/memory undo`; the next session starts
  with the index as one frozen message, so the prompt cache is not disturbed. A memory you told it must quote what you typed, and a small model checks that the quote supports it and that the memory is not a repeat of one you have;
  secrets and rules your `AGENTS.md` already holds are refused; a session that read web pages or an MCP server holds what it learned for your review. A memory that names a file that is gone, is past its review date or was doubted is marked in the index, one nobody confirms is archived, and `/memory tidy` proposes merges and removals you accept. `/memory` lists,
  edits, reviews and purges. On by default; `--no-memory` or `-builtin:memory` turns it off.
- [checks](packages/xpi-coding-agent/docs/checks.md): after a turn that changed something, runs the commands in the
  `checks.commands` setting (type checker, linter) and shows the model the errors that are new, before its next request.
  Off until you name commands.
- [web](packages/xpi-coding-agent/docs/web.md): `web_search`, `web_fetch`, `web_read` and `web_check` search the web and read pages, GitHub URLs and
  PDFs as text with no API key needed; private networks are refused unless `web.allow` lists them. Not registered under
  `--offline`; `-builtin:web` turns it off.
- [wait](packages/xpi-coding-agent/docs/wait.md): the model ends its run with `tools.wait` (until a time, or until a
  shell check passes) instead of sleeping or polling; it gets a note and goes on when the wait ends, and a closed
  session finds the wait again when it is reopened.
- [loop](packages/xpi-coding-agent/docs/loop.md): `/loop 5m <prompt>` runs a prompt again every interval inside the session,
  with its whole conversation; caps by default (1 minute, 1 loop, 24 hours, 100 runs), never steers into a turn, fires once
  for what a closed session missed, and only a person starts one. Fixed intervals, self-paced with `loop_next`, or until a shell command says stop (`--until`, `--while`); `-builtin:loop` turns it off.
- [xsession](packages/xpi-coding-agent/docs/roost.md#messages-between-sessions): `ListAgents` and `SendMessage` between
  this user's xpi sessions on one machine (foreground and background). A message arrives between tool calls or starts a
  turn, framed as a teammate's and never as the owner's, with its tag escaped everywhere else and loops stopped by limits
  and a hop count; `xsession.inbound` (`accept`, `hold`, `refuse`) and `/inbox` let you hold or refuse what comes in.
  On by default; `--no-xsession` or `-builtin:xsession` turns it off.

xin-pi does not merge upstream; changes are ported by hand. The full list is in [docs/xin-pi.md](docs/xin-pi.md).

## Getting started

Node.js 22.19 or newer. Install the published CLI:

```bash
npm install -g xpi-coding-agent
xpi
```

Each [GitHub Release](https://github.com/luoxin9510/xin-pi/releases) carries the source archive (with `SHA256SUMS`);
there are no standalone binaries since 2026-12-12. npm is published by hand and can be behind the latest release.

Or run it from source:

```bash
npm install
npm run build        # builds all packages from the committed model data (no network)
```

Run the built command from the checkout:

```bash
node packages/xpi-coding-agent/dist/bundle/cli.js        # or link it as `xpi`: cd packages/xpi-coding-agent && npm link
```

or run straight from TypeScript sources with the dev launcher, from any directory:

```bash
/path/to/xin-pi/xpi-test.sh
```

Inside xpi, run `/login` to connect a subscription or API key, then give it a task. The upstream installers
(`pi.dev/install.sh`, `npm i -g @earendil-works/...`, Nix) install upstream pi, not xin-pi, and do not apply here.
Configuration stays in the shared `~/.pi/agent` directory (override with `XPI_CODING_AGENT_DIR`).

## Packages

This monorepo contains the `xpi` CLI and its supporting libraries. All share one version; only `xpi-coding-agent` is
published to npm (it bundles the others).

| Package | Description |
|---------|-------------|
| **[xpi-telemetry](packages/xpi-telemetry)** | Vendor-neutral telemetry contracts, reference adapter, conformance tests, and typed schemas |
| **[xpi-ai](packages/xpi-ai)** | Unified multi-provider LLM API (OpenAI, Anthropic, Google, etc.) |
| **[xpi-agent-core](packages/xpi-agent-core)** | Agent runtime with tool calling and state management |
| **[xpi-coding-agent](packages/xpi-coding-agent)** | Interactive coding agent CLI |
| **[xpi-tui](packages/xpi-tui)** | Terminal UI library with differential rendering |
| **[xpi-codemode](packages/xpi-codemode)** | Sandboxed JavaScript execution where the only capability is calling injected tools |
| **[xpi-mcp](packages/xpi-mcp)** | Standalone Model Context Protocol client |
| **[xpi-schema](packages/xpi-schema)** | JSON Schema validation without eval (drafts 2020-12 and 7) |
| **[xpi-evals](packages/xpi-evals)** | Real-model evals (private, not published) |
| **[xpi-relay](packages/xpi-relay)** | Relay: a lead model plans and reviews, a worker model builds, in one session; the control flow, records and host interface (private, ships inside `xpi-coding-agent`; see [relay](packages/xpi-coding-agent/docs/relay.md)) |
| **[xpi-graph](packages/xpi-graph)** | Flow control by a graph: nodes and hard edges in one session; the file format, the checks at load, the state read from the session and the report of a run (private, ships inside `xpi-coding-agent`; see [graph](packages/xpi-coding-agent/docs/graph.md)) |
| **[xpi-web](packages/xpi-web)** | Web search and page fetch for xpi: the provider chain, page and PDF extraction, the private-network guard and the result store; forked from pi-web-access (private, ships inside `xpi-coding-agent`; see [web](packages/xpi-coding-agent/docs/web.md)) |
| **[xpi-roost](packages/xpi-roost)** | Background sessions: the roost daemon, PTY host, the hub, schedules and their library (private, ships inside `xpi-coding-agent`) |

## Permissions & Containerization

Pi does not include a built-in permission system for restricting filesystem, process, network, or credential access. By default, it runs with the permissions of the user and process that launched it.

If you need stronger boundaries, containerize or sandbox Pi. See [packages/xpi-coding-agent/docs/containerization.md](packages/xpi-coding-agent/docs/containerization.md) for three patterns:

- **Gondolin extension**: keep `pi` and provider auth on the host while routing built-in tools and `!` commands into a local Linux micro-VM.
- **Plain Docker**: run the whole `pi` process in a local container for simple isolation.
- **OpenShell**: run the whole `pi` process in a policy-controlled sandbox.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for project-specific rules (for both humans and agents).  

## Development

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
npm run build         # Build all packages from the committed model data (no network)
npm run refresh:model-data # Fetch upstream catalogs and regenerate the committed model data (needs network)
npm run check         # Lint, format, and type check
./test.sh            # Run tests (skips LLM-dependent tests without API keys)
./xpi-test.sh         # Run xpi from sources (can be run from any directory)
```

### Using local packages outside the monorepo

Build every public package into one coherent local artifact set:

```bash
npm run pack:packages -- --out .artifacts/pi-packages
```

This builds from the committed model data and does not use the network. Run
`npm run refresh:model-data` first to update that data.

Then configure an external project to consume one package and resolve all of
its Pi dependencies from the same artifact set. npm is the default:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package xpi-ai \
  --package xpi-agent-core
cd ../my-project
npm install --ignore-scripts
```

For a pnpm project, point `--consumer` at the workspace root:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package xpi-agent-core \
  --package-manager pnpm
cd ../my-project
pnpm install --ignore-scripts
```

Repeat `--package` for each direct dependency. The command updates the
consumer's `package.json` with content-addressed local `file:` references. It
writes transitive overrides to `package.json` for npm or `pnpm-workspace.yaml`
for pnpm. Keep the artifact directory available while installing or updating
the consumer. Re-run both commands after changing Pi source.

## Supply-chain hardening

We treat npm dependency changes as reviewed code changes.

- Direct external dependencies are pinned to exact versions. Internal workspace packages remain version-ranged.
- `.npmrc` sets `save-exact=true` and `min-release-age=2` to avoid same-day dependency releases during npm resolution.
- `package-lock.json` is the dependency ground truth. Pre-commit blocks accidental lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1` is set.
- Platform support is macOS and Linux; Windows-specific code in shared source is kept only to ease porting upstream commits.
- `npm run check` verifies pinned direct deps, native TypeScript import compatibility, and the generated coding-agent install lock.
- The upstream installer installed from `packages/xpi-coding-agent/install-lock/`, generated from the root lockfile, to pin transitive deps. The npm package does not pin transitive deps.
- Local release smoke tests (`npm run release:local`) build and pack with the same scripts the release workflow uses. npm is published by hand from the self-contained tarball `npm run xpi:pack` writes; publishing the package folder directly is refused.
- Local release installs and the documented npm install use `--ignore-scripts`. xpi does not update itself.
- CI installs with `npm ci --ignore-scripts`, and `npm run check:audit` runs `scripts/npm-audit.mjs` (`npm audit --omit=dev` with reviewed exceptions) locally; there is no scheduled GitHub audit workflow.
- Install lock generation has an explicit allowlist for dependency lifecycle scripts; new lifecycle-script deps fail checks until reviewed.

## License

MIT. Original copyright Mario Zechner (pi); additions by luoxin9510. See [LICENSE](LICENSE).
