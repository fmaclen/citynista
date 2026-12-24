import { heightProfile, nodeHeight } from './elevation';
import type { Graph, Segment } from './graph';
import type { End } from '../road-model/model';
import { roadAt, roadLine } from './road-line';
import { STEPS } from '../geometry/alignment';

export interface Measure {
	kind: 'length' | 'angle' | 'radius' | 'offset' | 'ruler';
	value: number;
	height?: number;
	grade?: number;
	x: number;
	y: number;
}

export const CORNER_PX = 40;

export const metres = (m: number) => Math.round(m * 10) / 10;

function heading(graph: Graph, segment: Segment, t: number, to: number) {
	const at = roadAt(graph, segment, t);
	if (!at || (!at.tangent.x && !at.tangent.y) || t === to) return null;
	const k = Math.sign(to - t);
	return { at: at.point, out: { x: k * at.tangent.x, y: k * at.tangent.y } };
}

const leaving = (graph: Graph, segment: Segment, end: End) =>
	heading(graph, segment, end === 'start' ? 0 : 1, 0.5);

function cornerAt(graph: Graph, segment: Segment, end: End, reach: number) {
	const nodeId = end === 'start' ? segment.startNodeId : segment.endNodeId;
	const node = graph.nodes.get(nodeId);
	const own = leaving(graph, segment, end);
	if (!node || !own) return null;
	const { at, out } = own;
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
	const height = nodeHeight(graph, node);
	const measure: Measure = {
		kind: 'angle',
		...(height ? { height } : {}),
		value: Math.round((Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI),
		x: at.x + into.x * reach,
		y: at.y + into.y * reach
	};
	return { key: `${nodeId}:${[segment.id, best.id].sort()}`, measure };
}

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
		const at = heightProfile(graph, segment);
		const rise = at(1) - at(0);
		lengths.push({
			kind: 'length',
			value: metres(length),
			...middle.point,
			...(at(0) || at(1) ? { height: at(0.5), grade: (100 * rise) / length } : {})
		});
		for (const end of ['start', 'end'] as const) {
			const corner = cornerAt(graph, segment, end, reach);
			if (corner && !corners.has(corner.key)) corners.set(corner.key, corner.measure);
		}
	}
	return [...lengths, ...corners.values()];
}
