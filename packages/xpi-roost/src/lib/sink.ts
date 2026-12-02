// xsession decision 22: one event sink in the daemon. The daemon emits what happens to a session (its row changed, it was
// removed, a message is held for its owner, a foreground session went); the subscribers decide what to do with it: the
// idle notices (xsession-watch.ts) and the notifier (notify.ts). The event log (`record()` in the daemon) is separate.
import type { AgentStatus, JobRow, JobStateName, WaitingFor } from "./protocol.ts";

/** What a job was last seen in: the previous side of a state change. */
export interface SeenState {
	state: JobStateName;
	waitingFor: WaitingFor;
	question: string | null;
	status: JobRow["status"];
}

export type SinkEvent =
	/** A row went out (the daemon's `noteState`); `prev` is absent the first time the job is seen. */
	| { kind: "state"; row: JobRow; prev?: SeenState }
	/** A job's record was removed. */
	| { kind: "removed"; id: string; name: string }
	/** A message is held for the owner of the receiver (`id` is the receiver's address). */
	| { kind: "held"; id: string; name: string; cwd: string; text: string }
	/** A foreground session's connection closed, or its address was given up. */
	| { kind: "gone"; address: string }
	/** A foreground session's own state changed (`xs-update`): background ones are read from their rows. */
	| { kind: "status"; address: string; status: AgentStatus; prev: AgentStatus };

export type SinkListener = (event: SinkEvent) => void;

export interface Sink {
	/** Subscribe; the returned function unsubscribes. A listener that throws does not cost the others the event. */
	on(listener: SinkListener): () => void;
	emit(event: SinkEvent): void;
}

export function createSink(onError: (err: unknown) => void = () => {}): Sink {
	const listeners = new Set<SinkListener>();
	return {
		on(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		emit(event) {
			for (const l of [...listeners]) {
				try {
					l(event);
				} catch (err) {
					onError(err);
				}
			}
		},
	};
}
