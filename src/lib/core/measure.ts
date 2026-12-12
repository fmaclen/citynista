// The numbers shown on the map while a road is drawn or reshaped
// (Readout.svelte), each placed on what it measures: a road's length on its
// middle, an angle in the corner it reads, a ring's radius on the ring.
// Lengths are rounded to 0.1 m, angles to 1°.

import type { Graph } from './graph.svelte';
import type { Segment } from './segment.svelte';
import type { End } from '../road-model/model';
import { roadAt, roadLine } from './road-line';
import { STEPS } from './segment-curve';

export interface Measure {
	kind: 'length' | 'angle' | 'radius' | 'offset';
	value: number;
	x: number;
	y: number;
}

// How far from its node an angle sits, in screen pixels; the modes turn it
// into metres at the present zoom.
export const CORNER_PX = 40;

export const metres = (m: number) => Math.round(m * 10) / 10;

// Every number reads a road where it shows (road-line.ts): an end attached
// at another road's edge lies at that edge, not on its node, and an offset
// moves the whole line sideways.

// Where a road shows at `t` and the way it runs from there toward `to`, read
// a step along the line short enough to hold on a curve whose handle lies
// close by its end. Null for a road with no length to read it off.
const STEP = 1e-5;
function heading(graph: Graph, segment: Segment, t: number, to: number) {
	const at = roadAt(graph, segment, t)?.point;
	const next = roadAt(graph, segment, t + Math.sign(to - t) * STEP)?.point;
	const l = at && next ? Math.hypot(next.x - at.x, next.y - at.y) : 0;
	return at && next && l > 1e-12
		? { at, out: { x: (next.x - at.x) / l, y: (next.y - at.y) / l } }
		: null;
}

// Where a road's end shows and the way the road leaves it.
const leaving = (graph: Graph, segment: Segment, end: End) =>
	heading(graph, segment, end === 'start' ? 0 : 1, 0.5);

// The corner beside a road at one of its ends: the angle between it and the
// road at that node it lies nearest to, as a protractor reads it (90 square,
// 180 straight on), placed `reach` into that corner, half way between the
// two. Where it meets a road carrying on through, that is the sharper of the
// two corners; so too for a footpath end joined to a street's side or a
// crosswalk, read against the street where it meets it. Keyed by its pair of
// roads, which share it.
function cornerAt(graph: Graph, segment: Segment, end: End, reach: number) {
	const nodeId = end === 'start' ? segment.startNodeId : segment.endNodeId;
	const node = graph.nodes.get(nodeId);
	const own = leaving(graph, segment, end);
	if (!node || !own) return null;
	const { at, out } = own;
	// Every way a road leaves here, a street joined to both ways along it.
	const others: { id: string; x: number; y: number }[] = [];
	for (const id of node.connectedSegments) {
		const other = id === segment.id ? null : graph.segments.get(id);
		const o = other && leaving(graph, other, other.startNodeId === nodeId ? 'start' : 'end')?.out;
		if (o) others.push({ id, ...o });
	}
	const join = node.joined;
	const on = join && ('road' in join ? join : graph.nodes.get(join.crosswalk)?.crosswalk);
	const street = on && graph.segments.get(on.road);
	for (const to of street ? [0, 1] : []) {
		const o = street && heading(graph, street, on.t, to)?.out;
		if (o) others.push({ id: street.id, ...o });
	}
	const cosTo = (o: { x: number; y: number }) => out.x * o.x + out.y * o.y;
	const [best] = others.sort((p, q) => cosTo(q) - cosTo(p));
	if (!best) return null;
	const cos = cosTo(best);
	// Two roads in one line have no half way between: beside the node then.
	const l = Math.hypot(out.x + best.x, out.y + best.y);
	const into =
		l < 1e-6 ? { x: -out.y, y: out.x } : { x: (out.x + best.x) / l, y: (out.y + best.y) / l };
	const measure: Measure = {
		kind: 'angle',
		value: Math.round((Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI),
		x: at.x + into.x * reach,
		y: at.y + into.y * reach
	};
	return { key: `${nodeId}:${[segment.id, best.id].sort()}`, measure };
}

// The numbers of the roads being drawn or reshaped: each one's length along
// its curve, then the corner beside it at each end another road reaches.
export function measureRoads(graph: Graph, segments: Segment[], reach: number) {
	const lengths: Measure[] = [];
	const corners = new Map<string, Measure>();
	for (const segment of segments) {
		const line = roadLine(graph, segment, STEPS);
		const middle = roadAt(graph, segment, 0.5);
		if (!middle) continue;
		const length = line.reduce(
			(sum, p, i) => (i ? sum + Math.hypot(p.x - line[i - 1].x, p.y - line[i - 1].y) : 0),
			0
		);
		if (length < 1e-4) continue;
		lengths.push({ kind: 'length', value: metres(length), ...middle.point });
		for (const end of ['start', 'end'] as const) {
			const corner = cornerAt(graph, segment, end, reach);
			if (corner && !corners.has(corner.key)) corners.set(corner.key, corner.measure);
		}
	}
	return [...lengths, ...corners.values()];
}
