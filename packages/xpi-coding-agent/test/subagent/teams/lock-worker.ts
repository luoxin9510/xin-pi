// A process of the lock test (files.test.ts): waits for the start time, then takes the lock `rounds` times. Inside the
// lock it logs enter/exit lines and bumps a counter file; with exclusion the log alternates enter, exit.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { withLock } from "../../../src/extensions/subagent/team-files.ts";

const [file, log, counter, startAt, rounds] = process.argv.slice(2) as [string, string, string, string, string];
while (Date.now() < Number(startAt)) await new Promise((r) => setTimeout(r, 1));
// `busy` after 2 s of waiting is the lock's documented outcome under contention (it is not a queue, and on a loaded
// machine a holder can be descheduled for a long time). This test is about exclusion, so a worker that was told busy
// asks again; the section it runs is the same either way.
const section = async () => {
	appendFileSync(log, `enter ${process.pid}\n`);
	const n = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
	await new Promise((r) => setTimeout(r, 5));
	writeFileSync(counter, String(n + 1));
	appendFileSync(log, `exit ${process.pid}\n`);
};
for (let i = 0; i < Number(rounds); i++) {
	for (let attempt = 0; ; attempt++) {
		try {
			await withLock(file, section);
			break;
		} catch (error) {
			if (attempt >= 10 || !/^Error: busy: /.test(String(error))) throw error;
			process.stderr.write(`busy, asking again (${process.pid}, round ${i})\n`);
		}
	}
}
