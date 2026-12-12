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
	// Direction of travel; only meaningful for vehicle lanes (others are bidirectional).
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

// A lane addressed by its segment and its index in that segment's stack.
export interface LaneRef {
	segmentId: string;
	laneIndex: number;
}

// A lane end at a junction: `road` is the id of the segment it belongs to.
export interface JunctionLaneRef {
	road: string;
	end: 'start' | 'end';
	lane: string;
}

// A crossing across one of a node's roads, between two of its sidewalks.
// `at` is how far from the node along that road it lies; absent, it sits at
// its default place just past the junction's corners. `depth` is how deep
// it was set (crosswalkDepth in core/crosswalks.ts). `on: false` switches a
// default crossing off.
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

// What a node stores about the junction its segment ends form: the user's
// edits only. Its lane connections are worked out on every build from the
// defaults plus connections `added` by hand, less default ones `removed` by
// hand, each edit kept for as long as its lanes exist, so the defaults keep
// following the roads everywhere else.
export interface JunctionData {
	added?: JunctionConnection[];
	removed?: JunctionConnection[];
	// How far each road (by segment id) stops short of the node, set by hand:
	// where two roads meet, where its side of the taper ends; at a junction
	// of more, how much room the junction takes on it. A road without one
	// gets the automatic setback.
	setbacks?: Record<string, number>;
	// Crossings added by hand, and default ones moved or switched off.
	crossings?: JunctionCrossing[];
	// Each approach's control set by hand (keyed by road end), over the
	// default.
	control?: Record<string, Control>;
	// Attached road id to the edge it joins (core/attach.ts).
	sides?: Record<string, RoadEdge>;
}

export type Control = 'none' | 'stop' | 'yield' | 'signal';

// A crosswalk point (core/crosswalks.ts): a node lying on car road `road`,
// `t` of the way along its curve, cutting nothing, `depth` deep as set
// (crosswalkDepth in core/crosswalks.ts). `control` is how the traffic
// approaching it is controlled; absent is none.
export interface CrosswalkData {
	road: string;
	t: number;
	depth?: number;
	control?: Control;
}

// A footpath end joined to a car road, on one side of it (looking along the
// road's drawing direction): at a crosswalk's end (the crosswalk node), or
// on the road's sidewalk `t` of the way along it (sidewalkAt in road-line.ts).
export type JoinData = { side: 'left' | 'right' } & (
	| { crosswalk: string }
	| { road: string; t: number }
);

export interface NodeData {
	id: string;
	x: number;
	y: number;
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

// A saved city: its road graph plus the camera you were looking through, stored
// in localStorage so a session reopens exactly where it was left.
export interface CityRecord {
	id: string;
	name: string;
	graph: GraphData;
	camera: CameraState | null;
}

export interface CitySummary {
	id: string;
	name: string;
}
