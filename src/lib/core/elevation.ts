import { curveOf, distanceAt, station, tAt, type Curve } from '../geometry/alignment';
import { outOf, segmentEnds } from './attach';
import type { Graph, Node, Segment } from './graph';
import { carries } from './lane-types';

// Road surface to road surface. The bridge deck takes up part of this distance.
export const CLEARANCE = 5;
export const GRADE_EASE = 14;

// A shallow fork shares pavement until the branches are a road width apart.
// Keep it level there, reserving at least a fifth of the road for the grade.
function forkLanding(graph: Graph, node: Node, segment: Segment, curve: Curve, flat: number) {
	const out = outOf(graph, segment, node.id);
	if (!out) return flat;
	const at = (s: Segment, path: Curve, d: number) =>
		station(s, path, tAt(path, s.startNodeId === node.id ? d : path.length - d)).point;
	for (const id of node.connectedSegments) {
		if (id === segment.id) continue;
		const other = graph.segments.get(id);
		const dir = other && outOf(graph, other, node.id);
		if (!other || !dir || dir.x * out.x + dir.y * out.y < 0.9) continue;
		const ends = segmentEnds(graph, other);
		if (!ends) continue;
		const branch = curveOf(other, ends.a, ends.b);
		const shared = (d: number) => {
			const p = at(segment, curve, d);
			const q = at(other, branch, d);
			return Math.hypot(p.x - q.x, p.y - q.y) < (segment.totalWidth + other.totalWidth) / 2;
		};
		let hi = Math.min(curve.length, branch.length) * 0.4;
		if (hi <= flat || !shared(flat)) continue;
		while (hi - flat > 0.01) {
			const mid = (flat + hi) / 2;
			if (shared(mid)) flat = mid;
			else hi = mid;
		}
		flat = hi;
	}
	return flat;
}

function transition(
	graph: Graph,
	node: Node,
	segment: Segment,
	level: number,
	direction: number,
	curve: Curve
) {
	const { length } = curve;
	const roads = node.connectedSegments;
	if (roads.length < 2) return { flat: 0, ease: 0, slope: 0 };
	const setbacks = node.junction?.setbacks;
	let reach = setbacks?.[segment.id] ?? GRADE_EASE;
	let flat = 0,
		slope = 0;
	if (roads.length === 2) {
		const other = graph.segments.get(roads[0] === segment.id ? roads[1] : roads[0]);
		if (other) {
			const far = graph.nodes.get(
				other.startNodeId === node.id ? other.endNodeId : other.startNodeId
			);
			// Use the gentler grade on both sides of a continuing climb. Splitting
			// a uniform slope then leaves it straight, even with long tapers.
			const ends = far && segmentEnds(graph, other);
			// An attached path can lead straight back to this road. The host
			// sets the path's height, so it cannot take its grade from that path.
			const rise =
				far && (!far.joined || !carries(segment.lanes)) ? nodeHeight(graph, far) - level : 0;
			if (ends && rise * direction < 0) {
				const span = curveOf(other, ends.a, ends.b).length;
				if (span && length) slope = Math.min(Math.abs(direction) / length, Math.abs(rise) / span);
			}
			// Both handles control the length over which the ramp levels out.
			reach += setbacks?.[other.id] ?? GRADE_EASE;
		}
	} else {
		// Leave room for the intersecting carriageway before the ramp departs.
		for (const id of roads) flat = Math.max(flat, (graph.segments.get(id)?.totalWidth ?? 0) / 2);
		flat = Math.min(flat, length / 4);
		if (!node.junction?.sides) flat = forkLanding(graph, node, segment, curve, flat);
	}
	return { flat, ease: Math.max(1, reach), slope };
}

function grade(graph: Graph, segment: Segment, a: Node, b: Node, start: number, end: number) {
	const ends = segmentEnds(graph, segment)!;
	const curve = curveOf(segment, ends.a, ends.b);
	const { length } = curve;
	const left = transition(graph, a, segment, start, end - start, curve);
	const right = transition(graph, b, segment, end, start - end, curve);
	const run = length - left.flat - right.flat;
	// On short ramps the curves can meet. Share the available length
	// proportionally so either handle can still move the meeting point.
	if (left.ease + right.ease > run) {
		const scale = run / (left.ease + right.ease);
		left.ease *= scale;
		right.ease *= scale;
	}
	// Integrate the two linear grade transitions and solve for the steady
	// grade between them so both endpoint heights stay exact.
	const sign = Math.sign(end - start);
	const entry = sign * left.slope,
		exit = sign * right.slope;
	const slope =
		(end - start - (entry * left.ease + exit * right.ease) / 2) /
		(run - (left.ease + right.ease) / 2 || 1);
	const along = (distance: number) => {
		const d = distance - left.flat;
		if (d <= 0) return start;
		if (d >= run) return end;
		if (d < left.ease) return start + entry * d + ((slope - entry) * d * d) / (2 * left.ease);
		const remaining = run - d;
		if (remaining < right.ease)
			return end - exit * remaining - ((slope - exit) * remaining * remaining) / (2 * right.ease);
		return start + slope * d + ((entry - slope) * left.ease) / 2;
	};
	return Object.assign(along, {
		at: (t: number) => (t <= 0 ? start : t >= 1 ? end : along(distanceAt(curve, t))),
		key: [start, end, length, left.flat, left.ease, right.flat, right.ease, entry, exit].join('/')
	});
}

export function nodeHeight(graph: Graph, node: Node): number {
	const join = node.joined;
	const anchor =
		node.crosswalk ??
		(join && ('road' in join ? join : graph.nodes.get(join.crosswalk)?.crosswalk));
	if (!anchor) return node.height;
	const host = graph.segments.get(anchor.road);
	if (!host) return node.height;
	// Only vehicle roads can host attachments. Their ends have their own heights.
	const a = graph.nodes.get(host.startNodeId);
	const b = graph.nodes.get(host.endNodeId);
	if (!a || !b) return node.height;
	if (a.height === b.height) return a.height;
	return grade(graph, host, a, b, a.height, b.height).at(anchor.t);
}

// Distances include the part of each arm drawn by its junction.
export function heightAlong(graph: Graph, segment: Segment) {
	const a = graph.nodes.get(segment.startNodeId);
	const b = graph.nodes.get(segment.endNodeId);
	const start = a ? nodeHeight(graph, a) : 0;
	const end = b ? nodeHeight(graph, b) : 0;
	if (!a || !b || start === end) {
		const flat = () => start;
		return Object.assign(flat, { key: String(start), at: flat });
	}
	return grade(graph, segment, a, b, start, end);
}

export function heightProfile(graph: Graph, segment: Segment) {
	return heightAlong(graph, segment).at;
}

export function heightAt(graph: Graph, segment: Segment, t: number) {
	return heightProfile(graph, segment)(t);
}
