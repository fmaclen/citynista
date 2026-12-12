import { Anchors, drop } from './anchors';
import { mapJunction } from './junction-data';
import { cloneLanes, getTotalWidth, serializeLanes } from './lane-template';
import { carries } from './lane-types';
import type { GraphData, IdentifiedLane, Lane, NodeData, SegmentData } from './types';

export interface Node extends NodeData {
	readonly id: string;
	readonly connectedSegments: string[];
	readonly crosswalk?: Readonly<NodeData['crosswalk']>;
	readonly joined?: Readonly<NodeData['joined']>;
}

export interface Segment extends SegmentData {
	readonly id: string;
	readonly startNodeId: string;
	readonly endNodeId: string;
	alignmentId: string;
	offsetStart: number;
	offsetEnd: number;
	readonly lanes: Readonly<IdentifiedLane>[];
	readonly totalWidth: number;
	readonly lanesKey: string;
	readonly hasControlPoint: boolean;
}

export function nodeData({ id, x, y, junction, crosswalk, joined }: NodeData): NodeData {
	const data: NodeData = { id, x, y };
	if (junction) data.junction = structuredClone(junction);
	if (crosswalk) data.crosswalk = { ...crosswalk };
	if (joined) data.joined = { ...joined };
	return data;
}

export function segmentData(s: SegmentData): SegmentData {
	const { id, startNodeId, endNodeId, controlX, controlY } = s;
	const data: SegmentData = {
		id,
		startNodeId,
		endNodeId,
		controlX,
		controlY,
		lanes: cloneLanes(s.lanes)
	};
	if (s.startOrigin) data.startOrigin = { ...s.startOrigin };
	if (s.endOrigin) data.endOrigin = { ...s.endOrigin };
	if (s.alignmentId && s.alignmentId !== id) data.alignmentId = s.alignmentId;
	if (s.offsetStart) data.offsetStart = s.offsetStart;
	if (s.offsetEnd) data.offsetEnd = s.offsetEnd;
	return data;
}

export function setControlPoint(segment: Segment, ...point: [] | [number, number]) {
	[segment.controlX, segment.controlY] = point;
}

// A build reads the section key and width repeatedly. Compute them once per
// edit and let previews share the section until either graph changes it.
function identify(lanes: Lane[]): asserts lanes is IdentifiedLane[] {
	const used = new Set(lanes.map((lane) => lane.id));
	const seen = new Set<string>();
	let n = 0;
	for (const lane of lanes) {
		if (!lane.id || seen.has(lane.id)) {
			while (used.has(`l${n}`)) n++;
			lane.id = `l${n++}`;
		}
		seen.add(lane.id);
		Object.freeze(lane);
	}
	Object.freeze(lanes);
}

function section(lanes: Lane[]) {
	identify(lanes);
	return { lanes, totalWidth: getTotalWidth(lanes), lanesKey: serializeLanes(lanes) };
}

function detach(node: Node | undefined, id: string) {
	if (!node) return;
	const index = node.connectedSegments.indexOf(id);
	if (index < 0) return;
	node.connectedSegments.splice(index, 1);
	if (node.junction)
		node.junction = mapJunction(node.junction, (road, end) => (road === id ? null : { road, end }));
}

export class Graph {
	private readonly nodeIndex = new Map<string, Node>();
	private readonly segmentIndex = new Map<string, Segment>();
	readonly nodes: ReadonlyMap<string, Node> = this.nodeIndex;
	readonly segments: ReadonlyMap<string, Segment> = this.segmentIndex;
	anchors = new Anchors();
	private nextNode = 0;
	private nextSegment = 0;

	private insertNode(data: NodeData) {
		const node: Node = { ...data, connectedSegments: [] };
		this.nodeIndex.set(node.id, node);
		this.anchors.adopt(node);
		return node;
	}

	private insertSegment(data: SegmentData, profile = section(data.lanes)) {
		const segment: Segment = {
			...data,
			...profile,
			alignmentId: data.alignmentId ?? data.id,
			offsetStart: data.offsetStart ?? 0,
			offsetEnd: data.offsetEnd ?? 0,
			get hasControlPoint() {
				return this.controlX !== undefined && this.controlY !== undefined;
			}
		};
		this.segmentIndex.set(data.id, segment);
		this.nodes.get(data.startNodeId)?.connectedSegments.push(data.id);
		if (data.endNodeId !== data.startNodeId)
			this.nodes.get(data.endNodeId)?.connectedSegments.push(data.id);
		return segment;
	}

	createNode(x: number, y: number) {
		return this.insertNode({ id: `node-${this.nextNode++}`, x, y });
	}

	createSegment(startNodeId: string, endNodeId: string, lanes: Lane[]) {
		const road = this.insertSegment({
			id: `segment-${this.nextSegment++}`,
			startNodeId,
			endNodeId,
			lanes: cloneLanes(lanes)
		});
		this.keepKinds([road]);
		return road;
	}

	// Copying a row gives it a new ID even if it sits before the original.
	// Reconcile the ends once, after every road in the selection has changed.
	editSections(roads: Segment[], change: Lane[] | ((lanes: Lane[]) => void)) {
		const switched: Segment[] = [];
		for (const road of roads) {
			const lanes = cloneLanes(typeof change === 'function' ? road.lanes : change);
			if (typeof change === 'function') {
				const original = new Set(lanes);
				change(lanes);
				for (const [i, lane] of lanes.entries()) {
					if (original.delete(lane)) continue;
					lanes[i] = { ...lane, id: undefined };
				}
			}
			// Remove references before a new lane can reuse a deleted lane's ID.
			const kept = new Set(lanes.map((lane) => lane.id));
			if (road.lanes.some((lane) => !kept.has(lane.id))) {
				for (const id of [road.startNodeId, road.endNodeId]) {
					const node = this.nodes.get(id);
					if (node?.junction)
						node.junction = mapJunction(
							node.junction,
							(road, end) => ({ road, end }),
							(owner, lane) => (owner === road.id && !kept.has(lane) ? null : lane)
						);
				}
			}
			if (carries(road.lanes) !== carries(lanes)) switched.push(road);
			Object.assign(road, section(lanes));
		}
		if (switched.length) this.keepKinds(switched);
	}

	// Footpaths and streets connect at crossings. When a road switches
	// kind, leave the unchanged roads on their node.
	private keepKinds(changed: Segment[]) {
		const ids = new Set(changed.map((road) => road.id));
		const ends = new Set<string>();
		for (const road of changed) {
			if (!carries(road.lanes)) drop(this, road.id);
			ends.add(road.startNodeId);
			ends.add(road.endNodeId);
		}
		for (const id of ends) {
			const node = this.nodes.get(id);
			if (!node) continue;
			const walks: Segment[] = [],
				cars: Segment[] = [];
			for (const road of node.connectedSegments) {
				const segment = this.segments.get(road)!;
				(carries(segment.lanes) ? cars : walks).push(segment);
			}
			const carsGo = cars.every((s) => ids.has(s.id)) && walks.some((s) => !ids.has(s.id));
			if (cars.length && walks.length) {
				const own = this.createNode(node.x, node.y);
				for (const road of carsGo ? cars : walks) this.reattach(road.id, id, own.id);
			}
			if (!cars.length || carsGo) node.junction = undefined;
			else if (node.joined) this.anchors.set(node, { joined: undefined });
		}
	}

	reattach(id: string, from: string, to: string) {
		const road: SegmentData | undefined = this.segments.get(id);
		const target = this.nodes.get(to);
		if (!road || !target || from === to) return;
		if (road.startNodeId !== from && road.endNodeId !== from) return;
		if (road.startNodeId === from) road.startNodeId = to;
		if (road.endNodeId === from) road.endNodeId = to;
		detach(this.nodes.get(from), id);
		if (!target.connectedSegments.includes(id)) target.connectedSegments.push(id);
	}

	deleteNode(id: string) {
		const node = this.nodes.get(id);
		if (!node) return;
		drop(this, id);
		this.anchors.release(node);
		for (const road of [...node.connectedSegments]) this.deleteSegment(road);
		this.nodeIndex.delete(id);
	}

	deleteSegment(id: string) {
		const road = this.segments.get(id);
		if (!road) return;
		drop(this, id);
		detach(this.nodes.get(road.startNodeId), id);
		detach(this.nodes.get(road.endNodeId), id);
		this.segmentIndex.delete(id);
	}

	clear() {
		this.nodeIndex.clear();
		this.segmentIndex.clear();
		this.anchors = new Anchors();
		this.nextNode = this.nextSegment = 0;
	}

	toJSON(): GraphData {
		return {
			nodes: Array.from(this.nodes.values(), nodeData),
			segments: Array.from(this.segments.values(), segmentData)
		};
	}

	// A preview copies just its neighbourhood but allocates the same IDs as
	// the click, even if the newest road is on the other side of the map.
	copyFrom(source: Graph, nodes: Iterable<string>, segments: Iterable<string>) {
		this.clear();
		for (const id of nodes) {
			const node = source.nodes.get(id);
			if (node) this.insertNode(nodeData(node));
		}
		for (const id of segments) {
			const road = source.segments.get(id);
			if (!road) continue;
			const { lanes, lanesKey, totalWidth } = road;
			this.insertSegment(
				{
					...road,
					startOrigin: road.startOrigin && { ...road.startOrigin },
					endOrigin: road.endOrigin && { ...road.endOrigin }
				},
				{ lanes, lanesKey, totalWidth }
			);
		}
		this.nextNode = source.nextNode;
		this.nextSegment = source.nextSegment;
	}

	fromJSON(data: GraphData) {
		this.clear();
		for (const node of data.nodes) {
			this.insertNode(nodeData(node));
			const n = Number(node.id.replace(/^node-/, ''));
			if (Number.isSafeInteger(n) && n >= this.nextNode) this.nextNode = n + 1;
		}
		for (const road of data.segments) {
			this.insertSegment(segmentData(road));
			const n = Number(road.id.replace(/^segment-/, ''));
			if (Number.isSafeInteger(n) && n >= this.nextSegment) this.nextSegment = n + 1;
		}
		for (const id of this.anchors.hosts()) {
			const road = this.segments.get(id);
			if (road ? !carries(road.lanes) : !this.nodes.get(id)?.crosswalk) drop(this, id);
		}
	}

	onSaved?: (serialized: string) => void;

	save() {
		this.onSaved?.(JSON.stringify(this.toJSON()));
	}
}
