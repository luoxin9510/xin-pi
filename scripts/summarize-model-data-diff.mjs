#!/usr/bin/env node

// Prints a Markdown summary of the model data change between HEAD and the working tree:
// added and removed model ids per provider, and the number of providers with changed values.
// Used by .github/workflows/refresh-model-data.yml for the pull request body.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dataDir = "packages/xpi-ai/src/providers/data";
const maxListed = 40;

function git(args) {
	try {
		return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return undefined;
	}
}

function modelKeys(json) {
	const keys = new Set();
	if (json === undefined) return keys;
	for (const group of Object.values(JSON.parse(json))) for (const key of Object.keys(group)) keys.add(key);
	return keys;
}

const providerFiles = (names) =>
	names.filter((entry) => entry.endsWith(".json") && entry !== ".manifest.json").map((entry) => entry.slice(0, -".json".length));
const before_names = (git(["ls-tree", "--name-only", "HEAD", `${dataDir}/`]) ?? "")
	.split("\n")
	.filter(Boolean)
	.map((path) => path.slice(dataDir.length + 1));
const providers = [...new Set([...providerFiles(readdirSync(dataDir)), ...providerFiles(before_names)])].sort();
const lines = [];
let changedProviders = 0;
for (const provider of providers) {
	const before = git(["show", `HEAD:${dataDir}/${provider}.json`]);
	const afterPath = join(dataDir, `${provider}.json`);
	const after = existsSync(afterPath) ? readFileSync(afterPath, "utf8") : undefined;
	if (before === after) continue;
	changedProviders++;
	if (before === undefined) {
		lines.push(`- \`${provider}\`: new provider (${modelKeys(after).size} models)`);
		continue;
	}
	if (after === undefined) {
		lines.push(`- \`${provider}\`: provider removed (${modelKeys(before).size} models)`);
		continue;
	}
	const beforeKeys = modelKeys(before);
	const afterKeys = modelKeys(after);
	const added = [...afterKeys].filter((key) => !beforeKeys.has(key)).sort();
	const removed = [...beforeKeys].filter((key) => !afterKeys.has(key)).sort();
	const list = (label, ids) =>
		ids.length === 0
			? ""
			: `\n  - ${label} (${ids.length}): ${ids.slice(0, maxListed).map((id) => `\`${id}\``).join(", ")}${ids.length > maxListed ? ", ..." : ""}`;
	lines.push(`- \`${provider}\`${list("added", added)}${list("removed", removed)}${added.length + removed.length === 0 ? " (values changed)" : ""}`);
}

console.log(`${changedProviders} provider data file(s) changed.\n`);
console.log(lines.join("\n"));
