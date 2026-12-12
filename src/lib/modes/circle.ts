import type { ModeHandlers } from './types';
import type { Editor } from '../editor.svelte';
import { setControlPoint, type Graph, type Segment } from '../core/graph';
import {
	laneLayout,
	cloneLanes,
	getTotalWidth,
	oneWay,
	reverseLanes,
	serializeLanes
} from '../core/lane-template';
import { nodePoint, type Pt } from '../core/road-line';
import { ENDPOINT_EXCLUSION, splitSegment } from '../core/crossings';
import { segmentEnds } from '../core/attach';
import { circleIntersections, curveOf } from '../geometry/alignment';
import { drawIndex } from './draw-index';
import { commitEdit, originAt, type RoadEdit } from './placement';
import { nodeHitAt } from './picking';
import type { Mode } from '../core/lane-types';
import { metres } from '../core/measure';
import { ghostCursor, roadGhost } from './ghost';

// The circle tool: click a centre, move out to set the radius, click to lay
// the armed preset as a closed ring.
//
// A ring is quadratic segments of at most 45° each, with a node wherever it
// crosses a road. A quadratic over 45° strays from the true circle by about
// 0.3% of the radius (3 cm at 10 m), which no zoom shows; fewer pieces start
// to look polygonal, more only add links. With nothing crossed it is eight.
const SEGMENTS = 8;
const TAU = Math.PI * 2;
const STEP = TAU / SEGMENTS;

interface Crossing {
	angle: number;
	point: Pt;
	road: string;
	t: number;
	endNodeId: string | null;
}

interface RingPoint {
	angle: number;
	crossing: Crossing | null;
}

export function setupCircleMode(editor: Editor): ModeHandlers {
	let centre: Pt | null = null;
	// Counter-clockwise on screen by default: right-hand traffic. F flips it.
	let clockwise = false;
	let lastWorld: Pt | null = null;
	// Cmd (Ctrl elsewhere) held: no node or grid snapping.
	let freeHeld = false;

	const ghost = roadGhost(editor);
	const cursor = ghostCursor(editor);
	// The armed preset laid along the ring. A one-way road whose traffic runs
	// backward is turned round, so traffic always runs the ring's way.
	const ringLanes = () => {
		const lanes = editor.activeBrush?.lanes ?? [];
		const dir = oneWay(lanes);
		return {
			lanes: dir === 'backward' ? reverseLanes(lanes) : cloneLanes(lanes),
			oneWay: dir !== null
		};
	};

	const mirrored = () => {
		const lanes = editor.activeBrush?.lanes ?? [];
		return serializeLanes(lanes) === serializeLanes(reverseLanes(lanes));
	};

	// Screen y runs with world z, so on screen counter-clockwise is a falling
	// world angle.
	const turn = () => (clockwise ? 1 : -1);
	const onRing = (c: Pt, r: number, angle: number) => ({
		x: c.x + Math.cos(angle) * r,
		y: c.y + Math.sin(angle) * r
	});
	// How far round from one angle to another, going the ring's way: (0, 2π].
	const ahead = (from: number, to: number) => {
		const d = (((turn() * (to - from)) % TAU) + TAU) % TAU;
		return d || TAU;
	};

	// Only same-kind roads become ring nodes. A path crossing a street
	// gets a crosswalk during placement, just as a straight path does.
	const crossingsOf = (c: Pt, r: number, mode: Mode | null) => {
		const found: Crossing[] = [];
		const { graph } = editor;
		for (const segment of drawIndex(editor).segments(c.x, c.y, r)) {
			if (laneLayout(segment.lanes).primary !== mode) continue;
			const ends = segmentEnds(graph, segment);
			if (!ends) continue;
			const curve = curveOf(segment, ends.a, ends.b);
			for (const { point, t } of circleIntersections(curve, segment, c, r)) {
				let distance = ENDPOINT_EXCLUSION;
				let endNodeId: string | null = null;
				for (const id of [segment.startNodeId, segment.endNodeId]) {
					const p = nodePoint(graph, graph.nodes.get(id)!);
					const d = Math.hypot(p.x - point.x, p.y - point.y);
					if (d < distance) {
						distance = d;
						endNodeId = id;
					}
				}
				found.push({
					angle: Math.atan2(point.y - c.y, point.x - c.x),
					point,
					road: segment.id,
					t,
					endNodeId
				});
			}
		}
		// Roads meeting at one node on the circle are one crossing.
		return found.filter(
			(x, i) =>
				!found
					.slice(0, i)
					.some(
						(o) =>
							(x.endNodeId !== null && o.endNodeId === x.endNodeId) ||
							Math.hypot(o.point.x - x.point.x, o.point.y - x.point.y) < 0.1
					)
		);
	};

	// The ring's nodes in its direction: one at each crossing, and between
	// consecutive crossings as many equal pieces as keep each within 45°. No
	// crossings: eight pieces from the cursor.
	const ringPoints = (crossings: Crossing[], fallback: number): RingPoint[] => {
		if (crossings.length === 0) {
			return Array.from({ length: SEGMENTS }, (_, k) => ({
				angle: fallback + turn() * k * STEP,
				crossing: null
			}));
		}
		const first = crossings[0].angle;
		const sorted = [...crossings].sort(
			(p, q) => (ahead(first, p.angle) % TAU) - (ahead(first, q.angle) % TAU)
		);
		return sorted.flatMap((crossing, i) => {
			const gap = ahead(crossing.angle, sorted[(i + 1) % sorted.length].angle);
			const pieces = Math.ceil(gap / STEP - 1e-9);
			return Array.from({ length: pieces }, (_, j) => ({
				angle: crossing.angle + (turn() * gap * j) / pieces,
				crossing: j === 0 ? crossing : null
			}));
		});
	};

	// Cut each crossed road through a new ring node, or move its near end onto
	// the circle. A road's later crossings are cut first, so its earlier ones
	// still lie on the piece that keeps its start.
	const cut = (graph: Graph, crossings: Crossing[]) => {
		const ids = new Map<Crossing, string>();
		const kept = new Map<string, { piece: Segment; span: number }>();
		for (const x of [...crossings].sort((p, q) => q.t - p.t)) {
			const end = x.endNodeId && graph.nodes.get(x.endNodeId);
			if (end) {
				const at = nodePoint(graph, end);
				end.x += x.point.x - at.x;
				end.y += x.point.y - at.y;
				ids.set(x, end.id);
				continue;
			}
			const { piece, span } = kept.get(x.road) ?? { piece: graph.segments.get(x.road)!, span: 1 };
			const node = graph.createNode(x.point.x, x.point.y);
			const halves = splitSegment(
				graph,
				editor.roadRenderer.derived,
				piece,
				x.t / span,
				node.id,
				x.point
			);
			if (halves) kept.set(x.road, { piece: halves.left, span: x.t });
			ids.set(x, node.id);
		}
		return ids;
	};

	// The centre snaps onto a node it lands in (borrowing only its position),
	// else onto the grid. Cmd (Ctrl elsewhere) held: no snapping.
	const centreAt = (x: number, y: number) => {
		if (freeHeld) return { at: { x, y }, snapped: false };
		const node = nodeHitAt(editor, x, y, undefined, drawIndex(editor)).node;
		if (node) return { at: nodePoint(editor.graph, node), snapped: true };
		return { at: editor.gridPoint(x, y), snapped: false };
	};

	// The ring through the cursor, or null while it is too small to lay: its
	// inner edge must stay clear of the centre, and a road ending at the
	// centre (a crossroads under it) must be cut, never have its end pulled
	// onto the ring.
	const pendingRing = (x: number, y: number) => {
		if (!centre) return null;
		const { lanes, oneWay } = ringLanes();
		// With the grid on, the radius is a whole number of grid squares, so
		// a ring round a grid point meets the grid lines it crosses.
		const reach = Math.hypot(x - centre.x, y - centre.y);
		const g = editor.gridSize;
		const r = editor.gridEnabled && !freeHeld ? Math.round(reach / g) * g : reach;
		if (r < Math.max(getTotalWidth(lanes), ENDPOINT_EXCLUSION * 1.5)) return null;
		const angle = Math.atan2(y - centre.y, x - centre.x);
		const c = centre;
		const crossings = crossingsOf(c, r, laneLayout(lanes).primary);
		const ring = ringPoints(crossings, angle);
		const points = ring.map((p) => onRing(c, r, p.angle));
		const edit: RoadEdit = {
			points: [
				{ x: c.x - r, y: c.y - r },
				{ x: c.x + r, y: c.y + r }
			],
			reach: getTotalWidth(lanes) / 2,
			roads: crossings.map((x) => x.road),
			joins: 'ring',
			lay(graph) {
				const cuts = cut(graph, crossings);
				const nodes = ring.map(({ crossing }, i) =>
					crossing
						? graph.nodes.get(cuts.get(crossing)!)!
						: graph.createNode(points[i].x, points[i].y)
				);
				return ring.map((point, i) => {
					const j = (i + 1) % ring.length;
					const sweep = ahead(point.angle, ring[j].angle);
					const segment = graph.createSegment(nodes[i].id, nodes[j].id, lanes);
					segment.startOrigin = originAt(nodes[i], points[i]);
					segment.endOrigin = originAt(nodes[j], points[j]);
					const control = onRing(c, r / Math.cos(sweep / 2), point.angle + (turn() * sweep) / 2);
					setControlPoint(segment, control.x, control.y);
					return segment;
				});
			}
		};
		return { c, r, angle, oneWay, edit };
	};

	const updatePreview = (x: number, y: number) => {
		if (!centre) {
			const { at, snapped } = centreAt(x, y);
			cursor.place(at, snapped);
			return;
		}
		const ring = pendingRing(x, y);
		if (!ring) {
			ghost.clear();
			return;
		}
		ghost.preview(ring.edit);
		// The radius, on the ring across from the cursor.
		const across = onRing(ring.c, ring.r, ring.angle + Math.PI);
		editor.readout = [{ kind: 'radius', value: metres(ring.r), ...across }];
		ghost.point(
			ring.oneWay
				? [
						{
							at: onRing(ring.c, ring.r, ring.angle),
							dir: {
								x: -Math.sin(ring.angle) * turn(),
								y: Math.cos(ring.angle) * turn()
							}
						}
					]
				: []
		);
	};

	const cancel = () => {
		centre = null;
		ghost.clear();
	};

	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0 || event.altKey) return;
		freeHeld = event.metaKey || event.ctrlKey;
		const world = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		lastWorld = { x: world.x, y: world.z };

		if (!centre) {
			centre = centreAt(world.x, world.z).at;
			updatePreview(world.x, world.z);
			return;
		}

		const ring = pendingRing(world.x, world.z);
		if (!ring) return;
		editor.clearSelection();
		commitEdit(editor, ring.edit);
		cancel();
		updatePreview(world.x, world.z);
	};

	const onMouseMove = (event: MouseEvent) => {
		freeHeld = event.metaKey || event.ctrlKey;
		const world = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		lastWorld = { x: world.x, y: world.z };
		updatePreview(world.x, world.z);
	};

	// F flips the ring's direction; Escape drops the pending ring, then
	// leaves the tool.
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key.toLowerCase() === 'f' && !event.metaKey && !event.ctrlKey) {
			clockwise = !clockwise;
			if (lastWorld) updatePreview(lastWorld.x, lastWorld.y);
			return;
		}
		if (event.key !== 'Escape') return;
		if (centre) {
			cancel();
			if (lastWorld) updatePreview(lastWorld.x, lastWorld.y);
		} else {
			editor.mode = 'select';
		}
	};

	const cleanup = () => {
		cancel();
		ghost.destroy();
		cursor.destroy();
	};

	// F, once a ring is under way and turning it round shows: not for a
	// preset that reads the same from either side.
	const hints = () => (centre && !mirrored() ? [{ keys: ['F'], label: 'Flip direction' }] : []);

	return { onMouseDown, onMouseMove, onKeyDown, hints, cleanup };
}
