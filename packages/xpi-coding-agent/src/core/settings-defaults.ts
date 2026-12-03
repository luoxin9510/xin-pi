import { DEFAULT_MAX_AGENT_RETRY_DELAY_MS } from "xpi-ai/utils/retry";

/** Runtime defaults shared by settings accessors and the published JSON Schema. */
export const SETTINGS_DEFAULTS = {
	transport: "auto",
	sessionShareDestination: "auto",
	steeringMode: "one-at-a-time",
	followUpMode: "one-at-a-time",
	compaction: {
		enabled: true,
		reserveTokens: 16384,
		keepRecentTokens: 20000,
		prune: {
			enabled: true,
			protectTokens: 40000,
			minSavingsTokens: 20000,
		},
	},
	branchSummary: {
		reserveTokens: 16384,
		skipPrompt: false,
	},
	retry: {
		enabled: true,
		maxRetries: 3,
		baseDelayMs: 2000,
		maxAgentDelayMs: DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
		provider: {
			maxRetryDelayMs: 60000,
		},
	},
	commit: {
		model: "haiku",
	},
	// The built-in xsession extension (messages between sessions): inbound and enabled can only be tightened by a project.
	xsession: { enabled: true, inbound: "accept", printInbox: false, holdHours: 24, mailboxDays: 7 },
	// The built-in loop extension (`/loop`): a project can only tighten these (enabled, minIntervalSeconds up, the rest down).
	loop: { enabled: true, minIntervalSeconds: 60, maxActive: 1, expiryHours: 24, maxIterations: 100 },
	// The built-in memory extension (specs 02 and 03). Read from user settings only.
	memory: {
		enabled: true,
		maxIndexTokens: 4000,
		maxLineChars: 200,
		maxBodyBytes: 4096,
		// Spec 03: the duplicate check (a side model call, then word overlap) and the instruction-file check.
		dedup: { enabled: true, model: "haiku", timeoutMs: 8000, overlap: 0.6 },
		instructionOverlap: 0.85,
		// Spec 04: review periods ("<n>d", "<n>w", "<n>m", "<n>y" or "never"), the unused-memory window, and the tidy model.
		review: {
			project: "6m",
			reference: "6m",
			state: "1m",
			observed: "3m",
			user: "never",
			feedback: "never",
			unusedSessions: 20,
		},
		tidy: { model: "haiku" },
	},
	checks: {
		timeoutMs: 60000,
		maxErrors: 20,
	},
	// Documentation only: the settings accessor does not merge these in. The built-in protect extension puts them in
	// front of the user's and the project's lists.
	protect: {
		secret: [".env", ".env.*", "!.env.example", "!.env.sample", "*.pem", "*.key", "id_rsa*", "id_ed25519*", "!*.pub"],
		readOnly: [".git/", "node_modules/", "codemode-templates/"],
		bash: true,
		bashExempt: ["node_modules/"],
	},
	hideThinkingBlock: false,
	staleEditGuard: true,
	quietStartup: false,
	defaultProjectTrust: "ask",
	collapseChangelog: false,
	enableAnalytics: false,
	enableSkillCommands: true,
	// Claude Code skills (spec xpi-claude-skills/01): off by default; a project can only switch a source off and add to `exclude`.
	claudeSkills: { user: false, plugins: false, exclude: [] as string[] },
	terminal: {
		showImages: true,
		imageWidthCells: 60,
		clearOnShrink: false,
		showTerminalProgress: false,
	},
	images: {
		autoResize: true,
		blockImages: false,
	},
	doubleEscapeAction: "tree",
	treeFilterMode: "default",
	editorPaddingX: 0,
	outputPad: 1,
	autocompleteMaxVisible: 5,
	markdown: {
		codeBlockIndent: "  ",
		mermaid: "streaming",
	},
	warnings: {
		anthropicExtraUsage: true,
	},
	notices: {
		cacheMisses: false,
		cacheWarming: false,
		compactionCosts: false,
		reasoningDrops: false,
	},
	codemode: {
		coreTools: ["read", "edit", "write", "bash"],
		inlineBudget: 3000,
		indexBudget: 1200,
		describeBudget: 4000,
	},
	cacheWarming: "streaming",
	tuiMode: "fullscreen",
	fullscreenExitOutput: "transcript",
	fullscreenScrollbar: "auto",
	fullscreenCopyOnSelect: true,
	fullscreenWheelScrollLines: "auto",
} as const;
