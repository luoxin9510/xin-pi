/** A connection to the roost daemon, as the tools and the delivery need it: the three kinds of session share this shape. */

import type { ArgsOf, Op, ResultOf } from "xpi-roost";

export interface Link {
	request<O extends Op>(op: O, args: ArgsOf<O>): Promise<ResultOf<O>>;
}

/** Why cross-session messaging cannot be used now (the daemon cannot be reached, the main session is not registered, ...). */
export class Unavailable extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = "Unavailable";
	}
}
