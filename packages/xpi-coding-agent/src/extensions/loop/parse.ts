// The loop grammar lives in the core (the roost command line needs it too, to refuse a loop start from inside a
// session); this is where the extension reads it from.
export {
	durationText,
	isLoopStart,
	LOOP_USAGE,
	type LoopCommand,
	type LoopLimits,
	loopStartRefusal,
	MAX_EXPIRY_MS,
	MAX_ITERATIONS,
	MAX_PROMPT_BYTES,
	parseLoop,
} from "../../core/loops.ts";
