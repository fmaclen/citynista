import { flowAt } from '../core/lane-types';
import type { ModeHandlers } from './types';
import type { Editor } from '../editor.svelte';
import { setControlPoint, type Segment, type Node, type Graph } from '../core/graph';
import type { JoinData, Lane } from '../core/types';
import { getTotalWidth, laneLayout, oneWay, reverseLanes } from '../core/lane-template';
import { applyParallel, laneCentre, traceRoad } from '../core/parallel';
import { CLEARANCE, heightAt, nodeHeight } from '../core/elevation';
import { splitSegment } from '../core/crossings';
import { CORNER_PX, measureRoads } from '../core/measure';
import { folded, nodePoint, roadAt, type Pt } from '../core/road-line';
import { segmentEnds, attachToEdge } from '../core/attach';
import { ghostCursor, joinMarks, roadGhost, type Arrow, type Join } from './ghost';
import { endPlaces, placeAt, sidePlaces } from './lane-places';
import { clearDrawIndex, directionFrom, endpointAt, roadSnapAt } from './picking';
import { clickAt, commitEdit, originAt, splitBlocked, type RoadEdit } from './placement';

// Shift snaps the pending direction to 22.5° increments — or exactly onto
// the tangent of the road being extended when that is closer.
const ANGLE_SNAP_INCREMENT = Math.PI / 8;

interface Edge {
	point: Pt;
	tangent: Pt;
	across: Pt;
	flow: Pt | null;
	inward: Pt | null;
	// On lanes between the road's edges: kept as the new road's shift at this
	// end, where a place at an edge is the attached side.
	shift: boolean;
	lit: Join;
}

type Way = 'leave' | 'arrive';

type SnapResult = Pt & { height: number } & (
		| { kind: 'node'; nodeId: string; edge: Edge | null }
		| { kind: 'segment'; segment: Segment; t: number; line: Pt; edge: Edge | null }
		| { kind: 'free'; edge?: undefined }
		| { kind: 'join'; join: JoinData; edge?: undefined }
	);
const RUN_WITH = Math.cos(Math.PI / 6);
// Zoomed out, only the middle of a road attaches: at its end once a lane is
// narrower than this on screen, too narrow to pick; along it once its
// roadway is narrower than EDGE_MIN_PX, its edges too close to its middle.
const PLACE_MIN_PX = 8;
const EDGE_MIN_PX = 16;
const LANE_ARROW_PX = 34;
const ARROW_GAP_PX = 90;

const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;
const unit = (from: Pt, to: Pt) => {
	const l = Math.hypot(to.x - from.x, to.y - from.y);
	return l > 1e-9 ? { x: (to.x - from.x) / l, y: (to.y - from.y) / l } : null;
};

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
	let startNodeId: string | null = editor.takeDrawAnchor();
	// Whether the first click cut a road to start from (undone on cancel).
	let cutForStart = false;
	let blockedStart = false;
	const initial = startNodeId && editor.graph.nodes.get(startNodeId);
	let height = initial ? nodeHeight(editor.graph, initial) : 0;
	let explicitHeight = false;
	let cursorHeight = height;
	let startAt: Pt | null = null;
	let clicked: Pt | null = null;

	// Whether the last road laid in this chain runs forward (one-way only):
	// the next one carries its traffic on.
	let chainForward: boolean | null = null;
	let chainFree: string[] = [];
	let shiftHeld = false;
	let freeHeld = false;
	let freeStart = false;
	// F mirrors the pending road's curve to the other side of its chord,
	// until the next click.
	let flipped = false;
	let chained = false;
	let pending: {
		snapped: boolean;
		curved: boolean;
		parallel?: boolean;
		warning?: string;
	} | null = null;

	const ghost = roadGhost(editor);
	const cursor = ghostCursor(editor);
	const marks = joinMarks(editor);

	const worldPerPixel = () => editor.sceneManager.worldPerPixel();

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

	const attachAt = (
		segment: Segment,
		t: number,
		x: number,
		y: number,
		toward: Pt | null,
		starting: boolean,
		inward: Pt | null = null
	) => {
		const at = roadAt(editor.graph, segment, t);
		if (!at || (!toward && !inward)) return null;
		const wpp = worldPerPixel();
		const { kerb: roadway, tracks, primary } = laneLayout(segment.lanes);
		if (!inward && primary !== 'vehicle') return null;
		const narrow = inward
			? tracks.some((lane) => lane.hi - lane.lo < PLACE_MIN_PX * wpp)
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
		const dir = toward && unit(point, toward);
		const runs = !dir
			? Number(!!inward)
			: inward
				? -dot(dir, inward)
				: Math.abs(dot(dir, at.tangent));
		if (runs < RUN_WITH) return null;
		const k = place.fit === 'lo' ? -1 : 1;
		const heads = (way: Lane['direction'] | null, tangent = at.tangent) =>
			way === 'forward' ? tangent : way === 'backward' ? { x: -tangent.x, y: -tangent.y } : null;
		const a = editor.graph.nodes.get(segment.startNodeId);
		const b = editor.graph.nodes.get(segment.endNodeId);
		const chord = a && b ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
		const inset = inward && chord > 0 ? Math.min((LANE_ARROW_PX * wpp) / chord, 0.5) : 0;
		const mark = t < 0.5 ? t + inset : t - inset;
		const marked = roadAt(editor.graph, segment, mark) ?? at;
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
					return dir ? [{ at: on, dir, height: heightAt(editor.graph, segment, mark) }] : [];
				})
			}
		};
	};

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
		const dir = toward && unit(nodePoint(editor.graph, node), toward);
		return at(mains[dir && dot(outs[1], dir) < dot(outs[0], dir) ? 1 : 0], null);
	};

	const startPlace = (toward: Pt | null) => {
		const node = startNodeId === null ? undefined : editor.graph.nodes.get(startNodeId);
		return node && startAt ? nodeAttach(node, startAt.x, startAt.y, toward, true) : null;
	};
	const resolveTarget = (
		{ x, y }: Pt,
		start: (Pt & { id: string }) | null
	): { p: Pt; target: SnapResult } => {
		const brush = editor.activeBrush?.lanes ?? [];
		const from = start ? (startPlace(null)?.point ?? start) : null;
		const snapAt = (p: Pt, level: number, tolerance = 0.01): SnapResult | null => {
			const onNode = (n: Node): SnapResult => ({
				kind: 'node',
				nodeId: n.id,
				height: nodeHeight(editor.graph, n),
				...nodePoint(editor.graph, n),
				edge: nodeAttach(n, p.x, p.y, from, !from)
			});
			const { node, foot } = endpointAt(
				editor,
				p,
				brush,
				level,
				getTotalWidth(brush),
				undefined,
				undefined,
				tolerance
			);
			if (node) return onNode(node);
			if (foot) return { kind: 'join', ...foot };
			const snap = roadSnapAt(editor, p, brush, level, tolerance);
			if (snap?.end) return onNode(snap.end);
			if (!snap) return null;
			const { segment, t, line, shown } = snap;
			return {
				kind: 'segment',
				segment,
				t,
				line,
				height: heightAt(editor.graph, segment, t),
				...shown,
				edge: attachAt(segment, t, p.x, p.y, from, !from)
			};
		};

		// Pick the visible deck first. The mesh approximates a ramp in triangles,
		// so snap to the exact road profile once we know which level was hit.
		const raised = editor.roadRenderer.raised;
		const hit =
			!freeHeld && raised.size && (!explicitHeight || height)
				? editor.sceneManager.roadPoint(x, y, raised)
				: null;
		if (hit?.height && (!explicitHeight || Math.abs(hit.height - height) <= 0.01)) {
			const p = { x: hit.x, y: hit.z };
			const target = explicitHeight ? snapAt(p, height) : snapAt(p, hit.height, 0.75);
			if (target) return { p, target };
		}
		// The cursor marks the footprint. Changing grade lifts the road above
		// that point without moving it along the camera ray.
		const at = hit?.height === 0 ? hit : editor.sceneManager.screenToWorld(x, y);
		const p = { x: at.x, y: at.z };
		if (!freeHeld) {
			const target =
				snapAt(p, height) ?? (height && !explicitHeight && !hit?.height ? snapAt(p, 0) : null);
			if (target) return { p, target };
		}
		const free =
			shiftHeld && start
				? angleSnap(start.x, start.y, p.x, p.y, continuationTangentAt(start.id))
				: freeHeld
					? p
					: editor.gridPoint(p.x, p.y);
		return { p, target: { kind: 'free', height, ...free } };
	};

	const anchorIn = (graph: Graph, snap: SnapResult): string => {
		if (snap.kind === 'node') return snap.nodeId;

		const at = snap.kind === 'segment' ? snap.line : snap;
		const node = graph.createNode(at.x, at.y, snap.height);
		if (snap.kind === 'join') graph.anchors.set(node, { joined: snap.join });

		if (snap.kind === 'segment') {
			const segment = graph.segments.get(snap.segment.id);
			// The preview's graph is a copy of the editor's, so the editor's
			// build is where its crosswalks are drawn too.
			if (segment) splitSegment(graph, editor.roadRenderer.derived, segment, snap.t, node.id);
		}

		return node.id;
	};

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

	const carriesOn = (nodeId: string) => {
		let arrive = false;
		let leave = false;
		for (const id of editor.graph.nodes.get(nodeId)?.connectedSegments ?? []) {
			const segment = editor.graph.segments.get(id);
			for (const lane of segment?.lanes ?? []) {
				if (lane.role !== 'vehicle') continue;
				const flow = flowAt(lane, segment!.startNodeId === nodeId ? 'start' : 'end');
				if (flow === 'both') return null;
				if (flow === 'out') leave = true;
				else arrive = true;
			}
		}
		const asks: Way = arrive ? 'leave' : 'arrive';
		return arrive === leave ? null : asks;
	};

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
		// A chain keeps its drawn direction until an external lane constrains it.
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
		const endId = segment.endNodeId;
		if (control) setControlPoint(segment, control.x, control.y);
		// Attach edges before measuring lane offsets because an attachment can rotate the road.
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
		if (control && !flipped && !!startEdge !== !!target.edge && folded(graph, segment)) {
			const { a, b } = segmentEnds(graph, segment)!;
			const [from, to] = startEdge ? [a, b] : [b, a];
			const tangent = unit(from, { x: segment.controlX!, y: segment.controlY! });
			const eased = tangent && smoothControl(from.x, from.y, tangent, to.x, to.y);
			if (eased) setControlPoint(segment, eased.x, eased.y);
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
	const propose = () => {
		blockedStart = false;
		if (!editor.drawPointer) return null;
		const anchor = startNodeId ? editor.graph.nodes.get(startNodeId) : null;
		const start = anchor ? { id: anchor.id, ...nodePoint(editor.graph, anchor) } : null;
		const { p, target } = resolveTarget(editor.drawPointer, start);
		cursorHeight = target.height;
		const startEdge = startPlace(target.edge?.point ?? target);
		const node = target.kind === 'node' ? editor.graph.nodes.get(target.nodeId) : null;
		cursor.place(
			target.edge?.point ?? target,
			target.kind !== 'free',
			target.height,
			explicitHeight
		);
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
			return { kind: 'start' as const, target, p };
		}
		const chord = Math.hypot(target.x - start.x, target.y - start.y);
		if (start.id === node?.id || !chord) {
			ghost.clear();
			return null;
		}
		const control = trace ? null : solveControl(start, target, startEdge);
		const flow = trace ? null : plan(start, target, control, startEdge);
		const points = [
			start,
			target,
			...edges.map((edge) => edge.point),
			...(control ? [control] : [])
		];
		let reach = getTotalWidth(editor.activeBrush?.lanes ?? []) / 2;
		if (trace) {
			// The added lane follows the whole host, even around a bend outside the chord.
			const host = editor.graph.segments.get(trace.host)!;
			const { a, b } = segmentEnds(editor.graph, host)!;
			points.push(a, b);
			if (host.hasControlPoint) points.push({ x: host.controlX!, y: host.controlY! });
			reach =
				Math.max(Math.abs(host.offsetStart), Math.abs(host.offsetEnd)) +
				host.totalWidth / 2 +
				trace.lane.width;
		}
		const edit: RoadEdit = {
			points,
			reach,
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
		let warning = flow?.blocked ? 'Lanes face opposite ways' : undefined;
		const arrows: Arrow[] = [];
		editor.readout = [];
		ghost.preview(edit, (graph, segment) => {
			if (!warning && folded(graph, segment)) warning = 'Inside edge folds over';
			if (trace) {
				cursor.place(
					laneCentre(graph, segment, trace, trace.backward ? 0 : 1),
					true,
					target.height,
					explicitHeight
				);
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
				if (dir)
					arrows.push({
						at: point(t),
						height: heightAt(graph, segment, t),
						dir: { x: k * dir.x, y: k * dir.y }
					});
			}
			// Keep the length behind the middle arrow.
			const [length] = measures;
			if (length)
				Object.assign(length, point(0.5 - k * Math.min(0.5, (reach * 1.25) / length.value)));
		});
		if (ghost.lowClearance) warning = `Leave ${CLEARANCE} m between roads`;
		if (!warning && ghost.tightTurn()) warning = 'Not enough room for the turn';
		// A deliberate unsnapped click can start or end a detached road on pavement.
		const clearanceOnly = !!trace || freeHeld || freeStart;
		if (!warning && ghost.overlaps(clearanceOnly))
			warning = clearanceOnly ? `Leave ${CLEARANCE} m between roads` : 'Roads overlap';
		ghost.point(arrows);
		ghost.block(!!warning);
		pending = {
			snapped: target.kind !== 'free',
			curved: !!control,
			parallel: !!trace,
			warning
		};
		return warning ? null : { kind: 'road' as const, edit, flow };
	};

	const pointer = (event: MouseEvent) => {
		shiftHeld = event.shiftKey;
		freeHeld = event.metaKey || event.ctrlKey;
		return propose();
	};
	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0 || event.altKey) return;
		const proposal = pointer(event);
		if (!proposal) return;
		height = cursorHeight;
		if (proposal.kind === 'start') {
			const { target, p } = proposal;
			if (
				target.kind === 'segment' &&
				splitBlocked(editor, target.segment, target.t, target.line)
			) {
				blockedStart = true;
				return;
			}
			freeStart = freeHeld;
			startNodeId = anchorIn(editor.graph, target);
			startAt = target.kind === 'node' || target.kind === 'segment' ? p : null;
			clicked = p;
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
			freeStart = false;
			cutForStart = false;
			startAt = null;
			clicked = null;
			startNodeId = flow && endId && editor.graph.nodes.has(endId) ? endId : null;
			chained = startNodeId !== null;
			chainForward = flow?.forward ?? null;
			const free = chainForward === null || flow?.asked ? [] : [...chainFree, ...roads];
			chainFree = free.every((id) => editor.graph.segments.has(id)) ? free : [];
		}
		flipped = false;
		propose();
		explicitHeight = false;
	};
	const onMouseMove = (event: MouseEvent) => {
		pointer(event);
	};

	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Shift') {
			shiftHeld = true;
			propose();
			return;
		}
		if (event.key === 'Meta' || event.key === 'Control') {
			freeHeld = true;
			propose();
			return;
		}
		if (event.key.toLowerCase() === 'f' && !event.metaKey && !event.ctrlKey) {
			if (startNodeId === null || (!pending?.parallel && editor.drawStyle === 'straight')) return;
			flipped = !flipped;
			propose();
			return;
		}
		if (event.key !== 'Escape') return;

		flipped = false;
		if (startNodeId !== null) {
			// Cancelling a start cut restores the previous tool state.
			const uncut = cutForStart;
			discardOrphanStart();
			ghost.clear();
			height = 0;
			explicitHeight = false;
			if (!uncut) propose();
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

	const hints = () => {
		if (blockedStart)
			return [{ keys: [], warning: true, label: `Leave ${CLEARANCE} m between roads` }];
		if (startNodeId === null) return [];
		if (pending?.parallel)
			return [
				{
					keys: pending.warning ? [] : ['Click'],
					warning: !!pending.warning,
					label: pending.warning ?? (shiftHeld ? 'Add separate road' : 'Add lane')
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
			...(pending?.warning ? [{ keys: [], warning: true, label: pending.warning }] : []),
			...reshape,
			...(pending?.snapped ? [{ keys: ['Mod'], label: 'No snapping' }] : editor.heightHint),
			chained
				? { keys: ['Esc'], label: 'End the road' }
				: { keys: ['Tab'], label: 'Change draw style' }
		];
	};

	const onKeyUp = (event: KeyboardEvent) => {
		if (event.key === 'Shift') shiftHeld = false;
		else if (event.key === 'Control' || event.key === 'Meta')
			freeHeld = event.metaKey || event.ctrlKey;
		else return;
		propose();
	};
	return {
		began() {
			const node = startNodeId === null ? undefined : editor.graph.nodes.get(startNodeId);
			return node ? (clicked ?? nodePoint(editor.graph, node)) : null;
		},
		begin(at) {
			const pointer = editor.drawPointer;
			const click = clickAt(editor, at);
			editor.drawPointer = { x: click.clientX, y: click.clientY };
			onMouseDown(click);
			editor.drawPointer = pointer;
			propose();
		},
		adjustElevation(delta) {
			height = cursorHeight = Math.max(0, cursorHeight + delta);
			explicitHeight = true;
			propose();
		},
		onKeyUp,
		onMouseDown,
		onMouseMove,
		onKeyDown,
		refresh: propose,
		hints,
		cleanup
	};
}
