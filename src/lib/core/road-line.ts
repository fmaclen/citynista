// Where a road actually is: its segment's drawn line (a straight line or one
// quadratic curve between its nodes, an end attached at another road's edge
// moved there) moved sideways by the segment's shift. Each end has its own
// shift (`offsetStart`, `offsetEnd`); between them the shift blends linearly
// with distance along the drawn line, so a straight road whose ends differ
// still shows as a straight line. The drawing (`core/place.ts`, the road's
// `lean`) blends the same way.
// Every editing path that asks "is the pointer on this road?" or "where along
// this road?" reads this line, so the editor works on the road the user sees.
// Nodes stay on the drawn lines (they are where segments meet) but show, and
// are picked, where their roads meet (`nodePoint`).

import type { Graph } from './graph.svelte';
import { segmentEnds, type SegmentLike } from './attach';
import { getTotalWidth } from './lane-template';
import type { CrosswalkData, JoinData, JunctionCrossing, Lane } from './types';
import { getQuadraticBezierPoint, getQuadraticBezierTangent } from '../geometry/bezier';
import { CROSSING_DEPTH, CROSSING_FROM_END, crossingRoom } from '../road-model/approach';
import type { Segment } from './segment.svelte';
import { curveOf, distanceAt, tAt } from './segment-curve';

export interface Pt {
	x: number;
	y: number;
}

// What the shown line needs of a segment besides its ends.
interface Shifted {
	controlX?: number;
	controlY?: number;
	offsetStart: number;
	offsetEnd: number;
}

const SAMPLES = 48;
// Steps for measuring how far along a curve a point is.
const LENGTH_STEPS = 24;

// A segment's shift at one of its ends.
export const offsetAt = (segment: Shifted, end: 'start' | 'end') =>
	end === 'start' ? segment.offsetStart : segment.offsetEnd;

// A segment's shift where it meets a node, read to the right of the way
// out of the node along it (positive is the same side whichever way the
// segment was drawn).
export const offsetOutOf = (segment: Shifted & { startNodeId: string }, nodeId: string) =>
	segment.startNodeId === nodeId ? segment.offsetStart : -segment.offsetEnd;

// The shift a fraction f of the way along the road (by length).
const shiftAlong = (segment: Shifted, f: number) =>
	segment.offsetStart + (segment.offsetEnd - segment.offsetStart) * f;

type Quad = { a: Pt; c: Pt; b: Pt };

function quadratic(segment: Shifted, a: Pt, b: Pt): Quad {
	const c = {
		x: segment.controlX ?? (a.x + b.x) / 2,
		y: segment.controlY ?? (a.y + b.y) / 2
	};
	return { a, c, b };
}

const pointOf = (q: Quad, t: number) =>
	getQuadraticBezierPoint(q.a.x, q.a.y, q.c.x, q.c.y, q.b.x, q.b.y, t);

function normalOf(q: Quad, t: number) {
	const d = getQuadraticBezierTangent(q.a.x, q.a.y, q.c.x, q.c.y, q.b.x, q.b.y, t);
	const l = Math.hypot(d.x, d.y) || 1;
	const tangent = { x: d.x / l, y: d.y / l };
	return { tangent, normal: { x: -tangent.y, y: tangent.x } };
}

// How far along the curve t is, as a fraction of its length.
function lengthFraction(q: Quad, t: number) {
	let total = 0;
	let upTo = 0;
	let prev = q.a;
	for (let i = 1; i <= LENGTH_STEPS; i++) {
		const s = i / LENGTH_STEPS;
		const p = pointOf(q, s);
		const l = Math.hypot(p.x - prev.x, p.y - prev.y);
		upTo += l * Math.max(0, Math.min(1, (t - (s - 1 / LENGTH_STEPS)) * LENGTH_STEPS));
		total += l;
		prev = p;
	}
	return total > 1e-9 ? upTo / total : t;
}

// The drawn line's point and the road's point at t, with the right normal
// (of the drawing direction) and the shift there, for a segment drawn from
// a to b.
export function shownAt(segment: Shifted, a: Pt, b: Pt, t: number) {
	const q = quadratic(segment, a, b);
	const line = pointOf(q, t);
	const { tangent, normal } = normalOf(q, t);
	const shift =
		segment.offsetStart === segment.offsetEnd
			? segment.offsetStart
			: shiftAlong(segment, lengthFraction(q, t));
	const point = { x: line.x + normal.x * shift, y: line.y + normal.y * shift };
	return { line, point, tangent, normal, shift };
}

// The same, for a segment of the graph (its ends as drawn).
export function roadAt(graph: Graph, segment: SegmentLike, t: number) {
	const ends = segmentEnds(graph, segment);
	return ends ? shownAt(segment, ends.a, ends.b, t) : null;
}

// The road's centreline from a to b, sampled, with the right normal at
// each point.
export function shownLine(segment: Shifted, a: Pt, b: Pt, samples = SAMPLES) {
	const q = quadratic(segment, a, b);
	const lines: Pt[] = [];
	const lengths = [0];
	for (let i = 0; i <= samples; i++) {
		const p = pointOf(q, i / samples);
		if (i) lengths.push(lengths[i - 1] + Math.hypot(p.x - lines[i - 1].x, p.y - lines[i - 1].y));
		lines.push(p);
	}
	const total = lengths[samples] || 1;
	return lines.map((p, i) => {
		const t = i / samples;
		const { normal } = normalOf(q, t);
		const shift = shiftAlong(segment, lengths[i] / total);
		return { x: p.x + normal.x * shift, y: p.y + normal.y * shift, t, normal };
	});
}

// The road's centreline, sampled.
export function roadLine(graph: Graph, segment: SegmentLike, samples = SAMPLES) {
	const ends = segmentEnds(graph, segment);
	return ends ? shownLine(segment, ends.a, ends.b, samples) : [];
}

// The nearest point of the road's centreline to (x, y): where along the
// segment (t), how far, and the point itself.
export function closestOnRoad(graph: Graph, segment: SegmentLike, x: number, y: number) {
	const pts = roadLine(graph, segment);
	let best = { t: 0, distance: Infinity, x: 0, y: 0 };
	for (let i = 1; i < pts.length; i++) {
		const a = pts[i - 1];
		const b = pts[i];
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const l2 = dx * dx + dy * dy || 1;
		const f = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / l2));
		const px = a.x + dx * f;
		const py = a.y + dy * f;
		const distance = Math.hypot(px - x, py - y);
		if (distance < best.distance) best = { t: a.t + (b.t - a.t) * f, distance, x: px, y: py };
	}
	return best;
}

// Where a crosswalk point (core/crosswalks.ts) shows: the middle of its band
// across its road, the band's right normal, its two ends, the middles of
// the band's edges either side, how deep the band is along the road, and
// how far along the built road its middle lies, in metres.
export interface ShownCrosswalk {
	point: Pt;
	normal: Pt;
	left: Pt;
	right: Pt;
	depth: number;
	along: number;
}

export const crosswalkKey = (c: CrosswalkData) => `${c.road}@${c.t}`;

// Where a road built by core/place.ts starts along its segment (`d0`), how
// long it is, and the segment's whole length.
export interface Span {
	d0: number;
	length: number;
	total: number;
}

// What a build (core/place.ts) worked out of where things are drawn: each
// crosswalk point, by crosswalkKey, and each car road's span. The readers
// below are handed the build they mean; with none, each reads as on a road
// not yet built.
export interface Drawn {
	shown: ReadonlyMap<string, ShownCrosswalk>;
	spans: ReadonlyMap<string, Span>;
}

// A crosswalk point's place: where `drawn` drew it, or, on a road too short
// to draw one or not yet built, its stored place across the road, standard
// deep and `along` where it would be drawn at that depth on the road as
// built. Null once its road is gone.
export function crosswalkAt(
	graph: Graph,
	drawn: Drawn | null,
	node: { crosswalk?: CrosswalkData }
) {
	const c = node.crosswalk;
	const segment = c && graph.segments.get(c.road);
	const ends = segment && segmentEnds(graph, segment);
	if (!ends) return null;
	const shown = drawn?.shown.get(crosswalkKey(c));
	if (shown) return shown;
	const { point, normal } = shownAt(segment, ends.a, ends.b, c.t);
	const half = getTotalWidth(segment.lanes) / 2;
	const edge = (k: number) => ({
		x: point.x + normal.x * k * half,
		y: point.y + normal.y * k * half
	});
	const { along } = crosswalkPlace(graph, drawn, segment, c.t)!;
	return { point, normal, left: edge(-1), right: edge(1), depth: CROSSING_DEPTH, along };
}

// Where a crossing lies along its road, in metres from the road's start: at
// its stored distance from the node, or just past the corners, and never
// closer to either end of the road than half its depth and a little.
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

// The place `t` along `road` that lies `along` metres along it as `drawn`
// built it (the inverse of crosswalkPlace's `along`).
export function tAlong(graph: Graph, drawn: Drawn | null, road: Segment, along: number) {
	const ends = segmentEnds(graph, road);
	if (!ends) return 0;
	const curve = curveOf(road, ends.a, ends.b);
	return tAt(curve, (drawn?.spans.get(road.id)?.d0 ?? 0) + along);
}

// Where a crosswalk `depth` deep asked for `t` along `road` is drawn: the
// nearest place the road as `drawn` built it has room for that depth
// (crossingRoom in road-model/approach.ts), in metres along the built road
// (`along`) and along the segment (`t`). Null once the road is gone.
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

// The sidewalk on a road's `side` (looking along its drawing direction): the
// walkway nearest that edge outside its roadway, and how far from the road's
// middle its outer edge lies. Null on a side with none.
export function sidewalkOn(lanes: Lane[], side: 'left' | 'right') {
	let edge = getTotalWidth(lanes) / 2;
	for (const lane of side === 'left' ? lanes : [...lanes].reverse()) {
		if (lane.role === 'vehicle') return null;
		if (lane.role === 'pedestrian') return { lane, edge };
		edge -= lane.width;
	}
	return null;
}

// Where a footpath `width` wide joined to a car road's side meets it, `t`
// of the way along: on the middle of its sidewalk (sidewalkOn), so a path
// as wide carries it on with no step, or, on a side with none, half the
// path's width in from the road's edge. Null once the road is gone.
export function sidewalkAt(
	graph: Graph,
	j: { road: string; t: number; side: 'left' | 'right' },
	width: number
) {
	const segment = graph.segments.get(j.road);
	const at = segment && roadAt(graph, segment, j.t);
	if (!at) return null;
	const k = j.side === 'left' ? -1 : 1;
	const walk = sidewalkOn(segment.lanes, j.side);
	const off = walk ? walk.edge - walk.lane.width / 2 : getTotalWidth(segment.lanes) / 2 - width / 2;
	return { x: at.point.x + at.normal.x * k * off, y: at.point.y + at.normal.y * k * off };
}

// How wide a footpath end is: the widest road ending at its node.
export const widestAt = (graph: Graph, node: { connectedSegments: string[] }) =>
	Math.max(0, ...node.connectedSegments.map((id) => graph.segments.get(id)?.totalWidth ?? 0));

// Where a joined footpath end lies: on its crosswalk's end, or on its road's
// sidewalk for the widest path ending there.
export function joinedAt(
	graph: Graph,
	drawn: Drawn | null,
	node: { joined?: JoinData; connectedSegments: string[] }
): Pt | null {
	const j = node.joined;
	if (!j) return null;
	if ('crosswalk' in j)
		return crosswalkAt(graph, drawn, graph.nodes.get(j.crosswalk) ?? {})?.[j.side] ?? null;
	return sidewalkAt(graph, j, widestAt(graph, node));
}

// Where a node shows: in the middle of the road ends that meet there, each
// on its road (shift and all), so its ring and hit area sit on the roads
// the user sees rather than on the drawn lines between them. A node with no
// road (a crosswalk point) shows where it is stored.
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
