import { segmentEnds } from './attach';
import type { Graph } from './graph.svelte';
import { getTotalWidth, reverseLanes } from './lane-template';
import { roadAt, shownAt, type Pt } from './road-line';
import type { Segment } from './segment.svelte';
import type { Lane } from './types';

export interface Parallel {
	host: string;
	index: number;
	lane: Lane;
	side: number;
	separate: boolean;
	backward: boolean;
}

// Only a deliberate trace between the two ends of one road widens it.
// A near-centre click uses the side picked at the start, then drawing direction.
export function traceRoad(
	graph: Graph,
	start: string,
	end: string,
	from: Pt,
	to: Pt,
	brush: Lane[],
	deadBand: number,
	flip: boolean,
	separate: boolean
): Parallel | null {
	if (start === end || brush.length !== 1 || brush[0].role === 'buffer') return null;
	const node = graph.nodes.get(start);
	if (!node) return null;
	let best: Parallel | null = null;
	let score = Infinity;
	for (const id of node.connectedSegments) {
		const host = graph.segments.get(id);
		if (!host) continue;
		const backward = host.endNodeId === start;
		if ((backward ? host.startNodeId : host.endNodeId) !== end) continue;
		const match = (l: Lane) => l.role === brush[0].role;
		const first = host.lanes.findIndex(match);
		if (first < 0) continue;
		const a = roadAt(graph, host, backward ? 1 : 0)!;
		const b = roadAt(graph, host, backward ? 0 : 1)!;
		const dist =
			Math.hypot(to.x - b.point.x, to.y - b.point.y) +
			Math.hypot(from.x - a.point.x, from.y - a.point.y);
		if (dist > score || (dist === score && best && id > best.host)) continue;
		score = dist;
		const across = (p: Pt, at: typeof a) =>
			(p.x - at.point.x) * at.normal.x + (p.y - at.point.y) * at.normal.y;
		const last = across(to, b);
		const initial = across(from, a);
		const picked =
			Math.abs(last) > deadBand
				? Math.sign(last)
				: Math.abs(initial) > deadBand
					? Math.sign(initial)
					: backward
						? -1
						: 1;
		const side = flip ? -picked : picked;
		const lane = backward ? reverseLanes(brush)[0] : { ...brush[0] };
		delete lane.id;
		best = {
			host: id,
			index: side < 0 ? first : host.lanes.findLastIndex(match) + 1,
			lane,
			side,
			separate,
			backward
		};
	}
	return best;
}

// A separate road owns its ends. Sharing the mathematical axis, including
// its shift at each end, keeps its entire inside edge flush with the host.
export function applyParallel(graph: Graph, plan: Parallel) {
	const host = graph.segments.get(plan.host)!;
	const { index, lane, side } = plan;
	if (!plan.separate) {
		host.editSection((lanes) => lanes.splice(index, 0, { ...lane }));
		// Tracing explicitly places the new lane alongside the existing ones.
		host.offsetStart += (side * lane.width) / 2;
		host.offsetEnd += (side * lane.width) / 2;
		return host;
	}
	const ends = segmentEnds(graph, host)!;
	const a = graph.createNode(ends.a.x, ends.a.y);
	const b = graph.createNode(ends.b.x, ends.b.y);
	const road = graph.createSegment(a.id, b.id, [{ ...lane }]);
	if (host.hasControlPoint) road.setControlPoint(host.controlX!, host.controlY!);
	const shift = (side * (host.totalWidth + lane.width)) / 2;
	road.offsetStart = host.offsetStart + shift;
	road.offsetEnd = host.offsetEnd + shift;
	return road;
}

export function laneCentre(graph: Graph, road: Segment, plan: Parallel, t: number) {
	const at = roadAt(graph, road, t)!;
	const i = plan.separate ? 0 : plan.index;
	const offset = getTotalWidth(road.lanes.slice(0, i)) + (plan.lane.width - road.totalWidth) / 2;
	return { x: at.point.x + at.normal.x * offset, y: at.point.y + at.normal.y * offset };
}

// A quadratic's tightest bend is where its derivative is shortest.
// When the section shifts, also sample along it for a tighter inner edge.
export function folded(graph: Graph, road: Segment) {
	if (!road.hasControlPoint) return false;
	const { a, b } = segmentEnds(graph, road)!;
	const dx = road.controlX! - a.x,
		dy = road.controlY! - a.y;
	const ex = b.x - road.controlX! - dx,
		ey = b.y - road.controlY! - dy;
	const t = Math.min(1, Math.max(0, -(dx * ex + dy * ey) / (ex * ex + ey * ey || 1)));
	const folds = (u: number) => {
		const { curvature, shift } = shownAt(road, a, b, u);
		return curvature * shift + (Math.abs(curvature) * road.totalWidth) / 2 >= 1;
	};
	if (Math.hypot(dx + t * ex, dy + t * ey) < 1e-8 || folds(t)) return true;
	if (road.offsetStart !== road.offsetEnd)
		for (let i = 0; i <= 32; i++) if (folds(i / 32)) return true;
	return false;
}
