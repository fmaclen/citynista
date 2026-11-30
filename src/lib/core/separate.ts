// A node holds car roads or footpaths (carries in lane-types.ts), never
// both: the two networks are built and drawn apart, the car roads as if no
// footpath existed but for a crosswalk's depth (core/place.ts). The graph
// keeps it so as each segment is made, and after lanes change wherever the
// caller then calls Graph.keepKinds; a stored city is trusted to hold it.

import type { Graph } from './graph.svelte';
import { carries } from './lane-types';
import type { Segment } from './segment.svelte';
import type { JunctionData } from './types';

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
		if (node.junction)
			node.junction = walksGo ? without(node.junction, new Set(go.map((s) => s.id))) : undefined;
	}
}

// A node's edits less every one naming a road in `gone`.
function without(data: JunctionData, gone: Set<string>): JunctionData | undefined {
	const keep = (road: string) => !gone.has(road);
	const entries = (record?: Record<string, unknown>) =>
		record && Object.fromEntries(Object.entries(record).filter(([k]) => keep(k.split(':')[0])));
	const kept: JunctionData = {
		added: data.added?.filter((c) => keep(c.from.road) && keep(c.to.road)),
		removed: data.removed?.filter((c) => keep(c.from.road) && keep(c.to.road)),
		crossings: data.crossings?.filter((c) => keep(c.road)),
		setbacks: entries(data.setbacks) as JunctionData['setbacks'],
		control: entries(data.control) as JunctionData['control'],
		sides: entries(data.sides) as JunctionData['sides']
	};
	for (const [key, value] of Object.entries(kept))
		if (!value || !Object.keys(value).length) delete kept[key as keyof JunctionData];
	return Object.keys(kept).length ? kept : undefined;
}
