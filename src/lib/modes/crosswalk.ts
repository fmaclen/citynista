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
import { mix, offsetPoint, project } from '../road-model/geometry';
import { TAPER_HANDLE, hitsHandle } from '../rendering/handle-shapes';

// A crosswalk in Select, either kind the same way (drawnCrosswalks in
// core/crosswalks.ts): pressed, it is held by where on its road it was
// grabbed, and dragged it slides along its road with the pointer, stopping
// where its road leaves no room and at the crosswalks beside it (slideTo).
// Selected, it carries a width handle at the middle of each edge across its
// road, pointing out along it: dragged, that edge follows the pointer and
// the other stays put (sizeTo), never narrower than the sidewalks and
// footpaths it meets (leastDepth). A mouth zebra, not one of the drawn
// crosswalks, has none.

export interface CrosswalkGrab {
	key: string;
	// Its middle less the pointer, along its road, at the press.
	offset: number;
}

// How far along crosswalk `cw`'s road, as built, the pointer is.
function pointerAlong(editor: Editor, cw: DrawnCrosswalk, x: number, z: number) {
	const path = editor.roadRenderer.derived?.roadsById.get(cw.road)?.path;
	return path ? project(path, { x, y: z }).s : cw.along;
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
	// No longer the one selected, it stays where it is.
	if (editor.selectedCrosswalk !== grab.key) return;
	const cw = drawnCrosswalks(derived).find((c) => c.key === grab.key);
	if (!derived || !cw) return;
	const along = slideTo(derived, cw, pointerAlong(editor, cw, x, z) + grab.offset);
	placeCrosswalk(editor.graph, derived, cw, along);
}

// The selected crosswalk's width handles: its edge ahead along its road
// (`side` 1) and behind (-1), each arrow just outside its edge, a fixed
// distance on screen, so none of it lies on the stripes, which stay the
// crosswalk's to slide, and the two never overlap however narrow it shows.
export function widthHandles(editor: Editor) {
	const key = editor.mode === 'select' && editor.selectedCrosswalk;
	const cw = key && drawnCrosswalks(editor.roadRenderer.derived).find((c) => c.key === key);
	if (!cw) return [];
	const [c0, c1, c2, c3] = cw.corners;
	const [ahead, behind] = [mix(c0, c1, 0.5), mix(c2, c3, 0.5)];
	const l = Math.hypot(ahead.x - behind.x, ahead.y - behind.y) || 1;
	const dir = { x: (ahead.x - behind.x) / l, y: (ahead.y - behind.y) / l };
	const out = (TAPER_HANDLE.along + 2) * editor.sceneManager.worldPerPixel();
	return [
		{ key: cw.key, side: 1 as const, at: offsetPoint(ahead, dir, out), dir },
		{
			key: cw.key,
			side: -1 as const,
			at: offsetPoint(behind, dir, -out),
			dir: { x: -dir.x, y: -dir.y }
		}
	];
}

// The width handle under the pointer, by its place among those shown.
export function widthHandleAt(editor: Editor, x: number, z: number) {
	const scale = editor.sceneManager.worldPerPixel();
	const index = widthHandles(editor).findIndex((h) =>
		hitsHandle(TAPER_HANDLE, h.at, h.dir, x, z, scale)
	);
	return index < 0 ? null : index;
}

// Width handle `index` pressed: its crosswalk, its side, and its edge less
// the pointer along the road.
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
