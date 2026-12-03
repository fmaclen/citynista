// How much drawing work has been done, counted where it is done: junctions
// and roads whose meshes were rebuilt (rendering/road-renderer.ts), build
// stages run rather than skipped (core/place.ts) and polygon cuts, each run
// of Clipper (clip.ts). Counts, unlike times, are the same on every machine:
// unit/drag-work.test.ts holds a drag frame's to fixed figures, and
// scripts/measure-drag.ts prints them beside its times (through ?stats).
const none = { junctions: 0, roads: 0, stages: 0, cuts: 0 };
export const work = { ...none };

// The counts since the last call, starting again from nothing.
export function takeWork() {
	const done = { ...work };
	Object.assign(work, none);
	return done;
}
