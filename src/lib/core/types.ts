import type { Pt } from '../road-model/model';

export type LaneRole = 'vehicle' | 'pedestrian' | 'buffer';
export type LaneMaterial = 'asphalt' | 'concrete' | 'grass' | 'dirt';
export type LanePaint = 'none' | 'dashed' | 'solid' | 'double';
type LaneDirection = 'forward' | 'backward' | 'bidirectional';

export interface Lane {
	// Stable within its road, so junction connections can name it across
	// edits (assigned by the segment when missing).
	id?: string;
	role: LaneRole;
	material: LaneMaterial;
	width: number;
	direction: LaneDirection;
	// Only hand-set lines. A shared boundary is stored on one neighbour.
	leftPaint?: LanePaint;
	rightPaint?: LanePaint;
}

export type IdentifiedLane = Lane & { id: string };

export interface Brush {
	name: string;
	lanes: Lane[];
}

export interface LaneTemplate {
	id: string;
	name: string;
	lanes: Lane[];
}

export interface LaneRef {
	segmentId: string;
	laneIndex: number;
}

export interface JunctionLaneRef {
	road: string;
	end: 'start' | 'end';
	lane: string;
}

export interface JunctionCrossing {
	road: string;
	end: 'start' | 'end';
	lanes: [string, string];
	at?: number;
	depth?: number;
	on?: boolean;
}

export interface JunctionConnection {
	from: JunctionLaneRef;
	to: JunctionLaneRef;
}

// The edge of a host road, looking out of this node along the host. A road
// joined in the reverse direction still leaves the same edge on that side.
export interface RoadEdge {
	road: string;
	side: 'left' | 'right';
}

// Only explicit overrides are stored. Defaults follow the current geometry.
export interface JunctionData {
	added?: JunctionConnection[];
	removed?: JunctionConnection[];
	// Manual setbacks in metres, keyed by segment. Missing arms use automatic setbacks.
	setbacks?: Record<string, number>;
	crossings?: JunctionCrossing[];
	// Each approach's control set by hand (keyed by road end), over the
	// default.
	control?: Record<string, Control>;
	sides?: Record<string, RoadEdge>;
}

export type Control = 'none' | 'stop' | 'yield' | 'signal';

export interface CrosswalkData {
	road: string;
	t: number;
	depth?: number;
	control?: Control;
}

export type JoinData = { side: 'left' | 'right' } & (
	| { crosswalk: string }
	| { road: string; t: number }
);

export interface NodeData {
	id: string;
	x: number;
	y: number;
	// Metres above ground. Omitted on flat cities.
	height?: number;
	junction?: JunctionData;
	crosswalk?: CrosswalkData;
	joined?: JoinData;
}

export interface SegmentData {
	// At a crossing, each alignment can pass beside the shared node.
	// These vectors run from the node to the original axis at the cut.
	startOrigin?: { x: number; y: number };
	endOrigin?: { x: number; y: number };
	alignmentId?: string;
	id: string;
	startNodeId: string;
	endNodeId: string;
	controlX?: number;
	controlY?: number;
	lanes: Lane[];
	// Metres the cross-section sits to the right of the drawn line at each
	// end; absent is 0.
	offsetStart?: number;
	offsetEnd?: number;
}

export interface GraphData {
	nodes: NodeData[];
	segments: SegmentData[];
}

export interface CameraState {
	zoom: number;
	targetX: number;
	targetZ: number;
	azimuth: number;
	polar: number;
}

// A footprint: [kind, height, x0, y0, x1, y1, ...], in metres. Kind 0 is a
// house, 1 a larger building, 2 a house already reached by some of the paving.
// The ring closes itself.
export type Building = number[];

export interface Park {
	wooded: boolean;
	rings: Pt[][];
}

export interface Pitch {
	sport: string;
	ring: number[];
}

// What stands around the roads and is not edited. Water, parks and paving list
// their outside ring first, then any holes. Rings of plain numbers run
// x0, y0, x1, y1, ...
export interface Scenery {
	credit: string;
	water: Pt[][][];
	parks: Park[];
	buildings: Building[];
	paving: { asphalt: number[][][]; concrete: number[][][] };
	// Rows of parking, each the line cars pull in from with the stalls on its right.
	stalls: number[][];
	pools: number[][];
	pitches: Pitch[];
}

export interface CityRecord {
	id: string;
	name: string;
	graph: GraphData;
	camera: CameraState | null;
	// The example whose scenery it stands in.
	scenery?: string;
}

export interface CitySummary {
	id: string;
	name: string;
}
