import * as fs from "node:fs";
import * as path from "node:path";
import type { ProgramResumeCommand } from "xpi-tui";
import { APP_NAME, getAgentDir, usesDefaultAgentDir } from "../config.ts";
import type { SessionManager } from "../core/session-manager.ts";
import { pathsEqual, resolvePath } from "./paths.ts";

export function quoteIfNeeded(value: string): string {
	if (value.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(value)) {
		return value;
	}
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command that opens this session again, or undefined (not a terminal, a session that is not saved). Shared by
 * the interactive mode's exit line and builtin:roost's stale-build notice, so neither imports the other.
 */
export type ResumableSession = Pick<
	SessionManager,
	"isPersisted" | "getSessionFile" | "getCustomSessionDir" | "getSessionDir" | "getSessionId"
>;

/** Arguments that open the session in a new process, or undefined while the session has no file to open. */
function getResumeArgs(sessionManager: ResumableSession): string[] | undefined {
	if (!sessionManager.isPersisted()) return undefined;

	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;

	const args = [APP_NAME];
	if (!usesDefaultAgentDir()) {
		args.push("--agent-dir", resolvePath(getAgentDir()));
	}
	const customSessionDir = sessionManager.getCustomSessionDir();
	if (customSessionDir) {
		args.push("--session-dir", customSessionDir);
	}
	// An ID only finds files in the session directory; a file opened from elsewhere is resumed by its path.
	const inSessionDir = pathsEqual(path.dirname(sessionFile), sessionManager.getSessionDir());
	args.push("--session", inSessionDir ? sessionManager.getSessionId() : sessionFile);
	return args;
}

/** The resume command as shell text for the user to copy. */
export function formatResumeCommand(sessionManager: ResumableSession): string | undefined {
	if (!process.stdout.isTTY) return undefined;
	return getResumeArgs(sessionManager)?.map(quoteIfNeeded).join(" ");
}

/**
 * The command a terminal runs to bring this session back (OSC 7577): the command printed on exit plus the
 * restriction and resource flags xpi was started with, run in the session's directory. Undefined, so the terminal
 * clears it, when there is no session file, or when flags were typed in another directory than the session's:
 * a relative path in them would point elsewhere, and a session without its restrictions must not come back.
 */
export function getProgramResumeCommand(
	sessionManager: ResumableSession & Pick<SessionManager, "getCwd">,
	resumeFlags: readonly string[],
): ProgramResumeCommand | undefined {
	const argv = getResumeArgs(sessionManager);
	if (!argv) return undefined;
	const cwd = sessionManager.getCwd();
	// xpi never changes its working directory, so it is still the one the flags were typed in.
	if (resumeFlags.length > 0 && !pathsEqual(cwd, process.cwd())) return undefined;
	return { argv: [...argv, ...resumeFlags], cwd };
}
