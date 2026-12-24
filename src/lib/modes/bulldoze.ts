import type { ModeHandlers } from './types';
import type { Editor } from '../editor.svelte';
import { pictureAt } from '../core/pictures';
import { pickAt, roadPoint } from './picking';
import { createMarquee } from './marquee';
import { DANGER_COLOR } from '../rendering/editor-palette';

const CLICK_PX = 4;

export function setupBulldozeMode(editor: Editor): ModeHandlers {
	const marquee = createMarquee(editor, DANGER_COLOR, 0.4);
	let pressed: { x: number; y: number } | null = null;
	const under = (event: MouseEvent) =>
		pictureAt(editor.graph.pictures.values(), editor.pointed(event));

	const demolishSelection = () => {
		if (
			!editor.selectedNodes.size &&
			!editor.selectedSegments.size &&
			!editor.selectedCrosswalk &&
			!editor.selectedPictures.size
		)
			return;
		editor.deleteSelected();
	};

	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0) return;
		if (event.altKey) return;

		const worldPos = roadPoint(editor, event);
		const { node, crosswalk, segment } = pickAt(editor, worldPos.x, worldPos.z, worldPos.height);

		if (node || crosswalk || segment) {
			editor.clearSelection();
			if (node) editor.selectNode(node.id);
			if (crosswalk) editor.selectCrosswalk(crosswalk.key);
			if (segment) editor.selectSegment(segment.id);
			demolishSelection();
			return;
		}

		pressed = { x: event.clientX, y: event.clientY };
		marquee.begin(event.clientX, event.clientY);
	};

	const onMouseMove = (event: MouseEvent) => {
		if (marquee.active) {
			marquee.update(event.clientX, event.clientY);
			return;
		}

		const worldPos = roadPoint(editor, event);
		const { node, crosswalk, segment } = pickAt(editor, worldPos.x, worldPos.z, worldPos.height);
		const picture = node || crosswalk || segment ? null : under(event);
		const changed = editor.setHoveredPicture(picture?.id ?? null);
		return editor.hover(node?.id ?? null, segment?.id ?? null, crosswalk?.key ?? null) || changed;
	};

	const onMouseUp = (event: MouseEvent) => {
		if (!marquee.active) return;

		marquee.update(event.clientX, event.clientY);
		const contents = marquee.contents();
		marquee.end();

		editor.clearSelection();
		editor.addSelection(contents.nodeIds, contents.segmentIds);
		// A click takes a picture. Dragging over the roads on it leaves it alone.
		const still =
			pressed && Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) < CLICK_PX;
		const picture = still ? under(event) : null;
		if (picture) editor.selectPictures([picture.id]);
		demolishSelection();
	};

	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Escape') {
			editor.mode = 'select';
		}
	};

	const cleanup = () => {
		editor.setHoveredNode(null);
		editor.setHoveredCrosswalk(null);
		editor.setHoveredSegment(null);
		marquee.dispose();
	};

	return {
		onMouseDown,
		onMouseMove,
		onMouseUp,
		onKeyDown,
		cleanup
	};
}
