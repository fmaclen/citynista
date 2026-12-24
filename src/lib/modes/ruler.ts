import type { Editor } from '../editor.svelte';

const GRAB_PX = 12;
const DRAG_PX = 4;

// Marks the two ends of something in a picture. Click each of them, or drag from
// one to the other. Both can be dragged again until the length is set.
export function createRuler(editor: Editor) {
	let held: number | null = null;
	let start = { x: 0, y: 0 };
	const ends = () => editor.measuring ?? [];
	const dragged = (event: MouseEvent) =>
		Math.hypot(event.clientX - start.x, event.clientY - start.y) > DRAG_PX;
	const endAt = (event: MouseEvent) =>
		ends().findIndex(({ x, y }) => {
			const at = editor.sceneManager.worldToScreen(x, y);
			return Math.hypot(event.clientX - at.x, event.clientY - at.y) <= GRAB_PX;
		});

	return {
		press(event: MouseEvent) {
			start = { x: event.clientX, y: event.clientY };
			const end = endAt(event);
			held = end;
			if (end >= 0) return;
			const from = ends().length < 2 ? ends() : [];
			held = from.length;
			editor.measure([...from, editor.pointed(event)]);
		},
		move(event: MouseEvent) {
			const at = editor.pointed(event);
			editor.sceneManager.setCursor(endAt(event) >= 0 ? 'move' : 'crosshair');
			if (ends().length === 1) {
				if (held === null || dragged(event)) editor.measure(ends(), at);
			} else if (held !== null) editor.measure(ends().map((end, i) => (i === held ? at : end)));
		},
		release(event: MouseEvent) {
			if (held !== null && ends().length === 1 && dragged(event))
				editor.measure([...ends(), editor.pointed(event)]);
			held = null;
		}
	};
}
