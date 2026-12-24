import { flushSync } from 'svelte';
import { resize } from './core/pictures';
import { shelve } from './core/shelf';
import type { PictureData } from './core/types';
import type { Editor } from './editor.svelte';
import type { Pt } from './road-model/model';

// About the scale of a map site zoomed in on a few houses. A picture says
// nothing of its own scale, so this is only somewhere to start from.
const METRES_PER_POINT = 0.15;
const GAP = 0.03;

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export const imagesIn = (data: DataTransfer | null) =>
	[...(data?.files ?? [])].filter((file) => file.type.startsWith('image/'));

// Lay the pictures side by side, the first with its middle on `at`.
export async function addPictures(editor: Editor, files: File[], at: Pt) {
	const laid: PictureData[] = [];
	let left: number | null = null;
	editor.saveError = null;
	for (const file of files) {
		const size = await createImageBitmap(file).catch(() => null);
		if (!size) {
			editor.saveError = "This browser can't read that picture";
			continue;
		}
		const image = `image:${unique()}`;
		if (!(await shelve(image, file))) {
			editor.saveError = "Couldn't keep the picture: this browser's storage is full";
			break;
		}
		const width = (size.width / devicePixelRatio) * METRES_PER_POINT;
		left ??= at.x - width / 2;
		const aspect = size.width / size.height;
		laid.push({
			id: `picture-${unique()}`,
			image,
			x: left + width / 2,
			y: at.y,
			width,
			aspect,
			opacity: 1
		});
		left += width * (1 + GAP);
	}
	put(editor, laid);
}

export function pastePictures(editor: Editor, copied: PictureData[], at: Pt) {
	const [first] = copied;
	put(
		editor,
		copied.map((p) => ({
			...p,
			id: `picture-${unique()}`,
			locked: undefined,
			x: p.x - first.x + at.x,
			y: p.y - first.y + at.y
		}))
	);
}

function put(editor: Editor, pictures: PictureData[]) {
	if (!pictures.length) return;
	// Leaving another tool lets go of the selection, so be done with that first.
	editor.mode = 'select';
	flushSync();
	editor.clearSelection();
	for (const picture of pictures) editor.graph.pictures.set(picture.id, picture);
	editor.selectPictures(pictures.map((p) => p.id));
	editor.savePictures();
}

// Change every selected picture. `live` while a control is still being dragged.
export function editPictures(editor: Editor, change: (p: PictureData) => void, live = false) {
	for (const id of editor.selectedPictures) {
		const picture = editor.graph.pictures.get(id);
		if (picture) change(picture);
	}
	editor.refreshPictures();
	if (!live) editor.savePictures();
}

// Stretch the selected picture until its two marked ends are this far apart.
export function setLength(editor: Editor, metres: number) {
	const [a, b] = editor.measuring ?? [];
	if (!a || !b || !(metres > 0)) return;
	const by = metres / Math.hypot(b.x - a.x, b.y - a.y);
	editor.stopMeasuring();
	editPictures(editor, (p) => resize(p, p.width * by, a));
}
