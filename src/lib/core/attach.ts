import type { Pt } from '../road-model/model';
import { setControlPoint, type Graph, type Segment } from './graph';
import { laneLayout } from './lane-template';
import type { Lane } from './types';

export interface SegmentLike {
	startOrigin?: Pt;
	endOrigin?: Pt;
	id: string;
	startNodeId: string;
	endNodeId: string;
	controlX?: number;
	controlY?: number;
	offsetStart: number;
	offsetEnd: number;
	lanes: Lane[];
}

const shiftAt = (segment: SegmentLike, nodeId: string) =>
	segment.startNodeId === nodeId ? segment.offsetStart : segment.offsetEnd;

function legAt(graph: Graph, segment: SegmentLike, nodeId: string) {
	const a = graph.nodes.get(segment.startNodeId);
	const b = graph.nodes.get(segment.endNodeId);
	if (!a || !b) return null;
	const atStart = segment.startNodeId === nodeId;
	const origin = (node: Pt, v?: Pt) => (v ? { x: node.x + v.x, y: node.y + v.y } : node);
	const from = atStart ? origin(a, segment.startOrigin) : origin(b, segment.endOrigin);
	const toward =
		segment.controlX !== undefined && segment.controlY !== undefined
			? { x: segment.controlX, y: segment.controlY }
			: atStart
				? origin(b, segment.endOrigin)
				: origin(a, segment.startOrigin);
	return { x: toward.x - from.x, y: toward.y - from.y };
}

// Even a very short handle gives a direction here. Discarding it would
// move a ramp all the way to the centre of its host.
export function outOf(graph: Graph, segment: SegmentLike, nodeId: string) {
	const leg = legAt(graph, segment, nodeId);
	if (!leg) return null;
	const l = Math.hypot(leg.x, leg.y);
	return l > 1e-9 ? { x: leg.x / l, y: leg.y / l } : null;
}

function normalAt(graph: Graph, segment: SegmentLike, nodeId: string) {
	const out = outOf(graph, segment, nodeId);
	if (!out) return null;
	const along = segment.startNodeId === nodeId ? out : { x: -out.x, y: -out.y };
	return { x: -along.y, y: along.x };
}

function mainsAt(graph: Graph, segment: SegmentLike, nodeId: string) {
	const node = graph.nodes.get(nodeId);
	const sides = node?.junction?.sides ?? {};
	return (node?.connectedSegments ?? [])
		.filter((id) => id !== segment.id && !sides[id])
		.flatMap((id) => {
			const s = graph.segments.get(id);
			return s ? [s] : [];
		});
}

// A picked road may already have been cut at the snap. Of its two halves
// choose the one leading away from the ramp, as at an existing through node.
function hostAt(graph: Graph, segment: SegmentLike, nodeId: string, picked: string) {
	const own = outOf(graph, segment, nodeId);
	let best;
	let score = Infinity;
	for (const main of mainsAt(graph, segment, nodeId)) {
		const out = outOf(graph, main, nodeId);
		if (!out) continue;
		const road = main.id;
		if (road === picked) return { road, out };
		const along = own ? own.x * out.x + own.y * out.y : 0;
		if (along < score || (along === score && best && road < best.road)) {
			best = { road, out };
			score = along;
		}
	}
	return best;
}

// Store the side in the host's frame. The ramp can swing through a right
// angle without changing which carriageway it touches.
export function attachToEdge(
	graph: Graph,
	segment: SegmentLike,
	nodeId: string,
	picked: string,
	across: Pt
) {
	const node = graph.nodes.get(nodeId);
	const host = hostAt(graph, segment, nodeId, picked);
	if (!node || !host) return;
	const right = host.out.x * across.y - host.out.y * across.x >= 0;
	node.junction = {
		...node.junction,
		sides: {
			...node.junction?.sides,
			[segment.id]: { road: host.road, side: right ? 'right' : 'left' }
		}
	};
}

export function attachShift(graph: Graph, segment: SegmentLike, nodeId: string): Pt {
	const zero = { x: 0, y: 0 };
	const edgeAt = graph.nodes.get(nodeId)?.junction?.sides?.[segment.id];
	if (!edgeAt)
		return (nodeId === segment.startNodeId ? segment.startOrigin : segment.endOrigin) ?? zero;
	const mains = mainsAt(graph, segment, nodeId);
	const main = mains.find((s) => s.id === edgeAt.road);
	const host = main && outOf(graph, main, nodeId);
	if (!host) return zero;
	const k0 = edgeAt.side === 'right' ? 1 : -1;
	const d = { x: -host.y * k0, y: host.x * k0 };
	let edge = Infinity;
	for (const main of mains) {
		const n = normalAt(graph, main, nodeId);
		if (!n) continue;
		const r = laneLayout(main.lanes).kerb;
		const k = n.x * d.x + n.y * d.y;
		const off = shiftAt(main, nodeId);
		edge = Math.min(edge, k >= 0 ? r.hi + off : -(r.lo + off));
	}
	if (!Number.isFinite(edge)) return zero;
	const mine = laneLayout(segment.lanes).kerb;
	const half = (mine.hi - mine.lo) / 2;
	const beside = mains.length >= 2;
	const reach = edge + (beside ? half : -half);
	const middle = (mine.lo + mine.hi) / 2 + shiftAt(segment, nodeId);
	// The shift acts along the ramp's own normal. Moving the end changes
	// that normal, so measure it from the moved end to the handle. Bisect
	// within the largest possible shift to put the roadway at `reach`.
	let along = reach;
	const leg = middle && legAt(graph, segment, nodeId);
	if (leg) {
		const toward = leg.x * d.x + leg.y * d.y;
		const across = (leg.x * d.y - leg.y * d.x) * (segment.startNodeId === nodeId ? 1 : -1);
		let lo = reach - Math.abs(middle);
		let hi = reach + Math.abs(middle);
		for (let i = 0; i < 40; i++) {
			along = (lo + hi) / 2;
			const lean = across / (Math.hypot(across, toward - along) || 1);
			const error = along + lean * middle - reach;
			if (Math.abs(error) < 1e-10) break;
			if (error > 0) hi = along;
			else lo = along;
		}
	}
	return { x: d.x * along, y: d.y * along };
}

export function segmentEnds(graph: Graph, segment: SegmentLike) {
	const a = graph.nodes.get(segment.startNodeId);
	const b = graph.nodes.get(segment.endNodeId);
	if (!a || !b) return null;
	const sa = attachShift(graph, segment, a.id);
	const sb = attachShift(graph, segment, b.id);
	return {
		a: { x: a.x + sa.x, y: a.y + sa.y },
		b: { x: b.x + sb.x, y: b.y + sb.y }
	};
}

// Express the control point in chord lengths so it rotates and scales with the endpoints.
export function controlFrame(graph: Graph, segment: Segment) {
	const a = graph.nodes.get(segment.startNodeId);
	const b = graph.nodes.get(segment.endNodeId);
	if (!a || !b || !segment.hasControlPoint) return null;
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const lengthSq = dx * dx + dy * dy;
	if (lengthSq < 1e-4) return null;
	const rx = segment.controlX! - a.x;
	const ry = segment.controlY! - a.y;
	return { u: (rx * dx + ry * dy) / lengthSq, v: (dx * ry - dy * rx) / lengthSq };
}

export function toFrame(graph: Graph, segment: Segment, frame: { u: number; v: number }) {
	const a = graph.nodes.get(segment.startNodeId);
	const b = graph.nodes.get(segment.endNodeId);
	if (!a || !b) return;
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	setControlPoint(segment, a.x + frame.u * dx - frame.v * dy, a.y + frame.u * dy + frame.v * dx);
}
