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
	["Google API key", /\bAIza[0-9A-Za-z_-]{35}/],
	["JSON web token", /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\./],
	["bearer token", /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/],
	["password in a URL", /:\/\/[^\s/:@]+:[^\s/@]+@/],
];

const ASSIGNMENT =
	/\b(?:password|passwd|secret|token|api[_-]?key|credential)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?([^\s"']{8,})/gi;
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
	for (const match of text.matchAll(LONG_RUN)) {
		const token = match[0];
		if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(token) || looksLikePath(token)) continue;
		// A random secret mixes classes; an identifier written in one case (kebab-case, snake_case) is not one.
		const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(token)).length;
		if (classes >= 2 && entropy(token) > 4.0) return "long random string";
	}
	return undefined;
}

/** The refusal text for a field, or undefined when it is clean. */
export function secretProblem(field: string, text: string): string | undefined {
	const kind = findSecret(text);
	if (kind === undefined) return undefined;
	return `${field} looks like it holds a secret (${kind}); secrets are never saved. If this is not a secret, rephrase it.`;
}
