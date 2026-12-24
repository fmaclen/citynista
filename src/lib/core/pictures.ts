import type { Pt } from '../road-model/model';
import type { PictureData } from './types';

const LEAST_WIDTH = 1;
const DEGREE = Math.PI / 180;

export const heightOf = (p: PictureData) => p.width / p.aspect;

function turned(x: number, y: number, degrees = 0): Pt {
	const [c, s] = [Math.cos(degrees * DEGREE), Math.sin(degrees * DEGREE)];
	return { x: x * c - y * s, y: x * s + y * c };
}

// Clockwise from the picture's own top left, `out` metres beyond its edges.
export function cornersOf(p: PictureData, out = 0): Pt[] {
	const [w, h] = [p.width / 2 + out, heightOf(p) / 2 + out];
	const corners = [
		[-w, -h],
		[w, -h],
		[w, h],
		[-w, h]
	];
	return corners.map((corner) => {
		const { x, y } = turned(corner[0], corner[1], p.angle);
		return { x: p.x + x, y: p.y + y };
	});
}

export function coversPoint(p: PictureData, at: Pt) {
	const { x, y } = turned(at.x - p.x, at.y - p.y, -(p.angle ?? 0));
	return Math.abs(x) <= p.width / 2 && Math.abs(y) <= heightOf(p) / 2;
}

// The one on top: those shown over the roads, then the newest. Locked ones are
// passed over, unless looking for just those.
export function pictureAt(pictures: Iterable<PictureData>, at: Pt, locked = false) {
	const under = [...pictures].reverse().filter((p) => !!p.locked === locked && coversPoint(p, at));
	return under.find((p) => p.over) ?? under[0] ?? null;
}

// Stretch a picture while the spot `about` stays where it is.
export function resize(p: PictureData, width: number, about: Pt) {
	const by = Math.max(LEAST_WIDTH, width) / p.width;
	p.x = about.x + (p.x - about.x) * by;
	p.y = about.y + (p.y - about.y) * by;
	p.width *= by;
}

// Pull one corner to the pointer, along the diagonal from the opposite one.
export function pullCorner(p: PictureData, corner: number, to: Pt) {
	const corners = cornersOf(p);
	const [from, about] = [corners[corner], corners[(corner + 2) % 4]];
	const [dx, dy] = [from.x - about.x, from.y - about.y];
	const by = ((to.x - about.x) * dx + (to.y - about.y) * dy) / (dx * dx + dy * dy);
	resize(p, p.width * by, about);
}

// The way from a picture's middle to a spot, in degrees clockwise.
export const bearing = (p: PictureData, at: Pt) => Math.atan2(at.y - p.y, at.x - p.x) / DEGREE;

// Turn a picture about its middle, to a multiple of `step` from -180° to 180°.
export function turn(p: PictureData, degrees: number, step = 0.1) {
	const angle = Math.round(degrees / step) * step;
	p.angle = Number((angle - 360 * Math.ceil((angle - 180) / 360)).toFixed(1));
}
