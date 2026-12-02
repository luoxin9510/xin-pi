// Argument parsing of the acceptance run: `run.ts [--selftest] [--cli <cli.js>] [--auth <auth.json>] [--model <m>] [--keep] [--only <n,n>]`.

export interface EvalArgs {
	selftest: boolean;
	cli: string;
	auth: string;
	model: string;
	keep: boolean;
	/** Step 7: a cacheRead of 0 is a warning, not a failure (the prompt may be below the model's cache minimum). */
	allowNoCache: boolean;
	/** Step numbers to run (1 to 8); empty: all. */
	only: number[];
}

export const MODEL = "anthropic/claude-haiku-5-5";

export function parseEvalArgs(argv: string[], defaults: { cli: string; auth: string }): EvalArgs {
	const out: EvalArgs = {
		selftest: false,
		cli: defaults.cli,
		auth: defaults.auth,
		model: MODEL,
		keep: false,
		allowNoCache: false,
		only: [],
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		const value = (): string => {
			const v = argv[++i];
			if (v === undefined) throw new Error(`${a} needs a value`);
			return v;
		};
		if (a === "--selftest") out.selftest = true;
		else if (a === "--keep") out.keep = true;
		else if (a === "--allow-no-cache") out.allowNoCache = true;
		else if (a === "--cli") out.cli = value();
		else if (a === "--auth") out.auth = value();
		else if (a === "--model") out.model = value();
		else if (a === "--only") {
			out.only = value()
				.split(",")
				.map((n) => Number(n));
			if (out.only.some((n) => !Number.isInteger(n) || n < 1 || n > 8))
				throw new Error("--only takes step numbers 1 to 8");
		} else throw new Error(`unknown argument ${a}`);
	}
	// Haiku only (AGENTS.md): any other model is refused, so a run cannot spend more by a typo
	if (!/haiku/.test(out.model)) throw new Error(`--model must be a Haiku model, not ${out.model}`);
	return out;
}
