import { SvelteMap } from 'svelte/reactivity';
import { Node } from './node.svelte';
import { Segment } from './segment.svelte';
import type { ShownCrosswalk } from './road-line';
import { keepKinds } from './separate';
import { carries } from './lane-types';
import type { GraphData, Lane } from './types';

export class Graph {
	nodes = new SvelteMap<string, Node>();
	segments = new SvelteMap<string, Segment>();
	// Where the last build drew each crosswalk point, by crosswalkKey
	// (crosswalkAt in road-line.ts); never saved.
	shown?: ReadonlyMap<string, ShownCrosswalk>;
	// Where each road the last build drew starts along its segment, and how
	// long it is (core/place.ts); never saved.
	spans?: ReadonlyMap<string, { d0: number; length: number; total: number }>;

	private nodeIdCounter = 0;
	private segmentIdCounter = 0;

	createNode(x: number, y: number) {
		const id = `node-${this.nodeIdCounter++}`;
		const node = new Node(id, x, y);
		this.nodes.set(id, node);
		return node;
	}

	// At a node holding the other kind of road the new segment takes a node
	// of its own at the same place (core/separate.ts): read its ends off the
	// segment returned.
	createSegment(startNodeId: string, endNodeId: string, lanes: Lane[]) {
		const id = `segment-${this.segmentIdCounter++}`;
		const segment = new Segment(id, startNodeId, endNodeId, lanes);
		this.segments.set(id, segment);

		const startNode = this.nodes.get(startNodeId);
		const endNode = this.nodes.get(endNodeId);
		startNode?.addSegment(id);
		endNode?.addSegment(id);
		keepKinds(this, [segment]);

		return segment;
	}

	// After segments' lanes change: any that changed kind leave the nodes
	// where the other kind remains, and the crosswalks go with the kind. A
	// road no longer carrying cars loses its crosswalk points and the ends
	// joined to its sides (freed where they lie, as are those joined to the
	// crosswalks), and a footpath end now holding a car road is joined no
	// more, left where it lies.
	keepKinds(changed: Iterable<Segment>) {
		const list = [...changed];
		for (const node of [...this.nodes.values()]) {
			const road = node.crosswalk && this.segments.get(node.crosswalk.road);
			if (road && list.includes(road) && !carries(road.lanes)) this.deleteNode(node.id);
		}
		keepKinds(this, list);
		for (const node of this.nodes.values()) {
			const j = node.joined;
			if (j && 'road' in j && !this.carries(j.road)) node.joined = undefined;
			if (node.joined && node.connectedSegments.some((id) => this.carries(id)))
				node.joined = undefined;
		}
	}

	private carries(segmentId: string) {
		const segment = this.segments.get(segmentId);
		return !!segment && carries(segment.lanes);
	}

	reattach(segmentId: string, from: string, to: string) {
		const segment = this.segments.get(segmentId);
		if (!segment) return;
		if (segment.startNodeId === from) segment.startNodeId = to;
		if (segment.endNodeId === from) segment.endNodeId = to;
		this.nodes.get(from)?.removeSegment(segmentId);
		this.nodes.get(to)?.addSegment(segmentId);
	}

	// A crosswalk point or a road going leaves the footpath ends joined to it
	// where they lie, free.
	private free(id: string) {
		for (const node of this.nodes.values()) {
			const j = node.joined;
			if (j && ('crosswalk' in j ? j.crosswalk : j.road) === id) node.joined = undefined;
		}
	}

	deleteNode(nodeId: string) {
		const node = this.nodes.get(nodeId);
		if (!node) return;
		if (node.crosswalk) this.free(nodeId);

		const segmentsToDelete = [...node.connectedSegments];
		for (const segmentId of segmentsToDelete) {
			this.deleteSegment(segmentId);
		}

		this.nodes.delete(nodeId);
	}

	// The crosswalk points on a road go with it.
	deleteSegment(segmentId: string) {
		const segment = this.segments.get(segmentId);
		if (!segment) return;
		this.free(segmentId);
		for (const node of [...this.nodes.values()])
			if (node.crosswalk?.road === segmentId) this.deleteNode(node.id);

		const startNode = this.nodes.get(segment.startNodeId);
		const endNode = this.nodes.get(segment.endNodeId);
		startNode?.removeSegment(segmentId);
		endNode?.removeSegment(segmentId);

		this.segments.delete(segmentId);
	}

	clear() {
		this.nodes.clear();
		this.segments.clear();
		this.nodeIdCounter = 0;
		this.segmentIdCounter = 0;
	}

	toJSON(): GraphData {
		return {
			nodes: Array.from(this.nodes.values()).map((n) => n.toJSON()),
			segments: Array.from(this.segments.values()).map((s) => s.toJSON())
		};
	}

	fromJSON(data: GraphData) {
		this.clear();

		for (const nodeData of data.nodes) {
			const node = Node.fromJSON(nodeData);
			this.nodes.set(node.id, node);

			const idNum = parseInt(node.id.replace('node-', ''), 10);
			if (!isNaN(idNum) && idNum >= this.nodeIdCounter) {
				this.nodeIdCounter = idNum + 1;
			}
		}

		for (const segmentData of data.segments) {
			const segment = Segment.fromJSON(segmentData);
			this.segments.set(segment.id, segment);

			const startNode = this.nodes.get(segment.startNodeId);
			const endNode = this.nodes.get(segment.endNodeId);
			startNode?.addSegment(segment.id);
			endNode?.addSegment(segment.id);

			const idNum = parseInt(segment.id.replace('segment-', ''), 10);
			if (!isNaN(idNum) && idNum >= this.segmentIdCounter) {
				this.segmentIdCounter = idNum + 1;
			}
		}
		// A city stored with a node holding car roads and footpaths reads
		// with each kind on a node of its own.
		keepKinds(this, this.segments.values());
	}

	// Called after every operation that ends a user action. The editor hooks its
	// undo history and unsaved-changes tracking here; storage only happens when
	// the user saves the city.
	onSaved?: (serialized: string) => void;

	save() {
		this.onSaved?.(JSON.stringify(this.toJSON()));
	}
}
