import { heightAt, nodeHeight } from '../core/elevation';
import type { Editor } from '../editor.svelte';
import type { Segment, Node } from '../core/graph';
import { closestOnRoad, crosswalkAt, nodePoint, roadAt, sidewalkAt } from '../core/road-line';
import { carries } from '../core/lane-types';
import { carriesOn } from '../core/place';
import { laneLayout } from '../core/lane-template';
import type { JoinData, Lane } from '../core/types';
import type { Pt } from '../core/road-line';
import { drawnCrosswalks } from '../core/crosswalks';
import { drawIndex, type DrawIndex } from './draw-index';

export { clearDrawIndex, drawIndex } from './draw-index';

const SEGMENT_HIT_PX = 14;
// A node where a road only carries on is a joint in its drawing. Aiming near it
// means the road, and only aiming right at it means the node.
const JOINT_PX = 7;
const JOINT_M = 1.5;

function isJoint({ graph }: Editor, node: Node) {
	const [a, b, more] = node.connectedSegments.map((id) => graph.segments.get(id));
	if (!a || !b || more || node.junction || node.crosswalk || node.joined) return false;
	const endOf = (s: Segment) => (s.startNodeId === node.id ? 'start' : 'end');
	const heading = (s: Segment) => roadAt(graph, s, endOf(s) === 'start' ? 0 : 1);
	const [p, q] = [heading(a), heading(b)];
	if (!p || !q || !carriesOn(a, endOf(a), b, endOf(b))) return false;
	return Math.abs(p.tangent.x * q.tangent.x + p.tangent.y * q.tangent.y) > 0.98;
}

// How near a road being drawn has to come to a node to end at it.
const pullOf = (editor: Editor, node: Node) =>
	isJoint(editor, node)
		? Math.min(
				editor.nodeRingRadius(),
				Math.max(JOINT_M, JOINT_PX * editor.sceneManager.worldPerPixel())
			)
		: editor.nodeRingRadius();

export function nodeHitAt(
	editor: Editor,
	worldX: number,
	worldZ: number,
	takes?: (node: Node) => boolean,
	index?: DrawIndex,
	pull?: (node: Node) => number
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
		const distance = Math.hypot(p.x - worldX, p.y - worldZ);
		const score = distance / radius;
		if (score < bestScore && (!pull || distance < pull(node))) {
			bestScore = score;
			best = node;
		}
	}
	return { node: best, score: bestScore };
}

export function nodeLanes(editor: Editor, node: Node) {
	return node.connectedSegments.flatMap((id) => editor.graph.segments.get(id)?.lanes ?? []);
}

export function segmentHitAt(
	editor: Editor,
	worldX: number,
	worldZ: number,
	takes?: (segment: Segment) => boolean,
	index?: DrawIndex,
	pixels = SEGMENT_HIT_PX,
	height?: number,
	tolerance = 0.01
) {
	const floor = pixels * editor.sceneManager.worldPerPixel();
	let best: Segment | null = null;
	let bestScore = 1;
	let near = { t: 0, distance: Infinity, x: 0, y: 0 };
	for (const segment of index?.segments(worldX, worldZ, floor) ?? editor.graph.segments.values()) {
		if (takes && !takes(segment)) continue;
		const at = closestOnRoad(editor.graph, segment, worldX, worldZ);
		if (
			height !== undefined &&
			Math.abs(heightAt(editor.graph, segment, at.t) - height) > tolerance
		)
			continue;
		const score = at.distance / Math.max(segment.totalWidth / 2, floor);
		if (score < bestScore) {
			bestScore = score;
			best = segment;
			near = at;
		}
	}
	return { segment: best, score: bestScore, near };
}

export const crosswalkHitAt = (editor: Editor, worldX: number, worldZ: number, height: number) =>
	editor.crosswalks.find(
		(cw) =>
			pointInQuad(worldX, worldZ, cw.corners) &&
			Math.abs(editor.crosswalkSurface(cw)({ x: worldX, y: worldZ }) - height) < 1
	) ?? null;

export function roadPoint(editor: Editor, event: MouseEvent) {
	return editor.sceneManager.roadPoint(event.clientX, event.clientY, editor.roadRenderer.raised);
}

export function pickAt(editor: Editor, worldX: number, worldZ: number, height = 0) {
	const none = { node: null, crosswalk: null, segment: null };
	const index = drawIndex(editor);
	const node = nodeHitAt(
		editor,
		worldX,
		worldZ,
		(n) => Math.abs(nodeHeight(editor.graph, n) - height) < 1,
		index
	).node;
	if (node) return { ...none, node };
	const crosswalk = crosswalkHitAt(editor, worldX, worldZ, height);
	if (crosswalk) return { ...none, crosswalk };
	return {
		...none,
		segment: segmentHitAt(editor, worldX, worldZ, undefined, index, SEGMENT_HIT_PX, height, 1)
			.segment
	};
}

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
		if (node.crosswalk) continue;
		const height = nodeHeight(editor.graph, node);
		if (height) {
			const screen = editor.sceneManager.worldToScreen(p.x, p.y, height);
			const ground = editor.sceneManager.screenToWorld(screen.x, screen.y);
			if (pointInQuad(ground.x, ground.z, quad)) inside.add(node.id);
		} else if (pointInQuad(p.x, p.y, quad)) inside.add(node.id);
	}
	nodeIds.push(...inside);
	for (const segment of editor.graph.segments.values()) {
		if (inside.has(segment.startNodeId) && inside.has(segment.endNodeId))
			segmentIds.push(segment.id);
	}
	return { nodeIds, segmentIds };
}

export function footJoinAt(
	editor: Editor,
	x: number,
	z: number,
	width: number,
	index?: DrawIndex,
	height?: number,
	tolerance = 0.01
) {
	let best: { x: number; y: number; join: JoinData; height: number } | null = null;
	let reach = editor.nodeRingRadius();
	for (const n of index?.nodes(x, z, reach) ?? editor.graph.nodes.values()) {
		if (height !== undefined && Math.abs(nodeHeight(editor.graph, n) - height) > tolerance)
			continue;
		const at = crosswalkAt(editor.graph, editor.roadRenderer.derived, n);
		for (const side of ['left', 'right'] as const) {
			const p = at?.[side];
			const d = p ? Math.hypot(p.x - x, p.y - z) : Infinity;
			if (!p || d >= reach) continue;
			reach = d;
			best = { ...p, join: { crosswalk: n.id, side }, height: nodeHeight(editor.graph, n) };
		}
	}
	if (best) return best;
	const { segment, near } = segmentHitAt(
		editor,
		x,
		z,
		(s) => carries(s.lanes),
		index,
		0,
		height,
		tolerance
	);
	if (!segment) return null;
	const { normal } = roadAt(editor.graph, segment, near.t)!;
	const side = (x - near.x) * normal.x + (z - near.y) * normal.y < 0 ? 'left' : 'right';
	const join = { road: segment.id, t: near.t, side } as const;
	const p = sidewalkAt(editor.graph, editor.roadRenderer.derived, join, width);
	return p && { ...p, join, height: heightAt(editor.graph, segment, near.t) };
}

// Draw, move and paste all target visible rings. Path ends can also land
// on a crossing or a sidewalk when no compatible ring won.
export function endpointAt(
	editor: Editor,
	p: Pt,
	lanes: Lane[],
	height: number,
	pathWidth?: number,
	omit?: Node,
	index = drawIndex(editor),
	tolerance = 0.01,
	drawing = false
) {
	const { primary } = laneLayout(lanes);
	const { node, score } = nodeHitAt(
		editor,
		p.x,
		p.y,
		(n) => {
			if (n === omit || n.crosswalk) return false;
			if (Math.abs(nodeHeight(editor.graph, n) - height) > tolerance) return false;
			if (!n.connectedSegments.length) return true;
			// A sidewalk is a lane target, not the street's centre ring.
			return n.connectedSegments.some((id) => {
				const s = editor.graph.segments.get(id);
				return s && laneLayout(s.lanes).primary === primary;
			});
		},
		index,
		drawing ? (n) => pullOf(editor, n) : undefined
	);
	const foot =
		!node && primary === 'pedestrian' && pathWidth !== undefined
			? footJoinAt(editor, p.x, p.y, pathWidth, index, height, tolerance)
			: null;
	return { node, score, foot };
}

// The entire end of a wide road snaps to its node. Compare the projection
// with the visible endpoints, which can be metres away from the stored node.
export function roadSnapAt(editor: Editor, p: Pt, lanes: Lane[], height: number, tolerance = 0.01) {
	const { primary } = laneLayout(lanes);
	const { segment, near } = segmentHitAt(
		editor,
		p.x,
		p.y,
		(s) => laneLayout(s.lanes).primary === primary,
		drawIndex(editor),
		17,
		height,
		tolerance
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
	const node = editor.graph.nodes.get(a <= b ? segment.startNodeId : segment.endNodeId);
	const end =
		node &&
		Math.min(a, b) < pullOf(editor, node) &&
		Math.abs(heightAt(editor.graph, segment, a <= b ? 0 : 1) - height) <= tolerance
			? node
			: null;
	return { segment, t: near.t, shown: at.point, line: at.line, end };
}

export function directionFrom(editor: Editor, segment: Segment, nodeId: string) {
	const start = segment.startNodeId === nodeId;
	const at = roadAt(editor.graph, segment, start ? 0 : 1);
	if (!at || at.speed < 1e-8) return null;
	return start ? at.tangent : { x: -at.tangent.x, y: -at.tangent.y };
}
