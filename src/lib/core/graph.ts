import { Anchors, drop } from './anchors';
import { mapJunction } from './junction-data';
import { cloneLanes, getTotalWidth, serializeLanes } from './lane-template';
import { carries } from './lane-types';
import type { GraphData, IdentifiedLane, Lane, NodeData, PictureData, SegmentData } from './types';

export interface Node extends NodeData {
	readonly id: string;
	height: number;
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

export function nodeData({ id, x, y, height, junction, crosswalk, joined }: NodeData): NodeData {
	const data: NodeData = { id, x, y };
	if (height && Number.isFinite(height)) data.height = height;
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
	const { connectedSegments } = node;
	if (!connectedSegments.includes(id)) return;
	// A new list, so that whoever kept the old one can tell its roads changed.
	Object.assign(node, { connectedSegments: connectedSegments.filter((road) => road !== id) });
	if (node.junction)
		node.junction = mapJunction(node.junction, (road, end) => (road === id ? null : { road, end }));
}

export class Graph {
	private readonly nodeIndex = new Map<string, Node>();
	private readonly segmentIndex = new Map<string, Segment>();
	readonly nodes: ReadonlyMap<string, Node> = this.nodeIndex;
	readonly segments: ReadonlyMap<string, Segment> = this.segmentIndex;
	readonly pictures = new Map<string, PictureData>();
	anchors = new Anchors(this);
	private nextNode = 0;
	private nextSegment = 0;

	private insertNode(data: NodeData) {
		return this.placeNode({ ...data, height: data.height ?? 0, connectedSegments: [] });
	}

	private placeNode(node: Node) {
		Object.assign(node, { connectedSegments: [] });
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
		return this.placeSegment(segment);
	}

	private placeSegment(segment: Segment) {
		const { id, startNodeId, endNodeId } = segment;
		this.segmentIndex.set(id, segment);
		this.nodes.get(startNodeId)?.connectedSegments.push(id);
		if (endNodeId !== startNodeId) this.nodes.get(endNodeId)?.connectedSegments.push(id);
		return segment;
	}

	createNode(x: number, y: number, height = 0) {
		return this.insertNode({ id: `node-${this.nextNode++}`, x, y, height });
	}

	private detachLandings(start: string, end: string) {
		for (const id of [start, end]) {
			const node = this.nodes.get(id);
			if (node?.joined) this.anchors.set(node, { joined: undefined });
		}
	}

	createSegment(startNodeId: string, endNodeId: string, lanes: Lane[]) {
		if (carries(lanes)) this.detachLandings(startNodeId, endNodeId);
		return this.insertSegment({
			id: `segment-${this.nextSegment++}`,
			startNodeId,
			endNodeId,
			lanes: cloneLanes(lanes)
		});
	}

	// Copying a row gives it a new ID even if it sits before the original.
	editSections(
		roads: Segment[],
		change: Lane[] | ((lanes: Lane[]) => void),
		accepts?: (road: Segment, next: Lane[]) => boolean
	) {
		const edits = roads.map((road) => {
			const lanes = cloneLanes(typeof change === 'function' ? road.lanes : change);
			if (typeof change === 'function') {
				const original = new Set(lanes);
				change(lanes);
				for (const [i, lane] of lanes.entries()) {
					if (original.delete(lane)) continue;
					lanes[i] = { ...lane, id: undefined };
				}
			}
			return { road, lanes };
		});
		if (accepts && edits.some(({ road, lanes }) => !accepts(road, lanes))) return false;
		for (const { road, lanes } of edits) {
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
			if (carries(road.lanes) && !carries(lanes)) drop(this, road.id);
			if (carries(lanes)) this.detachLandings(road.startNodeId, road.endNodeId);
			Object.assign(road, section(lanes));
		}
		return true;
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
		this.pictures.clear();
		this.anchors = new Anchors(this);
		this.nextNode = this.nextSegment = 0;
	}

	toJSON(): GraphData {
		return {
			nodes: Array.from(this.nodes.values(), nodeData),
			segments: Array.from(this.segments.values(), segmentData),
			...(this.pictures.size && { pictures: Array.from(this.pictures.values(), (p) => ({ ...p })) })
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

	// Keeps every node and road that comes back as it stands, so undoing one edit
	// redraws only what it changed.
	fromJSON(data: GraphData) {
		const nodes = new Map(this.nodes),
			segments = new Map(this.segments);
		const same = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);
		this.clear();
		for (const picture of data.pictures ?? []) this.pictures.set(picture.id, { ...picture });
		for (const node of data.nodes) {
			const known = nodes.get(node.id);
			if (known && same(nodeData(known), node)) this.placeNode(known);
			else this.insertNode(nodeData(node));
			const n = Number(node.id.replace(/^node-/, ''));
			if (Number.isSafeInteger(n) && n >= this.nextNode) this.nextNode = n + 1;
		}
		for (const road of data.segments) {
			const known = segments.get(road.id);
			if (known && same(segmentData(known), road)) this.placeSegment(known);
			else this.insertSegment(segmentData(road));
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
