import type { ModeHandlers } from './types';
import type { Editor } from '../editor.svelte';
import { pickAt } from './picking';
import { createMarquee } from './marquee';
import { DANGER_COLOR } from '../rendering/editor-palette';

export function setupBulldozeMode(editor: Editor): ModeHandlers {
	const marquee = createMarquee(editor, DANGER_COLOR, 0.4);

	const demolishSelection = () => {
		if (!editor.selectedNodes.size && !editor.selectedSegments.size && !editor.selectedCrosswalk)
			return;
		editor.deleteSelected();
	};

	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0) return;
		if (event.altKey) return;

		const worldPos = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		const { node, crosswalk, segment } = pickAt(editor, worldPos.x, worldPos.z);

		if (node || crosswalk || segment) {
			editor.clearSelection();
			if (node) editor.selectNode(node.id);
			if (crosswalk) editor.selectCrosswalk(crosswalk.key);
			if (segment) editor.selectSegment(segment.id);
			demolishSelection();
			return;
		}

		marquee.begin(event.clientX, event.clientY);
	};

	const onMouseMove = (event: MouseEvent) => {
		if (marquee.active) {
			marquee.update(event.clientX, event.clientY);
			return;
		}

		const worldPos = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		const { node, crosswalk, segment } = pickAt(editor, worldPos.x, worldPos.z);
		return editor.hover(node?.id ?? null, segment?.id ?? null, crosswalk?.key ?? null);
	};

	const onMouseUp = (event: MouseEvent) => {
		if (!marquee.active) return;

		marquee.update(event.clientX, event.clientY);
		const contents = marquee.contents();
		marquee.end();

		editor.clearSelection();
		editor.addSelection(contents.nodeIds, contents.segmentIds);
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
