import type { ModeHandlers } from './types';
import type { Editor } from '../editor.svelte';
import type { Segment } from '../core/segment.svelte';
import type { Node } from '../core/node.svelte';
import type { Graph } from '../core/graph.svelte';
import type { GraphData, JoinData, Lane } from '../core/types';
import { cloneLanes, getTotalWidth, oneWay, reverseLanes } from '../core/lane-template';
import { applyParallel, folded, laneCentre, traceRoad, type Parallel } from '../core/parallel';
import { splitSegment } from '../core/crossings';
import { CORNER_PX, measureRoads, type Measure } from '../core/measure';
import { closestOnRoad, nodePoint, roadAt } from '../core/road-line';
import { attachShift, roadwayOf, attachToEdge } from '../core/attach';
import { ghostCursor, joinMarks, roadGhost, type Arrow, type Join } from './ghost';
import { endPlaces, placeAt, sidePlaces } from './lane-places';
import { clearDrawIndex, drawIndex, footJoinAt, holdsKind, nodeHitAt } from './picking';
import { carries } from '../core/lane-types';

const MIN_PREVIEW_LENGTH = 1;
// Snap radii are sized in screen pixels and converted to world units at the
// current zoom, so snapping feels the same at any zoom and zooming in lets
// clicks land between close nodes.
const SEGMENT_SNAP_PX = 17;
// Shift snaps the pending direction to 22.5° increments — or exactly onto
// the tangent of the road being extended when that is closer.
const ANGLE_SNAP_INCREMENT = Math.PI / 8;

interface SegmentSnap {
	segment: Segment;
	// On the segment's line, where the node it cuts goes.
	x: number;
	y: number;
	t: number;
	// On the road, where the cursor shows.
	shown: { x: number; y: number };
}

// The place on a road's lanes picked to attach a new road at (a ramp, a slip
// lane, one half of a split, a lane carrying on): where the new road's
// roadway has its middle, and the road's direction there.
interface Edge {
	point: Pt;
	tangent: Pt;
	// The way across the road from its middle to the edge this place is at;
	// the road's right as drawn for a place between its edges.
	across: Pt;
	// The way traffic runs in the lanes taken; null unless they run one way.
	flow: Pt | null;
	// At a road's end (a node only it reaches), the way into the road.
	inward: Pt | null;
	// On lanes between the road's edges: kept as the new road's shift at this
	// end, where a place at an edge is the attached side.
	shift: boolean;
	// The lanes taken, lit in the preview.
	lit: Join;
}

// Which way a new road's traffic runs at one of its nodes.
type Way = 'leave' | 'arrive';

interface Pt {
	x: number;
	y: number;
}

type SnapResult =
	| { kind: 'node'; nodeId: string; x: number; y: number; edge: Edge | null }
	| { kind: 'segment'; snap: SegmentSnap; x: number; y: number; edge: Edge | null }
	| { kind: 'free'; x: number; y: number }
	// A footpath end joined to a car road: at a crosswalk's end or on its side.
	| { kind: 'join'; x: number; y: number; join: JoinData; edge: null };

// A new road runs with the road it meets, and takes a place on its lanes,
// while it leaves within 30° of that road's direction (the line from its
// place there to its other end); turned further it crosses, a plain junction
// at the road's middle. Two roads at a node carry on through it, one road
// for a third to run beside, while they leave it within 30° of opposite ways.
const RUN_WITH = Math.cos(Math.PI / 6);
// Zoomed out, only the middle of a road attaches: at its end once a lane is
// narrower than this on screen, too narrow to pick; along it once its
// roadway is narrower than EDGE_MIN_PX, its edges too close to its middle.
const PLACE_MIN_PX = 8;
const EDGE_MIN_PX = 16;
// How far into a road from its end the arrows on the lanes taken sit, clear
// of the node's ring and never past the road's middle, and the least there
// is between two arrows along the pending road, room for its length between
// them (core/measure.ts), on screen.
const LANE_ARROW_PX = 34;
const ARROW_GAP_PX = 90;

const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;
const unit = (from: Pt, to: Pt) => {
	const l = Math.hypot(to.x - from.x, to.y - from.y);
	return l > 1e-9 ? { x: (to.x - from.x) / l, y: (to.y - from.y) / l } : null;
};

// The way a new road's traffic must run at an edge to go with the lane
// there, `out` being its direction out of the node; null if the lane runs
// both ways. At a road's end: away from the node if the lane runs out of
// the road there, toward it if the lane runs in. Along a road (a node it
// carries on through): leaving the way the lane runs (a diverge), arriving
// against it (a merge).
const wayAt = (edge: Edge, out: Pt): Way | null => {
	if (!edge.flow) return null;
	const k = edge.inward ? -dot(edge.flow, edge.inward) : dot(edge.flow, out);
	return k >= 0 ? 'leave' : 'arrive';
};

// Intersection of ray (a + j·u) and ray (b + k·v), j,k > 0; null if parallel,
// behind a ray, or unreasonably far (a near-straight join curves gently instead).
const tangentIntersection = (
	ax: number,
	ay: number,
	ux: number,
	uy: number,
	bx: number,
	by: number,
	vx: number,
	vy: number
) => {
	const uv = ux * vy - uy * vx;
	if (Math.abs(uv) < 1e-6) return null;
	const ex = bx - ax;
	const ey = by - ay;
	const j = (ex * vy - ey * vx) / uv;
	const k = (ex * uy - ey * ux) / uv;
	if (j <= 0 || k <= 0) return null;
	const chord = Math.hypot(ex, ey);
	if (j > chord * 1.5 || k > chord * 1.5) return null;
	return { x: ax + ux * j, y: ay + uy * j };
};

export function setupDrawMode(editor: Editor): ModeHandlers {
	// Continuing from an existing endpoint anchors the first segment there.
	let startNodeId: string | null = editor.takeDrawAnchor();
	// Whether the first click cut a road to start from (undone on cancel).
	let cutForStart = false;
	// Where the click that started the pending road was, when it was on a
	// road or its node, and the place on its lanes the road starts from: read
	// afresh for every far end tried (startPlace), since the way the road
	// leaves decides whether it takes one.
	let startAt: Pt | null = null;
	let startEdge: Edge | null = null;
	// Whether the last road laid in this chain runs forward (one-way only):
	// the next one carries its traffic on.
	let chainForward: boolean | null = null;
	// The roads laid in this chain so far while nothing they join has asked
	// which way their traffic runs (each as it is now, in pieces where it was
	// laid across another road): they run as drawn, until a later road of the
	// chain joins a lane, which turns them all to run with it. Empty once one
	// of them is gone (cut by a later road of the chain crossing it): the chain
	// then runs as its last road does, as if that had been asked.
	let chainFree: string[] = [];
	let shiftHeld = false;
	// Cmd (Ctrl elsewhere) held: no node, road or grid snapping.
	let freeHeld = false;
	// F mirrors the pending road's curve to the other side of its chord,
	// until the next click.
	let flipped = false;
	let lastWorld: { x: number; z: number } | null = null;
	// For the hints: whether a piece was laid in this chain, and how the
	// pending one lies, null while none shows.
	let chained = false;
	let pending: { snapped: boolean; curved: boolean; parallel?: boolean; blocked?: boolean } | null =
		null;

	const ghost = roadGhost(editor);
	const cursor = ghostCursor(editor);
	const marks = joinMarks(editor);

	const worldPerPixel = () => editor.sceneManager.worldPerPixel();

	// Whether the road being drawn is a car road: its ends snap to car roads
	// and their nodes only, a footpath's to footpaths, or join a car road's
	// side or a crosswalk's end (footJoinAt in picking.ts).
	const drawsCar = () => carries(editor.activeBrush?.lanes ?? []);

	// The road body under the cursor, or the node at its end when the cursor
	// is over the road's last stretch (within a node ring of the end, along
	// it): the whole width of a road's end reaches that node, so every lane
	// there is as easy to hit as its middle, and no sliver is cut.
	const findSegmentSnap = (worldX: number, worldZ: number) => {
		let best: SegmentSnap | null = null;
		let end: Node | null = null;
		// The road's whole width snaps, pixel-floored: a side road can start
		// anywhere on the road it joins.
		let bestScore = 1;
		const floor = SEGMENT_SNAP_PX * worldPerPixel();
		const endSnapDistance = editor.nodeRingRadius();

		for (const segment of drawIndex(editor).segments(worldX, worldZ, floor)) {
			if (carries(segment.lanes) !== drawsCar()) continue;
			const startNode = editor.graph.nodes.get(segment.startNodeId);
			const endNode = editor.graph.nodes.get(segment.endNodeId);
			if (!startNode || !endNode) continue;

			// Snapped where the road is drawn (offset and all); the node it
			// would cut goes on the segment's line, where nodes live.
			const near = closestOnRoad(editor.graph, segment, worldX, worldZ);
			const on = roadAt(editor.graph, segment, near.t);
			if (!on) continue;
			const closest = { ...on.line, t: near.t, distance: near.distance };
			const score = closest.distance / Math.max(floor, segment.totalWidth / 2);
			if (score >= bestScore) continue;

			bestScore = score;
			const toStart = Math.hypot(closest.x - startNode.x, closest.y - startNode.y);
			const toEnd = Math.hypot(closest.x - endNode.x, closest.y - endNode.y);
			if (Math.min(toStart, toEnd) < endSnapDistance) {
				best = null;
				end = toStart <= toEnd ? startNode : endNode;
				continue;
			}
			end = null;
			best = { segment, x: closest.x, y: closest.y, t: closest.t, shown: on.point };
		}

		return { snap: best, end };
	};

	// The direction a smooth continuation of the roads already attached to
	// the node would leave with, headed roughly toward the cursor. With
	// several neighbors the one closest to a straight-through continuation
	// of the pending chord wins.
	const continuationTangentAt = (
		nodeId: string,
		towardX: number,
		towardY: number
	): { x: number; y: number } | null => {
		const node = editor.graph.nodes.get(nodeId);
		// Only a road's free end carries on: a node in the middle of a road
		// (one just cut to start a side road) or a junction has no single way
		// to continue.
		if (!node || node.connectedSegments.length !== 1) return null;
		const chordLength = Math.hypot(towardX - node.x, towardY - node.y);
		if (chordLength < 0.0001) return null;
		const chordX = (towardX - node.x) / chordLength;
		const chordY = (towardY - node.y) / chordLength;

		let best: { x: number; y: number } | null = null;
		let bestDot = Infinity;
		for (const segmentId of node.connectedSegments) {
			const adjacent = editor.graph.segments.get(segmentId);
			const out = adjacent && outOfNode(adjacent, nodeId);
			if (!out) continue;
			const dot = out.x * chordX + out.y * chordY;
			if (dot < bestDot) {
				bestDot = dot;
				best = { x: -out.x, y: -out.y };
			}
		}
		return best;
	};

	const normalizeAngle = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

	// Shift: snap the direction from the anchor to 22.5° steps, or exactly
	// onto the continuation tangent when that is the closer candidate.
	const angleSnap = (
		anchorX: number,
		anchorY: number,
		x: number,
		y: number,
		tangent: { x: number; y: number } | null
	) => {
		const dx = x - anchorX;
		const dy = y - anchorY;
		const distance = Math.hypot(dx, dy);
		if (distance < 0.0001) return { x, y };

		const angle = Math.atan2(dy, dx);
		let best = Math.round(angle / ANGLE_SNAP_INCREMENT) * ANGLE_SNAP_INCREMENT;
		if (tangent) {
			const tangentAngle = Math.atan2(tangent.y, tangent.x);
			if (Math.abs(normalizeAngle(angle - tangentAngle)) < Math.abs(normalizeAngle(angle - best))) {
				best = tangentAngle;
			}
		}
		return { x: anchorX + Math.cos(best) * distance, y: anchorY + Math.sin(best) * distance };
	};

	// Automatic curves put the control point on a continuation tangent ray
	// where it meets the chord's perpendicular bisector — an arc-like curve
	// that leaves the previous road without a kink. Too sharp an angle falls
	// back to straight.
	const smoothControl = (
		sx: number,
		sy: number,
		tangent: { x: number; y: number },
		ex: number,
		ey: number
	) => {
		const dx = ex - sx;
		const dy = ey - sy;
		const chord = Math.hypot(dx, dy);
		if (chord < 0.0001) return null;
		const along = dx * tangent.x + dy * tangent.y;
		if (along < chord * 0.1) return null;
		const reach = Math.min((chord * chord) / (2 * along), chord * 1.5);
		return { x: sx + tangent.x * reach, y: sy + tangent.y * reach };
	};

	// The curve's control point, mirrored across the chord when flipped.
	const solveControl = (startNode: { x: number; y: number }, target: SnapResult) => {
		const control = autoControl(startNode, target);
		if (!control || !flipped) return control;
		const dx = target.x - startNode.x;
		const dy = target.y - startNode.y;
		const k =
			((control.x - startNode.x) * dx + (control.y - startNode.y) * dy) / (dx * dx + dy * dy);
		const foot = { x: startNode.x + dx * k, y: startNode.y + dy * k };
		return { x: 2 * foot.x - control.x, y: 2 * foot.y - control.y };
	};

	function autoControl(startNode: { x: number; y: number }, target: SnapResult) {
		// The straight style lays every road straight, and so does Shift.
		if (shiftHeld || editor.drawStyle === 'straight') return null;
		// A road attached at an edge leaves it along the road it joins, the way
		// it is heading.
		const along = (
			edge: Edge,
			toward: { x: number; y: number },
			from: { x: number; y: number }
		) => {
			const k = (toward.x - from.x) * edge.tangent.x + (toward.y - from.y) * edge.tangent.y;
			return k >= 0 ? edge.tangent : { x: -edge.tangent.x, y: -edge.tangent.y };
		};
		const endEdge = target.kind !== 'free' ? target.edge : null;
		const startTangent = startEdge
			? along(startEdge, target, startNode)
			: startNodeId
				? continuationTangentAt(startNodeId, target.x, target.y)
				: null;
		const endTangent = endEdge
			? along(endEdge, startNode, target)
			: target.kind === 'node'
				? continuationTangentAt(target.nodeId, startNode.x, startNode.y)
				: null;
		if (startTangent && endTangent) {
			const both = tangentIntersection(
				startNode.x,
				startNode.y,
				startTangent.x,
				startTangent.y,
				target.x,
				target.y,
				endTangent.x,
				endTangent.y
			);
			if (both) return both;
		}
		if (startTangent)
			return smoothControl(startNode.x, startNode.y, startTangent, target.x, target.y);
		if (endTangent) return smoothControl(target.x, target.y, endTangent, startNode.x, startNode.y);
		return null;
	}

	// The place a new road takes on a road's lanes (modes/lane-places.ts), at
	// line parameter t of that road; null where it attaches at the middle.
	// `toward` is the new road's other end, where it has one yet. `starting`:
	// the new road starts here.
	const attachAt = (
		segment: Segment,
		t: number,
		x: number,
		y: number,
		toward: Pt | null,
		starting: boolean,
		inward: Pt | null = null
	) => {
		// A footpath never attaches at an edge.
		const at = drawsCar() ? roadAt(editor.graph, segment, t) : null;
		// With no other end yet, a road's end offers its lanes and a road's
		// side its middle.
		if (!at || (!toward && !inward)) return null;
		const wpp = worldPerPixel();
		const roadway = roadwayOf(segment.lanes);
		const narrow = inward
			? segment.lanes.some((l) => l.role === 'vehicle' && l.width < PLACE_MIN_PX * wpp)
			: roadway.hi - roadway.lo < EDGE_MIN_PX * wpp;
		if (narrow) return null;
		const brush = editor.activeBrush?.lanes ?? [];
		const places = inward
			? endPlaces(segment.lanes, brush, (starting ? -1 : 1) * dot(inward, at.tangent) >= 0)
			: sidePlaces(segment.lanes, brush);
		// Along a road the new road takes the edge on the side it heads off
		// on or comes in from. At a road's end, and before it has a far end,
		// the place the cursor is over.
		const from = toward && unit(at.point, toward);
		const heading = !inward && from ? dot(from, at.normal) : 0;
		const place =
			Math.abs(heading) > 1e-3
				? (places.find((p) => p.fit === (heading < 0 ? 'lo' : 'hi')) ?? null)
				: placeAt(places, (x - at.point.x) * at.normal.x + (y - at.point.y) * at.normal.y);
		if (!place || place.fit === 'whole') return null;
		const point = {
			x: at.point.x + at.normal.x * place.at,
			y: at.point.y + at.normal.y * place.at
		};
		// It runs with the road where the line from its place to its other end
		// does: carrying on from a road's end, or either way along a road.
		const dir = toward && unit(point, toward);
		const runs = !dir
			? Number(!!inward)
			: inward
				? -dot(dir, inward)
				: Math.abs(dot(dir, at.tangent));
		if (runs < RUN_WITH) return null;
		const k = place.fit === 'lo' ? -1 : 1;
		// The way traffic in a lane running `way` heads where the road runs
		// along `tangent`.
		const heads = (way: Lane['direction'] | null, tangent = at.tangent) =>
			way === 'forward' ? tangent : way === 'backward' ? { x: -tangent.x, y: -tangent.y } : null;
		// The arrows on the lanes taken sit a little way into the road from
		// its end, on the lanes as they curve.
		const a = editor.graph.nodes.get(segment.startNodeId);
		const b = editor.graph.nodes.get(segment.endNodeId);
		const chord = a && b ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
		const inset = inward && chord > 0 ? Math.min((LANE_ARROW_PX * wpp) / chord, 0.5) : 0;
		const marked = roadAt(editor.graph, segment, t < 0.5 ? t + inset : t - inset) ?? at;
		return {
			point,
			tangent: at.tangent,
			across: { x: at.normal.x * k, y: at.normal.y * k },
			flow: heads(place.flow),
			inward,
			shift: place.fit === 'between',
			lit: {
				road: segment.id,
				lanes: place.lanes,
				arrows: place.lanes.flatMap((l) => {
					const dir = heads(l.way, marked.tangent);
					const o = (l.lo + l.hi) / 2;
					const on = {
						x: marked.point.x + marked.normal.x * o,
						y: marked.point.y + marked.normal.y * o
					};
					return dir ? [{ at: on, dir }] : [];
				})
			}
		};
	};

	// The direction a road's shown line leaves one of its nodes in.
	const outOfNode = (segment: Segment, nodeId: string) => {
		const atStart = segment.startNodeId === nodeId;
		const at = roadAt(editor.graph, segment, atStart ? 0 : 1);
		if (!at) return null;
		return atStart ? at.tangent : { x: -at.tangent.x, y: -at.tangent.y };
	};

	// The place a new road takes on the road a node ends or carries on; none
	// at a junction of three or more, nor where two roads meet at a bend.
	const nodeAttach = (node: Node, x: number, y: number, toward: Pt | null, starting: boolean) => {
		const sides = node.junction?.sides ?? {};
		const mains = node.connectedSegments
			.filter((id) => !sides[id])
			.flatMap((id) => editor.graph.segments.get(id) ?? []);
		if (mains.length < 1 || mains.length > 2) return null;
		const outs = mains.map((main) => outOfNode(main, node.id));
		const at = (main: Segment, inward: Pt | null) =>
			attachAt(main, main.startNodeId === node.id ? 0 : 1, x, y, toward, starting, inward);
		if (mains.length === 1) return at(mains[0], outs[0]);
		if (!outs[0] || !outs[1] || dot(outs[0], outs[1]) > -RUN_WITH) return null;
		// Of a road carrying on, the half leading away from the new road holds
		// the lane joined: the new road's traffic passes on into it, or comes
		// out of it.
		const dir = toward && unit(nodePoint(editor.graph, node), toward);
		return at(mains[dir && dot(outs[1], dir) < dot(outs[0], dir) ? 1 : 0], null);
	};

	// The place the pending road starts at, for the far end tried: `toward`
	// is that end's own place where it has one, or null for the place the
	// starting click picked, whichever way the road then leaves.
	const startPlace = (toward: Pt | null) => {
		const node = startNodeId === null ? undefined : editor.graph.nodes.get(startNodeId);
		return node && startAt ? nodeAttach(node, startAt.x, startAt.y, toward, true) : null;
	};
	const farOf = (target: SnapResult) => (target.kind !== 'free' && target.edge?.point) || target;

	const resolveSnap = (worldX: number, worldZ: number): SnapResult => {
		if (freeHeld) return { kind: 'free', x: worldX, y: worldZ };

		// A node snaps inside its ring, the same fixed circle on screen that
		// select mode clicks; outside it the road body under the cursor snaps.
		const car = drawsCar();
		// The pending road's start, where it has one: this is its far end. It
		// is aimed at from the place the start picked, where it picked one.
		const start = startNodeId === null ? undefined : editor.graph.nodes.get(startNodeId);
		const from = start && (startPlace(null)?.point ?? start);
		const onNode = (n: Node): SnapResult => ({
			kind: 'node',
			nodeId: n.id,
			x: n.x,
			y: n.y,
			edge: nodeAttach(n, worldX, worldZ, from ?? null, !from)
		});
		const { node } = nodeHitAt(
			editor,
			worldX,
			worldZ,
			(n) => holdsKind(editor, n, car),
			drawIndex(editor)
		);
		if (node) return onNode(node);

		// A footpath's end joins a car road there (footJoinAt in picking.ts).
		const width = getTotalWidth(editor.activeBrush?.lanes ?? []);
		const foot = car ? null : footJoinAt(editor, worldX, worldZ, width, drawIndex(editor));
		if (foot) return { kind: 'join', ...foot, edge: null };

		const { snap, end } = findSegmentSnap(worldX, worldZ);
		if (end) return onNode(end);
		if (snap) {
			const edge = attachAt(snap.segment, snap.t, worldX, worldZ, from ?? null, !from);
			return { kind: 'segment', snap, x: snap.x, y: snap.y, edge };
		}

		// Grid snap is the lowest-priority positional snap: nodes and segments win,
		// but on open ground the cursor lands on the nearest grid intersection.
		return { kind: 'free', ...editor.gridPoint(worldX, worldZ) };
	};

	// Where the next click would land: positional snaps (nodes, segments)
	// win; otherwise shift applies the angle snap from the current anchor.
	const resolveTarget = (worldX: number, worldZ: number): SnapResult => {
		const snap = resolveSnap(worldX, worldZ);
		if (snap.kind !== 'free' || !shiftHeld || startNodeId === null) return snap;

		const startNode = editor.graph.nodes.get(startNodeId);
		if (!startNode) return snap;

		const tangent = continuationTangentAt(startNodeId, worldX, worldZ);
		const snapped = angleSnap(startNode.x, startNode.y, worldX, worldZ, tangent);
		return { kind: 'free', x: snapped.x, y: snapped.y };
	};

	// Turn the snap into a node of `graph` to anchor the drawn segment:
	// existing node, a new node splitting the snapped segment (a T junction),
	// or a fresh node in open ground.
	const anchorIn = (graph: Graph, snap: SnapResult): string => {
		if (snap.kind === 'node') return snap.nodeId;

		const node = graph.createNode(snap.x, snap.y);
		if (graph === editor.graph) editor.nodeRenderer.createNode(node);
		if (snap.kind === 'join') node.joined = snap.join;

		if (snap.kind === 'segment') {
			const segment = graph.segments.get(snap.snap.segment.id);
			// The preview's graph is a copy of the editor's, so the editor's
			// build is where its crosswalks are drawn too.
			if (segment) splitSegment(graph, editor.roadRenderer.derived, segment, snap.snap.t, node.id);
		}

		return node.id;
	};

	// Records a new road's end as attached at the place picked there: at an
	// edge as the side it is attached on, between the edges as the shift that
	// puts its roadway's middle there. Both are read against the road's own
	// direction out of the node, curve and all (core/attach.ts), so they are
	// worked out once that curve is set.
	const attach = (graph: Graph, nodeId: string, segment: Segment, edge: Edge | null) => {
		const node = graph.nodes.get(nodeId);
		if (!edge || !node) return;
		if (edge.shift) {
			const start = segment.startNodeId === nodeId;
			const own = roadAt(graph, segment, start ? 0 : 1);
			const lean = own ? dot(own.normal, edge.across) : 0;
			if (Math.abs(lean) < 0.5) return;
			const mine = roadwayOf(segment.lanes);
			const off = { x: edge.point.x - node.x, y: edge.point.y - node.y };
			const shift = dot(off, edge.across) / lean - (mine.lo + mine.hi) / 2;
			if (start) segment.offsetStart = shift;
			else segment.offsetEnd = shift;
			return;
		}
		attachToEdge(graph, segment, nodeId, edge.lit.road, edge.across);
	};

	// The way a node asks a one-way road joining it to run there: away from
	// it ('leave') where all its vehicle lanes run into it, toward it
	// ('arrive') where all of them run out; null where its traffic runs both
	// ways or it has none.
	const carriesOn = (nodeId: string) => {
		let arrive = false;
		let leave = false;
		for (const id of editor.graph.nodes.get(nodeId)?.connectedSegments ?? []) {
			const segment = editor.graph.segments.get(id);
			for (const lane of segment?.lanes ?? []) {
				if (lane.role !== 'vehicle') continue;
				if (lane.direction === 'bidirectional') return null;
				if ((segment!.startNodeId === nodeId) === (lane.direction === 'forward')) leave = true;
				else arrive = true;
			}
		}
		const asks: Way = arrive ? 'leave' : 'arrive';
		return arrive === leave ? null : asks;
	};

	// The pending road's lanes and whether its traffic runs forward (null:
	// both ways). Which way a one-way preset runs is asked by what its ends
	// join, never by which end was drawn first: a lane it attaches at, which
	// hands its traffic on to the road or takes the road's (the preset turned
	// round for this road if it must be); failing a lane, a node whose traffic
	// all runs one way, or the road before it in the chain. With one end
	// asking, the road runs as that end asks. With neither, it runs the way it
	// is drawn.
	// `blocked`: its two ends ask for opposite ways, and the click lays
	// nothing. `asked`: an end asked. `turned`: the roads of this chain laid
	// while nothing asked, which the click turns round to run with this one.
	const plan = (startNode: Node, target: SnapResult, control: Pt | null) => {
		const preset = editor.activeBrush?.lanes ?? [];
		const dir = oneWay(preset);
		if (!dir)
			return { lanes: cloneLanes(preset), forward: null, blocked: false, asked: false, turned: [] };
		const outStart = unit(startNode, control ?? target);
		const outEnd = unit(target, control ?? startNode);
		const endEdge = target.kind !== 'free' ? target.edge : null;
		// A chain nothing has asked yet asks nothing of its next road either,
		// unless that road ends on the chain itself: its own roads never turn
		// it, so there it runs on as drawn.
		const reached =
			target.kind === 'segment'
				? [target.snap.segment.id]
				: target.kind === 'node'
					? (editor.graph.nodes.get(target.nodeId)?.connectedSegments ?? [])
					: [];
		const free = chainFree.length > 0 && !reached.some((id) => chainFree.includes(id));
		const chain: Way | null =
			chainForward === null || free ? null : chainForward ? 'leave' : 'arrive';
		const startAsk =
			(startEdge && outStart ? wayAt(startEdge, outStart) : null) ??
			(chainForward === null ? carriesOn(startNode.id) : chain);
		const endAsk =
			(endEdge && outEnd ? wayAt(endEdge, outEnd) : null) ??
			(target.kind === 'node' && !endEdge ? carriesOn(target.nodeId) : null);
		// Traffic leaving its start, or arriving at its end, runs forward.
		const fromStart = startAsk && startAsk === 'leave';
		const fromEnd = endAsk && endAsk === 'arrive';
		const forward = fromStart ?? fromEnd ?? chainForward ?? dir === 'forward';
		const lanes = forward === (dir === 'forward') ? cloneLanes(preset) : reverseLanes(preset);
		return {
			lanes,
			forward,
			blocked: fromStart !== null && fromEnd !== null && fromStart !== fromEnd,
			asked: fromStart !== null || fromEnd !== null,
			turned:
				fromStart === null && chainForward !== null && forward !== chainForward ? chainFree : []
		};
	};

	// Lays the pending road into `graph` as a click lays it: its end node
	// (cutting a road under it), the road, the edges its ends attach at, and
	// its curve, and turns round the roads of its chain that are to run with
	// it (`turned`). Null for the road where it would start and end on one
	// node.
	const layRoad = (
		graph: Graph,
		startId: string,
		target: SnapResult,
		control: Pt | null,
		lanes: Lane[],
		turned: string[]
	) => {
		const anchor = anchorIn(graph, target);
		if (startId === anchor) return { endId: anchor, segment: null };
		const segment = graph.createSegment(startId, anchor, lanes);
		for (const id of turned) {
			const earlier = graph.segments.get(id);
			if (earlier) earlier.lanes = reverseLanes(earlier.lanes);
		}
		// Its own nodes, where it met the other kind of road (core/separate.ts).
		const endId = segment.endNodeId;
		if (control) segment.setControlPoint(control.x, control.y);
		// Edges first: an end attached at one moves there, turning the road and
		// its curve, and the shift that puts an end on lanes between the edges
		// is measured across the road as it lies after that.
		const ends = [
			{ id: segment.startNodeId, edge: startEdge },
			{ id: endId, edge: target.kind !== 'free' ? target.edge : null }
		];
		for (const { id, edge } of ends) if (!edge?.shift) attach(graph, id, segment, edge);
		// An end moved to the edge it attaches at takes the curve's handle
		// with it, so the road still leaves that edge along it.
		if (control) {
			const a = attachShift(graph, segment, segment.startNodeId);
			const b = attachShift(graph, segment, segment.endNodeId);
			segment.setControlPoint(control.x + a.x + b.x, control.y + a.y + b.y);
		}
		for (const { id, edge } of ends) if (edge?.shift) attach(graph, id, segment, edge);
		return { endId, segment };
	};

	// The part of the map the pending road touches: the nodes it starts and
	// ends at, the road it would cut, every road at those nodes, and the road
	// or crosswalk an end is joined to, so the preview builds the joints there
	// as the click will and finds every end where the click lays it.
	const touched = (startId: string, target: SnapResult): GraphData => {
		const graph = editor.graph;
		const nodeIds = new Set([startId]);
		if (target.kind === 'node') nodeIds.add(target.nodeId);
		const segmentIds = new Set(target.kind === 'segment' ? [target.snap.segment.id] : []);
		const joins = [...nodeIds].map((id) => graph.nodes.get(id)?.joined);
		if (target.kind === 'join') joins.push(target.join);
		for (const j of joins) {
			if (j && 'crosswalk' in j) nodeIds.add(j.crosswalk);
			const road = j && ('road' in j ? j.road : graph.nodes.get(j.crosswalk)?.crosswalk?.road);
			if (road) segmentIds.add(road);
		}
		for (const id of nodeIds)
			for (const s of graph.nodes.get(id)?.connectedSegments ?? []) segmentIds.add(s);
		// One of those attached at another road's edge at its far end shows
		// from that edge only beside the roads there: they come too.
		for (const id of [...segmentIds]) {
			const s = graph.segments.get(id);
			for (const end of s ? [s.startNodeId, s.endNodeId] : []) {
				const node = graph.nodes.get(end);
				if (node?.junction?.sides?.[id]) for (const m of node.connectedSegments) segmentIds.add(m);
			}
		}
		const segments = [...segmentIds].flatMap((id) => graph.segments.get(id) ?? []);
		for (const s of segments) nodeIds.add(s.startNodeId).add(s.endNodeId);
		return {
			nodes: [...nodeIds].flatMap((id) => graph.nodes.get(id)?.toJSON() ?? []),
			segments: segments.map((s) => s.toJSON())
		};
	};

	const discardOrphanStart = () => {
		startAt = null;
		startEdge = null;
		chainForward = null;
		chained = false;
		pending = null;
		chainFree = [];
		if (startNodeId === null) return;
		// A road cut to start from, with nothing drawn from it: uncut it.
		if (cutForStart) {
			cutForStart = false;
			startNodeId = null;
			editor.discardLastEdit();
			return;
		}

		const node = editor.graph.nodes.get(startNodeId);
		if (node && node.connectedSegments.length === 0) {
			editor.nodeRenderer.removeNode(node.id);
			editor.graph.deleteNode(node.id);
			clearDrawIndex(editor);
			editor.graph.save();
		}
		startNodeId = null;
	};

	const parallelAt = (target: SnapResult, x: number, y: number) =>
		startAt && startNodeId && target.kind === 'node'
			? traceRoad(
					editor.graph,
					startNodeId,
					target.nodeId,
					startAt,
					{ x, y },
					editor.activeBrush?.lanes ?? [],
					2 * worldPerPixel(),
					flipped,
					shiftHeld
				)
			: null;

	const previewParallel = (startId: string, target: SnapResult, trace: Parallel) => {
		const arrows: Arrow[] = [];
		let blocked = false;
		marks.show([]);
		editor.readout = [];
		ghost.show(
			(graph) => {
				const road = applyParallel(graph, trace);
				blocked = folded(graph, road);
				const point = (t: number) => laneCentre(graph, road, trace, t);
				cursor.place(point(trace.backward ? 0 : 1), true);
				const k = trace.lane.direction === 'forward' ? 1 : -1;
				if (trace.lane.direction !== 'bidirectional') {
					for (const t of Math.hypot(target.x - startAt!.x, target.y - startAt!.y) >
					2 * ARROW_GAP_PX * worldPerPixel()
						? [0.25, 0.5, 0.75]
						: [0.5]) {
						const dir = unit(point(t - 0.001), point(t + 0.001));
						if (dir) arrows.push({ at: point(t), dir: { x: k * dir.x, y: k * dir.y } });
					}
				}
				return { roads: [road.id], nodes: [road.startNodeId, road.endNodeId] };
			},
			touched(startId, target)
		);
		ghost.point(arrows);
		ghost.block(blocked);
		pending = { snapped: true, curved: false, parallel: true, blocked };
		return !blocked;
	};

	const updatePreview = (worldX: number, worldZ: number) => {
		const target = resolveTarget(worldX, worldZ);
		pending = null;
		startEdge = startPlace(farOf(target));

		// On a node the cursor sits where the node shows; a new road still
		// starts from the node itself.
		const node = target.kind === 'node' ? editor.graph.nodes.get(target.nodeId) : undefined;
		const shown =
			target.kind !== 'free' && target.edge
				? target.edge.point
				: node
					? nodePoint(editor.graph, node)
					: target.kind === 'segment'
						? target.snap.shown
						: target;
		cursor.place(shown, target.kind !== 'free');
		// What the click attaches to: the node or road lit as if hovered, and
		// the lanes the new road takes there and where it starts.
		editor.setHoveredNode(target.kind === 'node' ? target.nodeId : null);
		const joined = target.kind === 'join' && 'road' in target.join ? target.join.road : null;
		editor.setHoveredSegment(target.kind === 'segment' ? target.snap.segment.id : joined);
		const trace = parallelAt(target, worldX, worldZ);
		if (trace && startNodeId) {
			previewParallel(startNodeId, target, trace);
			return;
		}
		const ends = [target.kind !== 'free' ? target.edge : null, startEdge];
		marks.show(ends.flatMap((edge) => edge?.lit ?? []));

		if (startNodeId === null) {
			ghost.clear();
			return;
		}

		const startNode = editor.graph.nodes.get(startNodeId);
		if (!startNode) return;

		if (Math.hypot(target.x - startNode.x, target.y - startNode.y) < MIN_PREVIEW_LENGTH) {
			ghost.clear();
			return;
		}

		const control = solveControl(startNode, target);
		const { lanes, forward, blocked, turned } = plan(startNode, target, control);
		const startId = startNodeId;
		pending = { snapped: target.kind !== 'free', curved: control !== null };
		// The road's numbers as the click would lay it, snaps and all, read
		// among the roads it meets.
		let readout: Measure[] = [];
		const reach = CORNER_PX * worldPerPixel();
		// Arrows along the road for the way its traffic runs, an odd number of
		// them so one sits at its middle, never closer together than
		// ARROW_GAP_PX.
		const chord = Math.hypot(target.x - startNode.x, target.y - startNode.y);
		const gaps = Math.floor(chord / worldPerPixel() / ARROW_GAP_PX / 2);
		const pairs = Math.max(0, Math.min(2, gaps - 1));
		const arrows: Arrow[] = [];
		ghost.show(
			(graph) => {
				const laid = layRoad(graph, startId, target, control, cloneLanes(lanes), turned);
				const { endId, segment } = laid;
				if (segment) readout = measureRoads(graph, [segment], reach);
				const k = forward ? 1 : -1;
				for (let i = 1; segment && forward !== null && i <= pairs * 2 + 1; i++) {
					const on = roadAt(graph, segment, i / (pairs * 2 + 2));
					if (on) arrows.push({ at: on.point, dir: { x: on.tangent.x * k, y: on.tangent.y * k } });
				}
				if (segment && arrows.length) {
					// An arrow has the road's middle: its length sits clear behind
					// it, on a short road no further back than where it starts,
					// and short of the next arrow.
					const [length] = readout;
					const back = length ? Math.min(0.5, (reach * 1.25) / length.value) : 0;
					const behind = roadAt(graph, segment, 0.5 - k * back);
					if (length && behind) [length.x, length.y] = [behind.point.x, behind.point.y];
				}
				return { roads: segment ? [segment.id] : [], nodes: [startId, endId] };
			},
			touched(startId, target)
		);
		ghost.point(arrows);
		ghost.block(blocked);
		editor.readout = readout;
	};

	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0) return;
		if (event.altKey) return;
		shiftHeld = event.shiftKey;
		freeHeld = event.metaKey || event.ctrlKey;

		const worldPos = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		lastWorld = { x: worldPos.x, z: worldPos.z };
		const target = resolveTarget(worldPos.x, worldPos.z);
		const trace = parallelAt(target, worldPos.x, worldPos.z);
		if (trace && startNodeId) {
			if (!previewParallel(startNodeId, target, trace)) return;
			applyParallel(editor.graph, trace);
			cutForStart = false;
			startNodeId = null;
			discardOrphanStart();
			flipped = false;
			editor.rebuildRoads();
			editor.graph.save();
			ghost.clear();
			updatePreview(worldPos.x, worldPos.z);
			return;
		}

		if (startNodeId === null) {
			startNodeId = anchorIn(editor.graph, target);
			startAt =
				target.kind === 'node' || target.kind === 'segment'
					? { x: worldPos.x, y: worldPos.z }
					: null;
			chainForward = null;
			chainFree = [];
			cutForStart = target.kind === 'segment';
			if (cutForStart) {
				editor.rebuildRoads();
				editor.graph.save();
			}
		} else {
			const startNode = editor.graph.nodes.get(startNodeId);
			if (!startNode) return;
			startEdge = startPlace(farOf(target));
			const control = solveControl(startNode, target);
			const { lanes, forward, blocked, asked, turned } = plan(startNode, target, control);
			// A click on the start's own node or place lays nothing.
			const same =
				target.kind === 'node'
					? target.nodeId === startNodeId
					: target.x === startNode.x && target.y === startNode.y;
			if (blocked || same) return;
			const { endId: endNodeId, segment } = layRoad(
				editor.graph,
				startNodeId,
				target,
				control,
				lanes,
				turned
			);
			const pieces = segment ? editor.resolveSegmentCrossings([segment.id]) : [];

			editor.rebuildRoads();
			editor.graph.save();
			startNodeId = editor.graph.nodes.has(endNodeId) ? endNodeId : null;
			startAt = null;
			startEdge = null;
			chainForward = forward;
			chained = startNodeId !== null && (chained || segment !== null);
			const free = forward === null || asked ? [] : [...chainFree, ...pieces];
			chainFree = free.every((id) => editor.graph.segments.has(id)) ? free : [];
			cutForStart = false;
			ghost.clear();
		}
		flipped = false;

		updatePreview(worldPos.x, worldPos.z);
	};

	const onMouseMove = (event: MouseEvent) => {
		shiftHeld = event.shiftKey;
		freeHeld = event.metaKey || event.ctrlKey;
		const worldPos = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		lastWorld = { x: worldPos.x, z: worldPos.z };
		updatePreview(worldPos.x, worldPos.z);
	};

	// Escape unwinds one stage at a time: pending segment, then draw mode itself.
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Shift' && lastWorld) {
			shiftHeld = true;
			updatePreview(lastWorld.x, lastWorld.z);
			return;
		}
		if ((event.key === 'Meta' || event.key === 'Control') && lastWorld) {
			freeHeld = true;
			updatePreview(lastWorld.x, lastWorld.z);
			return;
		}
		if (event.key.toLowerCase() === 'f' && !event.metaKey && !event.ctrlKey) {
			if (
				startNodeId === null ||
				!lastWorld ||
				(!pending?.parallel && editor.drawStyle === 'straight')
			)
				return;
			flipped = !flipped;
			updatePreview(lastWorld.x, lastWorld.z);
			return;
		}
		if (event.key !== 'Escape') return;

		flipped = false;
		if (startNodeId !== null) {
			// Uncutting the road it started on puts the tool back as it was
			// picked, this pending road's preview gone with it; otherwise the
			// preview shows where a first click would land now.
			const uncut = cutForStart;
			discardOrphanStart();
			ghost.clear();
			if (!uncut && lastWorld) updatePreview(lastWorld.x, lastWorld.z);
		} else {
			editor.mode = 'select';
		}
	};

	const cleanup = () => {
		discardOrphanStart();
		ghost.destroy();
		cursor.destroy();
		marks.destroy();
	};

	const refresh = () => {
		if (lastWorld) updatePreview(lastWorld.x, lastWorld.z);
	};

	// None until a road is under way. Then the key that reshapes the piece as
	// it lies: F while it curves, else Shift while its end is on open ground;
	// ⌘/Ctrl while its end is caught on a road or node. Last, Tab for the
	// first piece of a road and Esc for every one after it.
	const hints = () => {
		if (startNodeId === null) return [];
		if (pending?.parallel)
			return [
				{
					keys: pending.blocked ? [] : ['Click'],
					warning: pending.blocked,
					label: pending.blocked
						? 'Inside edge folds over'
						: shiftHeld
							? 'Add separate road'
							: 'Add lane'
				},
				{ keys: ['F'], label: 'Flip side' },
				...(!shiftHeld ? [{ keys: ['Shift'], label: 'Keep separate' }] : []),
				{ keys: ['Esc'], label: 'Cancel' }
			];
		const reshape = pending?.curved
			? [{ keys: ['F'], label: 'Flip the curve' }]
			: pending && !pending.snapped
				? [{ keys: ['Shift'], label: 'Snap the direction' }]
				: [];
		return [
			...reshape,
			...(pending?.snapped ? [{ keys: ['Mod'], label: 'No snapping' }] : []),
			chained
				? { keys: ['Esc'], label: 'End the road' }
				: { keys: ['Tab'], label: 'Change draw style' }
		];
	};

	const onKeyUp = (event: KeyboardEvent) => {
		if (!lastWorld) return;
		if (event.key === 'Shift') shiftHeld = false;
		else if (event.key === 'Control' || event.key === 'Meta')
			freeHeld = event.metaKey || event.ctrlKey;
		else return;
		refresh();
	};
	return {
		onKeyUp,
		onMouseDown,
		onMouseMove,
		onKeyDown,
		refresh,
		hints,
		cleanup
	};
}
