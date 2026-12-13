// Small Clipper wrappers for the road model: world metres in, integer millimetres
// inside Clipper.

import {
	area as gridArea,
	Clipper64,
	ClipType,
	EndType,
	FillRule,
	inflatePaths,
	JoinType,
	type Path64 as Path,
	type Paths64 as Paths,
	pointInPolygon,
	PointInPolygonResult
} from 'clipper2-ts';
import type { Pt } from './model';
import { work } from './work';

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
	const path = points.map((p) => ({ x: Math.round(p.x * SCALE), y: Math.round(p.y * SCALE) }));
	return gridArea(path) < 0 ? path.reverse() : path;
};

export const fromPath = (path: Path): Pt[] => path.map((q) => ({ x: q.x / SCALE, y: q.y / SCALE }));

function run(type: ClipType, subject: Paths, clip: Paths): Paths {
	work.cuts++;
	const c = new Clipper64();
	c.preserveCollinear = false;
	c.addSubject(subject);
	if (clip.length) c.addClip(clip);
	const out: Paths = [];
	c.execute(type, FillRule.NonZero, out);
	return out;
}

export const union = (paths: Paths) => (paths.length ? run(ClipType.Union, paths, []) : []);
// Many small line pieces are tested against the same junction. A disjoint
// bounding box rules out a cut without constructing a polygon clipper.
function disjoint(a: Path, b: Path) {
	let x0 = Infinity,
		y0 = Infinity,
		x1 = -Infinity,
		y1 = -Infinity;
	for (const p of a) {
		x0 = Math.min(x0, p.x);
		x1 = Math.max(x1, p.x);
		y0 = Math.min(y0, p.y);
		y1 = Math.max(y1, p.y);
	}
	let left = true,
		right = true,
		above = true,
		below = true;
	for (const p of b) {
		left &&= p.x < x0;
		right &&= p.x > x1;
		above &&= p.y < y0;
		below &&= p.y > y1;
		if (!(left || right || above || below)) return false;
	}
	return true;
}
export function intersect(a: Paths, b: Paths): Paths {
	if (!a.length || !b.length) return [];
	if (a.length === 1 && b.length === 1 && disjoint(a[0], b[0])) return [];
	return run(ClipType.Intersection, a, b);
}
export const subtract = (a: Paths, b: Paths) =>
	a.length ? (b.length ? run(ClipType.Difference, a, b) : a) : [];

// Small offsets still need a round join at narrow refuge tips.
export function offset(paths: Paths, delta: number): Paths {
	if (paths.length === 0) return [];
	work.cuts++;
	return inflatePaths(
		paths,
		delta * SCALE,
		JoinType.Round,
		EndType.Polygon,
		2,
		Math.min(0.05, Math.abs(delta) / 4) * SCALE
	);
}

// Shrunk by `d` with mitred corners (squared past twice `d`), so every point
// left lies at least `d` inside: a round join's chords would cut corners.
export function inset(paths: Paths, d: number): Paths {
	if (paths.length === 0) return [];
	work.cuts++;
	return inflatePaths(paths, -d * SCALE, JoinType.Miter, EndType.Polygon, 2);
}

// Dilate then erode: fills gaps and notches narrower than 2r.
export const close = (paths: Paths, r: number) => offset(offset(paths, r), -r);
// Erode then dilate: removes parts thinner than 2r and rounds corners.
export const open = (paths: Paths, r: number) => offset(offset(paths, -r), r);

export const area = (path: Path) => gridArea(path) / (SCALE * SCALE);

const contains = (path: Path, p: Pt) =>
	pointInPolygon({ x: Math.round(p.x * SCALE), y: Math.round(p.y * SCALE) }, path) !==
	PointInPolygonResult.IsOutside;

export function inside(paths: Paths, p: Pt) {
	let winding = 0;
	for (const path of paths) {
		if (!contains(path, p)) continue;
		winding += area(path) > 0 ? 1 : -1;
	}
	return winding !== 0;
}

// A spike thinner than this has no width: a tenth of clipper's grid.
const NO_WIDTH = 1e-4;

function unspiked(pts: Pt[]) {
	for (let i = 0, sound = 0; sound < pts.length && pts.length > 3; i = (i + 1) % pts.length) {
		const n = pts.length;
		const [a, b, c] = [pts[(i + n - 1) % n], pts[i], pts[(i + 1) % n]];
		const ux = a.x - b.x,
			uy = a.y - b.y;
		const vx = c.x - b.x,
			vy = c.y - b.y;
		const spike =
			ux * vx + uy * vy > 0 &&
			Math.abs(ux * vy - uy * vx) < NO_WIDTH * Math.max(Math.hypot(ux, uy), Math.hypot(vx, vy));
		if (spike || (vx === 0 && vy === 0)) {
			pts.splice(i, 1);
			// The corner before it next.
			i = (i + n - 3) % (n - 1);
			sound = 0;
		} else sound++;
	}
	return pts;
}

// Split holes into simple, positive rings and report unsplittable ones in faults.
// Restore exact seam vertices lost to integer rounding or collinear simplification.
export function toRings(paths: Paths, faults: Pt[], grow = 0, exact: Pt[] = []): Pt[][] {
	const grown = grow ? offset(paths, grow) : [];
	return clippedRings(grown.length ? grown : union(paths), faults, exact);
}

// Clipper's output already has disjoint interiors. Only holes need more cuts.
export function clippedRings(
	paths: Paths,
	faults: Pt[],
	exact: Pt[] = [],
	tolerance = NEAR
): Pt[][] {
	const out: Pt[][] = [];
	slice(paths, 12, out, faults, exact, tolerance);
	return out;
}

function restoreSeams(rings: Pt[][], exact: Pt[], tolerance: number) {
	// Match vertices once across all rings. Only unmatched seams can lie inside an edge.
	const placed = new Set<Pt>();
	const matches = rings.map((ring) =>
		ring.map((p) => {
			for (const e of exact) {
				if (Math.abs(e.x - p.x) >= tolerance || Math.abs(e.y - p.y) >= tolerance) continue;
				if (Math.hypot(e.x - p.x, e.y - p.y) >= tolerance) continue;
				placed.add(e);
				return e;
			}
			return p;
		})
	);
	const rest = exact.filter((e) => !placed.has(e));
	for (let k = 0; k < rings.length; k++) {
		const ring = rings[k];
		const restored = matches[k];
		rings[k] = restored;
		if (!rest.length) continue;
		// Insert backwards so earlier edge indices stay put.
		for (let i = ring.length - 1; i >= 0; i--) {
			const p = ring[i],
				q = ring[(i + 1) % ring.length];
			const x0 = Math.min(p.x, q.x) - tolerance,
				x1 = Math.max(p.x, q.x) + tolerance;
			const y0 = Math.min(p.y, q.y) - tolerance,
				y1 = Math.max(p.y, q.y) + tolerance;
			let on: { e: Pt; t: number }[] | undefined;
			for (const e of rest) {
				if (e.x < x0 || e.x > x1 || e.y < y0 || e.y > y1) continue;
				const dx = q.x - p.x,
					dy = q.y - p.y;
				const t = ((e.x - p.x) * dx + (e.y - p.y) * dy) / (dx * dx + dy * dy || 1);
				if (t > 0 && t < 1 && Math.hypot(p.x + dx * t - e.x, p.y + dy * t - e.y) < tolerance)
					(on ??= []).push({ e, t });
			}
			if (on) restored.splice(i + 1, 0, ...on.sort((a, b) => a.t - b.t).map((v) => v.e));
		}
	}
}

// Allow for rounding on both sides of a seam.
const NEAR = 0.0015;

const TOUCH = 1e-6;

// A contour can touch itself at a vertex. Separate its loops before
// triangulation, keeping the winding so a pinched hole stays empty.
function loops(path: Pt[], out: Pt[][]) {
	const n = path.length;
	if (n < 3) return;
	// Only test vertices in the columns crossed by each edge.
	let left = Infinity,
		right = -Infinity;
	for (const p of path) {
		left = Math.min(left, p.x);
		right = Math.max(right, p.x);
	}
	const scale = (n - 1) / (right - left || 1);
	const column = (x: number) => Math.floor((x - left) * scale);
	const columns: number[][] = [];
	for (let i = 0; i < n; i++) (columns[column(path[i].x)] ??= []).push(i);
	for (let i = 0; i < n; i++) {
		const a = path[i],
			b = path[(i + 1) % n];
		const x0 = Math.min(a.x, b.x),
			x1 = Math.max(a.x, b.x);
		const y0 = Math.min(a.y, b.y),
			y1 = Math.max(a.y, b.y);
		const last = column(x1);
		for (let col = column(x0); col <= last; col++)
			for (const j of columns[col] ?? []) {
				const p = path[j];
				if (p.x < x0 || p.x > x1 || p.y < y0 || p.y > y1 || j === i || j === (i + 1) % n) continue;
				const dx = b.x - a.x,
					dy = b.y - a.y;
				const cross = (p.x - a.x) * dy - (p.y - a.y) * dx;
				if (cross * cross > TOUCH * TOUCH * (dx * dx + dy * dy)) continue;
				const ring = [...path.slice(j), ...path.slice(0, j)];
				const k = (i - j + n) % n;
				loops(ring.slice(0, a.x === p.x && a.y === p.y ? k : k + 1), out);
				loops(b.x === p.x && b.y === p.y ? ring.slice(k + 1) : [p, ...ring.slice(k + 1)], out);
				return;
			}
	}
	out.push(path);
}

// Cut through each hole, keeping any islands inside it. Every slab may
// need its own seam points put back where the cut met a road.
function slice(
	paths: Paths,
	left: number,
	out: Pt[][],
	faults: Pt[],
	exact: Pt[],
	tolerance: number
) {
	if (!paths.length) return;
	const rings = paths.map(fromPath);
	if (exact.length) restoreSeams(rings, exact, tolerance);
	const parts: Pt[][] = [];
	for (const [i, ring] of rings.entries()) {
		// Snapping can flip a thin patch. Only a hole in the input should cut other patches.
		if (exact.length && signedArea(ring) < 0 && gridArea(paths[i]) > 0) continue;
		loops(unspiked(ring), parts);
	}
	const outer: Pt[][] = [],
		holes: Pt[][] = [];
	for (const part of parts) {
		const area = signedArea(part);
		if (area > 0) outer.push(part);
		else if (area < 0) holes.push(part);
	}
	if (!outer.length) return;
	if (!holes.length || !left) {
		out.push(...outer);
		for (const hole of holes) faults.push(hole[0]);
		return;
	}
	const bounds = outer.flat();
	const xs = bounds.map((p) => p.x),
		ys = bounds.map((p) => p.y);
	const x0 = Math.min(...xs) - 1,
		x1 = Math.max(...xs) + 1;
	const mid = (ring: Pt[]) => ring.reduce((sum, p) => sum + p.y, 0) / ring.length;
	const cuts = [Math.min(...ys) - 1, ...new Set(holes.map(mid)), Math.max(...ys) + 1].sort(
		(a, b) => a - b
	);
	for (let i = 1; i < cuts.length; i++) {
		const lo = cuts[i - 1],
			hi = cuts[i];
		const slab = toPath([
			{ x: x0, y: lo },
			{ x: x1, y: lo },
			{ x: x1, y: hi },
			{ x: x0, y: hi }
		]);
		slice(intersect(paths, [slab]), left - 1, out, faults, exact, tolerance);
	}
}
