// The leftover process check (step 8): processes that carry this run's directory in their command line or environment
// (`ps -Aeww` shows the environment, which is where a daemon started by a session keeps ROOST_HOME). Only those are killed.

import { execFileSync } from "node:child_process";

export interface Proc {
	pid: number;
	command: string;
}

/** The processes of a `ps -A -o pid=,command=` listing whose line holds `marker`; never `self`. */
export function ownedProcesses(listing: string, marker: string, self: number): Proc[] {
	const out: Proc[] = [];
	for (const line of listing.split("\n")) {
		const m = /^\s*(\d+)\s+(.*)$/.exec(line);
		if (!m || Number(m[1]) === self || !m[2]!.includes(marker)) continue;
		out.push({ pid: Number(m[1]), command: m[2]!.slice(0, 120) });
	}
	return out;
}

const listing = (): string => {
	try {
		return execFileSync("ps", ["-Aeww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	} catch {
		return "";
	}
};

/** What still runs of this run. */
export const leftovers = (marker: string): Proc[] => ownedProcesses(listing(), marker, process.pid);

/** Kills (SIGKILL) what still runs of this run; returns them. */
export function sweep(marker: string): Proc[] {
	const found = leftovers(marker);
	for (const p of found) {
		try {
			process.kill(p.pid, "SIGKILL");
		} catch {
			// gone
		}
	}
	return found;
}
