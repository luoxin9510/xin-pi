const NETWORK_ERROR_CODES = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"ENOTFOUND",
	"EPIPE",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_SOCKET",
]);

/** Matches the "<source> returned 503" and "...: 503: <body>" messages the source fetchers throw. */
const TRANSIENT_STATUS = /(?:returned |: )(429|5\d\d)\b/;

function errorCode(error: unknown): string | undefined {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : undefined;
}

/**
 * True for failures worth retrying: network errors (undici "fetch failed",
 * timeouts, resets) and HTTP 429/5xx. Other 4xx and parse or validation errors
 * are not transient.
 */
export function isTransientFetchError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error.name === "TimeoutError") return true;
	if (error instanceof TypeError && error.message === "fetch failed") return true;
	const code = errorCode(error) ?? errorCode(error.cause);
	if (code !== undefined && NETWORK_ERROR_CODES.has(code)) return true;
	return TRANSIENT_STATUS.test(error.message);
}

export interface RetryOptions {
	/** Wait before attempt 2, 3, ...; the number of attempts is `delaysMs.length + 1`. */
	delaysMs?: number[];
	sleep?: (ms: number) => Promise<void>;
	log?: (message: string) => void;
}

/** Run `fetcher`, retrying transient failures with the given backoff. The last error is thrown. */
export async function retryTransient<T>(
	label: string,
	fetcher: () => Promise<T>,
	options: RetryOptions = {},
): Promise<T> {
	const delaysMs = options.delaysMs ?? [1000, 3000];
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const log = options.log ?? console.warn;
	for (let attempt = 0; ; attempt++) {
		try {
			return await fetcher();
		} catch (error) {
			if (attempt >= delaysMs.length || !isTransientFetchError(error)) throw error;
			const delay = delaysMs[attempt];
			log(
				`Fetching ${label} failed (${error instanceof Error ? error.message : String(error)}); retry ${attempt + 1}/${delaysMs.length} in ${delay}ms`,
			);
			await sleep(delay);
		}
	}
}
