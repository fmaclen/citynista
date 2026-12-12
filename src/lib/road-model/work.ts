const none = { junctions: 0, roads: 0, stages: 0, cuts: 0 };
export const work = { ...none };

// The counts since the last call, starting again from nothing.
export function takeWork() {
	const done = { ...work };
	Object.assign(work, none);
	return done;
}
