import { heightAlong } from '../core/elevation';
import type { Editor } from '../editor.svelte';
import { nodePoint, roadLine, type Pt } from '../core/road-line';
import { TAPER_HANDLE, hitsHandle } from '../rendering/handle-shapes';

export interface SetbackHandle {
	index: number;
	nodeId: string;
	segmentId: string;
	node: Pt;
	handle: Pt;
	height: number;
	dir: Pt;
	centerline: Pt[];
}

const HANDLE_REACH = 4;

function pointAlong(points: Pt[], distance: number): Pt {
	let run = 0;
	for (let i = 1; i < points.length; i++) {
		const l = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
		if (run + l >= distance) {
			const f = l > 0 ? (distance - run) / l : 0;
			return {
				x: points[i - 1].x + (points[i].x - points[i - 1].x) * f,
				y: points[i - 1].y + (points[i].y - points[i - 1].y) * f
			};
		}
		run += l;
	}
	const last = points[points.length - 1];
	return { x: last.x, y: last.y };
}

function directionAlong(points: Pt[], distance: number): Pt {
	const a = pointAlong(points, Math.max(0, distance - 0.5));
	const b = pointAlong(points, distance + 0.5);
	const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
	return { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
}

export function setbackHandles(editor: Editor) {
	const nodeId = editor.selectedNodes.size === 1 ? [...editor.selectedNodes][0] : null;
	const node = nodeId ? editor.graph.nodes.get(nodeId) : undefined;
	const limits = node && editor.roadRenderer?.taperLimits(node.id);
	const spans = editor.roadRenderer?.derived?.spans;
	if (!node || !limits || !spans) return null;
	const handles: SetbackHandle[] = [];
	const guides: [Pt, Pt][] = [];
	const guideHeights: number[] = [];
	const ring = nodePoint(editor.graph, node);
	for (const segmentId of node.connectedSegments) {
		const segment = editor.graph.segments.get(segmentId);
		const span = spans.get(segmentId);
		if (!segment || !span || !limits.has(segmentId)) continue;
		const atStart = segment.startNodeId === node.id;
		let centerline: Pt[] = roadLine(editor.graph, segment);
		if (!atStart) centerline = [...centerline].reverse();
		const trim = atStart ? span.d0 : span.total - span.d0 - span.length;
		const reach = Math.max(trim, HANDLE_REACH);
		const end = pointAlong(centerline, trim);
		const height = heightAlong(editor.graph, segment);
		guideHeights.push(height(atStart ? trim : span.total - trim));
		const along = directionAlong(centerline, trim);
		const half = segment.totalWidth / 2;
		guides.push([
			{ x: end.x - along.y * half, y: end.y + along.x * half },
			{ x: end.x + along.y * half, y: end.y - along.x * half }
		]);
		const at = centerline[0];
		if (Math.hypot(ring.x - at.x, ring.y - at.y) > half) {
			guides.push([ring, at]);
			guideHeights.push(node.height);
		}
		handles.push({
			index: handles.length,
			nodeId: node.id,
			segmentId,
			node: centerline[0],
			handle: pointAlong(centerline, reach),
			height: height(atStart ? reach : span.total - reach),
			dir: directionAlong(centerline, reach),
			centerline
		});
	}
	return { handles, guides, guideHeights };
}

export function setbackHandleAt(
	editor: Editor,
	pointer: (height: number) => { x: number; z: number }
) {
	const scale = editor.sceneManager.worldPerPixel();
	let best: SetbackHandle | null = null;
	let bestDistance = Infinity;
	for (const handle of editor.currentTaperHandles) {
		const { x: worldX, z: worldZ } = pointer(handle.height);
		if (!hitsHandle(TAPER_HANDLE, handle.handle, handle.dir, worldX, worldZ, scale)) continue;
		const distance = Math.hypot(handle.handle.x - worldX, handle.handle.y - worldZ);
		// Nearer the node than the handle: that's the node.
		const toNode = Math.hypot(handle.node.x - worldX, handle.node.y - worldZ);
		if (toNode < distance) continue;
		if (distance < bestDistance) {
			bestDistance = distance;
			best = handle;
		}
	}
	return best;
}

export function dragSetback(
	editor: Editor,
	handle: SetbackHandle,
	worldX: number,
	worldZ: number,
	every: boolean
) {
	const points = handle.centerline;
	let accumulated = 0;
	let bestArc = 0;
	let bestDistance = Infinity;
	for (let i = 1; i < points.length; i++) {
		const ax = points[i - 1].x;
		const ay = points[i - 1].y;
		const dx = points[i].x - ax;
		const dy = points[i].y - ay;
		const lengthSq = dx * dx + dy * dy;
		const t =
			lengthSq > 0
				? Math.max(0, Math.min(1, ((worldX - ax) * dx + (worldZ - ay) * dy) / lengthSq))
				: 0;
		const distance = Math.hypot(ax + dx * t - worldX, ay + dy * t - worldZ);
		if (distance < bestDistance) {
			bestDistance = distance;
			bestArc = accumulated + t * Math.sqrt(lengthSq);
		}
		accumulated += Math.sqrt(lengthSq);
	}
	const node = editor.graph.nodes.get(handle.nodeId);
	if (!node) return;
	// Shift uses the tightest common limit. Clamp individually only when the ranges are disjoint.
	const limits = editor.roadRenderer.taperLimits(node.id);
	const setbacks = { ...node.junction?.setbacks };
	const roads = every ? editor.currentTaperHandles.map((h) => h.segmentId) : [handle.segmentId];
	const range = (ids: string[]) => ({
		min: Math.max(0, ...ids.map((id) => limits?.get(id)?.min ?? 0)),
		max: Math.min(...ids.map((id) => limits?.get(id)?.max ?? Infinity))
	});
	const shared = range(roads);
	for (const road of roads) {
		const { min, max } = shared.min <= shared.max ? shared : range([road]);
		setbacks[road] = Math.min(max, Math.max(min, bestArc));
	}
	node.junction = { ...node.junction, setbacks };
}
