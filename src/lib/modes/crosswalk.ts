import type { Editor } from '../editor.svelte';
import {
	drawnCrosswalks,
	leastDepth,
	metWidths,
	placeCrosswalk,
	sizeTo,
	slideTo,
	type DrawnCrosswalk,
	type PickedCrosswalk
} from '../core/crosswalks';
import { mix, offsetPoint, projectAlong } from '../road-model/geometry';
import { TAPER_HANDLE, hitsHandle } from '../rendering/handle-shapes';

export interface CrosswalkGrab {
	key: string;
	offset: number;
}

function pointerAlong(editor: Editor, cw: DrawnCrosswalk, x: number, z: number) {
	const path = editor.roadRenderer.derived?.roadsById.get(cw.road)?.path;
	return path ? projectAlong(path, { x, y: z }) : cw.along;
}

// Crosswalk `picked` pressed: its key, and its middle less the pointer
// along its road. A mouth zebra, not among the drawn crosswalks, never
// moves (dragCrosswalk finds none).
export function grabCrosswalk(editor: Editor, picked: PickedCrosswalk, x: number, z: number) {
	const cw = drawnCrosswalks(editor.roadRenderer.derived).find((c) => c.key === picked.key);
	return { key: picked.key, offset: cw ? cw.along - pointerAlong(editor, cw, x, z) : 0 };
}

export function dragCrosswalk(editor: Editor, grab: CrosswalkGrab, x: number, z: number) {
	const derived = editor.roadRenderer.derived;
	if (editor.selectedCrosswalk !== grab.key) return;
	const cw = drawnCrosswalks(derived).find((c) => c.key === grab.key);
	if (!derived || !cw) return;
	const along = slideTo(derived, cw, pointerAlong(editor, cw, x, z) + grab.offset);
	placeCrosswalk(editor.graph, derived, cw, along);
}

export function widthHandles(editor: Editor) {
	const key = editor.mode === 'select' && editor.selectedCrosswalk;
	const cw = key && drawnCrosswalks(editor.roadRenderer.derived).find((c) => c.key === key);
	if (!cw) return [];
	const [c0, c1, c2, c3] = cw.corners;
	const [ahead, behind] = [mix(c0, c1, 0.5), mix(c2, c3, 0.5)];
	const l = Math.hypot(ahead.x - behind.x, ahead.y - behind.y) || 1;
	const dir = { x: (ahead.x - behind.x) / l, y: (ahead.y - behind.y) / l };
	const out = (TAPER_HANDLE.along + 2) * editor.sceneManager.worldPerPixel();
	const height = editor.crosswalkSurface(cw);
	return [
		{ key: cw.key, side: 1 as const, at: offsetPoint(ahead, dir, out), dir },
		{
			key: cw.key,
			side: -1 as const,
			at: offsetPoint(behind, dir, -out),
			dir: { x: -dir.x, y: -dir.y }
		}
	].map((handle, index) => ({ ...handle, index, height: height(handle.at) }));
}

export function widthHandleAt(
	editor: Editor,
	pointer: (height: number) => { x: number; z: number }
) {
	const scale = editor.sceneManager.worldPerPixel();
	return widthHandles(editor).find((h) => {
		const { x, z } = pointer(h.height);
		return hitsHandle(TAPER_HANDLE, h.at, h.dir, x, z, scale);
	});
}

export function grabWidth(editor: Editor, index: number, x: number, z: number) {
	const { key, side } = widthHandles(editor)[index];
	const cw = drawnCrosswalks(editor.roadRenderer.derived).find((c) => c.key === key)!;
	const edge = cw.along + (side * cw.depth) / 2;
	return { key, side, offset: edge - pointerAlong(editor, cw, x, z) };
}

export function dragWidth(
	editor: Editor,
	grab: ReturnType<typeof grabWidth>,
	x: number,
	z: number
) {
	const derived = editor.roadRenderer.derived;
	if (editor.selectedCrosswalk !== grab.key) return;
	const cw = drawnCrosswalks(derived).find((c) => c.key === grab.key);
	const road = cw && editor.graph.segments.get(cw.road);
	if (!derived || !cw || !road) return;
	const at = cw.crossing ? { lanes: cw.crossing.lanes } : { node: cw.node };
	const least = leastDepth(metWidths(editor.graph, road, at));
	const s = pointerAlong(editor, cw, x, z) + grab.offset;
	const { along, depth } = sizeTo(derived, cw, grab.side, s, least);
	placeCrosswalk(editor.graph, derived, cw, along, depth);
}
