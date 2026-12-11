# Codemode

The `codemode` tool lets the model write a JavaScript script that calls pi's other tools and runs non-LLM models, such as decision models and image models. Only the script's output reaches the model, so a script can run calls in parallel and filter large results before the model sees them. It is one of the default tools; to turn it off, see [Enable codemode](cli.md#enable-codemode).

## Scripts

The tool input is raw JavaScript source, not JSON and not a markdown code fence. It runs as the body of an async function in a QuickJS sandbox, so top-level `await` and `return` work. The sandbox has no Node APIs, file system, network, or timers; scripts reach the outside world only through tools and `models`. A script that writes Node anyway (`require(...)`, `process`, `fs`, `Buffer`, `fetch`, `setTimeout`) fails with a `ReferenceError`, and the error text ends with one line that says what to use instead (`tools.read`, `tools.write`, `tools.bash`).

A script may start with an options line. It must be the first line; an options line anywhere else fails the call before the script runs:

```js
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
```

- `max_output_tokens` (default 10000) limits the output. Longer output keeps its start and end, and the full text is written to a temp file whose path is included in the result. A script fails when its output passes 16777216 characters of text and base64 image data or 100000 `text()`, `image()`, and `console` calls; write large data to a file with a tool instead.
- `timeout_ms` is a hard deadline for the whole script, including any wait for a free worker. It is unset by default. Image generation can take minutes, so do not set a short deadline for scripts that generate images.

The result starts with `Script completed` or `Script failed`, the wall time, and the output. Text and image items appear in order, each on its own line. When the output has more than one text item (from `text()` or `return`), each starts with a `==> text N/M <==` line. `console` calls follow in one `<console_output>` block with one line per call. A failed script keeps its partial output, followed by `Script error:` and the error. Tool calls are real: calls made before a failure are not undone. Calls still running when the script ends are cancelled (status `cancelled`), and unawaited promises are discarded. The exception is `Agent` and `SendMessage` calls (also through `agent()` and `parallel()`) with the `subagent` extension where background scripts are on: they keep running after the script (status `released`) and report to main together when all have ended, also after a throw, `exit()` or `timeout_ms`; only an abort cancels them. See [Agents that outlive their script](subagent.md#agents-that-outlive-their-script).

## Run in the background

The tool input has two optional fields next to `code`:

- `run_in_background: true` returns at once with `Script S1 (<description>) started in the background ...`; the script keeps running and its result arrives later as a message that starts a turn (a result over 8 KB goes to a file). The model is told to use it for commands that take more than about 30 seconds and whose result it does not need this turn (builds, full test suites, installs), never for a process that does not end (a dev server, watch mode, since its result would never come), and to have the script return a filtered result (failures, a summary) instead of the whole log.
- `description` (a few words) names the script in the subagent panel and in its end message ("Script S1 (build and test) completed").

A background script is listed in the panel and has a script screen (Enter on its row), see [The script screen](subagent.md#the-script-screen). The flag is ignored, and the call waits, when background runs are unavailable: the `subagent` extension is off, `subagent.backgroundScripts` is `false`, or xpi runs in print mode (`-p`). See [Background work](subagent.md#background-work).

## Globals

| Global | Purpose |
|---|---|
| `tools.<name>(args)` | Call a tool. See [Call tools](#call-tools). |
| `text(value)` | Add a text item to the output. Strings are added as is, other values as JSON. |
| `image(value)` | Add an image to the output: a base64 `data:` URL, an `{ image_url }` object, or an image block `{ type: "image", data, mimeType }` such as those returned by MCP tools and `models.generateImages()`. Remote URLs are not supported. PNG, JPEG, GIF, and WebP are accepted. Each image is also saved to a temp file, and the result names the path before the image. |
| `console.log(...)` | Add a line to the `<console_output>` block after the other output. Arguments are joined with spaces; `info`, `warn`, `error`, and `debug` do the same. |
| `return value` | A top-level `return` adds the value like `text()`. |
| `exit()` | End the script successfully. A nested call whose result says `terminate` does the same, see [Call tools](#call-tools). |
| `store(key, value)` / `load(key)` | Keep small JSON values across `codemode` calls. See [Store values](#store-values). |
| `ALL_TOOLS` | Every callable tool as `{ name, description }`, including tools the description only lists in one line but not [unlisted](#unlisted-tools) ones. |
| `api(...args)` | Resolves to compact TypeScript for what each argument names: a namespace (its signatures, or an index of its tool names when they are long), a tool by name (its whole documentation), `{ query, namespace?, limit? }` (a ranked search), or `{ namespace }`. A string that names nothing is searched for. Names may be spelled with any case and punctuation. Ask for several things in one call. |
| `searchTools(query, { limit?, namespace? })` | Rank callable tools by relevance (BM25, default limit 8). Resolves to `{ name, description }[]`. |
| `describeTool(name \| names)` | Resolves to a tool's description and TypeScript declaration, or `undefined`. An array asks for several: one text, the declarations separated by `---`, and `No tool "x".` for a name that does not exist. After a long `describeNamespace()` result, use it to get the signatures of the few tools you need. |
| `describeNamespace(name \| names, { json? })` | Resolves to text with everything about a namespace such as an MCP server, in one result: its instructions, then every tool with its description, signature and return shape. A bare tool name works too (a namespace of one tool), and an array asks for several, separated by `---`. An unknown name resolves to a text that lists the closest namespaces (names within two edits of a misspelling come first). While the signatures of one namespace fit `codemode.describeBudget` (about 4000 estimated tokens) they are all in the result; past it the result has the instructions, then one line per tool (name, top-level parameter names, first sentence; `?` marks an optional parameter, nested types are not expanded, e.g. `inventory_request_restock(warehouse, sku, quantity): Order more of one item`) and a pointer to `describeTool([...])` for object parameters and exact types. Each name of an array is judged by itself. `{ json: true }` always returns every declaration. `{ json: true }` resolves to `{ name, description?, instructions?, tools, declarations }` (an array for an array of names, `undefined` for an unknown name), plus `templates` when the namespace has [templates](#templates). After the tools, the text has a `Templates (call as templates.<namespace>.<name>(params)):` block with each template's signature, description, parameters and a `templateSource` pointer; it is always complete, whatever the budget. A name that has only templates (a skill's, or a directory with no server) works as a namespace of 0 tools. `describeNamespace("my_templates")` lists the templates that belong to no group. |
| `listNamespaces({ json? })` | Resolves to the one-line entries of every namespace and single tool, including those the description left out (see [The description is frozen](#the-description-is-frozen)). `{ json: true }` resolves to `{ name, summary, tools, templates }[]`, where `templates` is the number of templates attached to the namespace. |
| `templates.<name>(params)` / `templates.<namespace>.<name>(params)` | Call a saved script. See [Templates](#templates). |
| `templateSource(name)` | Resolves to the text of a template file, header included, for example `templateSource("mcp__tickets.triage")`. |
| `loadSkill(name, { json? })` | Resolves to a skill's instructions with its templates and the signatures of the tools it uses. See [Load a skill](#load-a-skill). |
| `models` | List and run non-LLM models. See [Models](#models). |

## Call tools

Every tool the session can call is a method of `tools`, named by its identifier: characters that are not valid in a JavaScript identifier become `_`, so the MCP tool `mcp__dev-radius__search` is `tools.mcp__dev_radius__search`. A name that differs from exactly one tool's only in case and punctuation calls that tool (`tools.Bash` is `tools.bash`), since models trained on other harnesses write such names. Each method takes one object with the tool's arguments.

What a call resolves to depends on the tool:

- Tools with an output schema resolve to a structured value. `bash` resolves to `{ output, truncated, full_output_path?, full_output_error?, exit_code, wall_time_seconds }`, also for non-zero exit codes. Its `output` is not limited to the 2000 lines or 50KB the model sees: it holds up to 1 MiB, and longer output keeps its first and last 512 KiB around an omission marker, with `truncated` set and the full output in `full_output_path`. When the full output could not be saved (for example a full temp directory), `full_output_error` says why and `output` holds only the retained tail.
- MCP tools resolve to their `CallToolResult`, including `isError` and `structuredContent`.
- `read` resolves to the file's text (for a path of an extension [scheme](extensions.md#path-schemes), such as `note://x`, the resource's text), or for an image to an image block `{ type: "image", data, mimeType, note }` that `image()` shows. `data` is the base64 image the model would see and `note` the text that goes with it, such as resize hints.
- Other tools, such as `edit` and `write`, resolve to their text output. They follow the session's [stale-edit guard](settings.md#edit-and-write-safety): a script's `read` counts for its later `edit` and `write`, and an edit of a file that was not read or changed since rejects.

A call that fails, is blocked, or gets invalid arguments rejects with an `Error` that carries the tool's error text. Use `Promise.allSettled()` to keep the results of the calls that succeed.

Two errors carry the correct signature, so the next script can fix itself:

- A name that is no tool (`tools.mcp__tickets__creat_issue`) says which tool is the close match (a substring match, else the names within two edits, nearest first), with its signature and where to look up the whole namespace: `Signature: tools.<name>(args: ...): Promise<...>;` and `Look up the whole namespace with: await describeNamespace("<namespace>")`. With no close match it lists the namespaces (`await listNamespaces()` lists all).
- Wrong arguments of a nested call (`Validation failed for tool ...`, `Invalid arguments for tool ...`) end with `Signature: tools.<name>(...)`. A call the model makes directly, a blocked call and a tool's own failure keep their text.

### A nested call that ends the script

A nested call whose result has `terminate: true` ends the script like `exit()`: the statements after it do not run, and calls that were already started are cut off as they are when a script ends. The codemode result then asks to terminate too, so the turn ends when every tool result of the response does, as for any tool. The terminating call's result text is the last text of the codemode result: after the `<console_output>` block, and exempt from the output limit. A caller that reads the last line of a codemode result can rely on it (the relay extension did so before `signal` existed and still accepts that marker line in older sessions). The call's own promise never settles, and the script's `store()` writes are kept, as with `exit()`. Calls the script started and did not await are cut off, unless an add-on lets them outlive the script. A failed call (`isError`) never terminates. The codemode result also takes the `signal` of the terminating call (see "Signals for the host" under [Custom Tools](extensions.md#custom-tools)), so a host reads it from the result message without parsing text; the signal of a call that did not end the script is not copied.

### Unlisted tools

A tool registered with `listed: false` (and `codemode` or `deferred` exposure) is callable as `tools.<name>(...)` but is in no listing: not the `codemode` description, `ALL_TOOLS`, `searchTools()`, `describeTool()` or `tool_search`. The extension that registers it tells the model how to call it, in a prompt of its own. Relay's `handover` and `handback` are such tools, so each role learns only its own.

### A direct call of a tool only scripts can reach

A model sometimes calls a `codemode` or `deferred` tool directly, as `handover(...)`, although it was never declared to it. The agent loop runs that call as a nested call: argument validation, the `tool_call` and `tool_result` hooks, permissions and `terminate` apply as for any call, and the hooks see a top-level call (no `parentToolCallId`). The first line of the result text says `(Call <name> from codemode next time: await tools.<name>(...).)` and the tool's own text follows, so its last line stays its own. The tool's `signal`, if it raised one, stays on the result message. A name that is no tool of the session still fails as "not found", and so does every name while `codemode` is not an active tool: with codemode off there is nothing to call it from.

### The description is frozen

The `codemode` description holds the full TypeScript declarations of a short list of core tools, `read`, `edit`, `write` and `bash` by default (`codemode.coreTools` in [settings](settings.md#tools)), and one line for every other namespace and single tool (an MCP server, `grep`, `web_search`, ...): its name, what it is for, and how many tools it has, for example `- mcp__tickets: Issue tracker for the ENG project (14 tools)`. A namespace with [templates](#templates) adds their count, `(14 tools, 2 templates)`; a namespace made of templates alone (a skill's, or a directory with no server) shows `(0 tools, 2 templates)`, and the templates that belong to no group share one line, `- my_templates: Your own templates, not tied to a tool or skill (3 templates)`. A namespace that has neither a `description` nor `instructions` shows its first tool names instead of one tool's description: `- mcp__inventory: get_stock, low_stock_report, get_item, … (41 tools)`. A server that is still connecting is listed as `- mcp__metrics: (connecting)`, or `(connecting, 3 templates)` when it has [templates](#templates). The core declarations share `codemode.inlineBudget` (3000 estimated tokens); the lines share `codemode.indexBudget` (1200; the lead-in and the closing line that says how many were left out are not counted). Lines are ordered by a fixed rule (namespaces with a description, other namespaces, single tools; by name in code-unit order inside a group, so the order does not depend on the locale) and the ones that do not fit are left out, with a closing line that says how many. `await listNamespaces()` lists all of them and `await describeNamespace("<name>")` returns every signature, return shape and instruction of one.

The text is computed once and then does not change during the session: it is committed right before the first request, after `session_start` and every `before_agent_start` handler (the first prompt has waited for MCP servers with `direct` tools by then). A session whose transcript already declares a codemode description in this format (`xpi -c`, `--session`, a fork, `/reload`) reuses that text, which is the one the provider has cached; a session recorded in an older format recomputes it once and appends the new text, so the cache of such a session is invalid once on its next request. The older formats include the one the removed `codemode.mode: "on"` wrote (a description with no core block). Such a session is recomputed like that only when the current tool selection (`defaultTools`, `--tools`, `--exclude-tools`, the agent definition) includes `codemode`; when it leaves `codemode` out (for example `defaultTools: ["-codemode"]`), `codemode` is dropped from the restored tool set instead, because an older version may have switched it on by itself, and the session resumes with its direct tools declared. The settings that shape the text (`coreTools`, `inlineBudget`, `indexBudget`) are read at the commit, so a change applies to the next new session.

The built-in [`memory`](memory.md) extension adds one fixed namespace, `- memory: Save, replace, remove, flag, confirm and list the owner's long-term memory: ... (5 tools)`, from `session_start` on (not in `--no-session` runs, subagent children, or with memory off); its guidance is in `describeNamespace("memory")`.

A namespace that appears later (an MCP server that connects late, a tool an extension registers later) or goes away is announced with a `codemode-namespaces` message appended to the end of the conversation, never by rewriting the description. The message lists the new lines (`- name: sentence (N tools)`) and the names that are no longer available, and shows as one collapsed line, `codemode: 2 new namespaces`. A [template](#templates) that appears later is announced in the same message, with `details.templates = { added, removed }` (dotted names) and lines such as `- mcp__tickets: 1 new template (triage_open)`; a removed one is listed as `Templates no longer available: ...`. The templates a committed description counts are also written to the session as a `codemode-templates-counted` entry (names only, never sent to the model), and the lines of announced namespaces record theirs in `details.counted`; after a resume this is how a template deleted in between is announced as removed and how a template of an alias directory (`tickets/` for `mcp__tickets`) is known to be counted already. A branch from before this entry falls back to the counts on the description's lines. A server registers its tools one by one, so the message goes out 250 ms after the last change (at most 2 s after the first) and says the final tool count. A server that was listed as `(connecting)` and ends without tools (the connection failed, it needs a sign-in, it was disabled) is announced as `Not available (the connection failed or needs a sign-in): <name>.` (a server that connected but offers no tools is announced as `Connected, no tools: <name>.` instead). After a compaction one message repeats everything announced so far. The message is a user-role message at the tail on every provider, so the cached prefix stays intact on models that fold system messages too. A line left out of the index after a resume is a guess (the first N registered names the text does not show); at worst one line is announced twice or not at all.

While `codemode` is active, the active `direct` tools are hidden from the model and presented through the description (core tools in full, the rest as lines), so the model calls them through scripts. Tool declarations in the `codemode` description, `describeTool()`, and `describeNamespace()` carry the tools' prompt guidelines, since the system prompt rules only cover declared tools.

Codemode is on or off. There is no mode in between that declares the tools directly and also lets scripts call them: a session that sets both up gives the model two ways to do one thing, and measured on a real model it wrote no scripts and spent more requests and tokens than with codemode alone (`.scratch/xpi-codemode/baseline/README.md`). To have the model call the tools directly, turn codemode off (`defaultTools: ["-codemode"]`, or `--tools -codemode` for one run, see [Enable codemode](cli.md#enable-codemode)). Subagent children started with `subagent.childCodemode: "inherit"`, or by an agent definition with `codemode: false`, have it off. The `codemode.mode` setting (`"on"` or `"only"`) is gone; a leftover `mode` key in a settings file is ignored.

## Templates

A template is a saved script: a JavaScript function in a file that a script calls as `templates.<namespace>.<name>(params)` (or `templates.<name>(params)` for one with no namespace). A model, or you, writes a good script once; later sessions call it instead of writing the calls again. The file format, the places templates are read from, naming, trust and limits are in [Codemode templates](codemode-templates.md).

```js
return await templates.mcp__tickets.triage({ project: "ENG", limit: 3 });
```

A model finds templates in three steps, each more detailed than the last:

1. The `codemode` description counts them on the line of their namespace, `- mcp__tickets: ... (14 tools, 2 templates)`.
2. `await describeNamespace("mcp__tickets")` lists each one after the tools: signature, description, parameters, and where the source is.

   ```
   Templates (call as templates.mcp__tickets.<name>(params)):
   - triage({ project: string, limit?: number, since?: string }): string
     Triage the open issues of a project: group them by label and list the oldest of each group.
     params.project: Project key, for example "ENG".   params.limit (default 5): Oldest issues to show per label.
     Source: await templateSource("mcp__tickets.triage")
   ```

3. `await templateSource("mcp__tickets.triage")` returns the file as written, so the model can copy and adapt it in a script of its own. An unknown name resolves to `No template "x". Templates: ...` with the closest names first.

How a template runs:

- The host compiles a template into the script's own sandbox, which keeps the script's memory limit and deadline. It compiles only the templates the script names: a script without the word `templates` gets none, and one that spells `templates.mcp__tickets.triage` gets that template. A script that indexes `templates` dynamically (`templates[name]`) gets templates up to 256 KiB of source; a template past that throws `templates.X is not loaded` when called, and an unknown name says `templates.X does not exist` with the close matches, as `tools` does.
- A template calls `tools.*` (and `text`, `console`, `store`, `load`, `models`) like the script around it. It has no extra rights: its tool calls show as nested calls of the `codemode` call, run the `tool_call` hooks, argument validation, [protect](protect.md) and permissions, and count against the script's output limit and `timeout_ms`.
- A template cannot call another template.
- An error thrown in a template rejects the call; the top stack frame is named `codemode-template:<namespace>.<name>`.
- An MCP server that only a template calls is still awaited before the script runs (the words of the compiled templates count when the host decides which servers a script needs). A script that uses only `templateSource`, `loadSkill` or the lookup functions waits for every server.
- The result's `details.templates` lists the dotted names of the templates compiled for the script (`["mcp__tickets.triage"]`). It means "referenced by the script", not "called". The eval harness counts them.

Template directories are read-only for the model by default, so a model cannot rewrite a template; you save one with `/codemode-template save` ([Slash commands](slash-commands.md)).

### Load a skill

`await loadSkill(name)` resolves to a skill the way `/skill:name` would present it, plus what a script can use from it. A skill's own templates have the namespace `skill__<name>` (see [Skills](skills.md#ship-codemode-templates)).

```
Skill code-review (~/.pi/agent/skills/code-review)
Resolve relative paths against that directory.

<the body of SKILL.md, without its frontmatter>

Templates (call as templates.skill__code_review.<name>(params)):
- check_diff({ base: string }): string
  ...

Tools this skill uses:
<the signature of each tool>

Not available in this session: mcp__metrics, Task.
```

- The tools come from the skill's `allowed-tools` field, mapped to pi's tool names ([Skills](skills.md#allowed-tools)). At most 20 tools are shown, then `... and N more: await describeNamespace("<namespace>")`. If an entry is a namespace, the templates kept for that namespace are listed too. Entries that map to nothing registered are listed after `Not available in this session:`.
- `{ json: true }` resolves to `{ name, baseDir, body, templates, tools: [{ name, declaration }], missing }`.
- The body is read when you call the function, so an edit shows without a reload.
- A skill with `disable-model-invocation: true` is refused (`Skill "x" is for the user to invoke (/skill:x).`); an unknown name lists the skills that can be loaded.
- When `codemode` is selected and neither `read` nor `bash` is declared to the model, the skills section of the system prompt tells the model to load a skill with `loadSkill`.

## Store values

`store(key, value)` keeps a JSON value under a string key for later `codemode` calls; storing `undefined` deletes the key. `load(key)` returns the value, or `undefined`. Writes are kept only when the script succeeds: each successful script that stores values appends a `codemode-store` custom entry to the session, so resumed sessions keep the values and each branch sees only the values written on its path.

The store is for small state such as IDs, cursors, or summaries. One value may have at most 262144 characters of JSON and all values together at most 1048576. Do not store image data; show images with `image()`, which also saves them to a temp file.

## Models

`models` reaches the model catalog and runs non-LLM models with the session's credentials: decision models (type `"classifier"`), which answer typed questions about JSON state and, for some models, images, and image models, which generate images. Chat models are listed but cannot be run from scripts. Which decision and image models exist is described in [Use decision models](models.md#use-decision-models) and [Use image models](models.md#use-image-models).

```ts
type ModelType = "chat" | "image" | "classifier";

/** A catalog entry. `provider` and `id` identify it; other fields depend on the type. */
interface ModelInfo {
  type?: ModelType;
  provider: string;
  id: string;
  name: string;
  api: string;
  input: ("text" | "image")[];
  contextWindow?: number;
  [key: string]: unknown;
}

declare const models: {
  /** Every known model of a type, optionally for one provider. */
  getModelsOfType(type: ModelType, provider?: string): Promise<ModelInfo[]>;
  /** Models of a type whose provider has working credentials. */
  getAvailableOfType(type: ModelType, provider?: string): Promise<ModelInfo[]>;
  /** One catalog entry, or undefined. */
  getModelOfType(type: ModelType, provider: string, id: string): Promise<ModelInfo | undefined>;
  /** Answer `context.questions` about `context.state`; answers are in `result.answers` by question ID. */
  classify(model: ModelInfo, context: ClassifierContext): Promise<ClassifierResult>;
  /** Generate images from `context.input` text and image blocks; show `result.output` blocks with image(). Can take minutes. */
  generateImages(model: ModelInfo, context: ImagesContext, options?: ImagesOptions): Promise<ImagesResult>;
};
```

`classify()` and `generateImages()` use only the `provider` and `id` of `model`, so `{ provider, id }` works as well. They do not throw on provider errors: check `stopReason` and `errorMessage`. At most four such calls run at once per script; more calls wait for a free slot, so `Promise.all()` over many items is fine. Their usage is added to the `codemode` tool result, under the model each call resolved to (`usageByModel`), and counts toward the session cost.

Model IDs differ between providers, for example `typesafe/jev-latest` and `openrouter/typesafe/jev-1.13`. Use `models.getAvailableOfType(type)` to find the IDs that work with the current credentials.

### Classify

```ts
interface ClassifierContext {
  /** The data to classify. */
  state: Record<string, unknown>;
  /** Images judged together with `state`. Only models whose `input` includes "image" accept them. */
  images?: { type: "image"; data: string; mimeType: string }[];
  /** Questions by ID. One call answers all of them. */
  questions: Record<string, ClassifierQuestion>;
}

type ClassifierQuestion =
  /** Pick one label. `criteria` maps each label to what it means. */
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  /** Score on an ordered scale. `criteria` describes each level, lowest first. */
  | { type: "score"; instructions: string; criteria: string[] }
  /** Yes or no. */
  | { type: "bool"; instructions: string; criteria: { true: string; false: string } };

interface ClassifierResult {
  provider: string;
  model: string;
  /** Answers by question ID. */
  answers: Record<string, ClassifierAnswer>;
  usage?: ModelUsage;
  /** Provider-specific response ID when reported, such as OpenRouter's generation ID. */
  responseId?: string;
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
}

type ClassifierAnswer =
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  /** `score` is the expected level index, from 0 to `criteria.length - 1`. */
  | { type: "score"; score: number; confidence: number }
  /** Probability of `true`. */
  | { type: "bool"; probability: number };

/** Token counts and cost in USD, when the service reports them. */
type ModelUsage = { input: number; output: number; totalTokens: number; cost: { total: number } };
```

Classify several items by calling `classify()` once per item. This script sorts feedback messages, for example ones a tool returned earlier in the script:

```js
const jev = await models.getModelOfType("classifier", "typesafe", "jev-latest");
const results = await Promise.all(
  messages.map((message) =>
    models.classify(jev, {
      state: { message },
      questions: {
        sentiment: {
          type: "choice",
          instructions: "How does the user feel about the product?",
          criteria: { positive: "Satisfied or happy", negative: "Unhappy or frustrated", neutral: "Neither" },
        },
        urgency: {
          type: "score",
          instructions: "How urgently does this need a reply?",
          criteria: ["no reply needed", "reply this week", "reply today"],
        },
      },
    }),
  ),
);
return results.map((result, i) =>
  result.stopReason === "stop"
    ? { message: messages[i], sentiment: result.answers.sentiment.choice, urgency: result.answers.urgency.score }
    : { message: messages[i], error: result.errorMessage },
);
```

Decision models whose `input` includes `"image"` also judge images. `tools.read()` returns an image file as an image block that `images` accepts. Other decision models return an error result when `images` is not empty.

```js
const luna = await models.getModelOfType("classifier", "openai", "gpt-6-luna");
const photo = await tools.read({ path: "screenshot.png" });
const result = await models.classify(luna, {
  state: { task: "Settings page redesign" },
  images: [photo],
  questions: {
    broken: {
      type: "bool",
      instructions: "Does the screenshot show a broken layout?",
      criteria: { true: "Overlapping, cut-off, or misaligned elements", false: "Clean layout" },
    },
  },
});
```

### Generate images

```ts
interface ImagesContext {
  /** The prompt as text blocks, plus image blocks to edit or use as references. */
  input: (TextBlock | ImageBlock)[];
}

interface ImagesOptions {
  /** Desired aspect ratio, e.g. `"1:1"`, `"16:9"`, `"4:3"`, `"9:16"`. */
  aspectRatio?: string;
  /** Desired resolution: `"1K"`, `"2K"` or `"4K"`. Pixel dimensions such as `"1024x1536"` are not supported. */
  size?: string;
}

interface ImagesResult {
  provider: string;
  model: string;
  /** Generated images, and text blocks for models that also return text. */
  output: (TextBlock | ImageBlock)[];
  usage?: ModelUsage;
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
}

type TextBlock = { type: "text"; text: string };
/** `data` is base64. */
type ImageBlock = { type: "image"; data: string; mimeType: string };
```

Options go to the provider unchanged. Which values work depends on the model; the provider may answer an unsupported value with an error result. Other option keys throw.

Show generated images with `image(block)`. Do not print `data` with `text()`, `console`, or `return`: it is large and the model cannot read it as text. `image()` also saves each image to a temp file and puts its path in the result, so a later turn can copy or move the file.

```js
// @options: {"timeout_ms": 300000}
const painter = await models.getModelOfType("image", "openrouter", "google/gemini-2.5-flash-image");
const result = await models.generateImages(painter, {
  input: [{ type: "text", text: "A red fox in the snow, watercolor" }],
});
if (result.stopReason !== "stop") return result.errorMessage;
for (const block of result.output) {
  if (block.type === "image") image(block);
  else text(block.text);
}
```

## Limits

- A script's VM has 256 MB of memory. Running out throws `InternalError: out of memory`; filter or aggregate large data instead of accumulating it.
- On Bun, stopping a script or reaching its deadline ends the call promptly, but a built-in that does not poll QuickJS's interrupt handler can keep computing in its worker until it returns.
- At most two codemode workers may be alive across all sessions in one pi process; `XPI_CODEMODE_MAX_WORKERS` changes the limit. A cancelled worker occupies its slot until it exits. At capacity, new scripts wait for a free worker in arrival order. A script that gets no worker within 60 seconds, or before its `timeout_ms`, fails without running.
- A script that waits on a promise that can never settle (no tool call pending) fails immediately, since there are no timers.
- Scripts cannot start other `codemode` scripts.

## Measuring

`npm run eval:delegation` counts, per run, the requests, the turns spent on `searchTools()`/`describeTool()`/`tool_search`, the failed tool calls and scripts, and the cache hit rate, and runs a suite with 41 MCP tools to find (`--templates` adds [templates](codemode-templates.md) for them); see [Measuring codemode](subagent.md#measuring-codemode-the-delegation-eval).
