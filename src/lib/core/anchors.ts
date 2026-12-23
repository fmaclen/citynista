// Reverse index for crosswalks and joined footpath ends. Updates go through
// set() so a change of host moves both the forward and reverse references.

import type { Graph, Node, Segment } from './graph';
import { nodeHeight } from './elevation';
import { closestOnRoad, crosswalkAt, roadAt, sidewalkOn, type Drawn } from './road-line';
import type { CrosswalkData, JoinData } from './types';

interface Refs {
	crosswalk?: CrosswalkData;
	joined?: JoinData;
}

const joinedTo = (j: JoinData) => ('crosswalk' in j ? j.crosswalk : j.road);

export const hostsOf = ({ crosswalk, joined }: Refs) => [
	...(crosswalk ? [crosswalk.road] : []),
	...(joined ? [joinedTo(joined)] : [])
];

export function loose(graph: Graph, node: Node) {
	if (node.connectedSegments.length !== 1) return false;
	const j = node.joined;
	if (!j) return true;
	if ('crosswalk' in j) return false;
	const road = graph.segments.get(j.road);
	return !road || !sidewalkOn(road.lanes, j.side);
}

export class Anchors {
	private by = new Map<string, Set<Node>>();

	constructor(private readonly graph: Graph) {}

	adopt(node: Node) {
		this.track(node, [], hostsOf(node));
	}
	release(node: Node) {
		this.track(node, hostsOf(node), []);
	}

	set(node: Node, updates: Refs) {
		const before = hostsOf(node);
		if (node.joined && 'joined' in updates && !updates.joined)
			node.height = nodeHeight(this.graph, node);
		Object.assign(node, updates);
		this.track(node, before, hostsOf(node));
	}

	private track(node: Node, before: string[], after: string[]) {
		for (const id of before) {
			const on = this.by.get(id);
			on?.delete(node);
			if (on?.size === 0) this.by.delete(id);
		}
		for (const id of after) {
			const on = this.by.get(id) ?? new Set();
			this.by.set(id, on.add(node));
		}
	}

	on(id: string) {
		return [...(this.by.get(id) ?? [])];
	}

	has(id: string) {
		return this.by.has(id);
	}

	hosts() {
		return [...this.by.keys()];
	}
}

export function rehome(graph: Graph, drawn: Drawn | null, from: string[], onto: Segment[]) {
	const other = (side: 'left' | 'right') => (side === 'left' ? 'right' : 'left');
	// The nearest place on `onto` to p, and whether that road's right is the
	// other way to `normal`.
	const nearest = (p: { x: number; y: number }, normal: { x: number; y: number }) => {
		const near = onto
			.map((road) => ({ road, ...closestOnRoad(graph, road, p.x, p.y) }))
			.reduce((a, b) => (b.distance < a.distance ? b : a));
		const n = roadAt(graph, near.road, near.t)!.normal;
		return { road: near.road.id, t: near.t, flip: n.x * normal.x + n.y * normal.y <= 0 };
	};
	for (const id of from) {
		const road = graph.segments.get(id);
		for (const n of graph.anchors.on(id)) {
			const j = n.joined;
			const on = road && j && 'road' in j && roadAt(graph, road, j.t);
			if (j && on) {
				const { road, t, flip } = nearest(on.point, on.normal);
				graph.anchors.set(n, { joined: { road, t, side: flip ? other(j.side) : j.side } });
			}
			const c = n.crosswalk;
			const at = c && crosswalkAt(graph, drawn, n);
			if (!c || !at) continue;
			const { road: to, t, flip } = nearest(at.point, at.normal);
			graph.anchors.set(n, { crosswalk: { ...c, road: to, t } });
			if (flip)
				for (const end of graph.anchors.on(n.id))
					graph.anchors.set(end, {
						joined: end.joined && { ...end.joined, side: other(end.joined.side) }
					});
		}
	}
}

export function remap({ crosswalk, joined }: Refs, ids: ReadonlyMap<string, string>): Refs {
	const road = crosswalk && ids.get(crosswalk.road);
	const to = joined && ids.get(joinedTo(joined));
	return {
		crosswalk: crosswalk && road ? { ...crosswalk, road } : undefined,
		joined:
			joined && to
				? 'crosswalk' in joined
					? { ...joined, crosswalk: to }
					: { ...joined, road: to }
				: undefined
	};
}

// Removing a host frees path ends but keeps the paths.
export function drop(graph: Graph, id: string) {
	for (const node of graph.anchors.on(id)) {
		if (node.crosswalk?.road === id) graph.deleteNode(node.id);
		else graph.anchors.set(node, { joined: undefined });
	}
}
