import type { RoadPath } from '../geometry/alignment';

import type {
	Control,
	JunctionConnection,
	JunctionLaneRef,
	IdentifiedLane,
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

// A side connection ends at a lane along an alignment instead of a road end.
export interface Landing {
	road: string;
	lane?: string;
	at: number;
	side: 'left' | 'right';
	crosswalk?: string;
}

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
	landings?: Partial<Record<End, Landing>>;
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
export type Connection = JunctionConnection & { corner?: string };

export interface Junction {
	id: string;
	ends: EndRef[];
	connections: Connection[];
	priority: [string, string][];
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
	link?: [string[], string[]];
}

// A junction as drawn: one node's, or those of nodes too close together
// merged into one (merge.ts). `members` are the node ids it covers; `key`
// changes whenever anything its drawing reads does.
export interface DrawnJunction extends Junction {
	members: string[];
	key: string;
}

export interface Place {
	roads: Road[];
	junctions: DrawnJunction[];
}

export const endKey = (ref: EndRef) => `${ref.road}:${ref.end}`;
export const laneKey = (ref: LaneRef) => `${ref.road}:${ref.end}/${ref.lane}`;
