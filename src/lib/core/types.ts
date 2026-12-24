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

// A picture laid on the ground to draw over. The image itself is kept
// in this browser (shelf.ts), under the key `image`.
export interface PictureData {
	id: string;
	image: string;
	// Its middle and its width, in metres.
	x: number;
	y: number;
	width: number;
	// Width over height.
	aspect: number;
	// Degrees clockwise from north up. Absent is 0.
	angle?: number;
	opacity: number;
	// Shown over the roads instead of under them.
	over?: boolean;
	// Stays as it lies: clicks and drags go through it.
	locked?: boolean;
}

export interface GraphData {
	nodes: NodeData[];
	segments: SegmentData[];
	pictures?: PictureData[];
}

export interface CameraState {
	zoom: number;
	targetX: number;
	targetZ: number;
	azimuth: number;
	polar: number;
}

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
