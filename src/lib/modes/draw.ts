import type { ModeHandlers } from './types';
import type { Editor } from '../editor.svelte';
import { setControlPoint, type Segment, type Node, type Graph } from '../core/graph';
import type { JoinData, Lane } from '../core/types';
import { getTotalWidth, laneLayout, oneWay, reverseLanes } from '../core/lane-template';
import { applyParallel, folded, laneCentre, traceRoad } from '../core/parallel';
import { splitSegment } from '../core/crossings';
import { CORNER_PX, measureRoads } from '../core/measure';
import { nodePoint, roadAt, type Pt } from '../core/road-line';
import { segmentEnds, attachToEdge } from '../core/attach';
import { ghostCursor, joinMarks, roadGhost, type Arrow, type Join } from './ghost';
import { endPlaces, placeAt, sidePlaces } from './lane-places';
import { clearDrawIndex, directionFrom, endpointAt, roadSnapAt } from './picking';
import { commitEdit, originAt, type RoadEdit } from './placement';
import { carries } from '../core/lane-types';

// Shift snaps the pending direction to 22.5° increments — or exactly onto
// the tangent of the road being extended when that is closer.
const ANGLE_SNAP_INCREMENT = Math.PI / 8;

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

type SnapResult = Pt &
	(
		| { kind: 'node'; nodeId: string; edge: Edge | null }
		| { kind: 'segment'; segment: Segment; t: number; line: Pt; edge: Edge | null }
		| { kind: 'free'; edge?: undefined }
		| { kind: 'join'; join: JoinData; edge?: undefined }
	);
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

	const continuationTangentAt = (nodeId: string) => {
		const node = editor.graph.nodes.get(nodeId);
		if (node?.connectedSegments.length !== 1) return null;
		const segment = editor.graph.segments.get(node.connectedSegments[0]);
		const out = segment && directionFrom(editor, segment, nodeId);
		return out ? { x: -out.x, y: -out.y } : null;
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
	const solveControl = (startNode: Pt, target: SnapResult, startEdge: Edge | null) => {
		const control = autoControl(startNode, target, startEdge);
		if (!control || !flipped) return control;
		const dx = target.x - startNode.x;
		const dy = target.y - startNode.y;
		const k =
			((control.x - startNode.x) * dx + (control.y - startNode.y) * dy) / (dx * dx + dy * dy);
		const foot = { x: startNode.x + dx * k, y: startNode.y + dy * k };
		return { x: 2 * foot.x - control.x, y: 2 * foot.y - control.y };
	};

	function autoControl(startNode: Pt, target: SnapResult, startEdge: Edge | null) {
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
		const endEdge = target.edge ?? null;
		const startTangent = startEdge
			? along(startEdge, target, startNode)
			: startNodeId
				? continuationTangentAt(startNodeId)
				: null;
		const endTangent = endEdge
			? along(endEdge, startNode, target)
			: target.kind === 'node'
				? continuationTangentAt(target.nodeId)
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
		const roadway = laneLayout(segment.lanes).kerb;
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

	// The place a new road takes on the road a node ends or carries on; none
	// at a junction of three or more, nor where two roads meet at a bend.
	const nodeAttach = (node: Node, x: number, y: number, toward: Pt | null, starting: boolean) => {
		const sides = node.junction?.sides ?? {};
		const mains = node.connectedSegments
			.filter((id) => !sides[id])
			.flatMap((id) => editor.graph.segments.get(id) ?? []);
		if (mains.length < 1 || mains.length > 2) return null;
		const outs = mains.map((main) => directionFrom(editor, main, node.id));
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
	const resolveTarget = (p: Pt, start: (Pt & { id: string }) | null): SnapResult => {
		if (!freeHeld) {
			const brush = editor.activeBrush?.lanes ?? [];
			const car = carries(brush);
			const from = start ? (startPlace(null)?.point ?? start) : null;
			const onNode = (n: Node): SnapResult => ({
				kind: 'node',
				nodeId: n.id,
				...nodePoint(editor.graph, n),
				edge: nodeAttach(n, p.x, p.y, from, !from)
			});
			const { node, foot } = endpointAt(editor, p, car, getTotalWidth(brush));
			if (node) return onNode(node);
			if (foot) return { kind: 'join', ...foot };
			const snap = roadSnapAt(editor, p, car);
			if (snap?.end) return onNode(snap.end);
			if (snap) {
				const { segment, t, line, shown } = snap;
				return {
					kind: 'segment',
					segment,
					t,
					line,
					...shown,
					edge: attachAt(segment, t, p.x, p.y, from, !from)
				};
			}
		}
		if (shiftHeld && start)
			return {
				kind: 'free',
				...angleSnap(start.x, start.y, p.x, p.y, continuationTangentAt(start.id))
			};
		return { kind: 'free', ...(freeHeld ? p : editor.gridPoint(p.x, p.y)) };
	};

	// Turn the snap into a node of `graph` to anchor the drawn segment:
	// existing node, a new node splitting the snapped segment (a T junction),
	// or a fresh node in open ground.
	const anchorIn = (graph: Graph, snap: SnapResult): string => {
		if (snap.kind === 'node') return snap.nodeId;

		const at = snap.kind === 'segment' ? snap.line : snap;
		const node = graph.createNode(at.x, at.y);
		if (graph === editor.graph) editor.nodeRenderer.createNode(node);
		if (snap.kind === 'join') graph.anchors.set(node, { joined: snap.join });

		if (snap.kind === 'segment') {
			const segment = graph.segments.get(snap.segment.id);
			// The preview's graph is a copy of the editor's, so the editor's
			// build is where its crosswalks are drawn too.
			if (segment) splitSegment(graph, editor.roadRenderer.derived, segment, snap.t, node.id);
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
			const mine = laneLayout(segment.lanes).kerb;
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
	const plan = (
		startNode: Pt & { id: string },
		target: SnapResult,
		control: Pt | null,
		startEdge: Edge | null
	) => {
		const preset = editor.activeBrush?.lanes ?? [];
		const dir = oneWay(preset);
		if (!dir) return { lanes: preset, forward: null, blocked: false, asked: false, turned: [] };
		const outStart = unit(startNode, control ?? target);
		const outEnd = unit(target, control ?? startNode);
		const endEdge = target.edge ?? null;
		// A chain nothing has asked yet asks nothing of its next road either,
		// unless that road ends on the chain itself: its own roads never turn
		// it, so there it runs on as drawn.
		const reached =
			target.kind === 'segment'
				? [target.segment.id]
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
		const lanes = forward === (dir === 'forward') ? preset : reverseLanes(preset);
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
	// it (`turned`).
	const layRoad = (
		graph: Graph,
		start: Pt & { id: string },
		target: SnapResult,
		control: Pt | null,
		lanes: Lane[],
		turned: string[],
		startEdge: Edge | null
	) => {
		const anchor = anchorIn(graph, target);
		if (start.id === anchor) return [];
		const segment = graph.createSegment(start.id, anchor, lanes);
		// A plain connection follows the ring on screen, even when the
		// node shared by the two alignments is somewhere else.
		if (!startEdge) segment.startOrigin = originAt(graph.nodes.get(segment.startNodeId)!, start);
		if (!target.edge) segment.endOrigin = originAt(graph.nodes.get(segment.endNodeId)!, target);
		for (const id of turned) {
			const earlier = graph.segments.get(id);
			if (earlier) graph.editSections([earlier], reverseLanes(earlier.lanes));
		}
		// Its own nodes, where it met the other kind of road (Graph.keepKinds).
		const endId = segment.endNodeId;
		if (control) setControlPoint(segment, control.x, control.y);
		// Edges first: an end attached at one moves there, turning the road and
		// its curve, and the shift that puts an end on lanes between the edges
		// is measured across the road as it lies after that.
		const ends = [
			{ id: segment.startNodeId, edge: startEdge },
			{ id: endId, edge: target.edge ?? null }
		];
		for (const { id, edge } of ends) if (!edge?.shift) attach(graph, id, segment, edge);
		// An end moved to the edge it attaches at takes the curve's handle
		// with it, so the road still leaves that edge along it.
		if (control && (startEdge || target.edge)) {
			const { a, b } = segmentEnds(graph, segment)!;
			setControlPoint(
				segment,
				control.x + (a.x - start.x) + (b.x - target.x),
				control.y + (a.y - start.y) + (b.y - target.y)
			);
		}
		for (const { id, edge } of ends) if (edge?.shift) attach(graph, id, segment, edge);
		return [segment];
	};

	const discardOrphanStart = () => {
		startAt = null;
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

	// Resolve the gesture once. Drawn roads and parallel traces differ in
	// how they lay lanes, but preview and click consume the very same edit.
	const propose = (p: Pt) => {
		const anchor = startNodeId ? editor.graph.nodes.get(startNodeId) : null;
		const start = anchor ? { id: anchor.id, ...nodePoint(editor.graph, anchor) } : null;
		const target = resolveTarget(p, start);
		const startEdge = startPlace(target.edge?.point ?? target);
		const node = target.kind === 'node' ? editor.graph.nodes.get(target.nodeId) : null;
		cursor.place(target.edge?.point ?? target, target.kind !== 'free');
		editor.setHoveredNode(node?.id ?? null);
		const road =
			target.kind === 'segment'
				? target.segment.id
				: target.kind === 'join' && 'road' in target.join
					? target.join.road
					: null;
		editor.setHoveredSegment(road);
		const trace =
			start && startAt && node
				? traceRoad(
						editor.graph,
						start.id,
						node.id,
						startAt,
						p,
						editor.activeBrush?.lanes ?? [],
						2 * worldPerPixel(),
						flipped,
						shiftHeld
					)
				: null;
		const edges = [target.edge, startEdge].flatMap((edge) => (edge ? [edge] : []));
		marks.show(trace ? [] : edges.map((edge) => edge.lit));
		pending = null;
		if (!start) {
			ghost.clear();
			return { kind: 'start' as const, target };
		}
		const chord = Math.hypot(target.x - start.x, target.y - start.y);
		if (start.id === node?.id || !chord) {
			ghost.clear();
			return null;
		}
		const control = trace ? null : solveControl(start, target, startEdge);
		const flow = trace ? null : plan(start, target, control, startEdge);
		const edit: RoadEdit = {
			points: [start, target, ...edges.map((edge) => edge.point), ...(control ? [control] : [])],
			reach: getTotalWidth(editor.activeBrush?.lanes ?? []) / 2,
			nodes: [
				start.id,
				...(node ? [node.id] : []),
				...(target.kind === 'join' && 'crosswalk' in target.join ? [target.join.crosswalk] : [])
			],
			roads: [...(road ? [road] : []), ...(flow?.turned ?? [])],
			joins: trace ? 'parallel' : undefined,
			lay: (graph) =>
				trace
					? [applyParallel(graph, trace)]
					: layRoad(graph, start, target, control, flow!.lanes, flow!.turned, startEdge)
		};
		let blocked = flow?.blocked ?? false;
		const arrows: Arrow[] = [];
		editor.readout = [];
		ghost.preview(edit, (graph, segment) => {
			if (trace) {
				blocked = folded(graph, segment);
				cursor.place(laneCentre(graph, segment, trace, trace.backward ? 0 : 1), true);
			}
			const reach = CORNER_PX * worldPerPixel();
			const measures = trace ? [] : measureRoads(graph, [segment], reach);
			editor.readout = measures;
			const forward = trace
				? trace.lane.direction === 'bidirectional'
					? null
					: trace.lane.direction === 'forward'
				: flow!.forward;
			if (forward === null) return;
			const k = forward ? 1 : -1;
			const gaps = chord / worldPerPixel() / ARROW_GAP_PX / 2;
			const pairs = trace ? Number(gaps > 1) : Math.max(0, Math.min(2, Math.floor(gaps) - 1));
			const point = (t: number) =>
				trace ? laneCentre(graph, segment, trace, t) : roadAt(graph, segment, t)!.point;
			for (let i = 1; i <= pairs * 2 + 1; i++) {
				const t = i / (pairs * 2 + 2);
				const dir = trace
					? unit(point(t - 0.001), point(t + 0.001))
					: roadAt(graph, segment, t)!.tangent;
				if (dir) arrows.push({ at: point(t), dir: { x: k * dir.x, y: k * dir.y } });
			}
			// Keep the length behind the middle arrow.
			const [length] = measures;
			if (length)
				Object.assign(length, point(0.5 - k * Math.min(0.5, (reach * 1.25) / length.value)));
		});
		ghost.point(arrows);
		ghost.block(blocked);
		pending = { snapped: target.kind !== 'free', curved: !!control, parallel: !!trace, blocked };
		return blocked ? null : { kind: 'road' as const, edit, flow };
	};

	const updatePreview = (x: number, y: number) => propose({ x, y });
	const pointer = (event: MouseEvent) => {
		shiftHeld = event.shiftKey;
		freeHeld = event.metaKey || event.ctrlKey;
		const { x, z } = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		lastWorld = { x, z };
		return { x, y: z };
	};
	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0 || event.altKey) return;
		const p = pointer(event);
		const proposal = propose(p);
		if (!proposal) return;
		if (proposal.kind === 'start') {
			const { target } = proposal;
			startNodeId = anchorIn(editor.graph, target);
			startAt = target.kind === 'node' || target.kind === 'segment' ? p : null;
			chainForward = null;
			chainFree = [];
			cutForStart = target.kind === 'segment';
			if (cutForStart) {
				editor.rebuildRoads();
				editor.graph.save();
			}
		} else {
			const { edit, flow } = proposal;
			const { roads, endId } = commitEdit(editor, edit);
			cutForStart = false;
			startAt = null;
			startNodeId = flow && endId && editor.graph.nodes.has(endId) ? endId : null;
			chained = startNodeId !== null;
			chainForward = flow?.forward ?? null;
			const free = chainForward === null || flow?.asked ? [] : [...chainFree, ...roads];
			chainFree = free.every((id) => editor.graph.segments.has(id)) ? free : [];
		}
		flipped = false;
		propose(p);
	};
	const onMouseMove = (event: MouseEvent) => {
		propose(pointer(event));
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
