import type { Graph } from './graph.svelte';
import type { Segment } from './segment.svelte';
import type { Node } from './node.svelte';
import { getQuadraticBezierPoint, getQuadraticBezierTangent } from '../geometry/bezier';
import { closestOnRoad, nodePoint, roadAt, roadLine, type Drawn } from './road-line';
import { rehome } from './anchors';
import { mapJunction } from './junction-data';
import { getTotalWidth } from './lane-template';
import { carries } from './lane-types';

const SAMPLES = 50;
// Crossings this close to an existing endpoint are already junctions.
export const ENDPOINT_EXCLUSION = 6;
const MAX_SPLITS = 50;

export interface Crossing {
	segmentA: Segment;
	segmentB: Segment;
	tA: number;
	tB: number;
	// Where the roads cross, as they show.
	x: number;
	y: number;
}

// Make the changed roads meet the others where they show, so overlaps render
// (and behave) as real intersections. A changed road that passes over a node
// of other roads (the node shows within the road's half width) is split there
// and joined to it. Then changed roads that cross another road mid-span are both
// split at a new shared node, placed where the two segments' lines meet so
// both roads stay exactly where they were. Crossings near a road's end are
// left out of that second pass, so the node pass reaches at least that far
// even past a narrow road's edge, and so are crossings of two roads near a
// node they already share (`nearSharedNode`): they meet there already.
// Only the changed roads (and the pieces they split into) are looked at, so an
// edit never rewires roads elsewhere, and each meets only roads of its own
// kind: a footpath lying across a car road shares nothing with it
// (core/separate.ts). Returns whether the graph changed.
export function resolveCrossings(graph: Graph, drawn: Drawn | null, changed: Iterable<string>) {
	const scope = new Set(changed);
	const scoped = () => [...scope].flatMap((id) => graph.segments.get(id) ?? []);
	const split = (segment: Segment, t: number, nodeId: string) => {
		const halves = splitSegment(graph, drawn, segment, t, nodeId);
		if (!halves || !scope.delete(segment.id)) return;
		scope.add(halves.left.id);
		scope.add(halves.right.id);
	};
	let changedGraph = false;

	for (let i = 0; i < MAX_SPLITS; i++) {
		const pass = nodePasses(
			graph,
			linesOf(graph, scoped()),
			spotsOf(graph, graph.nodes.values())
		).next().value;
		if (pass) {
			split(pass.segment, pass.t, pass.nodeId);
			changedGraph = true;
			continue;
		}

		const crossing = findCrossingsBetweenSegments(
			graph,
			scoped(),
			graph,
			graph.segments.values()
		)[0];
		if (!crossing) break;

		const { tA, tB, at } = nodeFor(graph, crossing);
		const node = graph.createNode(at.x, at.y);
		split(crossing.segmentA, tA, node.id);
		split(crossing.segmentB, tB, node.id);
		changedGraph = true;
	}

	return changedGraph;
}

// A move may not lay a road across one of its kind where the two did not
// cross when it began; draw and paste join there instead (resolveCrossings).
// Two roads cross where either test there finds them: a road passes over a
// node of the other (`nodePasses`), or they cross mid-span
// (`crossingsAmong`). Only a road whose line the move changed is tested
// against the others, so a road end moved onto a road that stays put lies
// there, crossing nothing, as it would after a draw.
//
// Given the roads a move reshapes, this returns a check to run on each frame:
// the moved roads that cross a road now that they did not cross as it was
// called. The move may reshape the roads at their nodes too (one attached at
// an edge follows its road's shape there), and the footpaths those carry:
// ends joined to their sides or to crosswalks on them (core/anchors.ts). Each
// frame reads those roads again; the rest stay put, read once as it is called
// and only box-tested each frame.
export function watchCrossings(graph: Graph, moving: Iterable<string>) {
	const segments = (ids: Iterable<string>) =>
		[...ids].flatMap((id) => graph.segments.get(id) ?? []);
	const endsOf = (roads: Segment[]) => new Set(roads.flatMap((s) => [s.startNodeId, s.endNodeId]));
	const carried = (id: string) =>
		graph.anchors
			.on(id)
			.flatMap((n) => [n, ...(n.crosswalk ? graph.anchors.on(n.id) : [])])
			.flatMap((n) => n.connectedSegments);
	const beside = [...endsOf(segments(moving))].flatMap(
		(id) => graph.nodes.get(id)?.connectedSegments ?? []
	);
	const watched = segments(new Set(beside.flatMap((id) => [id, ...carried(id)])));
	const ends = endsOf(watched);
	const ids = new Set(watched);
	const still = linesOf(
		graph,
		[...graph.segments.values()].filter((s) => !ids.has(s))
	);
	const fixed = spotsOf(
		graph,
		[...graph.nodes.values()].filter((node) => !ends.has(node.id))
	);

	// Each road crossing another, of the watched roads whose line differs
	// from `from` (every one, with none given), by the two ids, that road's
	// first. Which road crossed is kept: a road that stays put, passing over
	// the end of one that moves, excuses nothing that road then crosses.
	const crossing = (from?: Map<Segment, PolylinePoint[]>) => {
		const pairs = new Set<string>();
		const lines = linesOf(graph, watched);
		const moved = lines.filter(({ segment, line }) => {
			const was = from?.get(segment);
			return (
				!was ||
				was.length !== line.length ||
				was.some((p, i) => p.x !== line[i].x || p.y !== line[i].y)
			);
		});
		const nodes = [
			...fixed,
			...spotsOf(
				graph,
				[...ends].flatMap((id) => graph.nodes.get(id) ?? [])
			)
		];
		for (const pass of nodePasses(graph, moved, nodes))
			for (const other of graph.nodes.get(pass.nodeId)?.connectedSegments ?? [])
				pairs.add(`${pass.segment.id} ${other}`);
		for (const c of crossingsAmong(graph, moved, graph, [...still, ...lines]))
			pairs.add(`${c.segmentA.id} ${c.segmentB.id}`);
		return { pairs, lines };
	};

	const { pairs: before, lines } = crossing();
	const from = new Map(lines.map((l) => [l.segment, l.line]));
	return () => {
		const refused = new Set<string>();
		for (const pair of crossing(from).pairs) if (!before.has(pair)) refused.add(pair.split(' ')[0]);
		return refused;
	};
}

// Each road that passes over one of `nodes` of other roads of its kind,
// away from the road's own ends.
function* nodePasses(graph: Graph, lines: Line[], nodes: Iterable<Spot>) {
	const list = [...nodes];
	for (const { segment, box, car } of lines) {
		const reach = reachOf(segment);
		for (const { node, p, car: its } of list) {
			if (its !== car) continue;
			if (node.id === segment.startNodeId || node.id === segment.endNodeId) continue;
			if (p.x < box.x0 - reach || p.x > box.x1 + reach) continue;
			if (p.y < box.y0 - reach || p.y > box.y1 + reach) continue;
			const near = closestOnRoad(graph, segment, p.x, p.y);
			if (near.distance >= reach || isNearSegmentEndpoint(graph, segment, near)) continue;
			yield { segment, t: near.t, nodeId: node.id };
		}
	}
}

// A node of roads, where it shows, and whether they are car roads.
interface Spot {
	node: Node;
	p: { x: number; y: number };
	car: boolean;
}
const spotsOf = (graph: Graph, nodes: Iterable<Node>) =>
	Array.from(nodes).flatMap((node): Spot[] => {
		const first = graph.segments.get(node.connectedSegments[0]);
		return first ? [{ node, p: nodePoint(graph, node), car: carries(first.lanes) }] : [];
	});

// How far from a road a node of another lies on it.
const reachOf = (segment: Segment) =>
	Math.max(getTotalWidth(segment.lanes) / 2, ENDPOINT_EXCLUSION);

// The segment's line (a quadratic between its nodes) at t, and its
// derivative there.
function drawnAt(graph: Graph, segment: Segment, t: number) {
	const a = graph.nodes.get(segment.startNodeId)!;
	const b = graph.nodes.get(segment.endNodeId)!;
	const cx = segment.controlX ?? (a.x + b.x) / 2;
	const cy = segment.controlY ?? (a.y + b.y) / 2;
	return {
		p: getQuadraticBezierPoint(a.x, a.y, cx, cy, b.x, b.y, t),
		d: getQuadraticBezierTangent(a.x, a.y, cx, cy, b.x, b.y, t)
	};
}

// Where to put the node for a crossing of two roads: where their segments'
// lines meet (Newton's method from the roads' crossing), when that is inside
// both; otherwise on the first segment's line where the roads cross.
function nodeFor(graph: Graph, c: Crossing) {
	let tA = c.tA;
	let tB = c.tB;
	for (let k = 0; k < 8; k++) {
		const A = drawnAt(graph, c.segmentA, tA);
		const B = drawnAt(graph, c.segmentB, tB);
		const fx = A.p.x - B.p.x;
		const fy = A.p.y - B.p.y;
		// Solve [dA, -dB] [δa, δb] = -f.
		const det = -A.d.x * B.d.y + A.d.y * B.d.x;
		if (Math.abs(det) < 1e-9) break;
		tA += (-fx * -B.d.y - -fy * -B.d.x) / det;
		tB += (A.d.x * -fy - A.d.y * -fx) / det;
	}
	const inside = (t: number) => t > 0.01 && t < 0.99;
	const meet = drawnAt(graph, c.segmentA, tA).p;
	const close =
		Math.hypot(
			meet.x - drawnAt(graph, c.segmentB, tB).p.x,
			meet.y - drawnAt(graph, c.segmentB, tB).p.y
		) < 0.01;
	if (inside(tA) && inside(tB) && close) return { tA, tB, at: meet };
	return { tA: c.tA, tB: c.tB, at: drawnAt(graph, c.segmentA, c.tA).p };
}

export function findCrossingsBetweenSegments(
	graphA: Graph,
	segmentsA: Iterable<Segment>,
	graphB: Graph,
	segmentsB: Iterable<Segment>
) {
	const a = linesOf(graphA, segmentsA);
	const b = segmentsA === segmentsB ? a : linesOf(graphB, segmentsB);
	return crossingsAmong(graphA, a, graphB, b);
}

// Each road's line as it shows, sampled, the box around it, and whether it
// is a car road.
interface Line {
	segment: Segment;
	line: PolylinePoint[];
	box: Box;
	car: boolean;
}

const linesOf = (graph: Graph, list: Iterable<Segment>) =>
	Array.from(list).flatMap((segment): Line[] => {
		const line = sampleRoad(graph, segment);
		return line ? [{ segment, line, box: boxOf(line), car: carries(segment.lanes) }] : [];
	});

// Where roads of `a` cross roads of `b` of their kind mid-span.
function crossingsAmong(graphA: Graph, a: Line[], graphB: Graph, b: Line[]) {
	const crossings: Crossing[] = [];
	for (const [i, la] of a.entries()) {
		for (const [j, lb] of b.entries()) {
			// Each pair once, and never a segment against itself.
			if (la.segment === lb.segment || (b === a && j <= i)) continue;
			if (la.car !== lb.car) continue;
			if (!overlaps(la.box, lb.box)) continue;
			crossings.push(
				...findPolylineCrossingsBetween(graphA, la.segment, la.line, graphB, lb.segment, lb.line)
			);
		}
	}

	return crossings;
}

interface PolylinePoint {
	x: number;
	y: number;
	t: number;
}

// The road as it shows (its segment's line moved by its shift), sampled.
function sampleRoad(graph: Graph, segment: Segment): PolylinePoint[] | null {
	const line = roadLine(graph, segment, segment.hasControlPoint ? SAMPLES : 1);
	return line.length >= 2 ? line : null;
}

type Box = ReturnType<typeof boxOf>;

function boxOf(line: PolylinePoint[]) {
	const xs = line.map((p) => p.x);
	const ys = line.map((p) => p.y);
	return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

const overlaps = (p: Box, q: Box) => p.x0 <= q.x1 && q.x0 <= p.x1 && p.y0 <= q.y1 && q.y0 <= p.y1;

function findPolylineCrossingsBetween(
	graphA: Graph,
	segmentA: Segment,
	polylineA: PolylinePoint[],
	graphB: Graph,
	segmentB: Segment,
	polylineB: PolylinePoint[]
) {
	const crossings: Crossing[] = [];
	for (let i = 0; i < polylineA.length - 1; i++) {
		for (let j = 0; j < polylineB.length - 1; j++) {
			const hit = intersectLineSegments(
				polylineA[i],
				polylineA[i + 1],
				polylineB[j],
				polylineB[j + 1]
			);
			if (!hit) continue;

			if (
				isNearSegmentEndpoint(graphA, segmentA, hit) ||
				isNearSegmentEndpoint(graphB, segmentB, hit) ||
				(graphA === graphB && nearSharedNode(graphA, segmentA, segmentB, hit))
			) {
				continue;
			}

			const crossing = {
				segmentA,
				segmentB,
				tA: polylineA[i].t + (polylineA[i + 1].t - polylineA[i].t) * hit.u,
				tB: polylineB[j].t + (polylineB[j + 1].t - polylineB[j].t) * hit.v,
				x: hit.x,
				y: hit.y
			};
			if (!crossings.some((existing) => Math.hypot(existing.x - hit.x, existing.y - hit.y) < 0.5)) {
				crossings.push(crossing);
			}
		}
	}

	return crossings;
}

// Whether a point is close to where one of the segment's ends shows.
function isNearSegmentEndpoint(graph: Graph, segment: Segment, point: { x: number; y: number }) {
	for (const t of [0, 1]) {
		const end = roadAt(graph, segment, t);
		if (end && Math.hypot(end.point.x - point.x, end.point.y - point.y) < ENDPOINT_EXCLUSION)
			return true;
	}
	return false;
}

// Whether a crossing of two roads lies near a node they share. From that
// node the roads' bodies overlap until they are a whole half width each
// apart: out to (wA + wB) / 2 / sin θ, θ the angle between them there. Each
// road's line is never shifted further than its half width at the node, so
// two roads sharing a node whose lines cross within that reach are only
// crossing inside the junction they already make.
function nearSharedNode(graph: Graph, a: Segment, b: Segment, point: { x: number; y: number }) {
	for (const nodeId of [a.startNodeId, a.endNodeId]) {
		if (nodeId !== b.startNodeId && nodeId !== b.endNodeId) continue;
		const node = graph.nodes.get(nodeId);
		const ta = roadAt(graph, a, a.startNodeId === nodeId ? 0 : 1)?.tangent;
		const tb = roadAt(graph, b, b.startNodeId === nodeId ? 0 : 1)?.tangent;
		if (!node || !ta || !tb) continue;
		const sin = Math.abs(ta.x * tb.y - ta.y * tb.x);
		const reach = (getTotalWidth(a.lanes) + getTotalWidth(b.lanes)) / 2 / sin;
		if (Math.hypot(point.x - node.x, point.y - node.y) < reach) return true;
	}
	return false;
}

export function intersectLineSegments(
	p1: { x: number; y: number },
	p2: { x: number; y: number },
	p3: { x: number; y: number },
	p4: { x: number; y: number }
): { x: number; y: number; u: number; v: number } | null {
	const d1x = p2.x - p1.x;
	const d1y = p2.y - p1.y;
	const d2x = p4.x - p3.x;
	const d2y = p4.y - p3.y;

	const denominator = d1x * d2y - d1y * d2x;
	if (Math.abs(denominator) < 0.0000001) return null;

	const u = ((p3.x - p1.x) * d2y - (p3.y - p1.y) * d2x) / denominator;
	const v = ((p3.x - p1.x) * d1y - (p3.y - p1.y) * d1x) / denominator;

	if (u < 0 || u > 1 || v < 0 || v > 1) return null;

	return { x: p1.x + d1x * u, y: p1.y + d1y * u, u, v };
}

// Split a segment at parameter t through an existing node. Curved segments
// keep their exact shape: de Casteljau subdivision of a quadratic yields two
// quadratics whose control points are the lerped legs. The junction edits
// at either end (its crossings, connections, setbacks, control) go with the
// half that keeps that end. Returns the two halves: start to the node, and
// the node to the end.
export function splitSegment(
	graph: Graph,
	drawn: Drawn | null,
	segment: Segment,
	t: number,
	nodeId: string
) {
	const startNode = graph.nodes.get(segment.startNodeId);
	const endNode = graph.nodes.get(segment.endNodeId);
	if (!startNode || !endNode) return;

	// The shift where it is cut, so both halves show where the road did.
	const cut = roadAt(graph, segment, t)?.shift ?? segment.offsetStart;
	const hadControl = segment.hasControlPoint;
	let leftControl: { x: number; y: number } | null = null;
	let rightControl: { x: number; y: number } | null = null;

	if (hadControl) {
		const cx = segment.controlX!;
		const cy = segment.controlY!;
		leftControl = {
			x: startNode.x + (cx - startNode.x) * t,
			y: startNode.y + (cy - startNode.y) * t
		};
		rightControl = {
			x: cx + (endNode.x - cx) * t,
			y: cy + (endNode.y - cy) * t
		};
	}

	const startNodeId = segment.startNodeId;
	const endNodeId = segment.endNodeId;
	const leftLanes = segment.cloneLanes();
	const rightLanes = segment.cloneLanes();

	const left = graph.createSegment(startNodeId, nodeId, leftLanes);
	if (leftControl) {
		left.setControlPoint(leftControl.x, leftControl.y);
	}

	left.offsetStart = segment.offsetStart;
	left.offsetEnd = cut;
	const right = graph.createSegment(nodeId, endNodeId, rightLanes);
	right.offsetStart = cut;
	right.offsetEnd = segment.offsetEnd;
	if (rightControl) {
		right.setControlPoint(rightControl.x, rightControl.y);
	}
	for (const [node, half] of [
		[startNode, left],
		[endNode, right]
	] as const)
		if (node.junction)
			node.junction = mapJunction(node.junction, (road, end) => ({
				road: road === segment.id ? half.id : road,
				end
			}));
	rehome(graph, drawn, [segment.id], [left, right]);
	graph.deleteSegment(segment.id);
	return { left, right };
}
