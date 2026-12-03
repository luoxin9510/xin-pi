import { type Static, type TSchemaOptions, Type } from "typebox";
import { ModelThinkingLevelSchema } from "./pi-ai-schemas.ts";
import { SETTINGS_DEFAULTS } from "./settings-defaults.ts";

function nonNegativeSafeInteger(options: TSchemaOptions & { default?: number } = {}) {
	return Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, ...options });
}

function timeoutSetting(options?: TSchemaOptions) {
	return Type.Union([Type.Number({ minimum: 0 }), Type.Literal("disabled")], options);
}

const CompactionModelOverrideSchema = Type.Object({
	reserveTokens: Type.Optional(nonNegativeSafeInteger()),
	keepRecentTokens: Type.Optional(nonNegativeSafeInteger()),
});

const CompactionPruneSettingsSchema = Type.Object({
	enabled: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.compaction.prune.enabled })),
	protectTokens: Type.Optional(nonNegativeSafeInteger({ default: SETTINGS_DEFAULTS.compaction.prune.protectTokens })),
	minSavingsTokens: Type.Optional(
		nonNegativeSafeInteger({ default: SETTINGS_DEFAULTS.compaction.prune.minSavingsTokens }),
	),
});

const CompactionSettingsSchema = Type.Object({
	enabled: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.compaction.enabled })),
	reserveTokens: Type.Optional(nonNegativeSafeInteger({ default: SETTINGS_DEFAULTS.compaction.reserveTokens })),
	keepRecentTokens: Type.Optional(nonNegativeSafeInteger({ default: SETTINGS_DEFAULTS.compaction.keepRecentTokens })),
	prune: Type.Optional(CompactionPruneSettingsSchema),
	modelOverrides: Type.Optional(
		Type.Record(Type.String(), CompactionModelOverrideSchema, {
			description: 'Per-model overrides keyed by exact "provider/modelId" strings.',
		}),
	),
});

const BranchSummarySettingsSchema = Type.Object({
	reserveTokens: Type.Optional(
		Type.Number({
			description: "Tokens reserved for the prompt and LLM response.",
			default: SETTINGS_DEFAULTS.branchSummary.reserveTokens,
		}),
	),
	skipPrompt: Type.Optional(
		Type.Boolean({
			description: 'When true, skips the "Summarize branch?" prompt and defaults to no summary.',
			default: SETTINGS_DEFAULTS.branchSummary.skipPrompt,
		}),
	),
});

const ProviderRetrySettingsSchema = Type.Object({
	timeoutMs: Type.Optional(Type.Number({ description: "SDK or provider request timeout in milliseconds." })),
	maxRetries: Type.Optional(Type.Number({ description: "SDK or provider retry attempts." })),
	maxRetryDelayMs: Type.Optional(
		Type.Number({
			description: "Maximum server-requested delay before failing.",
			default: SETTINGS_DEFAULTS.retry.provider.maxRetryDelayMs,
		}),
	),
});

const RetrySettingsSchema = Type.Object({
	enabled: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.retry.enabled })),
	maxRetries: Type.Optional(Type.Number({ default: SETTINGS_DEFAULTS.retry.maxRetries })),
	baseDelayMs: Type.Optional(
		Type.Number({
			description: "Exponential backoff base delay in milliseconds: 2s, 4s, 8s.",
			default: SETTINGS_DEFAULTS.retry.baseDelayMs,
		}),
	),
	maxAgentDelayMs: Type.Optional(Type.Number({ default: SETTINGS_DEFAULTS.retry.maxAgentDelayMs })),
	provider: Type.Optional(ProviderRetrySettingsSchema),
	maxDelayMs: Type.Optional(
		Type.Number({
			description: "Legacy retry delay setting. Use provider.maxRetryDelayMs instead.",
			deprecated: true,
		}),
	),
});

const TerminalSettingsSchema = Type.Object({
	showImages: Type.Optional(
		Type.Boolean({
			description: "Show images when the terminal supports them.",
			default: SETTINGS_DEFAULTS.terminal.showImages,
		}),
	),
	imageWidthCells: Type.Optional(
		Type.Number({
			description: "Preferred inline image width in terminal cells.",
			default: SETTINGS_DEFAULTS.terminal.imageWidthCells,
		}),
	),
	clearOnShrink: Type.Optional(
		Type.Boolean({
			description: "Clear empty rows when content shrinks.",
			default: SETTINGS_DEFAULTS.terminal.clearOnShrink,
		}),
	),
	showTerminalProgress: Type.Optional(
		Type.Boolean({
			description: "Show OSC 9;4 terminal progress indicators.",
			default: SETTINGS_DEFAULTS.terminal.showTerminalProgress,
		}),
	),
	hyperlinks: Type.Optional(Type.Union([Type.Boolean(), Type.Literal("auto")])),
	images: Type.Optional(
		Type.Union([Type.Literal("kitty"), Type.Literal("iterm2"), Type.Literal("auto"), Type.Literal(false)]),
	),
	trueColor: Type.Optional(Type.Union([Type.Boolean(), Type.Literal("auto")])),
});

const ImageSettingsSchema = Type.Object({
	autoResize: Type.Optional(
		Type.Boolean({
			description: "Resize images to 2000x2000 maximum for better model compatibility.",
			default: SETTINGS_DEFAULTS.images.autoResize,
		}),
	),
	blockImages: Type.Optional(
		Type.Boolean({
			description: "When true, prevents all images from being sent to LLM providers.",
			default: SETTINGS_DEFAULTS.images.blockImages,
		}),
	),
});

function thinkingBudgetsSettings(options?: TSchemaOptions) {
	return Type.Object(
		{
			minimal: Type.Optional(Type.Number()),
			low: Type.Optional(Type.Number()),
			medium: Type.Optional(Type.Number()),
			high: Type.Optional(Type.Number()),
		},
		options,
	);
}

const ThinkingBudgetsSettingsSchema = thinkingBudgetsSettings();

const MarkdownSettingsSchema = Type.Object({
	codeBlockIndent: Type.Optional(Type.String({ default: SETTINGS_DEFAULTS.markdown.codeBlockIndent })),
	mermaid: Type.Optional(
		Type.Union([Type.Literal("off"), Type.Literal("final"), Type.Literal("streaming")], {
			default: SETTINGS_DEFAULTS.markdown.mermaid,
		}),
	),
});

const WarningSettingsSchema = Type.Object({
	anthropicExtraUsage: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.warnings.anthropicExtraUsage })),
});

const NoticeSettingsSchema = Type.Object({
	cacheMisses: Type.Optional(
		Type.Boolean({
			description: "Show a notice when a response re-bills a significant part of the prompt cache.",
			default: SETTINGS_DEFAULTS.notices.cacheMisses,
		}),
	),
	cacheWarming: Type.Optional(
		Type.Boolean({
			description: "Show the cost of cache warming requests.",
			default: SETTINGS_DEFAULTS.notices.cacheWarming,
		}),
	),
	compactionCosts: Type.Optional(
		Type.Boolean({
			description: "Show the cost of compactions and branch summaries.",
			default: SETTINGS_DEFAULTS.notices.compactionCosts,
		}),
	),
	reasoningDrops: Type.Optional(
		Type.Boolean({
			description: "Show a notice when a provider drops reasoning items from a request.",
			default: SETTINGS_DEFAULTS.notices.reasoningDrops,
		}),
	),
});

const CodemodeSettingsSchema = Type.Object({
	coreTools: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Tools whose full declarations the codemode description carries. Exact names; names that are not registered are skipped. Applies to new sessions.",
			default: [...SETTINGS_DEFAULTS.codemode.coreTools],
		}),
	),
	inlineBudget: Type.Optional(
		Type.Number({
			minimum: 0,
			description:
				"Estimated tokens available for the core tool declarations in the codemode description (cheapest first when they do not fit).",
			default: SETTINGS_DEFAULTS.codemode.inlineBudget,
		}),
	),
	indexBudget: Type.Optional(
		Type.Number({
			minimum: 0,
			description:
				"Estimated tokens available for the one-line namespace entries of the codemode description. 0 lists none, only how many can be looked up.",
			default: SETTINGS_DEFAULTS.codemode.indexBudget,
		}),
	),
	describeBudget: Type.Optional(
		Type.Number({
			minimum: 0,
			description:
				"Estimated tokens available for the signatures describeNamespace() returns for one namespace. Over it, the result lists each tool's name and one sentence, and describeTool([...]) gives the signatures of the ones needed. Instructions are always returned.",
			default: SETTINGS_DEFAULTS.codemode.describeBudget,
		}),
	),
});

const PackageSourceSchema = Type.Union(
	[
		Type.String({ description: "Load all resources from the package." }),
		Type.Object({
			source: Type.String(),
			autoload: Type.Optional(
				Type.Boolean({ description: "When false, start empty and only apply explicit resource patterns." }),
			),
			extensions: Type.Optional(Type.Array(Type.String())),
			skills: Type.Optional(Type.Array(Type.String())),
			prompts: Type.Optional(Type.Array(Type.String())),
			themes: Type.Optional(Type.Array(Type.String())),
		}),
	],
	{
		description:
			"Package source for npm or git packages. Use the string form to load all resources or the object form to filter resources.",
	},
);

const StringArraySchema = Type.Array(Type.String());
const SkillsInputSchema = Type.Union(
	[
		StringArraySchema,
		Type.Object(
			{
				enableSkillCommands: Type.Optional(Type.Boolean()),
				customDirectories: Type.Optional(StringArraySchema),
			},
			{ deprecated: true },
		),
	],
	{ description: "Local skill file paths or directories." },
);

// The built-in subagent extension's block. The extension validates it itself (src/extensions/subagent/config.ts);
// this is for the published schema, so editors complete and check it. Defaults are stated in the descriptions because
// the extension applies them.
const SubagentSettingsSchema = Type.Object(
	{
		models: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description:
					'Model aliases for subagents, alias to "provider/model". Merged over the defaults for opus, sonnet, haiku and fable.',
			}),
		),
		defaultModel: Type.Optional(
			Type.String({
				description:
					'Model of an agent that names none: an alias or "provider/model"; "inherit" follows the session model. Default "haiku".',
			}),
		),
		toolMap: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: "Claude Code tool name to xpi tool name, merged over the built-in map.",
			}),
		),
		maxConcurrent: Type.Optional(
			Type.Integer({
				minimum: 1,
				description:
					"Running subagents per xpi process; more calls queue. The first session's value holds for the process. Default 20.",
			}),
		),
		maxAgentsPerScript: Type.Optional(
			Type.Integer({
				minimum: 1,
				description: "Agents one script run may start; the next Agent call throws. Default 1000.",
			}),
		),
		childCodemode: Type.Optional(
			Type.Union([Type.Literal("only"), Type.Literal("inherit")], {
				description:
					'"only" (default): subagents see only the codemode tool and call their tools from scripts. "inherit": codemode is off in subagents: direct tools (the tools of their MCP servers are reached through tool_search).',
			}),
		),
		backgroundScripts: Type.Optional(
			Type.Boolean({
				description:
					"A script that starts an Agent moves to the background. false: it waits for its agents. Default true.",
			}),
		),
		fork: Type.Optional(Type.Boolean({ description: 'The "fork" agent type and /subtask. Default true.' })),
		staggerStart: Type.Optional(
			Type.Boolean({
				description:
					"Siblings with the same prompt prefix wait (at most 5 s) for the first one's response to begin, then read its cached prompt. Default false.",
			}),
		),
		shutdownGraceMs: Type.Optional(
			Type.Number({
				minimum: 0,
				description: "How long a stopped subagent may take to shut down before it is killed. Default 10000.",
			}),
		),
		panelLingerMs: Type.Optional(
			Type.Number({
				minimum: 0,
				description: "How long a finished subagent stays in the panel. Default 30000.",
			}),
		),
		stallMs: Type.Optional(
			Type.Number({
				minimum: 0,
				description:
					"A running subagent with no activity for this long is marked stalled in the panel and the user is told. 0 turns it off. Default 600000.",
			}),
		),
		piCommand: Type.Optional(
			Type.String({
				description: "Command that starts a subagent. Unset: the build this process runs.",
			}),
		),
	},
	{ additionalProperties: true, description: "Settings of the built-in subagent extension." },
);

// Agent teams (experimental; src/extensions/subagent/team-config.ts validates it). `true` is short for `{ enabled: true }`.
const AgentTeamsSettingsSchema = Type.Union(
	[
		Type.Boolean(),
		Type.Object(
			{
				enabled: Type.Optional(
					Type.Boolean({
						description: "Turn agent teams on. XPI_EXPERIMENTAL_AGENT_TEAMS=1 also does. Default false.",
					}),
				),
				maxTeammates: Type.Optional(
					Type.Integer({
						minimum: 1,
						description: "Teammates that are not stopped (running, queued or idle) at once. Default 8.",
					}),
				),
				taskRetentionDays: Type.Optional(
					Type.Number({
						minimum: 1,
						description: "Task lists older than this many days are removed when a team is created. Default 30.",
					}),
				),
			},
			{ additionalProperties: true },
		),
	],
	{
		description:
			"Experimental. Agent teams: an Agent call with `name` starts a teammate that messages the lead and other teammates. Read at session start and on /reload; only in the interactive TUI of a saved session.",
	},
);

const RelayThinkingLevel = () =>
	Type.Union(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => Type.Literal(level)));

const RelayContextLimit = (fallback: string) =>
	Type.Union(
		[
			Type.Literal("tier"),
			Type.Literal("off"),
			Type.Integer({ minimum: 1 }),
			Type.String({ pattern: "^(100(\\.0+)?|[1-9][0-9]?(\\.[0-9]+)?|0\\.[0-9]*[1-9][0-9]*)%$" }),
		],
		{
			description: `Prompt tokens the context stays under: "tier" (tierFraction of the model's first price tier; no tiers, no limit), a number of tokens, a percentage string above 0 and at most 100 such as "30%" (that share of the model's context window; no window, no limit), or "off". ${fallback}`,
		},
	);
const RelayTierFraction = () =>
	Type.Number({
		exclusiveMinimum: 0,
		maximum: 1,
		description: 'The part of the first price tier used with "tier". Default 0.95.',
	});
const RelayMaxCompactions = () =>
	Type.Integer({
		minimum: 0,
		description:
			"Summaries written under the limit in one phase before the stuck guard acts. 0: no guard. Default 4.",
	});

// The built-in relay extension's block (packages/xpi-relay/src/config.ts validates it). Defaults are in the descriptions.
const RelaySettingsSchema = Type.Object(
	{
		lead: Type.Optional(
			Type.String({
				description:
					'The model that explores, plans and reviews, as "provider/model". Default "anthropic/claude-opus-5-5".',
			}),
		),
		worker: Type.Optional(
			Type.String({
				description: 'The model that builds, as "provider/model". Default "anthropic/claude-haiku-5-5".',
			}),
		),
		leadThinking: Type.Optional(
			Type.Object(
				{
					plan: Type.Optional(RelayThinkingLevel()),
					review: Type.Optional(RelayThinkingLevel()),
				},
				{
					description:
						'The lead\'s thinking level before the first handover ("plan", default "high") and after a hand back ("review", default "medium").',
				},
			),
		),
		workerThinking: Type.Optional(RelayThinkingLevel()),
		maxRounds: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"Times failed acceptance commands go back to the worker before the lead is woken regardless. Default 3.",
			}),
		),
		acceptanceTimeoutMs: Type.Optional(
			Type.Integer({ minimum: 1000, description: "Time limit of one acceptance command. Default 600000." }),
		),
		diffChars: Type.Optional(
			Type.Integer({
				minimum: 0,
				description: "How much of the diff goes into the hand-back record. Default 20000.",
			}),
		),
		objective: Type.Optional(
			Type.String({
				description:
					"What the user optimizes for, told to the lead, which decides with it whether to hand over. Default: a correct result for as few lead tokens as possible; worker tokens are not counted.",
			}),
		),
		workerRecord: Type.Optional(
			Type.String({
				description: "What is known about the worker's ability, told to the lead. Unset: nothing is said.",
			}),
		),
		minuteCost: Type.Optional(
			Type.Number({
				minimum: 0,
				description:
					"What one minute of the user's waiting is worth, in dollars of tokens, told to the lead next to the objective. Unset: time is not part of the objective.",
			}),
		),
		workerContext: Type.Optional(
			Type.Object(
				{
					limit: Type.Optional(RelayContextLimit('Default "tier".')),
					tierFraction: Type.Optional(RelayTierFraction()),
					maxCompactions: Type.Optional(RelayMaxCompactions()),
					whenStuck: Type.Optional(
						Type.Union([Type.Literal("lift"), Type.Literal("handback")], {
							description:
								'What happens after `maxCompactions` summaries in one round: "lift" (default) lifts the limit for the rest of the round; "handback" asks the worker to hand back with a progress report, and lifts the limit after two more summaries.',
						}),
					),
				},
				{ description: "The worker's context limit and the stuck guard." },
			),
		),
		leadContext: Type.Optional(
			Type.Object(
				{
					limit: Type.Optional(RelayContextLimit('Default "30%".')),
					tierFraction: Type.Optional(RelayTierFraction()),
					maxCompactions: Type.Optional(RelayMaxCompactions()),
				},
				{
					description:
						"The lead's own context limit. The default applies only where it is at least 100,000 tokens. When the lead is stuck the limit is lifted until the next handover or the next user message.",
				},
			),
		),
		warmLead: Type.Optional(
			Type.Boolean({
				description:
					"Keep the lead's cached prefix (tools and system prompt) warm with short refresh requests while the worker has the work, as long as that costs less than writing the prefix again. Default true.",
			}),
		),
		steps: Type.Optional(
			Type.Boolean({
				description:
					"The lead may give a handover a list of steps; the worker ticks them off, the list is shown above the editor and comes back with the hand-back record. Nothing enforces it. Default false.",
			}),
		),
		quoteLead: Type.Optional(
			Type.Boolean({
				description:
					"In the worker's requests, quote the conversation up to the handover in one user message, so the worker does not take the lead's replies for its own. The session is not changed. Default true.",
			}),
		),
	},
	{ additionalProperties: true, description: "Settings of the built-in relay extension (the relay/auto model)." },
);

const MemorySettingsSchema = Type.Object(
	{
		enabled: Type.Optional(
			Type.Boolean({
				description:
					"Whether the built-in memory extension is on (default true). `-builtin:memory` and `--no-memory` turn it off the same way. Read from user settings only; a project setting is ignored.",
				default: SETTINGS_DEFAULTS.memory.enabled,
			}),
		),
		maxIndexTokens: Type.Optional(
			nonNegativeSafeInteger({
				description:
					"Estimated tokens the frozen index of both layers may take; a save over it fails (default 4000).",
				default: SETTINGS_DEFAULTS.memory.maxIndexTokens,
			}),
		),
		maxLineChars: Type.Optional(
			nonNegativeSafeInteger({
				description: "Characters of one index line (default 200).",
				default: SETTINGS_DEFAULTS.memory.maxLineChars,
			}),
		),
		maxBodyBytes: Type.Optional(
			nonNegativeSafeInteger({
				description: "Bytes of one memory body (default 4096).",
				default: SETTINGS_DEFAULTS.memory.maxBodyBytes,
			}),
		),
		dedup: Type.Optional(
			Type.Object(
				{
					enabled: Type.Optional(
						Type.Boolean({
							description:
								"Check a new memory against the saved ones with a small model (default true). false uses word overlap only, which warns and never refuses.",
							default: SETTINGS_DEFAULTS.memory.dedup.enabled,
						}),
					),
					model: Type.Optional(
						Type.String({
							description:
								'Model for the duplicate check: an alias, "provider/id" or a pattern (default "haiku").',
							default: SETTINGS_DEFAULTS.memory.dedup.model,
						}),
					),
					timeoutMs: Type.Optional(
						nonNegativeSafeInteger({
							description:
								"Milliseconds the duplicate check may take before word overlap is used (default 8000).",
							default: SETTINGS_DEFAULTS.memory.dedup.timeoutMs,
						}),
					),
					overlap: Type.Optional(
						Type.Number({
							description:
								"Word-overlap score (0 to 1) at which the fallback warns about a repeat (default 0.6).",
							default: SETTINGS_DEFAULTS.memory.dedup.overlap,
						}),
					),
				},
				{ additionalProperties: true, description: "The duplicate check of a new memory." },
			),
		),
		instructionOverlap: Type.Optional(
			Type.Number({
				description:
					"Share (0 to 1) of a sentence's 4-grams that an instruction file must already hold for the save to be refused (default 0.85).",
				default: SETTINGS_DEFAULTS.memory.instructionOverlap,
			}),
		),
		review: Type.Optional(
			Type.Object(
				{
					project: Type.Optional(
						Type.String({
							description:
								'Review period of a project memory: "<n>d", "<n>w", "<n>m", "<n>y" or "never" (default "6m").',
							default: SETTINGS_DEFAULTS.memory.review.project,
						}),
					),
					reference: Type.Optional(
						Type.String({
							description: 'Review period of a reference memory (default "6m").',
							default: SETTINGS_DEFAULTS.memory.review.reference,
						}),
					),
					state: Type.Optional(
						Type.String({
							description:
								'Review period of a project or reference memory whose text has state words such as "in progress" or "PR open" (default "1m").',
							default: SETTINGS_DEFAULTS.memory.review.state,
						}),
					),
					observed: Type.Optional(
						Type.String({
							description:
								'Review period of every observed memory, also the time before it is archived if nobody confirms it (default "3m"); "never" turns the archive off.',
							default: SETTINGS_DEFAULTS.memory.review.observed,
						}),
					),
					user: Type.Optional(
						Type.String({
							description: 'Review period of a user memory (default "never").',
							default: SETTINGS_DEFAULTS.memory.review.user,
						}),
					),
					feedback: Type.Optional(
						Type.String({
							description: 'Review period of a feedback memory (default "never").',
							default: SETTINGS_DEFAULTS.memory.review.feedback,
						}),
					),
					unusedSessions: Type.Optional(
						nonNegativeSafeInteger({
							description:
								'Sessions without a read after which /memory review lists a memory as "never read" (default 20).',
							default: SETTINGS_DEFAULTS.memory.review.unusedSessions,
						}),
					),
				},
				{ additionalProperties: true, description: "When a memory comes due for review (spec 04)." },
			),
		),
		tidy: Type.Optional(
			Type.Object(
				{
					model: Type.Optional(
						Type.String({
							description: 'Model of /memory tidy: an alias, "provider/id" or a pattern (default "haiku").',
							default: SETTINGS_DEFAULTS.memory.tidy.model,
						}),
					),
				},
				{ additionalProperties: true, description: "/memory tidy." },
			),
		),
	},
	{
		additionalProperties: true,
		description: "Settings of the built-in memory extension (long-term memory). Read from user settings only.",
	},
);

const CommitSettingsSchema = Type.Object(
	{
		model: Type.Optional(
			Type.String({
				description:
					'Model that drafts the message of /commit: an alias from the `models` setting, "provider/model", or "inherit" for the session model.',
				default: SETTINGS_DEFAULTS.commit.model,
			}),
		),
	},
	{ additionalProperties: true, description: "Settings of the built-in commit extension (/commit)." },
);

const ChecksSettingsSchema = Type.Object(
	{
		commands: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Shell commands run in the session's working directory after a turn that changed something (a write or exec tool ran). New errors in their output go to the model before its next request. Empty or unset: the feature is off.",
			}),
		),
		timeoutMs: Type.Optional(
			Type.Number({
				minimum: 1,
				description: "Per command; a command that runs longer is killed and skipped for that check.",
				default: SETTINGS_DEFAULTS.checks.timeoutMs,
			}),
		),
		maxErrors: Type.Optional(
			Type.Number({
				minimum: 1,
				description: "Most errors listed in one message to the model.",
				default: SETTINGS_DEFAULTS.checks.maxErrors,
			}),
		),
	},
	{ additionalProperties: true, description: "Settings of the built-in checks extension (checks after edits)." },
);

const ProtectSettingsSchema = Type.Object(
	{
		secret: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Gitignore patterns of paths the file tools can neither read nor write. The built-in protect extension reads its defaults first, then the user's entries, then the project's, and the last match wins; `!pattern` undoes an earlier match. The lists of user and project settings are concatenated, not replaced.",
				default: SETTINGS_DEFAULTS.protect.secret,
			}),
		),
		readOnly: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Gitignore patterns of paths the file tools can read but not write. Read like `secret`; a path in both lists is a secret.",
				default: SETTINGS_DEFAULTS.protect.readOnly,
			}),
		),
		bash: Type.Optional(
			Type.Boolean({
				description:
					"Whether the built-in protect extension reads `bash` commands (redirections, `tee`, `cp`, `mv`, `rm`, `sed -i`, and reads of secret paths by `cat`, `grep` and the like) before they run and blocks those that touch a protected path. The file tools stay protected when it is off.",
				default: SETTINGS_DEFAULTS.protect.bash,
			}),
		),
		bashExempt: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Gitignore patterns of paths a `bash` command may write although `protect.readOnly` lists them (default `node_modules/`). Never lifts `secret`; does not affect the file tools. The lists of user and project settings are concatenated, not replaced.",
				default: SETTINGS_DEFAULTS.protect.bashExempt,
			}),
		),
	},
	{ additionalProperties: true, description: "Settings of the built-in protect extension (protected paths)." },
);

// xpi roost's block (background sessions). xpi-roost validates it itself (its lib/config.ts: a bad value is skipped)
// and its daemon reads the user's section from <agent dir>/settings.json; this is for the published schema. Defaults are
// in the descriptions. A project's settings cannot set the four environment keys (inheritEnv, envAllowList,
// envDenyList, workspaceEnv) or the three notify keys: a cloned repository must not choose which of the user's environment reaches its sessions.
const RoostPresetSchema = Type.Object(
	{
		model: Type.Optional(Type.String({ description: 'Model of a new session, as "provider/model".' })),
		thinking: Type.Optional(Type.String({ description: "Thinking level of a new session." })),
		dir: Type.Optional(
			Type.String({ description: "Directory of a new session, relative to the hub's (never above it)." }),
		),
	},
	{ additionalProperties: true },
);

const RoostSettingsSchema = Type.Object(
	{
		leftArrowOpensAgents: Type.Optional(
			Type.Boolean({ description: "The left arrow on an empty editor opens the hub. Default true." }),
		),
		reapIdleMinutes: Type.Optional(
			Type.Number({
				exclusiveMinimum: 0,
				description:
					"A background session idle, unattached and unpinned this long is stopped (it can be started again). Default 60.",
			}),
		),
		cleanupDays: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 3650,
				description: "Records of sessions that ended this many days ago are removed; 0 keeps them. Default 30.",
			}),
		),
		dispatchModel: Type.Optional(
			Type.String({ description: 'Model of a new background session, "provider/model".' }),
		),
		dispatchThinking: Type.Optional(Type.String({ description: "Thinking level of a new background session." })),
		inheritEnv: Type.Optional(
			Type.Boolean({
				description:
					"A session starts with the launching shell's environment (less envDenyList); false: envAllowList only. User settings only. Default true.",
			}),
		),
		envAllowList: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Variables carried even when inheritEnv is off or envDenyList names them. User settings only. Default [].",
			}),
		),
		envDenyList: Type.Optional(
			Type.Array(Type.String(), {
				description: 'Variables never carried; "PREFIX*" names a prefix. User settings only. Default [].',
			}),
		),
		workspaceEnv: Type.Optional(
			Type.Union([Type.Literal("shell"), Type.Literal("direnv"), Type.Literal("off")], {
				description:
					'The session directory\'s own environment on top: its shell\'s cd hooks ("shell"), direnv only, or "off". User settings only. Default "shell".',
			}),
		),
		groupBy: Type.Optional(
			Type.Union([Type.Literal("state"), Type.Literal("directory")], {
				description: 'How the hub groups sessions. Default "state".',
			}),
		),
		fullscreen: Type.Optional(
			Type.Boolean({
				description: "The hub covers the whole terminal (false: below the conversation). Default true.",
			}),
		),
		rowDetails: Type.Optional(
			Type.Boolean({ description: "Each row of the hub shows its model and context use. Default true." }),
		),
		notify: Type.Optional(
			Type.Union(
				[
					Type.Literal("auto"),
					Type.Literal("osc9"),
					Type.Literal("osc777"),
					Type.Literal("bell"),
					Type.Literal("off"),
				],
				{ description: 'How the hub makes the terminal notify. Default "auto".' },
			),
		),
		notifyCommand: Type.Optional(
			Type.String({
				description:
					'A command the background service runs (/bin/sh -c) when a session needs you, finishes, fails or holds a message for you, with the hub closed. The event comes in ROOST_NOTIFY_EVENT, _ID, _NAME, _CWD and _TEXT, never in the command text. User settings only. Default "" (none).',
			}),
		),
		notifyOn: Type.Optional(
			Type.Array(
				Type.Union([
					Type.Literal("needs_input"),
					Type.Literal("done"),
					Type.Literal("failed"),
					Type.Literal("held"),
				]),
				{ description: "Which events notifyCommand is run for. User settings only. Default all four." },
			),
		),
		notifySettleSeconds: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 300,
				description:
					'Seconds a "needs input" must still be true before notifyCommand runs; finished and failed wait 2 s. User settings only. Default 10.',
			}),
		),
		presets: Type.Optional(
			Type.Record(Type.String(), RoostPresetSchema, {
				description:
					"Saved choices for new sessions, by name (the user's and a project's merged, a project's winning).",
			}),
		),
	},
	{ additionalProperties: true, description: "Settings of xpi roost (background sessions and the hub)." },
);

// The `claudeSkills` block (skills of Claude Code, read from `~/.claude`). Default off; in a project's settings
// only `false` for a source and extra `exclude` names take effect.
const ClaudeSkillsSettingsSchema = Type.Object(
	{
		user: Type.Optional(
			Type.Boolean({
				description:
					"Read the personal skills of Claude Code (`<claude dir>/skills`, direct children). A project can switch it off, never on.",
				default: SETTINGS_DEFAULTS.claudeSkills.user,
			}),
		),
		plugins: Type.Optional(
			Type.Boolean({
				description: "Read the skills of the enabled Claude Code plugins. A project can switch it off, never on.",
				default: SETTINGS_DEFAULTS.claudeSkills.plugins,
			}),
		),
		exclude: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Names of Claude skills to leave out: the name xpi gives the skill, its plain name, or `plugin:name`. A project's list is added to the user's.",
			}),
		),
	},
	{ additionalProperties: false, description: "Skills read from Claude Code's directories." },
);

// The `xsession` block (messages between this user's xpi sessions, `builtin:xsession`). `inbound` and `enabled` are
// the user's, and a project's value can only tighten them (the stricter wins); `printInbox`, `holdHours` and
// `mailboxDays` are read from the user's settings only (the daemon reads the last two from the user's file).
const XsessionSettingsSchema = Type.Object(
	{
		enabled: Type.Optional(
			Type.Boolean({
				description:
					"Whether messages between sessions are on (default true): the ListAgents and SendMessage session branch, the registration with the background service, the escape handlers. A project's false applies; a project's true over a user's false does not. `-builtin:xsession` and `--no-xsession` also turn it off.",
				default: SETTINGS_DEFAULTS.xsession.enabled,
			}),
		),
		inbound: Type.Optional(
			Type.String({
				description:
					'What happens to a message another session sends this one: "accept" (default), "hold" (kept out of the context until you release it with /inbox) or "refuse". A project setting can only tighten it. Any other value counts as "hold".',
				default: SETTINGS_DEFAULTS.xsession.inbound,
			}),
		),
		printInbox: Type.Optional(
			Type.Boolean({
				description:
					"Whether `xpi -p` registers an inbox for the run (default false: it can send and list, replies cannot reach it). User settings only.",
				default: SETTINGS_DEFAULTS.xsession.printInbox,
			}),
		),
		holdHours: Type.Optional(
			nonNegativeSafeInteger({
				description:
					"Hours a held message waits for you before it expires, 1 to 168 (default 24). User settings only; the background service reads it.",
				default: SETTINGS_DEFAULTS.xsession.holdHours,
			}),
		),
		mailboxDays: Type.Optional(
			nonNegativeSafeInteger({
				description:
					"Days a message waits in the mailbox of an ended background session, 1 to 30 (default 7). User settings only; the background service reads it.",
				default: SETTINGS_DEFAULTS.xsession.mailboxDays,
			}),
		),
	},
	{
		additionalProperties: true,
		description: "Settings of the built-in xsession extension (messages between sessions).",
	},
);

// The `loop` block (`/loop`, `builtin:loop`). A project's settings can only tighten them: `minIntervalSeconds` can only go
// up, `maxActive`, `expiryHours` and `maxIterations` only down, and a project's `enabled: true` does not override a
// user's `false`. Out-of-range values are clamped by the reader (`extensions/loop/settings.ts`).
const LoopSettingsSchema = Type.Object(
	{
		enabled: Type.Optional(
			Type.Boolean({
				description:
					"Whether the built-in /loop is on (default true). A project's false applies; a project's true over a user's false does not. `-builtin:loop` also turns it off.",
				default: SETTINGS_DEFAULTS.loop.enabled,
			}),
		),
		minIntervalSeconds: Type.Optional(
			nonNegativeSafeInteger({
				description:
					"The shortest fixed interval, in seconds, 10 to 86400 (default 60). A project can only raise it.",
				default: SETTINGS_DEFAULTS.loop.minIntervalSeconds,
			}),
		),
		maxActive: Type.Optional(
			nonNegativeSafeInteger({
				description: "Loops running at one time in a session, 1 to 5 (default 1). A project can only lower it.",
				default: SETTINGS_DEFAULTS.loop.maxActive,
			}),
		),
		expiryHours: Type.Optional(
			nonNegativeSafeInteger({
				description:
					"A loop's default lifetime in hours, 1 to 720 (default 24). `--for` may ask for more, up to 720. A project can only lower it.",
				default: SETTINGS_DEFAULTS.loop.expiryHours,
			}),
		),
		maxIterations: Type.Optional(
			nonNegativeSafeInteger({
				description:
					"A loop's default tick limit, 1 to 1000 (default 100). `--max` may ask for more, up to 1000. A project can only lower it.",
				default: SETTINGS_DEFAULTS.loop.maxIterations,
			}),
		),
	},
	{ additionalProperties: true, description: "Settings of the built-in loop extension (/loop)." },
);

// The `web` block (built-in web tools: web_search, web_fetch, web_read). `builtin:web` (extensions/web/settings.ts)
// resolves it: values are literals, `$NAME`, `${NAME}` or `!command`, and a project's settings may set only
// `search.order` and `fetch.jinaReader` (false): keys, base URLs, custom providers and `allow` come from the user's
// settings only.
const WebApiProviderSchema = (name: string, extra: string) =>
	Type.Object(
		{
			apiKey: Type.Optional(
				Type.String({
					description: `API key for ${name}${extra}. A literal, \`$NAME\` or \`\${NAME}\` (an environment variable) or \`!command\`.`,
				}),
			),
			baseUrl: Type.Optional(
				Type.String({
					description: `Replaces the API root of ${name} (a gateway or a mirror). Reached even on a private address.`,
				}),
			),
		},
		{ additionalProperties: true, description: `Settings of the ${name} search provider.` },
	);

const WebCustomProviderSchema = Type.Object(
	{
		url: Type.String({ description: "Endpoint of the search API (http or https), no credentials in it." }),
		method: Type.Optional(Type.Union([Type.Literal("GET"), Type.Literal("POST")], { default: "GET" })),
		apiKey: Type.Optional(Type.String({ description: "Resolved like the other keys." })),
		apiKeyHeader: Type.Optional(
			Type.String({ description: "Header that carries `apiKey` (use this or `apiKeyQuery`)." }),
		),
		apiKeyPrefix: Type.Optional(Type.String({ description: "Prefix of the header value, for example `Bearer `." })),
		apiKeyQuery: Type.Optional(Type.String({ description: "Query parameter that carries `apiKey`." })),
		headers: Type.Optional(
			Type.Record(Type.String(), Type.String(), { description: "Extra headers; values are resolved." }),
		),
		query: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: "Query parameters; `{query}` and `{count}` in a value are replaced.",
			}),
		),
		body: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "JSON body (POST only)." })),
		results: Type.Optional(
			Type.String({ description: "Path to the result array in the response; empty: the response itself." }),
		),
		fields: Type.Object(
			{
				title: Type.String(),
				url: Type.String(),
				snippet: Type.Optional(Type.String()),
			},
			{ description: "Paths of the fields of one result." },
		),
	},
	{ additionalProperties: true },
);

const WebSettingsSchema = Type.Object(
	{
		exa: Type.Optional(WebApiProviderSchema("Exa", " (the keyless hosted endpoint is used without one)")),
		brave: Type.Optional(WebApiProviderSchema("Brave Search", "")),
		tavily: Type.Optional(WebApiProviderSchema("Tavily", "")),
		jina: Type.Optional(WebApiProviderSchema("Jina Search (s.jina.ai)", "")),
		searxng: Type.Optional(
			Type.Object(
				{
					baseUrl: Type.String({
						description: "Base URL of a SearXNG instance. Reached even on a private address.",
					}),
					headers: Type.Optional(
						Type.Record(Type.String(), Type.String(), { description: "Extra headers; values are resolved." }),
					),
				},
				{ additionalProperties: true, description: "Settings of the SearXNG search provider (self-hosted)." },
			),
		),
		customProviders: Type.Optional(
			Type.Record(Type.String(), WebCustomProviderSchema, {
				description:
					"Search providers you define: name (lowercase letters, digits, `-`) to endpoint. A name may not be a built-in provider.",
			}),
		),
		search: Type.Optional(
			Type.Object(
				{
					order: Type.Optional(
						Type.Array(Type.String(), {
							description:
								"Provider ids to try first, in this order. Default: SearXNG, OpenAI, Brave, Tavily, Jina, Kimi and your custom providers (the configured ones), then Exa, then DuckDuckGo. A project's settings may set this.",
						}),
					),
				},
				{ additionalProperties: true },
			),
		),
		fetch: Type.Optional(
			Type.Object(
				{
					jinaReader: Type.Optional(
						Type.Boolean({
							description:
								"Send a page to Jina Reader (r.jina.ai) when the local fetch fails or extracts nothing. A project's settings may only turn it off.",
							default: true,
						}),
					),
				},
				{ additionalProperties: true },
			),
		),
		allow: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Hosts (`example.com`, `*.example.com`) or CIDR ranges (`10.0.0.0/8`, a bare IP) that web_fetch may reach although they are private. Read from the user's settings only.",
			}),
		),
	},
	{ additionalProperties: true, description: "Settings of the built-in web tools (web_search, web_fetch, web_read)." },
);

export const SettingsSchema = Type.Object(
	{
		$schema: Type.Optional(Type.String({ description: "JSON Schema reference." })),
		lastChangelogVersion: Type.Optional(Type.String()),
		extensionChangelogVersions: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: "Last seen changelog version per extension package.",
			}),
		),
		defaultProvider: Type.Optional(Type.String()),
		defaultModel: Type.Optional(Type.String()),
		defaultThinkingLevel: Type.Optional(ModelThinkingLevelSchema),
		modelThinkingLevels: Type.Optional(
			Type.Record(Type.String(), ModelThinkingLevelSchema, {
				description: 'Per-model default thinking level overrides keyed by "provider/modelId".',
			}),
		),
		transport: Type.Optional(
			Type.Union(
				[Type.Literal("auto"), Type.Literal("sse"), Type.Literal("websocket"), Type.Literal("websocket-cached")],
				{ default: SETTINGS_DEFAULTS.transport },
			),
		),
		sessionShareDestination: Type.Optional(
			Type.Union([Type.Literal("auto"), Type.Literal("gist"), Type.Literal("radius")], {
				description:
					'Destination used by /share. "auto" uses Radius when authenticated and otherwise creates a GitHub gist.',
				default: SETTINGS_DEFAULTS.sessionShareDestination,
			}),
		),
		steeringMode: Type.Optional(
			Type.Union([Type.Literal("all"), Type.Literal("one-at-a-time")], {
				default: SETTINGS_DEFAULTS.steeringMode,
			}),
		),
		followUpMode: Type.Optional(
			Type.Union([Type.Literal("all"), Type.Literal("one-at-a-time")], {
				default: SETTINGS_DEFAULTS.followUpMode,
			}),
		),
		theme: Type.Optional(Type.String()),
		compaction: Type.Optional(CompactionSettingsSchema),
		branchSummary: Type.Optional(BranchSummarySettingsSchema),
		retry: Type.Optional(RetrySettingsSchema),
		hideThinkingBlock: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.hideThinkingBlock })),
		staleEditGuard: Type.Optional(
			Type.Boolean({
				description:
					"Make edit and write fail on a file that was not read in this session or changed since it was read.",
				default: SETTINGS_DEFAULTS.staleEditGuard,
			}),
		),
		externalEditor: Type.Optional(
			Type.String({ description: "Command for Ctrl+G external editor; takes precedence over VISUAL and EDITOR." }),
		),
		shellPath: Type.Optional(
			Type.String({
				description: "Custom shell path, for example for Cygwin on Windows, with support for leading ~ expansion.",
			}),
		),
		quietStartup: Type.Optional(
			Type.Union([Type.Boolean(), Type.Literal("header")], {
				description: 'When true, hide all startup output. When "header", keep only the startup header.',
				default: SETTINGS_DEFAULTS.quietStartup,
			}),
		),
		defaultProjectTrust: Type.Optional(
			Type.Union([Type.Literal("ask"), Type.Literal("always"), Type.Literal("never")], {
				description: "Global setting only.",
				default: SETTINGS_DEFAULTS.defaultProjectTrust,
			}),
		),
		shellCommandPrefix: Type.Optional(
			Type.String({ description: "Prefix prepended to every bash command, for example to enable shell aliases." }),
		),
		npmCommand: Type.Optional(
			Type.Array(Type.String(), {
				description:
					'Command used for npm package lookup and installation, in argv form such as ["mise", "exec", "node@20", "--", "npm"].',
			}),
		),
		selfUpdateCommand: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				description:
					'Command `pi update` runs to update Pi itself, in argv form such as ["mise", "use", "-g", "npm:{packageName}@{version}"]. Placeholders: {packageName}, {version}, {installSpec}. XPI_SELF_UPDATE_COMMAND takes precedence. Global setting only.',
			}),
		),
		collapseChangelog: Type.Optional(
			Type.Boolean({
				description: "Show the condensed changelog after update; use /changelog for the full changelog.",
				default: SETTINGS_DEFAULTS.collapseChangelog,
			}),
		),
		enableAnalytics: Type.Optional(
			Type.Boolean({
				description: "Opt in to analytics data sharing.",
				default: SETTINGS_DEFAULTS.enableAnalytics,
			}),
		),
		trackingId: Type.Optional(
			Type.String({ description: "Analytics tracking identifier, generated when analytics is enabled." }),
		),
		packages: Type.Optional(
			Type.Array(PackageSourceSchema, {
				description: "npm or git package sources, as strings or objects with resource filtering.",
			}),
		),
		extensions: Type.Optional(
			Type.Array(Type.String(), { description: "Local extension file paths or directories." }),
		),
		deviceId: Type.Optional(
			Type.String({
				description: "Stable installation UUID, generated when authentication first needs it. Global only.",
			}),
		),
		skills: Type.Optional(SkillsInputSchema),
		prompts: Type.Optional(
			Type.Array(Type.String(), { description: "Local prompt template file paths or directories." }),
		),
		themes: Type.Optional(Type.Array(Type.String(), { description: "Local theme file paths or directories." })),
		enableSkillCommands: Type.Optional(
			Type.Boolean({
				description: "Register skills as /skill:name commands.",
				default: SETTINGS_DEFAULTS.enableSkillCommands,
			}),
		),
		claudeSkills: Type.Optional(ClaudeSkillsSettingsSchema),
		terminal: Type.Optional(TerminalSettingsSchema),
		images: Type.Optional(ImageSettingsSchema),
		enabledModels: Type.Optional(
			Type.Array(Type.String(), {
				description: "Model patterns for cycling, in the same format as the --models CLI flag.",
			}),
		),
		models: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description:
					'Model aliases shared by extensions (ctx.complete) and subagents, alias to a model reference such as "provider/id". subagent.models wins for subagents.',
			}),
		),
		defaultTools: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Initial tool selection. Plain names replace the inherited selection; +name and -name entries add or remove tools.",
			}),
		),
		doubleEscapeAction: Type.Optional(
			Type.Union([Type.Literal("fork"), Type.Literal("tree"), Type.Literal("none")], {
				description: "Action for double-escape with an empty editor.",
				default: SETTINGS_DEFAULTS.doubleEscapeAction,
			}),
		),
		treeFilterMode: Type.Optional(
			Type.Union(
				[
					Type.Literal("default"),
					Type.Literal("no-tools"),
					Type.Literal("user-only"),
					Type.Literal("labeled-only"),
					Type.Literal("all"),
				],
				{
					description: "Default filter when opening /tree.",
					default: SETTINGS_DEFAULTS.treeFilterMode,
				},
			),
		),
		thinkingBudgets: Type.Optional(
			thinkingBudgetsSettings({
				description: "Custom token budgets for thinking levels.",
			}),
		),
		editorPaddingX: Type.Optional(
			Type.Number({
				description: "Horizontal padding for the input editor.",
				default: SETTINGS_DEFAULTS.editorPaddingX,
			}),
		),
		outputPad: Type.Optional(
			Type.Union([Type.Literal(0), Type.Literal(1)], {
				description: "Horizontal padding for transcript content.",
				default: SETTINGS_DEFAULTS.outputPad,
			}),
		),
		autocompleteMaxVisible: Type.Optional(
			Type.Number({
				description: "Maximum visible items in the autocomplete dropdown.",
				default: SETTINGS_DEFAULTS.autocompleteMaxVisible,
			}),
		),
		showHardwareCursor: Type.Optional(
			Type.Boolean({ description: "Show the terminal cursor while still positioning it for IME." }),
		),
		markdown: Type.Optional(MarkdownSettingsSchema),
		warnings: Type.Optional(WarningSettingsSchema),
		notices: Type.Optional(NoticeSettingsSchema),
		codemode: Type.Optional(CodemodeSettingsSchema),
		sessionDir: Type.Optional(
			Type.String({
				description: "Custom session storage directory, in the same format as the --session-dir CLI flag.",
			}),
		),
		httpProxy: Type.Optional(
			Type.String({ description: "Proxy URL applied as HTTP_PROXY and HTTPS_PROXY for Pi-managed HTTP clients." }),
		),
		httpIdleTimeoutMs: Type.Optional(
			timeoutSetting({
				description: 'HTTP header or body idle timeout in milliseconds; 0 or "disabled" disables it.',
			}),
		),
		cacheWarming: Type.Optional(
			Type.Union([Type.Literal("off"), Type.Literal("streaming"), Type.Literal("idle")], {
				description:
					'Cache-warming profile. "idle" also warms between agent runs. Global only because each refresh costs money.',
				default: SETTINGS_DEFAULTS.cacheWarming,
			}),
		),
		websocketConnectTimeoutMs: Type.Optional(
			timeoutSetting({
				description: 'WebSocket connect or open handshake timeout in milliseconds; 0 or "disabled" disables it.',
			}),
		),
		tuiMode: Type.Optional(
			Type.Union([Type.Literal("regular"), Type.Literal("fullscreen")], {
				default: SETTINGS_DEFAULTS.tuiMode,
			}),
		),
		fullscreenExitOutput: Type.Optional(
			Type.Union([Type.Literal("transcript"), Type.Literal("resume-hint")], {
				description: "No effect in regular TUI mode.",
				default: SETTINGS_DEFAULTS.fullscreenExitOutput,
			}),
		),
		fullscreenScrollbar: Type.Optional(
			Type.Union([Type.Literal("auto"), Type.Literal("always"), Type.Literal("hidden")], {
				description: "No effect in regular TUI mode.",
				default: SETTINGS_DEFAULTS.fullscreenScrollbar,
			}),
		),
		fullscreenCopyOnSelect: Type.Optional(
			Type.Boolean({
				description: "No effect in regular TUI mode.",
				default: SETTINGS_DEFAULTS.fullscreenCopyOnSelect,
			}),
		),
		fullscreenWheelScrollLines: Type.Optional(
			Type.Union([Type.Number(), Type.Literal("auto")], {
				description: "Lines scrolled per wheel event in fullscreen mode; numeric values are clamped from 1 to 100.",
				default: SETTINGS_DEFAULTS.fullscreenWheelScrollLines,
			}),
		),
		queueMode: Type.Optional(
			Type.Union([Type.Literal("all"), Type.Literal("one-at-a-time")], {
				description: "Legacy setting migrated to steeringMode.",
				deprecated: true,
			}),
		),
		websockets: Type.Optional(
			Type.Boolean({ description: "Legacy setting migrated to transport.", deprecated: true }),
		),
		subagent: Type.Optional(SubagentSettingsSchema),
		agentTeams: Type.Optional(AgentTeamsSettingsSchema),
		relay: Type.Optional(RelaySettingsSchema),
		commit: Type.Optional(CommitSettingsSchema),
		memory: Type.Optional(MemorySettingsSchema),
		checks: Type.Optional(ChecksSettingsSchema),
		protect: Type.Optional(ProtectSettingsSchema),
		roost: Type.Optional(RoostSettingsSchema),
		xsession: Type.Optional(XsessionSettingsSchema),
		loop: Type.Optional(LoopSettingsSchema),
		web: Type.Optional(WebSettingsSchema),
		showCacheMissNotices: Type.Optional(
			Type.Boolean({
				description: "Legacy setting migrated to notices.",
				deprecated: true,
			}),
		),
	},
	{ additionalProperties: true },
);

type SettingsInput = Static<typeof SettingsSchema>;

export interface CompactionModelOverride extends Static<typeof CompactionModelOverrideSchema> {}
export interface CompactionSettings extends Static<typeof CompactionSettingsSchema> {}
export interface BranchSummarySettings extends Static<typeof BranchSummarySettingsSchema> {}
export interface ProviderRetrySettings extends Static<typeof ProviderRetrySettingsSchema> {}
export interface RetrySettings extends Omit<Static<typeof RetrySettingsSchema>, "maxDelayMs"> {}
export interface TerminalSettings extends Static<typeof TerminalSettingsSchema> {}
export interface ImageSettings extends Static<typeof ImageSettingsSchema> {}
export interface ThinkingBudgetsSettings extends Static<typeof ThinkingBudgetsSettingsSchema> {}
export type MermaidRenderingMode = NonNullable<Static<typeof MarkdownSettingsSchema>["mermaid"]>;
export interface MarkdownSettings extends Static<typeof MarkdownSettingsSchema> {}
export interface WarningSettings extends Static<typeof WarningSettingsSchema> {}
export interface NoticeSettings extends Static<typeof NoticeSettingsSchema> {}
export interface CodemodeSettings extends Static<typeof CodemodeSettingsSchema> {}
export type DefaultProjectTrust = NonNullable<SettingsInput["defaultProjectTrust"]>;
export type QuietStartup = NonNullable<SettingsInput["quietStartup"]>;
export type TransportSetting = NonNullable<SettingsInput["transport"]>;
export type SessionShareDestination = NonNullable<SettingsInput["sessionShareDestination"]>;
export type PackageSource = Static<typeof PackageSourceSchema>;
export type FullscreenExitOutput = NonNullable<SettingsInput["fullscreenExitOutput"]>;
export type TuiMode = NonNullable<SettingsInput["tuiMode"]>;
export type CacheWarmingMode = NonNullable<SettingsInput["cacheWarming"]>;
export interface Settings
	extends Omit<SettingsInput, "queueMode" | "retry" | "showCacheMissNotices" | "skills" | "websockets"> {
	retry?: RetrySettings;
	skills?: string[];
}
