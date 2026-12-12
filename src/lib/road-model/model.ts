import type { RoadPath } from '../geometry/alignment';
// A road is a line with one cross-section along it.
// A junction is a group of road ends with stored
// connections, walkways and approach controls. Nothing here names a kind of
// road or junction: the drawing only ever sees lanes, connections and the
// gaps between them.

import type {
	Control,
	JunctionConnection,
	JunctionLaneRef,
	IdentifiedLane,
	LaneMaterial,
	Lane as SectionLane
} from '../core/types';

export type { Control };

export interface Pt {
	x: number;
	y: number;
}

export type Lane = Readonly<IdentifiedLane>;
export const isDrive = (lane: SectionLane) => lane.role === 'vehicle';
export const isWalk = (lane: SectionLane) => lane.role === 'pedestrian';
export const isTravel = (lane: SectionLane) => isDrive(lane) && lane.direction !== 'bidirectional';
export const isHatched = (lane: SectionLane) =>
	lane.role === 'buffer' && lane.material === 'asphalt';
export const isRoadway = (lane: SectionLane) => isDrive(lane) || isHatched(lane);
export const isRaised = (lane: SectionLane) =>
	lane.role === 'buffer' && (lane.material === 'grass' || lane.material === 'concrete');

export interface Road {
	id: string;
	// Pieces split from the same road retain their lane identities.
	alignmentId?: string;
	path: RoadPath;
	// Left to right, looking along the drawing direction, centred on the
	// drawn line.
	lanes: Lane[];
	// Metres the cross-section sits to the right of the drawn line at the
	// road's start, looking along the drawing direction.
	offset: number;
	// Metres the whole cross-section moves further right for each metre
	// along, on top of `offset`: a road shifted differently at its two ends
	// runs straight between them.
	lean?: number;
	// Crosswalks across the road: where along it (metres from its start) and
	// between which two sidewalks (lane ids), `depth` deep (CROSSING_DEPTH
	// when absent), and the node that stores it (`node`): a junction's, for
	// its crossing by the road's `end`, or a crosswalk point's
	// (core/crosswalks.ts), which runs `whole` from the first lane's outer
	// edge to the last's, its traffic stopped by `control`.
	crossings?: {
		node?: string;
		end?: End;
		at: number;
		lanes: [string, string];
		whole?: true;
		depth?: number;
		control?: Control;
	}[];
	// Set by core/place.ts: changes whenever anything the road's drawing
	// reads of it does.
	key?: string;
}

export type End = 'start' | 'end';

export interface EndRef {
	road: string;
	end: End;
}

// A lane end at a junction, and a connection between two: the saved types.
export type LaneRef = JunctionLaneRef;
export type Connection = JunctionConnection;

// A walking connection between two walk-lane ends of different roads: the
// sidewalk round a corner. Where it crosses a road's mouth it carries on as
// a crossing there, zebra stripes over the car lanes (crossingOver in
// corners.ts). Crossings across a road itself are the road's own
// (`Road.crossings`).
export interface Walkway {
	id: string;
	a: LaneRef;
	b: LaneRef;
}

export interface Junction {
	id: string;
	ends: EndRef[];
	connections: Connection[];
	priority: [string, string][];
	walkways: Walkway[];
	// Keyed by endKey.
	control: Record<string, Control>;
	// Road ends attached at the edge of the others (by end key): the lanes
	// carry on side by side across the node instead of turning at a
	// junction.
	sides?: string[];
	// Where each attached end meets the road it joins, before the node trims
	// it back. Its lanes are read across from here, so how far the taper
	// trims them never changes how they pair up or the taper they need.
	anchors?: Record<string, Pt>;
	// Set where the node's lanes find their way across it from one side to
	// the other instead of meeting at a junction (two roads, or roads
	// attached at an edge beside the ones they join): the road ends on each
	// side, by end key, each side's leading road first. core/place.ts decides
	// it from the roads as they leave the node, before any trim; the
	// connections and the drawing both read it here.
	link?: [string[], string[]];
}

// A junction as drawn: one node's, or those of nodes too close together
// merged into one (merge.ts). `members` are the node ids it covers; `key`
// changes whenever anything its drawing reads does.
export interface DrawnJunction extends Junction {
	members: string[];
	key: string;
}

// A footpath node's paving: a disc as wide as its widest footpath, centred
// where they end (core/place.ts). A footpath node is no junction.
export interface Joint {
	id: string;
	at: Pt;
	width: number;
	material: LaneMaterial;
	// The footpaths ending there, by road id.
	roads: string[];
}

// What gets drawn: every road but those merged away inside a junction, the
// junctions as drawn, and the footpaths' joints.
export interface Place {
	roads: Road[];
	junctions: DrawnJunction[];
	joints: Joint[];
}

export const endKey = (ref: EndRef) => `${ref.road}:${ref.end}`;
export const laneKey = (ref: LaneRef) => `${ref.road}:${ref.end}/${ref.lane}`;
