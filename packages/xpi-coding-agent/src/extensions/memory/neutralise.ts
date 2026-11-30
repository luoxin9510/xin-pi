// Characters and markup the store refuses at write and neutralises at read (spec 02 section 5.2 stage 4, decision 18).
// `PROMPT_TAGS` is one constant used by both sides.

export const PROMPT_TAGS = [
	"memory",
	"system-reminder",
	"system",
	"instructions",
	"project_instructions",
	"project_context",
	"skills",
	"tools",
	"rules",
	"docs",
	"schemes",
	"preamble",
	"addendum",
	"cwd",
	"mcp_servers",
	"function_calls",
	"invoke",
] as const;

const TAG_RE = new RegExp(`<\\s*\\/?\\s*(?:${PROMPT_TAGS.join("|")})(?![A-Za-z0-9_])`, "i");
const TAG_RE_G = new RegExp(TAG_RE.source, "gi");
// C0/C1 controls except \n and \t.
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const CF_RE = /\p{Cf}/u;
const SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ROLE_RE = /^(?:Human|Assistant|System):/m;

function position(text: string, index: number): string {
	const before = text.slice(0, index);
	const line = before.split("\n").length;
	const column = index - (before.lastIndexOf("\n") + 1) + 1;
	return `line ${line}, column ${column}`;
}

/** The refusal for `text` (a field called `field`), with the position of the first hit; undefined when it is clean. */
export function textProblem(field: string, text: string): string | undefined {
	const checks: Array<[RegExp, string]> = [
		[CONTROL_RE, "a control character"],
		[SURROGATE_RE, "an unpaired surrogate"],
		[/[\u{E0000}-\u{E007F}]/u, "a character of the Unicode tag block"],
		[CF_RE, "an invisible formatting character (zero-width, bidi control or similar)"],
		[TAG_RE, "text that imitates the prompt's markup"],
		[ROLE_RE, "a line that starts like a chat role"],
		[/antml:/, 'the string "antml:"'],
	];
	for (const [re, what] of checks) {
		const match = re.exec(text);
		if (match) return `${field} contains ${what} at ${position(text, match.index)}: remove or rephrase it`;
	}
	return undefined;
}

/** Read side: deletes invisible characters and defuses prompt-markup tags (`<` becomes U+2039). */
export function neutralise(text: string): string {
	return text
		.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "")
		.replace(/\p{Cf}/gu, "")
		.replace(TAG_RE_G, (match) => `‹${match.slice(1)}`);
}
