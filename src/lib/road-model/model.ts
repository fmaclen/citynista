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
	elevated?: true;
	sloped?: true;
	// Lane order and positive offsets run to the right in drawing direction.
	lanes: Lane[];
	// Lateral offset at the start, in metres.
	offset: number;
	// Change in lateral offset per metre along the axis.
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
	// Includes all geometry dependencies, including attached hosts.
	key?: string;
}

export type End = 'start' | 'end';

export interface EndRef {
	road: string;
	end: End;
}

export type LaneRef = JunctionLaneRef;
export type Connection = JunctionConnection & { corner?: string };

export interface Junction {
	id: string;
	ends: EndRef[];
	connections: Connection[];
	priority: [string, string][];
	control: Record<string, Control>;
	sides?: string[];
	anchors?: Record<string, Pt>;
	link?: [string[], string[]];
	// The curb between two ends, by `from~to`, where their road turns back on
	// itself inside the junction: half a ring, say.
	curbs?: Record<string, Pt[]>;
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
