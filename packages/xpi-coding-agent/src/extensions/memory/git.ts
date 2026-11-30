// The store's git repository (spec 02 section 8): one `execFile("git", ...)` per call, with an environment from which the
// session's repository variables are removed, a fixed identity, no signing and no hooks. Tests inject a runner.

import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { scrubbedGitEnv } from "./paths.ts";

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

export type GitRunner = (cwd: string, args: string[], input?: string) => Promise<GitResult>;

const IDENTITY = [
	"-c",
	"user.name=xpi-memory",
	"-c",
	"user.email=memory@xpi.invalid",
	"-c",
	"commit.gpgsign=false",
	"-c",
	`core.hooksPath=${devNull}`,
	"-c",
	"core.autocrlf=false",
	"-c",
	"core.quotepath=false",
];

// Environment identity wins over any config, so a commit never depends on the machine's git setup.
const IDENTITY_ENV = {
	GIT_AUTHOR_NAME: "xpi-memory",
	GIT_AUTHOR_EMAIL: "memory@xpi.invalid",
	GIT_COMMITTER_NAME: "xpi-memory",
	GIT_COMMITTER_EMAIL: "memory@xpi.invalid",
};

export const runGit: GitRunner = (cwd, args, input) =>
	new Promise((resolve) => {
		const child = execFile(
			"git",
			[...IDENTITY, ...args],
			{
				cwd,
				env: { ...scrubbedGitEnv(), ...IDENTITY_ENV, FILTER_BRANCH_SQUELCH_WARNING: "1" },
				maxBuffer: 64 * 1024 * 1024,
				timeout: 120_000,
			},
			(error, stdout, stderr) => {
				const code = error
					? typeof (error as { code?: unknown }).code === "number"
						? (error as { code: number }).code
						: 1
					: 0;
				resolve({ code, stdout: stdout.toString(), stderr: stderr.toString() });
			},
		);
		if (input !== undefined) child.stdin?.end(input);
	});

export async function gitAvailable(): Promise<boolean> {
	const result = await new Promise<boolean>((resolve) => {
		execFile("git", ["--version"], { env: scrubbedGitEnv() }, (error) => resolve(!error));
	});
	return result;
}

export interface Trailers {
	Origin: string;
	Session?: string;
	Stages?: string;
	[key: string]: string | undefined;
}

const oneLine = (text: string) => text.replace(/[\r\n]+/g, " ").trim();

/** `<subject>` (72 characters at most) and the trailers. The `Xpi-Memory: 1` trailer marks the extension's commits. */
export function commitMessage(subject: string, trailers: Trailers): string {
	const lines = ["Xpi-Memory: 1"];
	for (const [key, value] of Object.entries(trailers)) {
		if (value !== undefined) lines.push(`${key}: ${oneLine(value)}`);
	}
	return `${oneLine(subject)}\n\n${lines.join("\n")}\n`;
}

/** `<op> <ref>: <text>` with the text cut to 72 characters. */
export function subjectOf(op: string, ref: string, text: string): string {
	const line = oneLine(text);
	return `${op} ${ref}: ${line.length > 72 ? `${line.slice(0, 71)}…` : line}`;
}
