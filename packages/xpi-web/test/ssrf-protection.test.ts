import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fetch as undiciFetch } from "undici";
import { afterEach, describe, test, vi } from "vitest";
import {
	createCheckedLookup,
	createWebDispatcher,
	endpointHostnames,
	fetchRemoteUrl,
	isBlockedAddress,
	isNetworkRuleMessage,
	type Lookup,
	parseAllowList,
	validateRemoteUrl,
} from "../src/ssrf-protection.ts";
import { makeConfig, publicLookup } from "./helpers.ts";

const rules = (overrides: { allow?: string[] } = {}) => ({
	allow: [],
	...overrides,
});

function resolvesTo(address: string, family = 4): Lookup {
	return async () => [{ address, family }];
}

async function refused(url: string, options: Parameters<typeof validateRemoteUrl>[1]): Promise<string> {
	try {
		await validateRemoteUrl(url, options);
	} catch (err) {
		return (err as Error).message;
	}
	return assert.fail(`${url} was not refused`);
}

describe("blocked ranges", () => {
	test("198.18.0.0/15 is allowed (fake-IP proxies answer with it)", () => {
		for (const address of ["198.18.0.1", "198.19.255.254", "198.18.0.0"]) {
			assert.equal(isBlockedAddress(address), false, address);
		}
		assert.equal(isBlockedAddress("198.17.255.255"), false);
		assert.equal(isBlockedAddress("198.20.0.1"), false);
	});

	test("100.64.0.0/10 (CGNAT, Tailscale) is refused", () => {
		for (const address of ["100.64.0.1", "100.100.1.1", "100.127.255.255"]) {
			assert.equal(isBlockedAddress(address), true, address);
		}
		assert.equal(isBlockedAddress("100.63.255.255"), false);
		assert.equal(isBlockedAddress("100.128.0.1"), false);
	});

	test("loopback, private, link-local, multicast and reserved addresses are refused", () => {
		for (const address of [
			"127.0.0.1",
			"127.255.255.254",
			"0.0.0.0",
			"10.1.2.3",
			"172.16.0.1",
			"172.31.255.255",
			"192.168.1.1",
			"169.254.169.254",
			"224.0.0.1",
			"255.255.255.255",
			"::1",
			"::",
			"fc00::1",
			"fd12:3456::1",
			"fe80::1",
			"::ffff:127.0.0.1",
			"::ffff:7f00:1",
			"::ffff:10.0.0.1",
			"::ffff:100.64.0.1",
		]) {
			assert.equal(isBlockedAddress(address), true, address);
		}
		for (const address of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) {
			assert.equal(isBlockedAddress(address), false, address);
		}
	});

	test("literal URLs and names that resolve into a blocked range are refused", async () => {
		const opts = { rules: rules(), lookup: publicLookup };
		for (const url of [
			"http://127.0.0.1/",
			"http://[::1]:8080/x",
			"http://localhost/",
			"http://app.localhost/",
			"http://10.0.0.5/",
			"http://100.64.1.1/",
			"http://[::ffff:127.0.0.1]/",
		]) {
			await refused(url, opts);
		}
		await refused("http://rebind.example/", { rules: rules(), lookup: resolvesTo("127.0.0.1") });
		await refused("http://tailnet.example/", { rules: rules(), lookup: resolvesTo("100.100.100.100") });
		await refused("file:///etc/passwd", opts);
	});

	test("a name that resolves into 198.18.0.0/15 is fetched (fake-IP proxy)", async () => {
		await validateRemoteUrl("https://example.com/", { rules: rules(), lookup: resolvesTo("198.18.0.42") });
	});

	test("a name with one blocked address among public ones is refused", async () => {
		const lookup: Lookup = async () => [
			{ address: "93.184.216.34", family: 4 },
			{ address: "10.0.0.9", family: 4 },
		];
		await refused("http://mixed.example/", { rules: rules(), lookup });
	});
});

describe("web.allow", () => {
	test("a CIDR range allows addresses inside it only", async () => {
		const allow = ["10.0.0.0/8", "fd00::/8"];
		await validateRemoteUrl("http://10.4.5.6/", { rules: rules({ allow }) });
		await validateRemoteUrl("http://[fd00::5]/", { rules: rules({ allow }) });
		await refused("http://172.16.0.1/", { rules: rules({ allow }) });
		await refused("http://[fe80::1]/", { rules: rules({ allow }) });
	});

	test("a bare IP allows that address only", async () => {
		await validateRemoteUrl("http://192.168.1.10/", { rules: rules({ allow: ["192.168.1.10"] }) });
		await refused("http://192.168.1.11/", { rules: rules({ allow: ["192.168.1.10"] }) });
	});

	test("a host allows its name whatever it resolves to, and a wildcard its subdomains", async () => {
		const allow = ["intranet.corp", "*.lan.example"];
		await validateRemoteUrl("http://intranet.corp/", { rules: rules({ allow }), lookup: resolvesTo("10.0.0.5") });
		await validateRemoteUrl("http://wiki.lan.example/", {
			rules: rules({ allow }),
			lookup: resolvesTo("192.168.0.2"),
		});
		await refused("http://other.corp/", { rules: rules({ allow }), lookup: resolvesTo("10.0.0.5") });
		await refused("http://lan.example/", { rules: rules({ allow }), lookup: resolvesTo("192.168.0.2") });
	});

	test("localhost can be allowed by name", async () => {
		await validateRemoteUrl("http://localhost:3000/", { rules: rules({ allow: ["localhost"] }) });
	});

	test("the refusal names web.allow", async () => {
		const message = await refused("http://10.0.0.1/", { rules: rules() });
		assert.match(message, /web\.allow/);
	});

	test("a malformed entry throws instead of allowing everything", () => {
		for (const entry of ["10.0.0.0/", "10.0.0.0/33", "not a host!", "10.0.0.0/abc"]) {
			assert.throws(() => parseAllowList([entry]), /web\.allow/, entry);
		}
	});
});

describe("configured endpoints", () => {
	const exemptEndpoints = ["http://127.0.0.1:8888/"];

	test("the configured origin is reached even on loopback; other origins are not", async () => {
		await validateRemoteUrl("http://127.0.0.1:8888/search?q=x", { rules: rules(), exemptEndpoints });
		await refused("http://127.0.0.1:9999/", { rules: rules(), exemptEndpoints });
		await refused("http://127.0.0.1:8888/", { rules: rules() });
		await refused("http://localhost:8888/", { rules: rules(), exemptEndpoints });
	});

	test("a redirect to the configured endpoint is refused", async () => {
		const seen: string[] = [];
		const fetchStub = (async (input: string | URL | Request) => {
			seen.push(String(input));
			return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8888/admin" } });
		}) as typeof fetch;
		await assert.rejects(
			fetchRemoteUrl(
				"https://public.example/",
				{},
				{ rules: rules(), exemptEndpoints, lookup: publicLookup, fetch: fetchStub },
			),
			/Blocked internal address/,
		);
		assert.deepEqual(seen, ["https://public.example/"]);
	});

	test("the configured endpoint is fetched directly, but its own redirects are checked like any other", async () => {
		const seen: string[] = [];
		const fetchStub = (async (input: string | URL | Request) => {
			seen.push(String(input));
			return seen.length === 1
				? new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8888/elsewhere" } })
				: new Response("ok");
		}) as typeof fetch;
		await assert.rejects(
			fetchRemoteUrl("http://127.0.0.1:8888/search", {}, { rules: rules(), exemptEndpoints, fetch: fetchStub }),
			/Blocked internal address/,
		);
		assert.deepEqual(seen, ["http://127.0.0.1:8888/search"]);

		const direct = (async () => new Response("ok")) as typeof fetch;
		const response = await fetchRemoteUrl(
			"http://127.0.0.1:8888/search",
			{},
			{ rules: rules(), exemptEndpoints, fetch: direct },
		);
		assert.equal(await response.text(), "ok");
	});

	test("redirects to blocked addresses are refused and the limit is enforced", async () => {
		const toPrivate = (async () =>
			new Response(null, { status: 301, headers: { location: "http://192.168.0.1/" } })) as typeof fetch;
		await assert.rejects(
			fetchRemoteUrl("https://public.example/", {}, { rules: rules(), lookup: publicLookup, fetch: toPrivate }),
			/Blocked internal address/,
		);
		const loop = (async () =>
			new Response(null, { status: 302, headers: { location: "https://public.example/again" } })) as typeof fetch;
		await assert.rejects(
			fetchRemoteUrl(
				"https://public.example/",
				{},
				{ rules: rules(), lookup: publicLookup, fetch: loop, maxRedirects: 2 },
			),
			/Too many redirects/,
		);
	});
});

describe("checked lookup", () => {
	function call(lookup: ReturnType<typeof createCheckedLookup>, hostname: string, all: boolean) {
		return new Promise<{ err: Error | null; address: unknown; family: number | undefined }>((resolve) => {
			lookup(hostname, { all }, (err, address, family) => resolve({ err, address, family }));
		});
	}

	test("resolves once and hands the checked address to the socket", async () => {
		const resolve = vi.fn<Lookup>(async () => [{ address: "93.184.216.34", family: 4 }]);
		const lookup = createCheckedLookup({ rules: rules(), resolve });

		const single = await call(lookup, "example.com", false);
		assert.equal(single.err, null);
		assert.equal(single.address, "93.184.216.34");
		assert.equal(single.family, 4);
		assert.equal(resolve.mock.calls.length, 1);

		const all = await call(lookup, "example.com", true);
		assert.deepEqual(all.address, [{ address: "93.184.216.34", family: 4 }]);
		assert.equal(resolve.mock.calls.length, 2);
	});

	test("refuses a name that resolves into a blocked range, without handing out the address", async () => {
		const lookup = createCheckedLookup({ rules: rules(), resolve: resolvesTo("127.0.0.1") });
		const result = await call(lookup, "rebind.example", false);
		assert.match(result.err?.message ?? "", /Blocked internal address/);
		assert.equal(result.address, "");
	});

	test("refuses when any resolved address is blocked", async () => {
		const resolve: Lookup = async () => [
			{ address: "93.184.216.34", family: 4 },
			{ address: "::1", family: 6 },
		];
		const result = await call(createCheckedLookup({ rules: rules(), resolve }), "mixed.example", true);
		assert.match(result.err?.message ?? "", /Blocked internal address/);
	});

	test("allows 198.18.0.0/15 and configured, allowed and unchecked hosts", async () => {
		const fake = createCheckedLookup({ rules: rules(), resolve: resolvesTo("198.18.0.7") });
		assert.equal((await call(fake, "example.com", false)).err, null);

		const privateResolve = resolvesTo("10.1.1.1");
		const endpoint = createCheckedLookup({
			rules: rules(),
			resolve: privateResolve,
			uncheckedHosts: endpointHostnames(["http://searx.lan:8080"]),
		});
		assert.equal((await call(endpoint, "searx.lan", false)).err, null);
		assert.match((await call(endpoint, "other.lan", false)).err?.message ?? "", /Blocked/);

		const allowedHost = createCheckedLookup({ rules: rules({ allow: ["wiki.lan"] }), resolve: privateResolve });
		assert.equal((await call(allowedHost, "wiki.lan", false)).err, null);
		const allowedRange = createCheckedLookup({ rules: rules({ allow: ["10.0.0.0/8"] }), resolve: privateResolve });
		assert.equal((await call(allowedRange, "anything.lan", false)).err, null);

		const proxy = createCheckedLookup({ rules: rules(), resolve: privateResolve, uncheckedHosts: ["Proxy.Local"] });
		assert.equal((await call(proxy, "proxy.local", false)).err, null);
	});

	test("a failed resolution is an error", async () => {
		const resolve: Lookup = async () => {
			throw new Error("ENOTFOUND");
		};
		const result = await call(createCheckedLookup({ rules: rules(), resolve }), "nope.example", false);
		assert.match(result.err?.message ?? "", /ENOTFOUND/);
	});
});

describe("web dispatcher", () => {
	let server: Server | undefined;

	afterEach(() => {
		vi.unstubAllEnvs();
		server?.close();
		server = undefined;
	});

	async function listen(): Promise<number> {
		const created = createServer((_req, res) => {
			res.end("reached");
		});
		server = created;
		await new Promise<void>((resolve) => created.listen(0, "127.0.0.1", resolve));
		return (created.address() as AddressInfo).port;
	}

	function noProxyEnv(): void {
		for (const name of [
			"HTTP_PROXY",
			"http_proxy",
			"HTTPS_PROXY",
			"https_proxy",
			"ALL_PROXY",
			"all_proxy",
			"NO_PROXY",
			"no_proxy",
		]) {
			vi.stubEnv(name, undefined);
		}
	}

	test("a name that resolves to loopback cannot be connected to", async () => {
		noProxyEnv();
		const port = await listen();
		const dispatcher = createWebDispatcher(makeConfig(), resolvesTo("127.0.0.1"));
		try {
			await assert.rejects(undiciFetch(`http://rebind.test:${port}/`, { dispatcher }), (err: unknown) =>
				String((err as { cause?: Error }).cause?.message ?? err).includes("Blocked internal address"),
			);
		} finally {
			await dispatcher.close();
		}
	});

	test("the socket connects to the checked address, not to a second resolution", async () => {
		noProxyEnv();
		const port = await listen();
		// rebind.test does not exist in DNS: the request can only succeed through the address the lookup handed on.
		const resolve = vi.fn<Lookup>(async () => [{ address: "127.0.0.1", family: 4 }]);
		const dispatcher = createWebDispatcher(makeConfig({ allow: ["127.0.0.0/8"] }), resolve);
		try {
			const response = await undiciFetch(`http://rebind.test:${port}/`, { dispatcher });
			assert.equal(await response.text(), "reached");
			assert.equal(resolve.mock.calls.length, 1);
		} finally {
			await dispatcher.close();
		}
	});

	test("a configured endpoint host is connected to on a private address only through the endpoint dispatcher", async () => {
		noProxyEnv();
		const port = await listen();
		const endpoint = `http://searx.lan:${port}`;
		const endpointDispatcher = createWebDispatcher(makeConfig(), resolvesTo("127.0.0.1"), [endpoint]);
		const pageDispatcher = createWebDispatcher(makeConfig(), resolvesTo("127.0.0.1"));
		try {
			const response = await undiciFetch(`${endpoint}/`, { dispatcher: endpointDispatcher });
			assert.equal(await response.text(), "reached");
			await assert.rejects(undiciFetch(`${endpoint}/`, { dispatcher: pageDispatcher }), (err: unknown) =>
				String((err as { cause?: Error }).cause?.message ?? err).includes("Blocked internal address"),
			);
		} finally {
			await endpointDispatcher.close();
			await pageDispatcher.close();
		}
	});

	test("a connect function in the dispatcher options is refused", () => {
		const config = makeConfig({ dispatcherOptions: { connect: () => {} } });
		assert.throws(() => createWebDispatcher(config), /connect/);
	});
});

describe("IPv6 forms that embed or translate an IPv4 address", () => {
	test("embedded private and loopback IPv4 addresses are refused in every form", () => {
		for (const address of [
			"::ffff:0:7f00:1",
			"::ffff:0:127.0.0.1",
			"::ffff:0:a00:1",
			"::7f00:1",
			"::127.0.0.1",
			"::a9fe:a9fe",
			"64:ff9b::7f00:1",
			"64:ff9b::a9fe:a9fe",
			"64:ff9b::10.0.0.1",
			"2002:7f00:1::",
			"2002:a9fe:a9fe::1",
			"2002:c0a8:101::",
		]) {
			assert.equal(isBlockedAddress(address), true, address);
		}
	});

	test("a public embedded IPv4 address stays allowed", () => {
		for (const address of ["::ffff:0:808:808", "::808:808", "64:ff9b::808:808", "2002:808:808::1"]) {
			assert.equal(isBlockedAddress(address), false, address);
		}
	});

	test("the local-use NAT64 range, other 64:ff9b ranges and site-local addresses are refused", () => {
		for (const address of ["64:ff9b:1::1", "64:ff9b:1:2:3:4:808:808", "64:ff9b::1:808:808", "fec0::1", "feff::1"]) {
			assert.equal(isBlockedAddress(address), true, address);
		}
		assert.equal(isBlockedAddress("2606:4700::1111"), false);
	});

	test("URLs with those literals are refused", async () => {
		for (const url of ["http://[::ffff:0:7f00:1]/", "http://[::127.0.0.1]/", "http://[64:ff9b::7f00:1]/"]) {
			await refused(url, { rules: rules() });
		}
	});

	test("web.allow can still allow a range", async () => {
		await validateRemoteUrl("http://[64:ff9b::7f00:1]/", { rules: rules({ allow: ["64:ff9b::/96"] }) });
	});
});

describe("endpoint path prefix", () => {
	const exemptEndpoints = ["http://127.0.0.1:8888/searx"];

	test("only the endpoint's path and below is exempt", async () => {
		await validateRemoteUrl("http://127.0.0.1:8888/searx", { rules: rules(), exemptEndpoints });
		await validateRemoteUrl("http://127.0.0.1:8888/searx/search?q=x", { rules: rules(), exemptEndpoints });
		await refused("http://127.0.0.1:8888/admin", { rules: rules(), exemptEndpoints });
		await refused("http://127.0.0.1:8888/searxng", { rules: rules(), exemptEndpoints });
		await refused("http://127.0.0.1:8888/", { rules: rules(), exemptEndpoints });
	});

	test("without an exemption the exact endpoint URL is refused", async () => {
		await refused("http://127.0.0.1:8888/searx/search", { rules: rules() });
	});
});

describe("network rule messages", () => {
	test("only the refusals the network rules produce match, not any message that starts with Invalid", async () => {
		for (const message of [
			"Blocked internal hostname: localhost. x",
			"Failed to resolve a.example: boom",
			"Only HTTP and HTTPS URLs can be fetched remotely",
			"Invalid URL",
			'Invalid address range in web.allow: "x"',
			'Invalid host in web.allow: "x"',
		]) {
			assert.equal(isNetworkRuleMessage(message), true, message);
		}
		for (const message of [
			"Invalid response from server",
			"Invalid settings file x",
			"Invalid content-length header",
			"Invalid URL scheme for the proxy",
		]) {
			assert.equal(isNetworkRuleMessage(message), false, message);
		}
		await assert.rejects(validateRemoteUrl("not a url", { rules: makeConfig() }), (err: Error) =>
			isNetworkRuleMessage(err.message),
		);
	});
});
