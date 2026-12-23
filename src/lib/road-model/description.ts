import type { Move } from './arrows';
import type { LaneSpan, RoadPath } from './geometry';
import type { EndInfo } from './ends';
import type { Control, LaneRef, Pt } from './model';
import type { Dashes } from './paint';

export type Line = Pt[];
// Positive winding and no holes. Clipping failures are recorded in faults.
export type Ring = Pt[];
export type { LaneMaterial as Material } from '../core/types';
import type { LaneMaterial as Material } from '../core/types';
export type Role = 'walk' | 'paving' | 'lane' | 'verge' | 'median';

// Matched edges form quads. Folded strips must be tessellated as rings.
export interface Ribbon {
	left: Line;
	right: Line;
}

export interface Surface {
	role: Role;
	material: Material;
	shape: Ribbon | Ring[];
	lane?: { road: string; lane: string };
	bars?: { colour: 'white' | 'yellow'; rings: Ring[] };
}

export interface Marking {
	colour: 'white' | 'yellow';
	dashed: Dashes;
	line: Line;
	along: number[];
	rhythm?: [number, number];
}

// `end` is the bar across a lane that goes nowhere; a stop or yield line
// lies across the lanes it names.
export type Sign =
	| { kind: 'end'; lane: LaneRef; a: Pt; b: Pt }
	| { kind: 'stop'; lanes: LaneRef[]; a: Pt; b: Pt }
	| { kind: 'yield'; lanes: LaneRef[]; a: Pt; b: Pt; toward: Pt }
	| { kind: 'arrow'; lane: LaneRef; at: Pt; dir: Pt; moves: Move[]; scale: number };

export interface Crossing {
	id: string;
	// A crosswalk point's node.
	node?: string;
	line: Line;
	// A zebra's rings are its stripes.
	runs: { kind: 'zebra' | 'paved' | 'refuge'; rings: Ring[] }[];
	// Paint stops at the full crossing footprint, including gaps between stripes.
	body: Ring[];
}

export interface LanePath {
	from: LaneRef;
	to: LaneRef;
	kind: 'drive' | 'walk' | 'buffer' | 'grass';
	line: Line;
	widths: number[];
}

export interface EndCut {
	// A crosswalk can run past the junction onto the adjoining road.
	landing?: number;
	paint: number;
	nose: number | null;
}

export interface RoadDescription {
	path: RoadPath;
	lanes: LaneSpan[];
	// The lanes.length + 1 lane boundaries.
	edges: Line[];
	along: number[];
	surfaces: Surface[];
	markings: Marking[];
	crossings: Crossing[];
	cut: { start: EndCut; end: EndCut };
	signs?: Sign[];
	// A point of each ring left covering a hole that could not be sliced away
	// (toRings in clip.ts); empty when the drawing is sound.
	faults: Pt[];
}

export interface NodeDescription {
	ends: EndInfo[];
	outline: {
		rings: Ring[];
		corners: { a: string; b: string; line: Line }[];
		mouths: { end: string; line: Line; out: Pt }[];
	};
	paths: LanePath[];
	surfaces: Surface[];
	markings: Marking[];
	signs: Sign[];
	crossings: Crossing[];
	approaches: { end: string; control: Control; badge: Pt }[];
	cuts: Map<string, EndCut>;
	faults: Pt[];
}

export type Description = RoadDescription | NodeDescription;
