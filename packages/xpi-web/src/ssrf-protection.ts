/**
 * Private-network guard. Ported from pi-web-access (ssrf-protection.ts) and changed as the spec says (section 7):
 * 198.18.0.0/15 is allowed, `allow` lists hosts or CIDR ranges, configured endpoints are exempt for their own origin
 * only, and the connection uses the address that was checked.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { EnvHttpProxyAgent } from "undici";
import type { WebConfig } from "./config.ts";

const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type LookupAddress = { address: string; family: number };
export type Lookup = (hostname: string) => Promise<LookupAddress[]>;
type Fetch = typeof fetch;

/** The part of `WebConfig` the network rules need. */
export type NetworkRules = Pick<WebConfig, "allow" | "exemptEndpoints">;

/**
 * The `dispatcher` field of a `fetch` init. Node's `fetch` types come from undici-types, a second copy of the types of
 * the undici package the agent installs; the objects are the same implementation, so the one cast lives here.
 */
export function dispatcherInit(dispatcher: EnvHttpProxyAgent | undefined): Pick<RequestInit, "dispatcher"> {
	return dispatcher ? { dispatcher: dispatcher as unknown as RequestInit["dispatcher"] } : {};
}

/** Parsed entry from the allow list: a network address (4 or 16 bytes) + prefix length. */
interface ParsedCidr {
	bytes: Uint8Array;
	prefix: number;
}

interface AllowList {
	hosts: string[];
	cidrs: ParsedCidr[];
}

export interface ValidationOptions {
	rules: NetworkRules;
	lookup?: Lookup;
	/** True for the target of a redirect: configured endpoints are not exempt there. */
	redirectHop?: boolean;
}

interface RedirectRequestInitArgs {
	from: URL;
	to: URL;
	init: RequestInit;
	response: Response;
}

export interface FetchRemoteOptions {
	rules: NetworkRules;
	lookup?: Lookup;
	fetch?: Fetch;
	maxRedirects?: number;
	onRedirect?: (args: RedirectRequestInitArgs) => RequestInit;
}

async function defaultLookup(hostname: string): Promise<LookupAddress[]> {
	return dnsLookup(hostname, { all: true, verbatim: true });
}

function normalizeHostname(hostname: string): string {
	return hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
}

/** Parse `web.allow`: a CIDR range, a bare IP, a host name or `*.suffix`. Throws on a malformed entry. */
export function parseAllowList(entries: readonly string[]): AllowList {
	const hosts: string[] = [];
	const cidrs: ParsedCidr[] = [];
	for (const raw of entries) {
		const entry = raw.trim();
		if (!entry) continue;
		const slash = entry.lastIndexOf("/");
		const addrPart = slash >= 0 ? entry.slice(0, slash) : entry;
		if (slash >= 0 || net.isIP(normalizeHostname(entry)) !== 0) {
			const rule = parseCidr(slash >= 0 ? entry : normalizeHostname(entry));
			if (!rule) throw new Error(`Invalid address range in web.allow: "${raw}"`);
			cidrs.push(rule);
			continue;
		}
		const host = normalizeHostname(addrPart);
		if (!/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) {
			throw new Error(`Invalid host in web.allow: "${raw}"`);
		}
		hosts.push(host);
	}
	return { hosts, cidrs };
}

function hostAllowed(hostname: string, list: AllowList): boolean {
	return list.hosts.some((entry) => (entry.startsWith("*.") ? hostname.endsWith(entry.slice(1)) : hostname === entry));
}

function endpointOrigins(rules: NetworkRules): string[] {
	return rules.exemptEndpoints.map((endpoint) => new URL(endpoint).origin);
}

function endpointHostnames(rules: NetworkRules): string[] {
	return rules.exemptEndpoints.map((endpoint) => normalizeHostname(new URL(endpoint).hostname));
}

/**
 * Throws when the URL may not be fetched. Names are resolved here and the addresses checked; this is the check behind a
 * proxy (the proxy then connects on its own) and the early refusal for direct connections, whose socket uses the checked
 * address through `createCheckedLookup`.
 */
export async function validateRemoteUrl(rawUrl: string | URL, options: ValidationOptions): Promise<URL> {
	const url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("Only HTTP and HTTPS URLs can be fetched remotely");
	}

	const hostname = normalizeHostname(url.hostname);
	if (!hostname) throw new Error("URL must include a hostname");

	if (options.redirectHop !== true && endpointOrigins(options.rules).includes(url.origin)) return url;

	const allow = parseAllowList(options.rules.allow);
	if (hostAllowed(hostname, allow)) return url;

	if (hostname === "localhost" || hostname.endsWith(".localhost")) {
		throw new Error(`Blocked internal hostname: ${hostname}. ${ALLOW_HINT}`);
	}

	if (net.isIP(hostname)) {
		assertPublicAddress(hostname, hostname, allow);
		return url;
	}

	let addresses: LookupAddress[];
	try {
		addresses = await (options.lookup ?? defaultLookup)(hostname);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to resolve ${hostname}: ${message}`);
	}

	if (addresses.length === 0) throw new Error(`Failed to resolve ${hostname}: no addresses returned`);
	for (const { address } of addresses) {
		assertPublicAddress(address, hostname, allow);
	}
	return url;
}

/** `fetch` that checks the URL, and every redirect target, before it is requested. */
export async function fetchRemoteUrl(
	url: string | URL,
	init: RequestInit,
	options: FetchRemoteOptions,
): Promise<Response> {
	const fetchImpl = options.fetch ?? fetch;
	const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
	const validation = { rules: options.rules, ...(options.lookup ? { lookup: options.lookup } : {}) };
	let current = await validateRemoteUrl(url, validation);
	let requestInit = init;

	for (let redirects = 0; redirects <= maxRedirects; redirects++) {
		const response = await fetchImpl(current, { ...requestInit, redirect: "manual" });
		if (!REDIRECT_STATUSES.has(response.status)) return response;

		const location = response.headers.get("location");
		if (!location) return response;
		if (redirects === maxRedirects) throw new Error(`Too many redirects fetching ${current.toString()}`);

		const from = current;
		const next = new URL(location, current);
		// A configured endpoint is exempt for the request the user's settings name, never for a redirect target: a
		// redirect on a public page must not be able to reach a loopback service, even one the user configured.
		current = await validateRemoteUrl(next, { ...validation, redirectHop: true });
		if (
			response.status === 303 ||
			((response.status === 301 || response.status === 302) && requestInit.method?.toUpperCase() === "POST")
		) {
			const { body: _body, ...nextInit } = requestInit;
			requestInit = { ...nextInit, method: "GET" };
		}
		if (options.onRedirect) requestInit = options.onRedirect({ from, to: current, init: requestInit, response });
	}

	throw new Error(`Too many redirects fetching ${current.toString()}`);
}

const ALLOW_HINT = "Add the host or its address range to web.allow in the global settings to reach it.";

function assertPublicAddress(address: string, hostname: string, allow: AllowList): void {
	const normalized = normalizeHostname(address);
	const ipVersion = net.isIP(normalized);
	if (ipVersion === 0) throw new Error(`Resolved non-IP address for ${hostname}: ${address}`);
	if (isInAllowedRange(normalized, ipVersion, allow.cidrs)) return;
	if ((ipVersion === 4 && isBlockedIPv4(normalized)) || (ipVersion === 6 && isBlockedIPv6(normalized))) {
		throw new Error(`Blocked internal address for ${hostname}: ${normalized}. ${ALLOW_HINT}`);
	}
}

/** Exported for tests and for callers that check a literal address. */
export function isBlockedAddress(address: string, rules: Pick<NetworkRules, "allow"> = { allow: [] }): boolean {
	try {
		assertPublicAddress(address, address, parseAllowList(rules.allow));
		return false;
	} catch {
		return true;
	}
}

// 198.18.0.0/15 (benchmarking; fake-IP proxies answer with it) is not blocked, unlike upstream.
function isBlockedIPv4(address: string): boolean {
	const parts = address.split(".").map((part) => Number(part));
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
	const [a, b] = parts;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		a >= 224
	);
}

function isBlockedIPv6(address: string): boolean {
	const groups = parseIPv6(address);
	if (!groups) return true;

	const first = groups[0];
	if (groups.every((group) => group === 0)) return true;
	if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
	if ((first & 0xfe00) === 0xfc00) return true;
	if ((first & 0xffc0) === 0xfe80) return true;

	const isMappedIPv4 = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
	if (isMappedIPv4) {
		const ipv4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
		return isBlockedIPv4(ipv4);
	}

	return false;
}

function parseIPv6(address: string): number[] | null {
	let text = address;
	if (text.includes(".")) {
		const lastColon = text.lastIndexOf(":");
		const ipv4 = text.slice(lastColon + 1);
		if (net.isIP(ipv4) !== 4) return null;
		const octets = ipv4.split(".").map((part) => Number(part));
		text = `${text.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
	}

	const pieces = text.split("::");
	if (pieces.length > 2) return null;

	const left = pieces[0] ? pieces[0].split(":") : [];
	const right = pieces.length === 2 && pieces[1] ? pieces[1].split(":") : [];
	const missing = 8 - left.length - right.length;
	if (pieces.length === 1 && missing !== 0) return null;
	if (pieces.length === 2 && missing < 0) return null;

	const groups = [...left, ...Array(missing).fill("0"), ...right].map((part) => {
		if (!/^[0-9a-f]{1,4}$/i.test(part)) return -1;
		return parseInt(part, 16);
	});
	return groups.length === 8 && groups.every((group) => group >= 0 && group <= 0xffff) ? groups : null;
}

/** Parse a single CIDR (e.g. "198.18.0.0/15", "fd00::/8") or bare IP. Returns null if invalid. */
function parseCidr(raw: string): ParsedCidr | null {
	if (!raw) return null;
	const slash = raw.lastIndexOf("/");
	const addrPart = slash >= 0 ? raw.slice(0, slash) : raw;
	const prefixPart = slash >= 0 ? raw.slice(slash + 1) : null;
	// A slash must be followed by digits. Number("") is 0, which would turn "10.0.0.0/" into /0 and allow every address.
	if (prefixPart !== null && !/^\d+$/.test(prefixPart)) return null;
	const version = net.isIP(addrPart);

	if (version === 4) {
		const bytes = ipv4ToBytes(addrPart);
		if (!bytes) return null;
		const prefix = prefixPart === null ? 32 : Number(prefixPart);
		if (!Number.isInteger(prefix) || prefix < 1 || prefix > 32) return null;
		return { bytes, prefix };
	}
	if (version === 6) {
		const groups = parseIPv6(addrPart);
		if (!groups) return null;
		const prefix = prefixPart === null ? 128 : Number(prefixPart);
		if (!Number.isInteger(prefix) || prefix < 1 || prefix > 128) return null;
		return { bytes: ipv6GroupsToBytes(groups), prefix };
	}
	return null;
}

function ipv4ToBytes(address: string): Uint8Array | null {
	const parts = address.split(".");
	if (parts.length !== 4) return null;
	const bytes = new Uint8Array(4);
	for (let i = 0; i < 4; i++) {
		const octet = Number(parts[i]);
		if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
		bytes[i] = octet;
	}
	return bytes;
}

function ipv6GroupsToBytes(groups: number[]): Uint8Array {
	const bytes = new Uint8Array(16);
	for (let i = 0; i < 8; i++) {
		bytes[i * 2] = groups[i] >> 8;
		bytes[i * 2 + 1] = groups[i] & 0xff;
	}
	return bytes;
}

function ipToBytes(address: string, version: number): Uint8Array | null {
	if (version === 4) return ipv4ToBytes(address);
	if (version === 6) {
		const groups = parseIPv6(address);
		return groups ? ipv6GroupsToBytes(groups) : null;
	}
	return null;
}

function isInAllowedRange(address: string, ipVersion: number, cidrs: ParsedCidr[]): boolean {
	if (cidrs.length === 0) return false;
	const addrBytes = ipToBytes(address, ipVersion);
	if (!addrBytes) return false;
	for (const rule of cidrs) {
		// Only compare same-family rules (4-byte IPv4 vs 16-byte IPv6).
		if (rule.bytes.length !== addrBytes.length) continue;
		if (bytesMatchPrefix(addrBytes, rule.bytes, rule.prefix)) return true;
	}
	return false;
}

/** Compare the leading `prefix` bits of two equal-length byte arrays. */
function bytesMatchPrefix(addr: Uint8Array, network: Uint8Array, prefix: number): boolean {
	const fullBytes = prefix >> 3;
	const remBits = prefix & 7;
	for (let i = 0; i < fullBytes; i++) {
		if (addr[i] !== network[i]) return false;
	}
	if (remBits > 0 && fullBytes < addr.length) {
		const mask = (0xff << (8 - remBits)) & 0xff;
		if ((addr[fullBytes] & mask) !== (network[fullBytes] & mask)) return false;
	}
	return true;
}

export interface CheckedLookupOptions {
	rules: NetworkRules;
	/** Name resolution; tests replace it. */
	resolve?: Lookup;
	/** Host names that are connected to without a check: the proxy's own address. */
	uncheckedHosts?: Iterable<string>;
}

/**
 * A `connect.lookup` for undici: resolves the name once, checks every address, and hands the checked addresses to the
 * socket, so the connection cannot reach an address the check did not see (DNS rebinding).
 * Configured endpoints and `web.allow` hosts are connected to without the address check; the URL check in
 * `validateRemoteUrl` already refused them as redirect targets.
 */
export function createCheckedLookup(options: CheckedLookupOptions): net.LookupFunction {
	const resolve = options.resolve ?? defaultLookup;
	const allow = parseAllowList(options.rules.allow);
	const exempt = new Set(
		[...endpointHostnames(options.rules), ...(options.uncheckedHosts ?? [])].map(normalizeHostname),
	);
	return (hostname, lookupOptions, callback) => {
		const name = normalizeHostname(hostname);
		resolve(hostname)
			.then((addresses) => {
				if (addresses.length === 0) throw new Error(`Failed to resolve ${hostname}: no addresses returned`);
				if (!exempt.has(name) && !hostAllowed(name, allow)) {
					for (const { address } of addresses) assertPublicAddress(address, hostname, allow);
				}
				if (lookupOptions.all) {
					callback(null, addresses);
					return;
				}
				callback(null, addresses[0].address, addresses[0].family);
			})
			.catch((err: unknown) => {
				callback(err instanceof Error ? err : new Error(String(err)), "", 0);
			});
	};
}

function proxyHostnames(options: EnvHttpProxyAgent.Options): string[] {
	// EnvHttpProxyAgent itself falls back to these variables; this only names the proxies it will connect to.
	const candidates = [
		options.httpProxy,
		options.httpsProxy,
		process.env.HTTP_PROXY,
		process.env.http_proxy,
		process.env.HTTPS_PROXY,
		process.env.https_proxy,
	];
	const hosts: string[] = [];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			hosts.push(new URL(candidate).hostname);
		} catch {
			// An unparsable proxy URL is undici's error to report.
		}
	}
	return hosts;
}

/**
 * The HTTP dispatcher for web requests: `EnvHttpProxyAgent` with the options of xpi's global dispatcher (so `httpProxy`,
 * `HTTP(S)_PROXY` and `NO_PROXY` still apply) plus a checked `connect.lookup`. The lookup covers direct connections,
 * `NO_PROXY` hosts included, and never the proxy's own address.
 */
export function createWebDispatcher(config: WebConfig, resolve?: Lookup): EnvHttpProxyAgent {
	const connect = config.dispatcherOptions.connect;
	if (typeof connect === "function") {
		throw new Error("The HTTP dispatcher options must give connect as an options object to add the address check");
	}
	const lookup = createCheckedLookup({
		rules: config,
		uncheckedHosts: proxyHostnames(config.dispatcherOptions),
		...(resolve ? { resolve } : {}),
	});
	return new EnvHttpProxyAgent({ ...config.dispatcherOptions, connect: { ...connect, lookup } });
}
