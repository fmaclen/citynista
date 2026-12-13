import type { Graph, Segment } from './graph';
import { segmentEnds, type SegmentLike } from './attach';
import { getTotalWidth } from './lane-template';
import type { CrosswalkData, JoinData, JunctionCrossing, Lane } from './types';

import { CROSSING_DEPTH, CROSSING_FROM_END, crossingRoom } from '../road-model/approach';
import { curveOf, distanceAt, nearest, station, tAt, type Shift } from '../geometry/alignment';

import type { Pt } from '../road-model/model';
export type { Pt };
type Shifted = Shift & { controlX?: number; controlY?: number };

const SAMPLES = 48;

export const offsetAt = (segment: Shifted, end: 'start' | 'end') =>
	end === 'start' ? segment.offsetStart : segment.offsetEnd;

export const offsetOutOf = (segment: Shifted & { startNodeId: string }, nodeId: string) =>
	segment.startNodeId === nodeId ? segment.offsetStart : -segment.offsetEnd;

export function shownAt(segment: Shifted, a: Pt, b: Pt, t: number) {
	return station(segment, curveOf(segment, a, b), t);
}

// A quadratic's tightest bend is where its derivative is shortest.
// When the section shifts, also sample along it for a tighter inner edge.
export function folded(graph: Graph, road: Segment, width = road.totalWidth) {
	if (!road.hasControlPoint) return false;
	const { a, b } = segmentEnds(graph, road)!;
	const curve = curveOf(road, a, b);
	const dx = road.controlX! - a.x,
		dy = road.controlY! - a.y;
	const ex = b.x - road.controlX! - dx,
		ey = b.y - road.controlY! - dy;
	const t = Math.min(1, Math.max(0, -(dx * ex + dy * ey) / (ex * ex + ey * ey || 1)));
	const folds = (u: number) => {
		const { curvature, shift } = station(road, curve, u);
		return curvature * shift + (Math.abs(curvature) * width) / 2 >= 1;
	};
	if (t > 0 && t < 1 && Math.hypot(dx + t * ex, dy + t * ey) < 1e-8) return true;
	if (folds(t)) return true;
	if (road.offsetStart !== road.offsetEnd)
		for (let i = 0; i <= 32; i++) if (folds(i / 32)) return true;
	return false;
}

export function roadAt(graph: Graph, segment: SegmentLike, t: number) {
	const ends = segmentEnds(graph, segment);
	return ends ? shownAt(segment, ends.a, ends.b, t) : null;
}

export function shownLine(segment: Shifted, a: Pt, b: Pt, samples = SAMPLES) {
	const curve = curveOf(segment, a, b);
	const points = [];
	for (let i = 0; i <= samples; i++) {
		const t = i / samples;
		const { point, normal } = station(segment, curve, t);
		points.push({ x: point.x, y: point.y, t, normal });
	}
	return points;
}

export function roadLine(graph: Graph, segment: SegmentLike, samples = SAMPLES) {
	const ends = segmentEnds(graph, segment);
	return ends ? shownLine(segment, ends.a, ends.b, samples) : [];
}

export function closestOnRoad(graph: Graph, segment: SegmentLike, x: number, y: number) {
	const ends = segmentEnds(graph, segment);
	return ends
		? nearest(curveOf(segment, ends.a, ends.b), x, y, segment)
		: { t: 0, distance: Infinity, x: 0, y: 0 };
}

export interface ShownCrosswalk {
	point: Pt;
	normal: Pt;
	left: Pt;
	right: Pt;
	depth: number;
	along: number;
}

// Points can share a place. A point moved since the build must also miss its old place.
export const crosswalkKey = (id: string, c: CrosswalkData) => `${id}|${c.road}@${c.t}`;

export interface Span {
	d0: number;
	length: number;
	total: number;
}

export interface Drawn {
	shown: ReadonlyMap<string, ShownCrosswalk>;
	spans: ReadonlyMap<string, Span>;
}

export function crosswalkAt(
	graph: Graph,
	drawn: Drawn | null,
	node: { id: string; crosswalk?: CrosswalkData } | undefined
) {
	if (!node?.crosswalk) return null;
	const c = node.crosswalk;
	const segment = graph.segments.get(c.road);
	const ends = segment && segmentEnds(graph, segment);
	if (!ends) return null;
	const shown = drawn?.shown.get(crosswalkKey(node.id, c));
	if (shown) return shown;
	const { point, normal } = shownAt(segment, ends.a, ends.b, c.t);
	const half = segment.totalWidth / 2;
	const edge = (k: number) => ({
		x: point.x + normal.x * k * half,
		y: point.y + normal.y * k * half
	});
	const { along } = crosswalkPlace(graph, drawn, segment, c.t)!;
	return { point, normal, left: edge(-1), right: edge(1), depth: CROSSING_DEPTH, along };
}

export function crossingPlace(
	c: Pick<JunctionCrossing, 'end' | 'at'>,
	span: Span,
	room = CROSSING_FROM_END
) {
	if (c.at === undefined) return c.end === 'start' ? room : span.length - room;
	const along = (c.end === 'start' ? c.at : span.total - c.at) - span.d0;
	return Math.max(room, Math.min(span.length - room, along));
}

// The stored distance from the node for a crossing `place` metres along its
// road (the inverse of crossingPlace).
export function crossingAt(end: 'start' | 'end', place: number, span: Span) {
	const along = span.d0 + place;
	return end === 'start' ? along : span.total - along;
}

export function tAlong(graph: Graph, drawn: Drawn | null, road: Segment, along: number) {
	const ends = segmentEnds(graph, road);
	if (!ends) return 0;
	const curve = curveOf(road, ends.a, ends.b);
	return tAt(curve, (drawn?.spans.get(road.id)?.d0 ?? 0) + along);
}

export function crosswalkPlace(
	graph: Graph,
	drawn: Drawn | null,
	road: Segment,
	t: number,
	depth = CROSSING_DEPTH
) {
	const ends = segmentEnds(graph, road);
	if (!ends) return null;
	const curve = curveOf(road, ends.a, ends.b);
	const span = drawn?.spans.get(road.id) ?? { d0: 0, length: curve.length, total: curve.length };
	const room = crossingRoom(depth);
	const along = crossingPlace({ end: 'start', at: distanceAt(curve, t) }, span, room);
	return { along, t: tAt(curve, span.d0 + along) };
}

export function sidewalkOn(lanes: Lane[], side: 'left' | 'right') {
	let edge = getTotalWidth(lanes) / 2;
	for (const lane of side === 'left' ? lanes : [...lanes].reverse()) {
		if (lane.role === 'vehicle') return null;
		if (lane.role === 'pedestrian') return { lane, edge };
		edge -= lane.width;
	}
	return null;
}

// Keep the path cap on the visible sidewalk. A dead end can still be extended right at its tip.
export function sidewalkAlong(span: Span, distance: number, width: number) {
	const room = Math.min(width / 2, span.length / 2);
	const start = span.d0 > 0 ? room : 0;
	const end = span.d0 + span.length < span.total - 1e-6 ? span.length - room : span.length;
	return Math.max(start, Math.min(end, distance - span.d0));
}

export function sidewalkAt(
	graph: Graph,
	drawn: Drawn | null,
	j: { road: string; t: number; side: 'left' | 'right' },
	width: number
) {
	const segment = graph.segments.get(j.road);
	const ends = segment && segmentEnds(graph, segment);
	if (!ends) return null;
	const curve = curveOf(segment, ends.a, ends.b);
	const span = drawn?.spans.get(j.road);
	const distance = distanceAt(curve, j.t);
	const along = span ? span.d0 + sidewalkAlong(span, distance, width) : distance;
	const at = station(segment, curve, Math.abs(along - distance) < 1e-9 ? j.t : tAt(curve, along));
	const k = j.side === 'left' ? -1 : 1;
	const walk = sidewalkOn(segment.lanes, j.side);
	const off = walk ? walk.edge - walk.lane.width / 2 : segment.totalWidth / 2 - width / 2;
	return { x: at.point.x + at.normal.x * k * off, y: at.point.y + at.normal.y * k * off };
}

export const widestAt = (graph: Graph, node: { connectedSegments: string[] }) =>
	Math.max(0, ...node.connectedSegments.map((id) => graph.segments.get(id)?.totalWidth ?? 0));

export function joinedAt(
	graph: Graph,
	drawn: Drawn | null,
	node: { joined?: JoinData; connectedSegments: string[] }
): Pt | null {
	const j = node.joined;
	if (!j) return null;
	if ('crosswalk' in j)
		return crosswalkAt(graph, drawn, graph.nodes.get(j.crosswalk))?.[j.side] ?? null;
	return sidewalkAt(graph, drawn, j, widestAt(graph, node));
}

export function nodePoint(
	graph: Graph,
	node: { id: string; x: number; y: number; connectedSegments: string[] }
) {
	const own = graph.nodes.get(node.id);
	let x = 0;
	let y = 0;
	let n = 0;
	// Roads attached at an edge don't pull the ring off the others.
	const sides = own?.junction?.sides ?? {};
	const mains = node.connectedSegments.filter((id) => !sides[id]);
	for (const id of mains.length ? mains : node.connectedSegments) {
		const segment = graph.segments.get(id);
		const at = segment && roadAt(graph, segment, segment.startNodeId === node.id ? 0 : 1);
		if (!at) continue;
		x += at.point.x;
		y += at.point.y;
		n++;
	}
	return n ? { x: x / n, y: y / n } : { x: node.x, y: node.y };
}
