import type { Lane, SegmentData } from './types';
import { getTotalWidth, serializeLanes } from './lane-template';

export class Segment {
	id: string;
	// A section cut does not create an unrelated road.
	alignmentId: string;
	startOrigin?: SegmentData['startOrigin'];
	endOrigin?: SegmentData['endOrigin'];
	startNodeId: string;
	endNodeId: string;
	controlX = $state<number | undefined>(undefined);
	controlY = $state<number | undefined>(undefined);
	lanes = $state<Lane[]>([]);
	// Metres the cross-section sits to the right of the drawn line at each
	// end, looking from the start node to the end node (0 = centred on the
	// line); it blends from one to the other along the road (road-line.ts).
	offsetStart = $state(0);
	offsetEnd = $state(0);

	lanesKey = $derived(serializeLanes(this.lanes));
	totalWidth = $derived(getTotalWidth(this.lanes));

	constructor(id: string, startNodeId: string, endNodeId: string, lanes: Lane[]) {
		this.id = id;
		this.alignmentId = id;
		this.startNodeId = startNodeId;
		this.endNodeId = endNodeId;
		this.lanes = lanes;
		this.ensureLaneIds();
	}

	// Gives every lane without one an id unused anywhere on the segment.
	ensureLaneIds() {
		const used = this.lanes.flatMap((l) => (l.id ? [l.id] : []));
		let n = 0;
		for (const lane of this.lanes) {
			if (lane.id && this.lanes.filter((l) => l.id === lane.id).length === 1) continue;
			while (used.includes(`l${n}`)) n++;
			lane.id = `l${n}`;
			used.push(lane.id);
		}
	}

	editSection(change: (lanes: Lane[]) => void) {
		const before = [...this.lanes];
		change(this.lanes);
		for (const lane of this.lanes) if (!before.includes(lane)) delete lane.id;
		this.ensureLaneIds();
	}

	get hasControlPoint() {
		return this.controlX !== undefined && this.controlY !== undefined;
	}

	setControlPoint(x: number, y: number) {
		this.controlX = x;
		this.controlY = y;
	}

	clearControlPoint() {
		this.controlX = undefined;
		this.controlY = undefined;
	}

	cloneLanes(): Lane[] {
		return this.lanes.map((lane) => ({ ...lane }));
	}

	toJSON(): SegmentData {
		const data: SegmentData = {
			id: this.id,
			startNodeId: this.startNodeId,
			endNodeId: this.endNodeId,
			controlX: this.controlX,
			controlY: this.controlY,
			lanes: this.cloneLanes()
		};
		if (this.startOrigin) data.startOrigin = { ...this.startOrigin };
		if (this.endOrigin) data.endOrigin = { ...this.endOrigin };
		if (this.alignmentId !== this.id) data.alignmentId = this.alignmentId;
		if (this.offsetStart) data.offsetStart = this.offsetStart;
		if (this.offsetEnd) data.offsetEnd = this.offsetEnd;
		return data;
	}

	static fromJSON(data: SegmentData) {
		const lanes = data.lanes.map((lane) => ({ ...lane }));
		const segment = new Segment(data.id, data.startNodeId, data.endNodeId, lanes);
		if (data.controlX !== undefined && data.controlY !== undefined) {
			segment.setControlPoint(data.controlX, data.controlY);
		}
		segment.startOrigin = data.startOrigin;
		segment.endOrigin = data.endOrigin;
		segment.alignmentId = data.alignmentId ?? data.id;
		segment.offsetStart = data.offsetStart ?? 0;
		segment.offsetEnd = data.offsetEnd ?? 0;
		return segment;
	}
}
