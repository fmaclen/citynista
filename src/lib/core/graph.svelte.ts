import { SvelteMap } from 'svelte/reactivity';
import { Anchors, drop } from './anchors';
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
	// What each street and crosswalk point has attached (core/anchors.ts).
	anchors = new Anchors();

	private nodeIdCounter = 0;
	private segmentIdCounter = 0;

	createNode(x: number, y: number) {
		const id = `node-${this.nodeIdCounter++}`;
		const node = new Node(id, x, y);
		this.anchors.adopt(node);
		this.nodes.set(id, node);
		return node;
	}

	// At a node holding the other kind of road the new segment takes a node
	// of its own at the same place (core/separate.ts): read its ends off the
	// segment returned. A car road started from a lone joined path end frees
	// it (keepKinds below).
	createSegment(startNodeId: string, endNodeId: string, lanes: Lane[]) {
		const id = `segment-${this.segmentIdCounter++}`;
		const segment = new Segment(id, startNodeId, endNodeId, lanes);
		this.segments.set(id, segment);

		const startNode = this.nodes.get(startNodeId);
		const endNode = this.nodes.get(endNodeId);
		startNode?.addSegment(id);
		endNode?.addSegment(id);
		this.keepKinds([segment]);

		return segment;
	}

	// After segments' lanes change: any that changed kind leave the nodes
	// where the other kind remains, and the crosswalks go with the kind. A
	// road no longer carrying cars loses what is attached to it (drop), and
	// a footpath end now holding a car road is joined no more, left where it
	// lies.
	keepKinds(changed: Iterable<Segment>) {
		const list = [...changed];
		for (const road of list) if (!carries(road.lanes)) drop(this, road.id);
		keepKinds(this, list);
		for (const road of list) {
			if (!carries(road.lanes)) continue;
			for (const id of [road.startNodeId, road.endNodeId]) {
				const node = this.nodes.get(id);
				if (node?.joined) node.joined = undefined;
			}
		}
	}

	reattach(segmentId: string, from: string, to: string) {
		const segment = this.segments.get(segmentId);
		if (!segment) return;
		if (segment.startNodeId === from) segment.startNodeId = to;
		if (segment.endNodeId === from) segment.endNodeId = to;
		this.nodes.get(from)?.removeSegment(segmentId);
		this.nodes.get(to)?.addSegment(segmentId);
	}

	deleteNode(nodeId: string) {
		const node = this.nodes.get(nodeId);
		if (!node) return;
		drop(this, nodeId);
		this.anchors.release(node);

		const segmentsToDelete = [...node.connectedSegments];
		for (const segmentId of segmentsToDelete) {
			this.deleteSegment(segmentId);
		}

		this.nodes.delete(nodeId);
	}

	deleteSegment(segmentId: string) {
		const segment = this.segments.get(segmentId);
		if (!segment) return;
		drop(this, segmentId);

		const startNode = this.nodes.get(segment.startNodeId);
		const endNode = this.nodes.get(segment.endNodeId);
		startNode?.removeSegment(segmentId);
		endNode?.removeSegment(segmentId);

		this.segments.delete(segmentId);
	}

	clear() {
		this.nodes.clear();
		this.segments.clear();
		this.anchors = new Anchors();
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
			this.anchors.adopt(node);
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
		// A hand-edited city's references to a street that is gone or is a
		// footpath, or to a node that is no crosswalk, go.
		for (const id of this.anchors.hosts()) {
			const road = this.segments.get(id);
			if (road ? !carries(road.lanes) : !this.nodes.get(id)?.crosswalk) drop(this, id);
		}
	}

	// Called after every operation that ends a user action. The editor hooks its
	// undo history and unsaved-changes tracking here; storage only happens when
	// the user saves the city.
	onSaved?: (serialized: string) => void;

	save() {
		this.onSaved?.(JSON.stringify(this.toJSON()));
	}
}
