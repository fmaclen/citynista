import type { Pt } from '../road-model/model';
import type { JunctionConnection, LaneRef } from './types';

export function sameLaneRef(a: LaneRef, b: LaneRef): boolean {
	return a.segmentId === b.segmentId && a.laneIndex === b.laneIndex;
}

export interface LaneConnection {
	connection: JunctionConnection;
	inactive?: boolean;
	from: LaneRef;
	to: LaneRef;
	fromPoint: Pt;
	toPoint: Pt;
	// Travel tangent entering the node (at `from`) and leaving it (at `to`).
	fromDir: Pt;
	toDir: Pt;
}
