import type { Editor } from '../editor.svelte';
import type { Segment, Node } from '../core/graph';
import { closestOnRoad, crosswalkAt, nodePoint, roadAt, sidewalkAt } from '../core/road-line';
import { carries } from '../core/lane-types';
import type { JoinData } from '../core/types';
import type { Pt } from '../core/road-line';
import { drawnCrosswalks } from '../core/crosswalks';
import { drawIndex, type DrawIndex } from './draw-index';

export { clearDrawIndex, drawIndex } from './draw-index';

// A node's hit area is its ring, a fixed size on screen, so zooming in
// uncovers the roads between close nodes. A crosswalk's, of either kind, is
// its outline as drawn (drawnCrosswalks in core/crosswalks.ts), which a
// node's ring beats and which beats the road under it; a crosswalk point
// drawn has no ring, one its road is too short to draw keeps its node's. A
// road's is its own half width with a screen-pixel floor: zoomed in, the
// whole road body is hoverable; zoomed out, it keeps a clickable minimum.
const SEGMENT_HIT_PX = 14;

// Only nodes `takes` keeps are hit, when given.
export function nodeHitAt(
	editor: Editor,
	worldX: number,
	worldZ: number,
	takes?: (node: Node) => boolean,
	index?: DrawIndex
) {
	const radius = editor.nodeRingRadius();
	let best: Node | null = null;
	let bestScore = 1;
	const drawn =
		index?.drawn ?? new Set(drawnCrosswalks(editor.roadRenderer.derived).map((cw) => cw.node));
	for (const node of index?.nodes(worldX, worldZ, radius) ?? editor.graph.nodes.values()) {
		if (takes && !takes(node)) continue;
		if (node.crosswalk && drawn.has(node.id)) continue;
		const p = nodePoint(editor.graph, node);
		const score = Math.hypot(p.x - worldX, p.y - worldZ) / radius;
		if (score < bestScore) {
			bestScore = score;
			best = node;
		}
	}
	return { node: best, score: bestScore };
}

// Whether a node holds roads of one kind (car roads where `car`) or none:
// a new road's end snaps only to its own kind (Graph.keepKinds), and
// never to a crosswalk point.
export const holdsKind = (editor: Editor, node: Node, car: boolean) =>
	!node.crosswalk &&
	node.connectedSegments.every((id) => {
		const segment = editor.graph.segments.get(id);
		return !segment || carries(segment.lanes) === car;
	});

// Only roads `takes` keeps are hit, when given. `near` is the pointer's
// nearest place on the road hit (closestOnRoad in road-line.ts).
export function segmentHitAt(
	editor: Editor,
	worldX: number,
	worldZ: number,
	takes?: (segment: Segment) => boolean,
	index?: DrawIndex,
	pixels = SEGMENT_HIT_PX
) {
	const floor = pixels * editor.sceneManager.worldPerPixel();
	let best: Segment | null = null;
	let bestScore = 1;
	let near = { t: 0, distance: Infinity, x: 0, y: 0 };
	for (const segment of index?.segments(worldX, worldZ, floor) ?? editor.graph.segments.values()) {
		if (takes && !takes(segment)) continue;
		// Where the road is drawn: its line moved by its offset.
		const at = closestOnRoad(editor.graph, segment, worldX, worldZ);
		const score = at.distance / Math.max(segment.totalWidth / 2, floor);
		if (score < bestScore) {
			bestScore = score;
			best = segment;
			near = at;
		}
	}
	return { segment: best, score: bestScore, near };
}

// The crosswalk drawn under the pointer, of either kind.
export const crosswalkHitAt = (editor: Editor, worldX: number, worldZ: number) =>
	editor.crosswalks().find((cw) => pointInQuad(worldX, worldZ, cw.corners)) ?? null;

// Inside a node's ring the node wins outright — roads pass through their
// nodes, so any distance-based tiebreak hands the disc to the segment.
// The ring is the hit area, so the visible gap between two rings is exactly
// where the segment is picked. Off the rings, a crosswalk wins over its road.
export function pickAt(editor: Editor, worldX: number, worldZ: number) {
	const none = { node: null, crosswalk: null, segment: null };
	const index = drawIndex(editor);
	const node = nodeHitAt(editor, worldX, worldZ, undefined, index).node;
	if (node) return { ...none, node };
	const crosswalk = crosswalkHitAt(editor, worldX, worldZ);
	if (crosswalk) return { ...none, crosswalk };
	return { ...none, segment: segmentHitAt(editor, worldX, worldZ, undefined, index).segment };
}

// Convex-quad containment: a point is inside when it sits on the same side of
// every edge. A degenerate (zero-area) quad has no consistent side and selects
// nothing, which is the right answer for a click that never dragged.
function pointInQuad(px: number, py: number, quad: { x: number; y: number }[]) {
	let sign = 0;
	for (let i = 0; i < 4; i++) {
		const a = quad[i];
		const b = quad[(i + 1) % 4];
		const cross = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
		if (cross === 0) continue;
		const s = cross > 0 ? 1 : -1;
		if (sign === 0) sign = s;
		else if (s !== sign) return false;
	}
	return sign !== 0;
}

// Everything inside the marquee quad: nodes where they show, segments when
// both endpoints fall inside. A crosswalk is never swept up: it goes with
// its road. The quad is the marquee's on-screen rectangle
// projected onto the ground, so it tracks the camera instead of the world axes.
export function quadContents(
	editor: Editor,
	quad: { x: number; y: number }[]
): { nodeIds: string[]; segmentIds: string[] } {
	const nodeIds: string[] = [];
	const segmentIds: string[] = [];
	if (quad.length < 4) return { nodeIds, segmentIds };

	const inside = new Set<string>();
	for (const node of editor.graph.nodes.values()) {
		const p = nodePoint(editor.graph, node);
		if (!node.crosswalk && pointInQuad(p.x, p.y, quad)) inside.add(node.id);
	}
	nodeIds.push(...inside);
	for (const segment of editor.graph.segments.values()) {
		if (inside.has(segment.startNodeId) && inside.has(segment.endNodeId))
			segmentIds.push(segment.id);
	}
	return { nodeIds, segmentIds };
}

// Where a footpath end `width` wide lands at the pointer, joined to a car
// road: on the nearest crosswalk end within a node ring; else, over a car
// road (within half its whole width of its line, so no further past a free
// end either), on its sidewalk on the pointer's side, nearest the pointer
// (sidewalkAt in road-line.ts). Null over neither. Drawing and dragging a
// footpath end both snap so.
export function footJoinAt(editor: Editor, x: number, z: number, width: number, index?: DrawIndex) {
	let best: { x: number; y: number; join: JoinData } | null = null;
	let reach = editor.nodeRingRadius();
	for (const n of index?.nodes(x, z, reach) ?? editor.graph.nodes.values()) {
		const at = crosswalkAt(editor.graph, editor.roadRenderer.derived, n);
		for (const side of ['left', 'right'] as const) {
			const p = at?.[side];
			const d = p ? Math.hypot(p.x - x, p.y - z) : Infinity;
			if (!p || d >= reach) continue;
			reach = d;
			best = { ...p, join: { crosswalk: n.id, side } };
		}
	}
	if (best) return best;
	const { segment, near } = segmentHitAt(editor, x, z, (s) => carries(s.lanes), index, 0);
	if (!segment) return null;
	const { normal } = roadAt(editor.graph, segment, near.t)!;
	const side = (x - near.x) * normal.x + (z - near.y) * normal.y < 0 ? 'left' : 'right';
	const join = { road: segment.id, t: near.t, side } as const;
	const p = sidewalkAt(editor.graph, join, width);
	return p && { ...p, join };
}

// Draw, move and paste all target visible rings. Path ends can also land
// on a crossing or a sidewalk when no compatible ring won.
export function endpointAt(
	editor: Editor,
	p: Pt,
	car: boolean,
	pathWidth?: number,
	omit?: Node,
	index = drawIndex(editor)
) {
	const { node, score } = nodeHitAt(
		editor,
		p.x,
		p.y,
		(n) => n !== omit && holdsKind(editor, n, car),
		index
	);
	const foot =
		!node && !car && pathWidth !== undefined
			? footJoinAt(editor, p.x, p.y, pathWidth, index)
			: null;
	return { node, score, foot };
}

// The entire end of a wide road snaps to its node. Compare the projection
// with the visible endpoints, which can be metres away from the stored node.
export function roadSnapAt(editor: Editor, p: Pt, car: boolean) {
	const { segment, near } = segmentHitAt(
		editor,
		p.x,
		p.y,
		(s) => carries(s.lanes) === car,
		drawIndex(editor),
		17
	);
	if (!segment) return null;
	const at = roadAt(editor.graph, segment, near.t);
	if (!at) return null;
	const distance = (t: number) => {
		const { point } = roadAt(editor.graph, segment, t)!;
		return Math.hypot(near.x - point.x, near.y - point.y);
	};
	const a = distance(0),
		b = distance(1);
	const end =
		Math.min(a, b) < editor.nodeRingRadius()
			? editor.graph.nodes.get(a <= b ? segment.startNodeId : segment.endNodeId)
			: null;
	return { segment, t: near.t, shown: at.point, line: at.line, end };
}

export function directionFrom(editor: Editor, segment: Segment, nodeId: string) {
	const start = segment.startNodeId === nodeId;
	const at = roadAt(editor.graph, segment, start ? 0 : 1);
	if (!at || at.speed < 1e-8) return null;
	return start ? at.tangent : { x: -at.tangent.x, y: -at.tangent.y };
}
