// What is attached to a street or a crosswalk point. A crosswalk point names
// its street (`crosswalk.road`) and a joined footpath end the street or
// crosswalk it is joined to (`joined`); the index here holds the other
// direction, from each street or crosswalk to the nodes naming it, so that
// "what is on this street" never walks the city. A Node keeps it current
// whenever its `crosswalk` or `joined` is set (both are only ever replaced
// whole, never changed in place), and the graph when a node goes. Street
// and crosswalk ids are segment and node ids, which never collide.
//
// Whatever rewrites a street carries what is on it through the operations
// below: `rehome` onto the roads that replace it, `remap` onto a copy's ids,
// `drop` when it goes or stops carrying cars.

import type { Graph } from './graph.svelte';
import type { Node } from './node.svelte';
import type { Segment } from './segment.svelte';
import { closestOnRoad, crosswalkAt, roadAt, sidewalkOn, type Drawn } from './road-line';
import type { CrosswalkData, JoinData } from './types';

interface Refs {
	crosswalk?: CrosswalkData;
	joined?: JoinData;
}

const joinedTo = (j: JoinData) => ('crosswalk' in j ? j.crosswalk : j.road);

// The ids a node names: its crosswalk's street, and what it is joined to.
export const hostsOf = ({ crosswalk, joined }: Refs) => [
	...(crosswalk ? [crosswalk.road] : []),
	...(joined ? [joinedTo(joined)] : [])
];

// An end that connects to nothing: one road ends at the node, and it is
// joined to no crosswalk's end and no sidewalk (a path joined to a road's
// side with no sidewalk there meets bare asphalt). A footpath meeting
// another path connects; a car road end connects only where it meets
// another road, since nothing builds a turnaround yet, so every dead end,
// one-way or two-way, is loose. A crosswalk point holds no road.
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

	// A node joining the graph, or leaving it.
	adopt(node: Node) {
		node.anchors = this;
		this.track(node, [], hostsOf(node));
	}
	release(node: Node) {
		this.track(node, hostsOf(node), []);
		node.anchors = undefined;
	}

	track(node: Node, before: string[], after: string[]) {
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

	// The crosswalk points on a street and the ends joined to its sides, or
	// the ends joined to a crosswalk point.
	on(id: string) {
		return [...(this.by.get(id) ?? [])];
	}

	// Every street and crosswalk something names.
	hosts() {
		return [...this.by.keys()];
	}
}

// Crosswalks on the roads `from`, and footpath ends joined to their sides,
// move onto whichever of the roads `onto` passes nearest where each is
// drawn, at its place on it nearest there, each joined end kept on its side
// of the road: so a road split in two, or two joined into one, leaves every
// crosswalk and joined end where it was seen. A crosswalk is where the last
// build (`drawn`) drew it; one it did not draw (cut again in the same edit,
// or laid since) is at its stored place on its road. Call it before the old
// roads are deleted.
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
				n.joined = { road, t, side: flip ? other(j.side) : j.side };
			}
			const c = n.crosswalk;
			const at = c && crosswalkAt(graph, drawn, n);
			if (!c || !at) continue;
			const { road: to, t, flip } = nearest(at.point, at.normal);
			n.crosswalk = { ...c, road: to, t };
			if (flip)
				for (const end of graph.anchors.on(n.id))
					end.joined = end.joined && { ...end.joined, side: other(end.joined.side) };
		}
	}
}

// A copied node's crosswalk and join, naming the copies `ids` gives of their
// street or crosswalk; one whose street or crosswalk was not copied is left
// out.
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

// A street going, or no longer carrying cars, takes the crosswalk points on
// it; a street or crosswalk going leaves the footpath ends joined to it
// where they lie, free.
export function drop(graph: Graph, id: string) {
	for (const node of graph.anchors.on(id)) {
		if (node.crosswalk?.road === id) graph.deleteNode(node.id);
		else node.joined = undefined;
	}
}
