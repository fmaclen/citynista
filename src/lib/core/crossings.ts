import type { Graph } from './graph.svelte';
import type { Segment } from './segment.svelte';
import type { Node } from './node.svelte';
import { closestOnRoad, nodePoint, roadAt, roadLine, type Drawn, type Pt } from './road-line';
import { rehome } from './anchors';
import { segmentEnds } from './attach';
import { replacingRoads } from './junction-data';
import { getTotalWidth } from './lane-template';
import { carries } from './lane-types';
import type { Derived } from './place';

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
// split at a new shared node, placed where the two visible roads meet so
// both roads stay exactly where they were. Crossings near a road's end are
// left out of that second pass, so the node pass reaches at least that far
// even past a narrow road's edge, and so are crossings of two roads near a
// node they already share (`nearSharedNode`): they meet there already.
// Only the changed roads (and the pieces they split into) are looked at, so an
// edit never rewires roads elsewhere, and each meets only roads of its own
// kind: a footpath lying across a car road shares nothing with it
// (core/separate.ts). Returns the changed roads as they are now, pieces and
// all, or null where the graph did not change.
export function resolveCrossings(graph: Graph, drawn: Drawn | null, changed: Iterable<string>) {
	const scope = new Set(changed);
	const scoped = () => [...scope].flatMap((id) => graph.segments.get(id) ?? []);
	const split = (segment: Segment, t: number, nodeId: string, preserveAxis = false) => {
		const halves = splitSegment(graph, drawn, segment, t, nodeId, preserveAxis);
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
		split(crossing.segmentA, tA, node.id, true);
		split(crossing.segmentB, tB, node.id, true);
		changedGraph = true;
	}

	return changedGraph ? [...scope] : null;
}

// A move may not lay a road across one of its kind, nor leave its body lying
// over one, where the two did not do so when it began; draw and paste join
// where roads cross instead (resolveCrossings), and leave roads alongside
// as they lie. Two roads cross where either test there finds them: a road
// passes over a node of the other (`nodePasses`), or they cross mid-span
// (`crossingsAmong`). It lies over another where their bodies as drawn
// overlap (`liesOver`). Only a road the move changed is tested against the others, so a road
// that stays put is never the one refused.
//
// Given the roads a move reshapes and the build as it stands (`built`),
// this returns a check to run on each frame once it is built: the moved
// roads that cross or lie over a road now that they did not as it was
// called, each reason excused apart; `joining`, two footpath nodes it is
// about to make one, read as one already. The move may reshape the roads at
// their nodes too (one attached at an edge follows its road's shape there),
// and the footpaths those carry: ends joined to their sides or to crosswalks
// on them (core/anchors.ts). Each frame reads those roads again; the rest
// stay put, their lines read once as it is called and box-tested each frame,
// a body read only where a moved one's box meets theirs.
export function watchCrossings(graph: Graph, moving: Iterable<string>, built: () => Derived) {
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
	const stillBoxes = still.map(({ segment, box }) => {
		const w = getTotalWidth(segment.lanes) / 2;
		return { segment, box: { x0: box.x0 - w, y0: box.y0 - w, x1: box.x1 + w, y1: box.y1 + w } };
	});

	// Each road crossing or lying over another, of the watched roads whose
	// line differs from `from` (every one, with none given), by the two ids,
	// that road's first, and the reason. Which road it was is kept: a road
	// that stays put, passing over the end of one that moves, excuses nothing
	// that road then crosses.
	const crossing = (from?: Map<Segment, PolylinePoint[]>, joining?: string[]) => {
		const build = built();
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
				pairs.add(`${pass.segment.id} ${other} across`);
		for (const c of crossingsAmong(graph, moved, graph, [...still, ...lines]))
			pairs.add(`${c.segmentA.id} ${c.segmentB.id} across`);
		const changed = new Set(moved.map((l) => l.segment));
		const mine = bodiesOf(build, watched);
		const movers = mine.filter((body) => changed.has(body.segment));
		const near = stillBoxes.filter(({ box }) => movers.some((a) => overlaps(a.box, box)));
		const bodies = [
			...mine,
			...bodiesOf(
				build,
				near.map((l) => l.segment)
			)
		];
		for (const a of movers)
			for (const b of bodies)
				if (
					a.segment !== b.segment &&
					a.car === b.car &&
					overlaps(a.box, b.box) &&
					liesOver(graph, a, b, joining)
				)
					pairs.add(`${a.segment.id} ${b.segment.id} over`);
		return { pairs, lines };
	};

	const { pairs: before, lines } = crossing();
	const from = new Map(lines.map((l) => [l.segment, l.line]));
	return (joining?: string[]) => {
		const refused = new Set<string>();
		for (const pair of crossing(from, joining).pairs)
			if (!before.has(pair)) refused.add(pair.split(' ')[0]);
		return refused;
	};
}

// A body is read in straight pieces no longer than PIECE metres, boxed
// together RUN at a time, so a long road is read only where another lies
// near it.
const PIECE = 16;
const RUN = 16;

// The roads' bodies as drawn (a road merged away inside a junction is
// not): each road's edges, its path cut into straight pieces, each with the
// box round its stretch of the body, in runs, and whether it is a car road.
function bodiesOf(build: Derived, roads: Segment[]) {
	const shown = new Set(build.place.roads);
	return roads.flatMap((segment) => {
		const geo = build.geos.get(segment.id);
		if (!geo || !shown.has(geo.road)) return [];
		// Where its edges lie across its line, a distance along it.
		const { lanes, offset, lean = 0 } = geo.road;
		const total = lanes.reduce((sum, l) => sum + l.width, 0);
		const edges = (d: number) => {
			const lo = offset + lean * d - total / 2;
			return [lo, lo + total];
		};
		const reach = Math.max(...[0, geo.path.length].flatMap(edges).map(Math.abs));
		const grown = (pts: Pt[]) => {
			const { x0, y0, x1, y1 } = boxOf(pts);
			return { x0: x0 - reach, y0: y0 - reach, x1: x1 + reach, y1: y1 + reach };
		};
		const { pts, s, length: whole } = geo.path;
		const pieces = pts.slice(1).flatMap((end, i) => {
			const span = s[i + 1] - s[i];
			const t = { x: (end.x - pts[i].x) / (span || 1), y: (end.y - pts[i].y) / (span || 1) };
			const cuts = Math.max(1, Math.ceil(span / PIECE));
			const length = span / cuts;
			return Array.from({ length: cuts }, (_, k) => {
				const at = (d: number) => ({ x: pts[i].x + t.x * d, y: pts[i].y + t.y * d });
				const [p0, p1] = [at(length * k), at(length * (k + 1))];
				const [from, n] = [s[i] + length * k, { x: -t.y, y: t.x }];
				return { p0, p1, from, length, t, n, box: grown([p0, p1]) };
			});
		});
		const runs = [];
		for (let i = 0; i < pieces.length; i += RUN) {
			const run = pieces.slice(i, i + RUN);
			runs.push({ pieces: run, box: grown(run.flatMap((p) => [p.p0, p.p1])) });
		}
		const car = carries(segment.lanes);
		return [{ segment, edges, whole, runs, box: grown(pts), car }];
	});
}

type Body = ReturnType<typeof bodiesOf>[number];
type Piece = Body['runs'][number]['pieces'][number];

// A spot lies over a road by more than this (or a quarter of that road's
// width) inside its edges: roads drawn edge to edge only touch. It stays
// above OVER in core/setbacks.ts, where a junction's reach reads contact.
const OVER_BY = 0.25;

// Whether either road's body lies over the other's: read about a metre at a
// time along each, at its edges, its middle and between, a spot further
// than OVER_BY inside the other's edges and short of its ends, each piece of
// one read against the pieces of the other near it. The bodies are as
// drawn, each trimmed back from its nodes, so roads meeting at a junction
// overlap mostly inside its ground, which reaches along them until they
// part (core/setbacks.ts). Contact near a node the two share is that
// node's all the same (`sharedReach`): footpaths are drawn untrimmed, and
// two car roads leaving a junction almost together still lie over each
// other where their far junctions stop them.
function liesOver(graph: Graph, a: Body, b: Body, joining?: string[]) {
	let shared: ReturnType<typeof sharedReach> | undefined;
	const atJoint = (p: Pt) =>
		(shared ??= sharedReach(graph, a.segment, b.segment, joining)).some(
			(c) => Math.hypot(p.x - c.x, p.y - c.y) < c.reach
		);
	const inside = (p: Pt, { edges, whole }: Body, near: Piece[]) =>
		near.some(({ p0, from, length, t, n }) => {
			const along = (p.x - p0.x) * t.x + (p.y - p0.y) * t.y;
			if (along < 0 || along > length) return false;
			if (from + along < 1e-6 || from + along > whole - 1e-6) return false;
			const side = (p.x - p0.x) * n.x + (p.y - p0.y) * n.y;
			const [lo, hi] = edges(from + along);
			const over = Math.min(OVER_BY, (hi - lo) / 4);
			return side > lo + over && side < hi - over;
		});
	const into = (mine: Body, theirs: Body) =>
		mine.runs.some((run) => {
			const close = theirs.runs.filter((r) => overlaps(run.box, r.box)).flatMap((r) => r.pieces);
			return run.pieces.some(({ p0, from, length, t, n, box }) => {
				const near = close.filter((q) => overlaps(box, q.box));
				if (!near.length) return false;
				const steps = Math.max(2, Math.ceil(length));
				for (let k = 0; k <= steps; k++) {
					const d = (length * k) / steps;
					const [lo, hi] = mine.edges(from + d);
					for (const q of [0, 0.25, 0.5, 0.75, 1]) {
						const x = lo + (hi - lo) * q;
						const p = { x: p0.x + t.x * d + n.x * x, y: p0.y + t.y * d + n.y * x };
						if (!inside(p, theirs, near)) continue;
						if (!atJoint(p)) return true;
					}
				}
				return false;
			});
		});
	return into(a, b) || into(b, a);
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

// Refine the sampled crossing on the visible roads. Their two underlying
// axes need never intersect, even when both roads are perfectly straight.
function nodeFor(graph: Graph, c: Crossing) {
	let { tA, tB } = c;
	let a = roadAt(graph, c.segmentA, tA)!;
	let b = roadAt(graph, c.segmentB, tB)!;
	for (let i = 0; i < 6; i++) {
		const dx = b.point.x - a.point.x,
			dy = b.point.y - a.point.y;
		if (Math.hypot(dx, dy) < 1e-8) break;
		const u = a.tangent,
			v = b.tangent;
		const det = u.x * v.y - u.y * v.x;
		if (Math.abs(det) < 1e-9) break;
		const nextA = tA + (dx * v.y - dy * v.x) / (det * a.speed);
		const nextB = tB + (dx * u.y - dy * u.x) / (det * b.speed);
		if (!(nextA > 0 && nextA < 1 && nextB > 0 && nextB < 1)) break;
		const left = roadAt(graph, c.segmentA, nextA)!;
		const right = roadAt(graph, c.segmentB, nextB)!;
		if (
			Math.hypot(left.point.x - right.point.x, left.point.y - right.point.y) >= Math.hypot(dx, dy)
		)
			break;
		tA = nextA;
		tB = nextB;
		a = left;
		b = right;
	}
	return { tA, tB, at: { x: (a.point.x + b.point.x) / 2, y: (a.point.y + b.point.y) / 2 } };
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

function boxOf(line: { x: number; y: number }[]) {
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

// Whether a crossing of two roads lies near a node they share
// (`sharedReach`).
const nearSharedNode = (graph: Graph, a: Segment, b: Segment, point: { x: number; y: number }) =>
	sharedReach(graph, a, b, [], false).some(
		(n) => Math.hypot(point.x - n.x, point.y - n.y) < n.reach
	);

// The nodes two roads share, each with how far from it they lie over each
// other on leaving it: out to (hA + hB) / sin θ, θ the angle between them,
// h each road's half width and (`shifted`) its shift there. A road's line
// is never shifted further than its half width at the node, so two roads
// sharing a node whose lines cross within the unshifted reach are only
// crossing inside the junction they already make.
// The two nodes of `joining`, which a move is about to make one, count as
// one: a lone footpath end dropped on another's (modes/select.ts).
function sharedReach(graph: Graph, a: Segment, b: Segment, joining: string[] = [], shifted = true) {
	const same = (x: string, y: string) => x === y || (joining.includes(x) && joining.includes(y));
	const ends = (s: Segment) =>
		[0, 1].flatMap((t) => {
			const node = graph.nodes.get(t ? s.endNodeId : s.startNodeId);
			const at = roadAt(graph, s, t);
			const half = getTotalWidth(s.lanes) / 2 + (shifted ? Math.abs(at?.shift ?? 0) : 0);
			return node && at ? [{ node, tangent: at.tangent, half }] : [];
		});
	return ends(a).flatMap(({ node, tangent: ta, half }) =>
		ends(b)
			.filter(({ node: n }) => same(n.id, node.id))
			.map(({ tangent: tb, half: other }) => ({
				x: node.x,
				y: node.y,
				reach: (half + other) / Math.abs(ta.x * tb.y - ta.y * tb.x)
			}))
	);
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
	nodeId: string,
	preserveAxis = false
) {
	const startNode = graph.nodes.get(segment.startNodeId);
	const endNode = graph.nodes.get(segment.endNodeId);
	if (!startNode || !endNode) return;

	// The shift where it is cut, so both halves show where the road did.
	const station = roadAt(graph, segment, t)!;
	const cut = station.shift;
	const hadControl = segment.hasControlPoint;
	let leftControl: { x: number; y: number } | null = null;
	let rightControl: { x: number; y: number } | null = null;

	if (hadControl) {
		// The curve starts and ends at its attached edges, off the nodes.
		const { a, b } = segmentEnds(graph, segment)!;
		const cx = segment.controlX!;
		const cy = segment.controlY!;
		leftControl = {
			x: a.x + (cx - a.x) * t,
			y: a.y + (cy - a.y) * t
		};
		rightControl = {
			x: cx + (b.x - cx) * t,
			y: cy + (b.y - cy) * t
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
	for (const section of [left, right]) {
		section.alignmentId = segment.alignmentId;
	}
	left.startOrigin = segment.startOrigin;
	right.endOrigin = segment.endOrigin;
	if (preserveAxis) {
		const node = graph.nodes.get(nodeId)!;
		const x = station.line.x - node.x,
			y = station.line.y - node.y;
		if (Math.hypot(x, y) > 1e-7) left.endOrigin = right.startOrigin = { x, y };
	}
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
			node.junction = replacingRoads(node.junction, (road, end) => ({
				road: road === segment.id ? half.id : road,
				end
			}));
	rehome(graph, drawn, [segment.id], [left, right]);
	graph.deleteSegment(segment.id);
	return { left, right };
}
