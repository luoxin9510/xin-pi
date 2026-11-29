import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { WebConfig } from "../src/config.ts";
import type { Lookup } from "../src/ssrf-protection.ts";

/** Resolves every name to a public address. */
export const publicLookup: Lookup = async () => [{ address: "93.184.216.34", family: 4 }];

const tempDirs: string[] = [];

/** A temporary directory, removed after the test. */
export function makeTempDir(prefix = "xpi-web-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function makeConfig(overrides: Partial<WebConfig> = {}): WebConfig {
	return {
		cacheDir: makeTempDir(),
		allow: [],
		exemptEndpoints: [],
		jinaReader: true,
		dispatcherOptions: {},
		search: { order: [], customProviders: {} },
		...overrides,
	};
}

/** A real one-page PDF generated locally; no downloaded fixtures. */
export function makePdf(text: string): ArrayBuffer {
	const lines = text.split("\n").flatMap((line) => line.match(/.{1,60}/g) ?? [""]);
	const commands = lines.map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`);
	const stream = `BT /F1 12 Tf 14 TL 72 720 Td ${commands.join(" ")} ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
	];
	let body = "%PDF-1.4\n";
	const offsets: number[] = [];
	for (const [index, object] of objects.entries()) {
		offsets.push(Buffer.byteLength(body));
		body += `${index + 1} 0 obj\n${object}\nendobj\n`;
	}
	const xref = Buffer.byteLength(body);
	body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
	body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return new TextEncoder().encode(body).buffer as ArrayBuffer;
}
