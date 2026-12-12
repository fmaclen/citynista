// Small Clipper wrappers for the road model: world metres in, integer millimetres
// inside Clipper.

import ClipperLib from 'clipper-lib';
import type { Path, Paths, PolyNode } from 'clipper-lib';
import type { Pt } from './model';
import { work } from './work';

// Signed area of a ring in square metres, positive wound positively.
const signedArea = (ring: Pt[]) =>
	ring.reduce((s, p, i) => {
		const q = ring[(i + 1) % ring.length];
		return s + (p.x * q.y - q.x * p.y) / 2;
	}, 0);

const SCALE = 1000;

export type { Path, Paths };

// A closed ring, wound positively, so overlapping rings always add up under
// the nonzero fill rule instead of cancelling out.
export const toPath = (points: Pt[]): Path => {
	const path = points.map((p) => ({ X: Math.round(p.x * SCALE), Y: Math.round(p.y * SCALE) }));
	return ClipperLib.Clipper.Area(path) < 0 ? path.reverse() : path;
};

export const fromPath = (path: Path): Pt[] => path.map((q) => ({ x: q.X / SCALE, y: q.Y / SCALE }));

function run(type: number, subject: Paths, clip: Paths): Paths {
	work.cuts++;
	const clipper = new ClipperLib.Clipper();
	clipper.AddPaths(subject, ClipperLib.PolyType.ptSubject, true);
	if (clip.length > 0) clipper.AddPaths(clip, ClipperLib.PolyType.ptClip, true);
	const out: Paths = [];
	clipper.Execute(
		type,
		out,
		ClipperLib.PolyFillType.pftNonZero,
		ClipperLib.PolyFillType.pftNonZero
	);
	return out;
}

export const union = (paths: Paths) =>
	paths.length ? run(ClipperLib.ClipType.ctUnion, paths, []) : [];
// Many small line pieces are tested against the same junction. A disjoint
// bounding box rules out a cut without constructing a polygon clipper.
function disjoint(a: Path, b: Path) {
	let x0 = Infinity,
		y0 = Infinity,
		x1 = -Infinity,
		y1 = -Infinity;
	for (const p of a) {
		x0 = Math.min(x0, p.X);
		x1 = Math.max(x1, p.X);
		y0 = Math.min(y0, p.Y);
		y1 = Math.max(y1, p.Y);
	}
	let left = true,
		right = true,
		above = true,
		below = true;
	for (const p of b) {
		left &&= p.X < x0;
		right &&= p.X > x1;
		above &&= p.Y < y0;
		below &&= p.Y > y1;
		if (!(left || right || above || below)) return false;
	}
	return true;
}
export function intersect(a: Paths, b: Paths): Paths {
	if (!a.length || !b.length) return [];
	if (a.length === 1 && b.length === 1 && disjoint(a[0], b[0])) return [];
	return run(ClipperLib.ClipType.ctIntersection, a, b);
}
export const subtract = (a: Paths, b: Paths) =>
	a.length ? (b.length ? run(ClipperLib.ClipType.ctDifference, a, b) : a) : [];

export function offset(paths: Paths, delta: number): Paths {
	if (paths.length === 0) return [];
	work.cuts++;
	const o = new ClipperLib.ClipperOffset(2, 0.05 * SCALE);
	o.AddPaths(paths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
	const out: Paths = [];
	o.Execute(out, delta * SCALE);
	return out;
}

// Shrunk by `d` with mitred corners (squared past twice `d`), so every point
// left lies at least `d` inside: a round join's chords would cut corners.
export function inset(paths: Paths, d: number): Paths {
	if (paths.length === 0) return [];
	work.cuts++;
	const o = new ClipperLib.ClipperOffset(2, 0.05 * SCALE);
	o.AddPaths(paths, ClipperLib.JoinType.jtMiter, ClipperLib.EndType.etClosedPolygon);
	const out: Paths = [];
	o.Execute(out, -d * SCALE);
	return out;
}

// Dilate then erode: fills gaps and notches narrower than 2r.
export const close = (paths: Paths, r: number) => offset(offset(paths, r), -r);
// Erode then dilate: removes parts thinner than 2r and rounds corners.
export const open = (paths: Paths, r: number) => offset(offset(paths, -r), r);

// Signed area in square metres (sign follows ring orientation).
export const area = (path: Path) => ClipperLib.Clipper.Area(path) / (SCALE * SCALE);

const contains = (path: Path, p: Pt) =>
	ClipperLib.Clipper.PointInPolygon(
		{ X: Math.round(p.x * SCALE), Y: Math.round(p.y * SCALE) },
		path
	) !== 0;

// Whether a point is inside a set of rings, holes respected (nonzero).
export function inside(paths: Paths, p: Pt) {
	let winding = 0;
	for (const path of paths) {
		if (!contains(path, p)) continue;
		winding += area(path) > 0 ? 1 : -1;
	}
	return winding !== 0;
}

interface Polygon {
	outer: Pt[];
	holes: Pt[][];
}

// Pieces of a set of rings ready to triangulate, grown by `grow` metres
// first (negative shrinks). THREE.ShapeGeometry's earcut intermittently
// mis-triangulates polygons with holes, so every holed polygon is cut into
// simply connected pieces: sliced across at each hole.
function toPolygons(paths: Paths, grow: number, slices = 4, strict = false): Polygon[] {
	if (paths.length === 0) return [];
	const grown = grow ? offset(paths, grow) : paths;
	const out: Polygon[] = [];
	for (const polygon of polygonsOf(grown.length ? grown : paths, strict))
		slice(polygon, slices, strict, out);
	return out;
}

// A spike thinner than this has no width: a tenth of clipper's grid.
const NO_WIDTH = 1e-4;

// A ring less its spikes of no width: each corner where it turns straight
// back along the edge it came by. Clipper leaves one where two edges meant to
// coincide round a hair apart (a median's side and its strip's), running out
// along the edge and back, and a ring with one touches itself. So does a
// sliver whose two sides toRings puts back on one exact point; and a point
// put back on the one after it goes too.
function unspiked(ring: Pt[]) {
	const pts = [...ring];
	// Round the ring until every corner has been passed with none removed.
	for (let i = 0, sound = 0; sound < pts.length && pts.length > 3; i = (i + 1) % pts.length) {
		const n = pts.length;
		const [a, b, c] = [pts[(i + n - 1) % n], pts[i], pts[(i + 1) % n]];
		const [u, v] = [
			{ x: a.x - b.x, y: a.y - b.y },
			{ x: c.x - b.x, y: c.y - b.y }
		];
		// How far the shorter edge's end lies off the longer edge.
		const long = Math.max(Math.hypot(u.x, u.y), Math.hypot(v.x, v.y)) || 1;
		const width = Math.abs(u.x * v.y - u.y * v.x) / long;
		if ((u.x * v.x + u.y * v.y > 0 && width < NO_WIDTH) || (v.x === 0 && v.y === 0)) {
			pts.splice(i, 1);
			// The corner before it next.
			i = (i + n - 3) % (n - 1);
			sound = 0;
		} else sound++;
	}
	return pts;
}

// The only way a clipper result becomes a description's rings (description.ts):
// each strictly simple (not even touching itself), wound positively, with no
// holes, sliced away as toPolygons does but until none is left. A hole it
// could not slice away is dropped, its ring left covering it, and a point of
// that ring added to `faults`: the caller's list, which it hands on with its
// description (`faults` there) for checks.ts to report.
//
// Points of `exact` (where something else's exact edges end) that the grid
// put a hair off are put back exactly: in place of a ring's point within
// NEAR of one, or into the edge one lies on, where clipper dropped it as
// collinear.
export function toRings(paths: Paths, faults: Pt[], grow = 0, exact: Pt[] = []): Pt[][] {
	const rings = toPolygons(paths, grow, 12, true).map((polygon) => {
		if (polygon.holes.length) faults.push(polygon.outer[0]);
		return polygon.outer;
	});
	const near = (p: Pt) => exact.find((e) => Math.hypot(e.x - p.x, e.y - p.y) < NEAR);
	const placed = new Set(rings.flat().flatMap((p) => near(p) ?? []));
	const rest = exact.filter((e) => !placed.has(e));
	const put = (ring: Pt[]) =>
		ring.flatMap((p, i) => {
			const q = ring[(i + 1) % ring.length];
			const [dx, dy] = [q.x - p.x, q.y - p.y];
			const l2 = dx * dx + dy * dy || 1;
			const on = rest
				.map((e) => ({ e, t: ((e.x - p.x) * dx + (e.y - p.y) * dy) / l2 }))
				.filter(
					({ e, t }) => t > 0 && t < 1 && Math.hypot(p.x + dx * t - e.x, p.y + dy * t - e.y) < NEAR
				)
				.sort((a, b) => a.t - b.t)
				.map(({ e }) => e);
			return [near(p) ?? p, ...on];
		});
	return (
		rings
			.map((ring) => unspiked(exact.length ? put(ring) : ring))
			// A speck put back with no area left, or wound back on itself, goes.
			.filter((ring) => signedArea(ring) > 0)
	);
}

// Half of clipper's grid, and a little.
const NEAR = 0.0015;

// Outer rings with their holes (islands inside holes come out on their own).
function polygonsOf(paths: Paths, strict: boolean): Polygon[] {
	work.cuts++;
	const clipper = new ClipperLib.Clipper();
	clipper.StrictlySimple = strict;
	clipper.AddPaths(paths, ClipperLib.PolyType.ptSubject, true);
	const tree = new ClipperLib.PolyTree();
	clipper.Execute(
		ClipperLib.ClipType.ctUnion,
		tree,
		ClipperLib.PolyFillType.pftNonZero,
		ClipperLib.PolyFillType.pftNonZero
	);
	const out: Polygon[] = [];
	const visit = (outer: PolyNode) => {
		const polygon: Polygon = { outer: fromPath(outer.Contour()), holes: [] };
		for (const hole of outer.Childs()) {
			polygon.holes.push(fromPath(hole.Contour()));
			for (const island of hole.Childs()) visit(island);
		}
		out.push(polygon);
	};
	for (const child of tree.Childs()) visit(child);
	return out;
}

// Slices `left` more times at most.
function slice(polygon: Polygon, left: number, strict: boolean, out: Polygon[]) {
	if (polygon.holes.length === 0 || left <= 0) {
		out.push(polygon);
		return;
	}
	const xs = polygon.outer.map((p) => p.x);
	const ys = polygon.outer.map((p) => p.y);
	const [x0, x1] = [Math.min(...xs) - 1, Math.max(...xs) + 1];
	const mid = (ring: Pt[]) => ring.reduce((s, p) => s + p.y, 0) / ring.length;
	const cuts = [...new Set(polygon.holes.map(mid))].sort((a, b) => a - b);
	const bounds = [Math.min(...ys) - 1, ...cuts, Math.max(...ys) + 1];
	const rings = [toPath(polygon.outer), ...polygon.holes.map((h) => toPath(h).reverse())];
	for (let i = 0; i < bounds.length - 1; i++) {
		if (bounds[i + 1] - bounds[i] < 0.001) continue;
		const slab = toPath([
			{ x: x0, y: bounds[i] },
			{ x: x1, y: bounds[i] },
			{ x: x1, y: bounds[i + 1] },
			{ x: x0, y: bounds[i + 1] }
		]);
		for (const piece of polygonsOf(intersect(rings, [slab]), strict))
			slice(piece, left - 1, strict, out);
	}
}
