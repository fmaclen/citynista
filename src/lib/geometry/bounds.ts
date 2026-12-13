import type { Pt } from '../road-model/model';

export function bounds(pts: Pt[]) {
	let x0 = Infinity,
		y0 = Infinity,
		x1 = -Infinity,
		y1 = -Infinity;
	for (const { x, y } of pts) {
		x0 = Math.min(x0, x);
		x1 = Math.max(x1, x);
		y0 = Math.min(y0, y);
		y1 = Math.max(y1, y);
	}
	return { x0, x1, y0, y1 };
}

export type Box = ReturnType<typeof bounds>;
export const overlaps = (a: Box, b: Box, pad = 0) =>
	a.x0 <= b.x1 + pad && a.x1 + pad >= b.x0 && a.y0 <= b.y1 + pad && a.y1 + pad >= b.y0;

export function extend(box: Box, other: Box) {
	box.x0 = Math.min(box.x0, other.x0);
	box.y0 = Math.min(box.y0, other.y0);
	box.x1 = Math.max(box.x1, other.x1);
	box.y1 = Math.max(box.y1, other.y1);
}
