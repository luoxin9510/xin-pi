// The secret scan (spec 02 section 5.2 stage 5, decision 18). A hit refuses the save, names the kind and never echoes
// the value. There is no switch to turn it off.

const PLACEHOLDER = /^(?:<[^>]*>|\$\{[^}]*\}|x{3,}|\*{3,}|\.{3,}|\[[^\]]*\]|your[-_ ].*|example.*|changeme)$/i;

const PATTERNS: Array<[string, RegExp]> = [
	["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
	["AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
	["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}/],
	["GitHub token", /\bgithub_pat_[A-Za-z0-9_]{20,}/],
	["API key (sk-ant-)", /\bsk-ant-[A-Za-z0-9_-]{8,}/],
	["API key (sk-)", /\bsk-[A-Za-z0-9_-]{20,}/],
	["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{8,}/],
	["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
	["Google API key", /\bAIza[0-9A-Za-z_-]{35}/],
	["JSON web token", /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\./],
	["bearer token", /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/],
	["password in a URL", /:\/\/[^\s/:@]+:[^\s/@]+@/],
];

const ASSIGNMENT =
	/\b(?:password|passwd|secret|token|api[_-]?key|credential)[A-Za-z0-9_]*["'`*]*\s*[:=]\s*["']?([^\s"']{8,})/gi;
// A 32 to 64 digit hex string is a hash unless the words around it call it a key, a token or a secret. The English words
// stand alone ("keyed", "tokenizer" do not count; "api_key" does).
const LABEL = "(?:(?<![A-Za-z])(?:key|token|secret)s?(?![A-Za-z])|密钥|令牌)";
const HEX_KEY = new RegExp(`${LABEL}[^\\n]{0,24}?(?<![0-9a-fA-F])([0-9a-f]{32,64})(?![0-9a-fA-F])`, "gi");
// A 40 or 64 digit value is a git or sha256 digest, as in LONG_RUN, unless the label is directly before it: only
// ":", "=", "is", "是", quotes or whitespace between ("secret: X", "api_key=X", "token is X", "密钥是 X").
const LABELLED_HEX = new RegExp(
	`${LABEL}(?:[\\s:=："'“”\`*]|是|为|\\bis\\b)+(?<![0-9a-fA-F])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![0-9a-fA-F])`,
	"i",
);
// "the password is hunter2", "密码是 abc12345": a value after the word, with a digit, mixed case or a symbol in it.
const PROSE = /(?:password|passwd|passcode|口令|密码)\s*(?:is|was|:|：|是|为)\s*["'“]?([^\s"'”,;，。]{6,})/gi;
const LONG_RUN = /[A-Za-z0-9+/=_-]{32,}/g;

function entropy(text: string): number {
	const counts = new Map<string, number>();
	for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
	let bits = 0;
	for (const count of counts.values()) {
		const p = count / text.length;
		bits -= p * Math.log2(p);
	}
	return bits;
}

function looksLikePath(token: string): boolean {
	const parts = token.split("/");
	return parts.length >= 2 && parts.every((part) => part.length <= 20);
}

/** The kind of secret found in `text`, or undefined. Never returns the value. */
export function findSecret(text: string): string | undefined {
	for (const [kind, re] of PATTERNS) if (re.test(text)) return kind;
	for (const match of text.matchAll(ASSIGNMENT)) {
		if (!PLACEHOLDER.test(match[1] ?? "")) return "assignment of a password, token or key";
	}
	for (const match of text.matchAll(HEX_KEY)) {
		if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(match[1] ?? "")) return "hex key";
	}
	if (LABELLED_HEX.test(text)) return "hex key";
	for (const match of text.matchAll(PROSE)) {
		const value = match[1] ?? "";
		if (PLACEHOLDER.test(value)) continue;
		if (
			/[0-9]/.test(value) ||
			(/[a-z]/.test(value) && /[A-Z]/.test(value)) ||
			/[^A-Za-z0-9\u4e00-\u9fff]/.test(value)
		)
			return "password stated in words";
	}
	for (const match of text.matchAll(LONG_RUN)) {
		const token = match[0];
		if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(token) || looksLikePath(token)) continue;
		// A random secret holds digits among its letters; an identifier of letters only (kebab-case, snake_case, a long
		// CamelCase name) is not one.
		if (/[0-9]/.test(token) && /[A-Za-z]/.test(token) && entropy(token) > 4.0) return "long random string";
	}
	return undefined;
}

/** The refusal text for a field, or undefined when it is clean. */
export function secretProblem(field: string, text: string): string | undefined {
	const kind = findSecret(text);
	if (kind === undefined) return undefined;
	return `${field} looks like it holds a secret (${kind}); secrets are never saved. If this is not a secret, rephrase it.`;
}
