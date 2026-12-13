import { bounds, extend, overlaps as boxesOverlap, type Box } from '../geometry/bounds';
import { chords, curveOf, frameAt, pointAt, type Curve } from '../geometry/alignment';
import { setControlPoint, type Graph, type Segment, type Node } from './graph';
import {
	closestOnRoad,
	crosswalkAt,
	folded,
	nodePoint,
	roadAt,
	type Drawn,
	type Pt
} from './road-line';
import { rehome } from './anchors';
import { CLEARANCE, heightAlong, heightAt, nodeHeight } from './elevation';
import { segmentEnds } from './attach';
import { replacingRoads } from './junction-data';

import { addCrosswalk, crosswalkNear, crosswalkDepth, leastDepth, metWidths } from './crosswalks';
import { getTotalWidth, laneLayout } from './lane-template';
import type { Mode } from './lane-types';
import type { Derived } from './place';
import type { EndRef, Road } from '../road-model/model';
import {
	curveBetween,
	dot,
	endFrame,
	folded as inverted,
	neg,
	offsetPoint,
	TAPER
} from '../road-model/geometry';

// Crossings this close to an existing endpoint are already junctions.
export const ENDPOINT_EXCLUSION = 6;
const HEIGHT_EPS = 1e-6;

// A new road can form a junction at grade. Raising or lowering an existing
// road cannot silently create a junction between two disconnected alignments.
export function hasLowClearance(graph: Graph, laid: Segment[], editing = false) {
	if (!laid.length || (!editing && ![...graph.nodes.values()].some((n) => n.height))) return false;
	const scope = new Set(laid);
	const lines = linesOf(graph, graph.segments.values());
	const changed = lines.filter((l) => scope.has(l.segment));
	for (const hit of crossingsAmong(graph, changed, lines, 'clearance'))
		if (hit.gap < CLEARANCE - HEIGHT_EPS && (editing || hit.gap > HEIGHT_EPS)) return true;
	return false;
}

type Grades = Map<string, ReturnType<typeof heightAlong>>;

// Changing a junction can reshape the ramp on the other side, or a path it
// carries. Compare profiles before and after, including newly split pieces.
export function watchGrades(graph: Graph, placing = false) {
	const raised = () => [...graph.nodes.values()].some((n) => n.height);
	const wasRaised = raised();
	const before: Grades = new Map();
	for (const road of graph.segments.values()) before.set(road.id, heightAlong(graph, road));
	return (build?: Derived, previous = build, nearRoad?: (s: Segment) => Segment[]) => {
		if (!wasRaised && !raised()) return false;
		const changed: Segment[] = [];
		const reshaped: Segment[] = [];
		// A new ground-level ID can be a simple join, or the remains of a
		// collapsed bridge. Only the latter requires checking zero-height gaps.
		const removedRaised =
			!placing &&
			[...before].some(([id, profile]) => !graph.segments.has(id) && profile.key !== '0');
		for (const road of graph.segments.values()) {
			const prior = before.get(road.id);
			const key = heightAlong(graph, road).key;
			if (!prior && key === '0' && !removedRaised && !placing) reshaped.push(road);
			else if (prior?.key !== key) changed.push(road);
			else if (previous && build !== previous && !placing) {
				const old = previous.roadsById.get(road.id);
				if (old && old.lanes !== road.lanes && getTotalWidth(old.lanes) < road.totalWidth)
					reshaped.push(road);
			}
		}
		if (hasLowClearance(graph, changed, !placing) || hasLowClearance(graph, reshaped)) return true;
		// Placement resolves new at-grade junctions, but can also reshape an
		// existing ramp far from the new pavement.
		const edited = placing ? changed.filter((s) => before.has(s.id)) : changed;
		if (placing && hasLowClearance(graph, edited, true)) return true;
		if (!build) return false;
		const overlaps = (roads: Segment[], clearanceOnly: boolean) =>
			roads.length > 0 &&
			overlapsRoad(
				graph,
				build,
				roads.map((s) => s.id),
				{
					before,
					previous,
					candidates: nearRoad && new Set(roads.flatMap(nearRoad)),
					clearanceOnly
				}
			);
		return overlaps(edited, false) || overlaps(reshaped, true);
	};
}

// Reuse an existing seam before cutting a new landing on either side of it.
export function resolveCrossings(
	graph: Graph,
	drawn: Drawn | null,
	laid: Segment[],
	joins?: 'parallel' | 'ring'
) {
	if (!laid.length || joins === 'parallel') return laid.map((r) => r.id);
	let lines = linesOf(graph, graph.segments.values());
	const scope = new Set(laid.map((r) => r.id));
	let spots = spotsOf(graph, graph.nodes.values());
	const split = (segment: Segment, t: number, nodeId: string, target: Pt) => {
		const halves = splitSegment(graph, drawn, segment, t, nodeId, target);
		if (!halves) throw new Error('Cannot split a road without both endpoints');
		lines = lines.filter((l) => l.segment !== segment);
		lines.push(...linesOf(graph, [halves.left, halves.right]));
		if (!scope.delete(segment.id)) return;
		scope.add(halves.left.id);
		scope.add(halves.right.id);
	};
	let landed = false;
	for (;;) {
		const changed = lines.filter((l) => scope.has(l.segment.id));
		const pass = !joins && nodePasses(graph, changed, spots, true).next().value;
		if (pass) {
			split(pass.segment, pass.t, pass.nodeId, pass.p);
			continue;
		}
		if (!landed) {
			landed = true;
			const hits = crossingsAmong(graph, changed, lines, 'landing');
			const cuts = Map.groupBy(hits, (c) => c.segmentA);
			for (const [path, crossings] of cuts) {
				const pieces = cutPath(graph, drawn, path, crossings);
				if (scope.delete(path.id)) for (const id of pieces) scope.add(id);
			}
			if (joins || !scope.size) break;
			if (cuts.size) {
				lines = linesOf(graph, graph.segments.values());
				spots = spotsOf(graph, graph.nodes.values());
				continue;
			}
		}
		const crossing = crossingsAmong(graph, changed, lines).next().value;
		if (!crossing) break;
		const { tA, tB, at } = crossing;
		const node = graph.createNode(at.x, at.y);
		split(crossing.segmentA, tA, node.id, at);
		split(crossing.segmentB, tB, node.id, at);
		spots.push(...spotsOf(graph, [node]));
	}

	return [...scope];
}

// Test both outside edges after neighbouring junctions have taken their
// setbacks. A centreline can still turn where the inside sidewalk folds back.
export function tightTurnAt(build: Derived, nodeId: string) {
	const junction = build.junctions.get(nodeId);
	if (!junction || junction.ends.length !== 2 || junction.sides?.length) return false;
	const mouth = ({ road, end }: EndRef) => {
		const shape = build.roadsById.get(road)!;
		if (laneLayout(shape.lanes).primary !== 'vehicle') return;
		const { p, n, run, spans } = endFrame(shape, end);
		const lo = offsetPoint(p, n, spans[0].left);
		const hi = offsetPoint(p, n, spans.at(-1)!.right);
		return end === 'start' ? { run, left: lo, right: hi } : { run, left: hi, right: lo };
	};
	const [a, b] = junction.ends.map(mouth);
	if (!a || !b || dot(a.run, b.run) < -TAPER.STRAIGHT) return false;
	const into = neg(a.run);
	return inverted({
		left: curveBetween(a.right, into, b.left, b.run, TAPER.STEPS),
		right: curveBetween(a.left, into, b.right, b.run, TAPER.STEPS)
	});
}

// Inspect the trimmed pieces in the local preview, after crossings have
// become junctions. A street can run into a neighbour without its axis crossing.
export function overlapsRoad(
	graph: Graph,
	build: Derived,
	placed: string[],
	{
		before,
		previous = build,
		candidates = graph.segments.values(),
		clearanceOnly = false
	}: {
		before?: Grades;
		previous?: Derived;
		candidates?: Iterable<Segment>;
		clearanceOnly?: boolean;
	} = {}
) {
	if (graph.segments.size < 2 || !placed.length) return false;
	if (clearanceOnly && ![...graph.nodes.values()].some((n) => n.height)) return false;
	const shown = new Set(build.place.roads);
	const ids = new Set(placed);
	const roads = [...candidates].filter((s) => laneLayout(s.lanes).primary === 'vehicle');
	if (!roads.some((s) => ids.has(s.id))) return false;
	const bodies = bodiesOf(graph, build, shown, roads);
	let oldShown: Set<Road> | undefined;
	const priorBody = (body: Body) => {
		const profile = before?.get(body.segment.id);
		if (!profile) return;
		const old =
			previous === build
				? body
				: bodiesOf(graph, previous, (oldShown ??= new Set(previous.place.roads)), [
						body.segment
					])[0];
		if (!old) return;
		const from = previous.roadsById.get(body.segment.id)!.path.from;
		return { ...old, height: (d: number) => profile(from + d) };
	};
	for (const a of bodies) {
		if (!ids.has(a.segment.id)) continue;
		for (const b of bodies) {
			if (a === b || !overlaps(a.box, b.box) || !bodiesOverlap(a, b, undefined, clearanceOnly))
				continue;
			// Existing overlaps should not lock unrelated edits.
			if (before) {
				const left = priorBody(a),
					right = priorBody(b);
				if (left && right && bodiesOverlap(left, right)) continue;
			}
			// A ramp may start descending above the verge of a street it
			// already clears at the centreline.
			const [u, v] = linesOf(graph, [a.segment, b.segment]);
			const hit = crossingsAmong(graph, [u], [v], 'clearance').next().value;
			if (!hit || hit.gap < CLEARANCE - HEIGHT_EPS) return true;
		}
	}
	return false;
}

// Compare with the press frame so an existing overlap never locks an unrelated edit.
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
	const stillBoxes = still.map(({ segment, curve, box }) => {
		let w = segment.totalWidth / 2;
		if (curve.c) {
			// An extremum can fall between chords. Bound the axis there, then allow
			// for the largest shift in any direction around the bend.
			const { a, b, c } = curve;
			const points = [a, b];
			for (const k of ['x', 'y'] as const) {
				const t = (a[k] - c[k]) / (a[k] - 2 * c[k] + b[k]);
				if (t > 0 && t < 1) points.push(pointAt(curve, t));
			}
			box = bounds(points);
			w += Math.max(Math.abs(segment.offsetStart), Math.abs(segment.offsetEnd));
		}
		return { segment, box: { x0: box.x0 - w, y0: box.y0 - w, x1: box.x1 + w, y1: box.y1 + w } };
	});

	const grades = new Map(watched.map((s) => [s, heightAlong(graph, s).key]));
	const crossing = (from?: Map<Segment, Pt[]>, joining?: string[]) => {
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
		for (const id of ends)
			if (tightTurnAt(build, id))
				for (const road of graph.nodes.get(id)!.connectedSegments) pairs.add(`${road} ${id} turn`);
		for (const { segment } of moved) if (folded(graph, segment)) pairs.add(`${segment.id} folded`);
		for (const pass of nodePasses(graph, moved, nodes))
			for (const other of graph.nodes.get(pass.nodeId)?.connectedSegments ?? [])
				pairs.add(`${pass.segment.id} ${other} across`);
		for (const c of crossingsAmong(graph, moved, [...still, ...lines], 'overlap'))
			pairs.add(`${c.segmentA.id} ${c.segmentB.id} across`);
		// A path can cross a street at grade, but still needs headroom below a bridge.
		for (const c of crossingsAmong(graph, lines, [...still, ...lines], 'clearance'))
			if (c.gap > HEIGHT_EPS && c.gap < CLEARANCE - HEIGHT_EPS)
				pairs.add(
					ids.has(c.segmentA)
						? `${c.segmentA.id} ${c.segmentB.id} clearance`
						: `${c.segmentB.id} ${c.segmentA.id} clearance`
				);
		const changed = new Set(moved.map((l) => l.segment));
		const shown = new Set(build.place.roads);
		const mine = bodiesOf(graph, build, shown, watched);
		// A taper can change the height over a neighbouring street without moving the axis.
		for (const { segment } of mine)
			if (!changed.has(segment) && grades.get(segment) !== heightAlong(graph, segment).key)
				changed.add(segment);
		const movers = mine.filter(({ segment }) => changed.has(segment));
		const near = stillBoxes.filter(({ box }) => movers.some((a) => overlaps(a.box, box)));
		const bodies = [
			...mine,
			...bodiesOf(
				graph,
				build,
				shown,
				near.map((l) => l.segment)
			)
		];
		for (const a of movers)
			for (const b of bodies) {
				if (a === b || a.mode !== b.mode || !overlaps(a.box, b.box)) continue;
				// A weld tests from each node's original position, so only ordinary drags are symmetric.
				const both = !joining && changed.has(b.segment);
				if (both && a.segment.id > b.segment.id) continue;
				if (!liesOver(graph, a, b, joining)) continue;
				pairs.add(`${a.segment.id} ${b.segment.id} over`);
				if (both) pairs.add(`${b.segment.id} ${a.segment.id} over`);
			}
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

const PIECE = 16;
const RUN = 16;

function enclosing(parts: { box: Box }[]) {
	const box = { ...parts[0].box };
	for (let k = 1; k < parts.length; k++) extend(box, parts[k].box);
	return box;
}

function bodiesOf(graph: Graph, build: Derived, shown: Set<Road>, roads: Segment[]) {
	return roads.flatMap((segment) => {
		const geo = build.roadsById.get(segment.id);
		if (!geo || !shown.has(geo)) return [];
		const { lanes, offset, lean = 0 } = geo;
		const total = lanes.reduce((sum, l) => sum + l.width, 0);
		const edges = (d: number) => {
			const lo = offset + lean * d - total / 2;
			return [lo, lo + total];
		};
		const { length: whole, curve } = geo.path;
		const profile = heightAlong(graph, segment);
		const height = (d: number) => profile(geo.path.from + d);
		const count = Math.max(1, Math.ceil(whole / (curve.c ? 0.75 : PIECE)));
		const step = whole / count;
		const pts = Array.from({ length: count + 1 }, (_, i) => frameAt(geo.path, step * i).p);
		const pieces = pts.slice(1).map((p1, i) => {
			const p0 = pts[i];
			const length = Math.hypot(p1.x - p0.x, p1.y - p0.y);
			const t = { x: (p1.x - p0.x) / (length || 1), y: (p1.y - p0.y) / (length || 1) };
			const n = { x: -t.y, y: t.x };
			const from = i * step;
			// Each sampled strip is linear, so its four corners bound every overlap probe.
			const corners = (p: Pt, d: number) =>
				edges(d).map((w) => ({ x: p.x + n.x * w, y: p.y + n.y * w }));
			const box = bounds([...corners(p0, from), ...corners(p1, from + length)]);
			return { p0, from, length, t, n, box };
		});
		const runs = [];
		for (let i = 0; i < pieces.length; i += RUN) {
			const run = pieces.slice(i, i + RUN);
			runs.push({ pieces: run, box: enclosing(run) });
		}
		const mode = laneLayout(segment.lanes).primary;
		return [
			{
				segment,
				edges,
				height,
				whole,
				runs,
				box: runs.length === 1 ? runs[0].box : enclosing(runs),
				mode
			}
		];
	});
}

type Body = ReturnType<typeof bodiesOf>[number];
type Piece = Body['runs'][number]['pieces'][number];

// A spot lies over a road by more than this (or a quarter of that road's
// width) inside its edges: roads drawn edge to edge only touch. It stays
// above OVER in core/setbacks.ts, where a junction's reach reads contact.
const OVER_BY = 0.25;

function liesOver(graph: Graph, a: Body, b: Body, joining?: string[]) {
	let shared: ReturnType<typeof sharedReach> | undefined;
	const atJoint = (p: Pt) =>
		(shared ??= sharedReach(graph, a.segment, b.segment, joining)).some(
			(c) => Math.hypot(p.x - c.x, p.y - c.y) < c.reach
		);
	return bodiesOverlap(a, b, atJoint);
}

function bodiesOverlap(a: Body, b: Body, atJoint?: (p: Pt) => boolean, clearanceOnly = false) {
	const inside = (p: Pt, h: number, { edges, height, whole }: Body, near: Piece[]) =>
		near.some(({ p0, from, length, t, n }) => {
			const along = (p.x - p0.x) * t.x + (p.y - p0.y) * t.y;
			if (along < 0 || along > length) return false;
			if (from + along < 1e-6 || from + along > whole - 1e-6) return false;
			const side = (p.x - p0.x) * n.x + (p.y - p0.y) * n.y;
			const [lo, hi] = edges(from + along);
			const over = Math.min(OVER_BY, (hi - lo) / 4);
			if (side <= lo + over || side >= hi - over) return false;
			const gap = Math.abs(h - height(from + along));
			return gap < CLEARANCE - HEIGHT_EPS && (!clearanceOnly || gap > HEIGHT_EPS);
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
					const h = mine.height(from + d);
					for (const q of [0, 0.25, 0.5, 0.75, 1]) {
						const x = lo + (hi - lo) * q;
						const p = { x: p0.x + t.x * d + n.x * x, y: p0.y + t.y * d + n.y * x };
						if (!inside(p, h, theirs, near)) continue;
						if (!atJoint?.(p)) return true;
					}
				}
				return false;
			});
		});
	return into(a, b) || into(b, a);
}

function* nodePasses(graph: Graph, lines: Line[], list: Spot[], joinSeams = false) {
	for (const { segment, box, mode } of lines) {
		const reach = reachOf(segment);
		for (const { node, p, modes } of list) {
			if (p.x < box.x0 - reach || p.x > box.x1 + reach) continue;
			if (p.y < box.y0 - reach || p.y > box.y1 + reach) continue;
			const sameMode = modes.includes(mode);
			if (!sameMode && !(joinSeams && mode && modes.length >= 2 && !node.joined)) continue;
			if (node.id === segment.startNodeId || node.id === segment.endNodeId) continue;
			const near = closestOnRoad(graph, segment, p.x, p.y);
			if (near.distance >= (sameMode ? reach : 0.05) || isNearSegmentEndpoint(graph, segment, near))
				continue;
			const gap = Math.abs(heightAt(graph, segment, near.t) - nodeHeight(graph, node));
			if (joinSeams ? gap > HEIGHT_EPS : gap >= CLEARANCE - HEIGHT_EPS) continue;
			yield { segment, t: near.t, nodeId: node.id, p };
		}
	}
}

interface Spot {
	node: Node;
	p: Pt;
	modes: (Mode | null)[];
}
const spotsOf = (graph: Graph, nodes: Iterable<Node>) =>
	Array.from(nodes).flatMap((node): Spot[] => {
		const modes = node.connectedSegments.map(
			(id) => laneLayout(graph.segments.get(id)!.lanes).primary
		);
		return modes.length ? [{ node, p: nodePoint(graph, node), modes }] : [];
	});

// How far from a road a node of another lies on it.
const reachOf = (segment: Segment) => Math.max(segment.totalWidth / 2, ENDPOINT_EXCLUSION);

// Refine the sampled crossing on the visible roads. Their two underlying
// axes need never intersect, even when both roads are perfectly straight.
function refine(graph: Graph, segmentA: Segment, segmentB: Segment, tA: number, tB: number) {
	let a = roadAt(graph, segmentA, tA)!;
	let b = roadAt(graph, segmentB, tB)!;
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
		const left = roadAt(graph, segmentA, nextA)!;
		const right = roadAt(graph, segmentB, nextB)!;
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

interface Line {
	segment: Segment;
	curve: Curve;
	line: Pt[];
	box: Box;
	mode: Mode | null;
}

function linesOf(graph: Graph, segments: Iterable<Segment>) {
	const lines: Line[] = [];
	for (const segment of segments) {
		const ends = segmentEnds(graph, segment);
		if (!ends) continue;
		const curve = curveOf(segment, ends.a, ends.b);
		const line = chords(curve, segment);
		lines.push({
			segment,
			curve,
			line,
			box: bounds(line),
			mode: laneLayout(segment.lanes).primary
		});
	}
	return lines;
}

function* crossingsAmong(
	graph: Graph,
	changed: Line[],
	lines: Line[],
	kind: 'junction' | 'landing' | 'overlap' | 'clearance' = 'junction'
) {
	const visited = new Set<Line>();
	for (const first of changed) {
		visited.add(first);
		for (const other of lines) {
			if (
				other === first ||
				(kind === 'landing' && visited.has(other)) ||
				!overlaps(first.box, other.box)
			)
				continue;
			const landing = first.mode !== other.mode;
			if (kind !== 'clearance' && landing !== (kind === 'landing')) continue;
			if (landing && (!first.mode || !other.mode)) continue;
			// A crossing always names the walkway first, in either drawing order.
			const [a, b] = landing && first.mode === 'vehicle' ? [other, first] : [first, other];
			const { segment: segmentA, line: u } = a,
				{ segment: segmentB, line: v } = b;
			const shared =
				segmentA.startNodeId === segmentB.startNodeId ||
				segmentA.startNodeId === segmentB.endNodeId ||
				segmentA.endNodeId === segmentB.startNodeId ||
				segmentA.endNodeId === segmentB.endNodeId;
			if (landing && kind !== 'clearance' && shared) continue;
			for (let i = 1; i < u.length; i++)
				for (let j = 1; j < v.length; j++) {
					const hit = intersectLineSegments(u[i - 1], u[i], v[j - 1], v[j]);
					if (!hit) continue;
					const result = refine(
						graph,
						segmentA,
						segmentB,
						(i - 1 + hit.u) / (u.length - 1),
						(j - 1 + hit.v) / (v.length - 1)
					);
					// The roads can meet at a junction and cross again farther along.
					if (
						kind === 'clearance' &&
						shared &&
						isNearSegmentEndpoint(graph, segmentA, result.at) &&
						isNearSegmentEndpoint(graph, segmentB, result.at)
					)
						continue;
					if (
						!landing &&
						kind !== 'clearance' &&
						(isNearSegmentEndpoint(graph, segmentA, result.at) ||
							isNearSegmentEndpoint(graph, segmentB, result.at) ||
							nearSharedNode(graph, segmentA, segmentB, result.at))
					)
						continue;
					const gap = Math.abs(
						heightAt(graph, segmentA, result.tA) - heightAt(graph, segmentB, result.tB)
					);
					if (
						kind === 'junction' || kind === 'landing'
							? gap > HEIGHT_EPS
							: kind === 'overlap' && gap >= CLEARANCE - HEIGHT_EPS
					)
						continue;
					yield { segmentA, segmentB, ...result, gap };
				}
		}
	}
}

// Keep the pieces outside the host. A sidewalk-to-sidewalk stroke leaves only the crossing.
function cutPath(
	graph: Graph,
	drawn: Drawn | null,
	path: Segment,
	crossings: { segmentB: Segment; tA: number; tB: number }[]
) {
	const ends = [roadAt(graph, path, 0)!.point, roadAt(graph, path, 1)!.point];
	const hits: { tPath: number; crosswalk: string; before: 'left' | 'right'; within: boolean[] }[] =
		[];
	const depthOver = (road: Segment) =>
		crosswalkDepth(leastDepth([...metWidths(graph, road), path.totalWidth]));
	for (const { segmentB: road, tA: tPath, tB: tRoad } of crossings) {
		const crosswalk =
			crosswalkNear(graph, drawn, road, tRoad, depthOver(road)) ?? addCrosswalk(graph, road, tRoad);
		if (hits.some((h) => h.crosswalk === crosswalk.id)) continue;
		const at = crosswalkAt(graph, drawn, crosswalk)!;
		const ahead = roadAt(graph, path, tPath)!.tangent;
		const before = at.normal.x * ahead.x + at.normal.y * ahead.y < 0 ? 'right' : 'left';
		const within = ends.map(
			(p) => closestOnRoad(graph, road, p.x, p.y).distance < road.totalWidth / 2
		);
		hits.push({ tPath, crosswalk: crosswalk.id, before, within });
	}

	hits.sort((a, b) => a.tPath - b.tPath);
	const pieces: Segment[] = [];
	let rest = path;
	let done = 0;
	for (const hit of hits) {
		const local = (hit.tPath - done) / (1 - done);
		const cut = graph.createNode(0, 0);
		const halves = splitSegment(graph, drawn, rest, local, cut.id);
		if (!halves) break;
		for (const [piece, side] of [
			[halves.left, hit.before],
			[halves.right, hit.before === 'left' ? 'right' : 'left']
		] as const) {
			const end = graph.createNode(0, 0);
			graph.anchors.set(end, { joined: { crosswalk: hit.crosswalk, side } });
			const at = crosswalkAt(graph, drawn, graph.nodes.get(hit.crosswalk)!)![side];
			[end.x, end.y] = [at.x, at.y];
			graph.reattach(piece.id, cut.id, end.id);
		}
		graph.deleteNode(cut.id);
		pieces.push(halves.left);
		rest = halves.right;
		done = hit.tPath;
	}
	pieces.push(rest);
	const drop = [hits[0].within[0] && pieces[0], hits[hits.length - 1].within[1] && rest];
	for (const piece of drop) {
		if (!piece) continue;
		graph.deleteSegment(piece.id);
		for (const id of [piece.startNodeId, piece.endNodeId])
			if (graph.nodes.get(id)?.connectedSegments.length === 0) graph.deleteNode(id);
	}
	return pieces.filter((piece) => !drop.includes(piece)).map((piece) => piece.id);
}

// Keep endpoint contacts even when trigonometry leaves a tiny gap.
const EPS = 1e-10;
const overlaps = (a: Box, b: Box) => boxesOverlap(a, b, EPS);

function isNearSegmentEndpoint(graph: Graph, segment: Segment, point: { x: number; y: number }) {
	for (const t of [0, 1]) {
		const end = roadAt(graph, segment, t);
		if (end && Math.hypot(end.point.x - point.x, end.point.y - point.y) < ENDPOINT_EXCLUSION)
			return true;
	}
	return false;
}

const nearSharedNode = (graph: Graph, a: Segment, b: Segment, point: { x: number; y: number }) =>
	sharedReach(graph, a, b, [], false).some(
		(n) => Math.hypot(point.x - n.x, point.y - n.y) < n.reach
	);

function sharedReach(graph: Graph, a: Segment, b: Segment, joining: string[] = [], shifted = true) {
	const same = (x: string, y: string) => x === y || (joining.includes(x) && joining.includes(y));
	const ends = (s: Segment) =>
		[0, 1].flatMap((t) => {
			const node = graph.nodes.get(t ? s.endNodeId : s.startNodeId);
			const at = roadAt(graph, s, t);
			const half = s.totalWidth / 2 + (shifted ? Math.abs(at?.shift ?? 0) : 0);
			return node && at ? [{ node, tangent: at.tangent, half }] : [];
		});
	const otherEnds = ends(b);
	return ends(a).flatMap(({ node, tangent: ta, half }) =>
		otherEnds
			.filter(({ node: n }) => same(n.id, node.id))
			.map(({ tangent: tb, half: other }) => ({
				x: node.x,
				y: node.y,
				reach: (half + other) / Math.abs(ta.x * tb.y - ta.y * tb.x)
			}))
	);
}

function intersectLineSegments(
	p1: { x: number; y: number },
	p2: { x: number; y: number },
	p3: { x: number; y: number },
	p4: { x: number; y: number }
): { u: number; v: number } | null {
	const d1x = p2.x - p1.x;
	const d1y = p2.y - p1.y;
	const d2x = p4.x - p3.x;
	const d2y = p4.y - p3.y;

	const denominator = d1x * d2y - d1y * d2x;
	if (Math.abs(denominator) < 0.0000001) return null;

	const u = ((p3.x - p1.x) * d2y - (p3.y - p1.y) * d2x) / denominator;
	const v = ((p3.x - p1.x) * d1y - (p3.y - p1.y) * d1x) / denominator;

	if (u < -EPS || u > 1 + EPS || v < -EPS || v > 1 + EPS) return null;

	return { u: Math.max(0, Math.min(1, u)), v: Math.max(0, Math.min(1, v)) };
}

// De Casteljau subdivision keeps both the original curve and lane identities.
export function splitSegment(
	graph: Graph,
	drawn: Drawn | null,
	segment: Segment,
	t: number,
	nodeId: string,
	target?: Pt
) {
	const startNode = graph.nodes.get(segment.startNodeId);
	const endNode = graph.nodes.get(segment.endNodeId);
	const cutNode = graph.nodes.get(nodeId);
	if (!startNode || !endNode || !cutNode) return;

	if (!cutNode.connectedSegments.length) cutNode.height = heightAt(graph, segment, t);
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

	const left = graph.createSegment(startNodeId, nodeId, segment.lanes);
	if (leftControl) {
		setControlPoint(left, leftControl.x, leftControl.y);
	}

	left.offsetStart = segment.offsetStart;
	left.offsetEnd = cut;
	const right = graph.createSegment(nodeId, endNodeId, segment.lanes);
	for (const section of [left, right]) {
		section.alignmentId = segment.alignmentId;
	}
	left.startOrigin = segment.startOrigin;
	right.endOrigin = segment.endOrigin;
	if (target) {
		// A pass through a displaced ring must land on its visible centre.
		const x = target.x - station.normal.x * cut - cutNode.x,
			y = target.y - station.normal.y * cut - cutNode.y;
		if (Math.hypot(x, y) > 1e-7) left.endOrigin = right.startOrigin = { x, y };
	}
	right.offsetStart = cut;
	right.offsetEnd = segment.offsetEnd;
	if (rightControl) {
		setControlPoint(right, rightControl.x, rightControl.y);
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
