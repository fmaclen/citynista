// Dissolving a node back into one road: a node that only passes through two
// segments whose cross-sections and offsets match, once read in the same flow
// direction through it, can be joined.

import { setControlPoint, type Graph } from './graph';
import { reverseLanes, serializeLanes } from './lane-template';
import { replacingRoads } from './junction-data';
import { curveOf, distanceAt, nearest } from '../geometry/alignment';
import { offsetOutOf, roadAt, type Pt, type Drawn } from './road-line';
import { rehome } from './anchors';
import { segmentEnds } from './attach';

// What joining a node would do, or null when it can't be joined: the two
// segments and their far nodes, and each segment's lanes read in the flow
// from A through the node to B.
export function joinPlan(graph: Graph, nodeId: string) {
	const node = graph.nodes.get(nodeId);
	if (!node || node.connectedSegments.length !== 2) return null;
	const segA = graph.segments.get(node.connectedSegments[0]);
	const segB = graph.segments.get(node.connectedSegments[1]);
	if (!segA || !segB) return null;
	const farA = graph.nodes.get(segA.startNodeId === nodeId ? segA.endNodeId : segA.startNodeId);
	const farB = graph.nodes.get(segB.startNodeId === nodeId ? segB.endNodeId : segB.startNodeId);
	if (!farA || !farB || farA === farB) return null;
	const flowA = segA.endNodeId === nodeId ? segA.lanes : reverseLanes(segA.lanes);
	const flowB = segB.startNodeId === nodeId ? segB.lanes : reverseLanes(segB.lanes);
	// Each read to the right of the flow through the node.
	const offsetA = -offsetOutOf(segA, nodeId);
	const offsetB = offsetOutOf(segB, nodeId);
	if (serializeLanes(flowA) !== serializeLanes(flowB) || Math.abs(offsetA - offsetB) >= 1e-6)
		return null;
	return { node, segA, segB, farA, farB, flowA, flowB };
}

type JoinPlan = NonNullable<ReturnType<typeof joinPlan>>;

// Invert a quadratic split. The cut divides the line between the two
// handles in the original parameter ratio. Check the reconstruction in
// case one half has been reshaped since the cut.
function originalHandle(a: Pt, b: Pt, cut: Pt, left: Pt, right: Pt) {
	const span = Math.hypot(right.x - left.x, right.y - left.y);
	if (span < 1e-9) return null;
	const t = Math.hypot(cut.x - left.x, cut.y - left.y) / span;
	if (t <= 0 || t >= 1) return null;
	const mix = (x: number, y: number) => (1 - t) * x + t * y;
	const handle = { x: left.x + right.x - mix(a.x, b.x), y: left.y + right.y - mix(a.y, b.y) };
	const matches = (p: Pt, q: Pt, m: Pt) =>
		Math.hypot(mix(p.x, q.x) - m.x, mix(p.y, q.y) - m.y) < 1e-7;
	return matches(left, right, cut) && matches(a, handle, left) ? handle : null;
}

// Joins the node: one road from A's far node to B's replaces the two, and the
// node goes. Returns the merged road.
export function join(
	graph: Graph,
	drawn: Drawn | null,
	{ node, segA, segB, farA, farB, flowA, flowB }: JoinPlan
) {
	const merged = graph.createSegment(farA.id, farB.id, flowA);
	if (segA.alignmentId === segB.alignmentId) merged.alignmentId = segA.alignmentId;
	merged.startOrigin = segA.startNodeId === farA.id ? segA.startOrigin : segA.endOrigin;
	merged.endOrigin = segB.endNodeId === farB.id ? segB.endOrigin : segB.startOrigin;
	merged.offsetStart = offsetOutOf(segA, farA.id);
	merged.offsetEnd = -offsetOutOf(segB, farB.id);

	// The far nodes' junction edits move onto the merged road: A's end at
	// its far node is the merged start, B's the merged end, and B's lanes
	// are the merged lanes in the same order.
	const laneOfB: Record<string, string | undefined> = Object.fromEntries(
		flowB.map((l, i) => [l.id ?? '', merged.lanes[i]?.id])
	);
	const onMerged = (road: string, end: 'start' | 'end') => {
		if (road === segA.id)
			return end === (segA.startNodeId === node.id ? 'end' : 'start')
				? { road: merged.id, end: 'start' as const }
				: null;
		if (road === segB.id)
			return end === (segB.startNodeId === node.id ? 'end' : 'start')
				? { road: merged.id, end: 'end' as const }
				: null;
		return { road, end };
	};
	const laneOnMerged = (road: string, lane: string) =>
		road === segB.id ? (laneOfB[lane] ?? null) : lane;
	for (const far of [farA, farB]) {
		if (far.junction) far.junction = replacingRoads(far.junction, onMerged, laneOnMerged);
	}
	const { a, b } = segmentEnds(graph, merged)!;
	const cut = roadAt(graph, segA, segA.startNodeId === node.id ? 0 : 1)!.line;
	const handle =
		segA.alignmentId === segB.alignmentId &&
		segA.hasControlPoint &&
		segB.hasControlPoint &&
		originalHandle(
			a,
			b,
			cut,
			{ x: segA.controlX!, y: segA.controlY! },
			{ x: segB.controlX!, y: segB.controlY! }
		);
	if (handle) setControlPoint(merged, handle.x, handle.y);
	else {
		// Otherwise fit one bend through the former joint, unless straight.
		const ax = b.x - a.x,
			ay = b.y - a.y;
		const cross = ax * (cut.y - a.y) - ay * (cut.x - a.x);
		const lengthSq = ax * ax + ay * ay;
		if (lengthSq > 1e-6 && (cross * cross) / lengthSq > 0.25)
			setControlPoint(merged, 2 * cut.x - (a.x + b.x) / 2, 2 * cut.y - (a.y + b.y) / 2);
	}
	// A stored crossing is measured along the road, not along its chord.
	const curve = curveOf(merged, a, b);
	const lengthA = distanceAt(curve, nearest(curve, cut.x, cut.y).t);
	const moved = (node.junction?.crossings ?? []).flatMap((c) => {
		const onA = c.road === segA.id;
		const at = c.at === undefined ? undefined : onA ? lengthA - c.at : lengthA + c.at;
		const lanes = c.lanes.map((l) => (onA ? l : laneOfB[l])) as [string, string];
		return lanes[0] && lanes[1]
			? [{ ...c, road: merged.id, end: 'start' as const, at, lanes }]
			: [];
	});
	if (moved.length)
		farA.junction = {
			...farA.junction,
			crossings: [...(farA.junction?.crossings ?? []), ...moved]
		};

	rehome(graph, drawn, [segA.id, segB.id], [merged]);
	graph.deleteSegment(segA.id);
	graph.deleteSegment(segB.id);
	graph.deleteNode(node.id);
	return merged;
}
