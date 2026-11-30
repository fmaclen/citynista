import type { CrosswalkData, JoinData, JunctionData, NodeData } from './types';

export class Node {
	id: string;
	x = $state(0);
	y = $state(0);
	connectedSegments: string[] = [];
	// The user's edits to the junction this node's segment ends form (see
	// JunctionData).
	junction = $state<JunctionData | undefined>(undefined);
	// `crosswalk` is set on a crosswalk point (core/crosswalks.ts); `joined`
	// on a footpath end joined to a crosswalk's end or to a car road's side.
	crosswalk = $state<CrosswalkData | undefined>(undefined);
	joined = $state<JoinData | undefined>(undefined);

	constructor(id: string, x: number, y: number) {
		this.id = id;
		this.x = x;
		this.y = y;
	}

	addSegment(segmentId: string) {
		if (!this.connectedSegments.includes(segmentId)) {
			this.connectedSegments.push(segmentId);
		}
	}

	removeSegment(segmentId: string) {
		const index = this.connectedSegments.indexOf(segmentId);
		if (index !== -1) {
			this.connectedSegments.splice(index, 1);
		}
	}

	toJSON(): NodeData {
		const data: NodeData = {
			id: this.id,
			x: this.x,
			y: this.y
		};
		if (this.junction) data.junction = $state.snapshot(this.junction);
		if (this.crosswalk) data.crosswalk = { ...this.crosswalk };
		if (this.joined) data.joined = { ...this.joined };
		return data;
	}

	static fromJSON(data: NodeData) {
		const node = new Node(data.id, data.x, data.y);
		if (data.junction) node.junction = data.junction;
		node.crosswalk = data.crosswalk;
		node.joined = data.joined;
		return node;
	}
}
