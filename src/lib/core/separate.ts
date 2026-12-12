// A node holds car roads or footpaths (carries in lane-types.ts), never
// both: the two networks are built and drawn apart, the car roads as if no
// footpath existed but for a crosswalk's depth (core/place.ts). The graph
// keeps it so as each segment is made, and after lanes change wherever the
// caller then calls Graph.keepKinds; a stored city is trusted to hold it.

import type { Graph } from './graph.svelte';
import { carries } from './lane-types';
import type { Segment } from './segment.svelte';

// Where the segments just added or given new lanes (`changed`) leave a node
// holding both kinds, the roads of the kind that only changed roads have
// there take a new node at the same place (the footpaths, where every road
// there changed), so the roads that stood at a node stay on it. A node left
// with footpaths alone keeps no junction edits, and edits on a car node
// naming a road that moved off it go: a footpath node is no junction.
export function keepKinds(graph: Graph, changed: Iterable<Segment>) {
	const list = [...changed];
	const ids = new Set(list.map((s) => s.id));
	for (const nodeId of new Set(list.flatMap((s) => [s.startNodeId, s.endNodeId]))) {
		const node = graph.nodes.get(nodeId);
		if (!node) continue;
		const roads = node.connectedSegments.flatMap((id) => graph.segments.get(id) ?? []);
		const walks = roads.filter((s) => !carries(s.lanes));
		const cars = roads.filter((s) => carries(s.lanes));
		if (!cars.length) node.junction = undefined;
		if (!cars.length || !walks.length) continue;
		const walksGo = walks.every((s) => ids.has(s.id)) || !cars.every((s) => ids.has(s.id));
		const go = walksGo ? walks : cars;
		const own = graph.createNode(node.x, node.y);
		for (const s of go) graph.reattach(s.id, nodeId, own.id);
		if (!walksGo) node.junction = undefined;
	}
}
