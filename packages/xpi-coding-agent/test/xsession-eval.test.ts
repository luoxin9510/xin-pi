// The offline selftest of the xsession acceptance suite (test/xsession-eval/), run in-process: no model, no login, no
// network. The suite itself is run by hand (`npm run test:xsession:real`), never from here.
import { describe, it } from "vitest";
import { cases } from "./xsession-eval/selftest.ts";

describe("xsession acceptance suite helpers", () => {
	for (const [name, run] of cases) it(name, async () => await run());
});
