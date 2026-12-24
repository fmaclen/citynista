import { cornersOf, coversPoint } from '../core/pictures';
import type { Editor, HandleRef } from '../editor.svelte';
import { HANDLE_HIT_SLACK_PX } from '../rendering/editor-palette';
import { CORNER_PX } from '../rendering/picture-renderer';

// How far outside a corner a press still turns the picture.
const TURN_PX = 28;

const cornersOnScreen = (editor: Editor) => {
	const picture = editor.heldPicture();
	return picture
		? cornersOf(picture).map(({ x, y }) => editor.sceneManager.worldToScreen(x, y))
		: [];
};

// What a press takes hold of on the one selected picture: a corner to size it,
// or the space just outside one to turn it.
export function pictureHandleAt(editor: Editor, event: MouseEvent): HandleRef | null {
	const far = cornersOnScreen(editor).map(({ x, y, behind }) =>
		behind ? Infinity : Math.hypot(event.clientX - x, event.clientY - y)
	);
	if (!far.length) return null;
	const index = far.indexOf(Math.min(...far));
	if (far[index] <= CORNER_PX / Math.SQRT2 + HANDLE_HIT_SLACK_PX) return { kind: 'corner', index };
	const outside = !coversPoint(editor.heldPicture()!, editor.pointed(event));
	return far[index] <= TURN_PX && outside ? { kind: 'turn', index } : null;
}

const RESIZE = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'];

// An arc with an arrow at each end, bowed towards `degrees` on the screen.
function turnCursor(degrees: number) {
	const arc = 'M5 15.5a7.5 7.5 0 0 1 14 0M3.7 11.7 5 15.5l3.5-1.9M20.3 11.7 19 15.5l-3.5-1.9';
	const line = (colour: string, width: number) =>
		`<path d="${arc}" stroke="${colour}" stroke-width="${width}"/>`;
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" fill="none" stroke-linecap="round" stroke-linejoin="round"><g transform="rotate(${Math.round(degrees) + 90} 12 12)">${line('white', 4.5)}${line('black', 1.75)}</g></svg>`;
	return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 12 12, grab`;
}

// The pointer over a handle, turned to match how the picture lies on the screen.
export function pictureCursor(editor: Editor, handle: HandleRef | null) {
	if (handle?.kind !== 'corner' && handle?.kind !== 'turn') return undefined;
	const corners = cornersOnScreen(editor);
	const [at, across] = [corners[handle.index], corners[(handle.index + 2) % 4]];
	const degrees = (Math.atan2(at.y - across.y, at.x - across.x) * 180) / Math.PI;
	if (handle.kind === 'turn') return turnCursor(degrees);
	return RESIZE[(Math.round(degrees / 45) + 4) % 4];
}
