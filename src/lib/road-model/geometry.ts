import { laneSpans } from '../core/lane-types';

import { toPath, toRings, union, type Paths } from './clip';
import type { Ribbon, Ring } from './description';
import type { End, Lane, Pt, Road } from './model';

import { frameAt, travel } from '../geometry/alignment';
export { frameAt, projectAlong, type RoadPath } from '../geometry/alignment';

export function cubic(a: Pt, c1: Pt, c2: Pt, b: Pt, t: number): Pt {
	const u = 1 - t;
	return {
		x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
		y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y
	};
}

export interface LaneSpan {
	lane: Lane;
	// Offsets along the right normal.
	left: number;
	right: number;
}

export function crossSection(road: Road, distance: number): LaneSpan[] {
	const total = road.lanes.reduce((sum, lane) => sum + lane.width, 0);
	return laneSpans(road.lanes, -total / 2 + road.offset + (road.lean ?? 0) * distance);
}

export interface EndFrame {
	p: Pt;
	// Outward tangent of the alignment, perpendicular to the cut.
	out: Pt;
	// Outward tangent of the lanes, including the change in lateral offset.
	run: Pt;
	// Right normal of the drawing direction (lane offsets grow along it).
	n: Pt;
	distance: number;
	spans: LaneSpan[];
}

export function endFrame(road: Road, end: End): EndFrame {
	const { path } = road;
	const distance = end === 'start' ? 0 : path.length;
	const frame = frameAt(path, distance);
	const away = (p: Pt) => (end === 'start' ? p : { x: -p.x, y: -p.y });
	const out = away(frame.t);
	const lean = road.lean ?? 0;
	const run = away(
		travel(frame.t, frame.n, frame.curvature, road.offset + lean * distance, lean).tangent
	);
	return { p: frame.p, out, run, n: frame.n, distance, spans: crossSection(road, distance) };
}

export const offsetPoint = (p: Pt, n: Pt, d: number) => ({ x: p.x + n.x * d, y: p.y + n.y * d });

// Taper lengths are measured along the road per metre of lateral travel.
export const TAPER = {
	ALONG_PER_SHIFT: 6,
	// Metres along per metre of shift: a taper set by hand is never steeper.
	LEAST_ALONG_PER_SHIFT: 4,
	WALK_ALONG_PER_SHIFT: 3,
	LEAST_WALK_ALONG_PER_SHIFT: 1,
	THROUGH_GAP: 0.6,
	// A bend's radius, in half widths of the wider road: higher pulls both
	// roads back further and rounds the bend wider.
	BEND_RADIUS: 1.5,
	// Radians: past this a bend pulls the roads back no further, so a near
	// hairpin stays a tight turn rather than a long loop (2.4 is 137.5°).
	SHARPEST: 2.4,
	// Cosine: two roads whose headings differ by less than about 5.7° (this
	// and closer to 1) run straight on, with no bend.
	STRAIGHT: 0.995,
	SPLIT: 0.5,
	// All layers share the same samples so their edges coincide.
	STEPS: 32,
	EASE: (t: number) => t * t * (3 - 2 * t)
};

const STEP = 1.2;
export const stepsAcross = (chord: number) => Math.max(6, Math.min(48, Math.ceil(chord / STEP)));

export function curveBetween(p0: Pt, inDir: Pt, p3: Pt, outDir: Pt, samples: number) {
	const chord = Math.hypot(p3.x - p0.x, p3.y - p0.y);
	// Arc handles approach a third of the chord as the turn vanishes, giving offset lanes a smooth S.
	const turn = Math.acos(Math.max(-1, Math.min(1, inDir.x * outDir.x + inDir.y * outDir.y)));
	const k = turn < 1e-3 ? chord / 3 : (chord * (2 / 3) * Math.tan(turn / 4)) / Math.sin(turn / 2);
	const p1 = { x: p0.x + inDir.x * k, y: p0.y + inDir.y * k };
	const p2 = { x: p3.x - outDir.x * k, y: p3.y - outDir.y * k };
	const points: Pt[] = [];
	for (let i = 0; i <= samples; i++) points.push(cubic(p0, p1, p2, p3, i / samples));
	return points;
}

export const signedArea = (ring: Pt[]) =>
	ring.reduce((s, p, i) => {
		const q = ring[(i + 1) % ring.length];
		return s + (p.x * q.y - q.x * p.y) / 2;
	}, 0);

export function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt, near = 1e-6) {
	const side = (p: Pt, q: Pt, r: Pt) =>
		((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)) /
		(Math.hypot(q.x - p.x, q.y - p.y) || 1);
	if (Math.max(a.x, b.x) < Math.min(c.x, d.x) || Math.max(c.x, d.x) < Math.min(a.x, b.x))
		return false;
	if (Math.max(a.y, b.y) < Math.min(c.y, d.y) || Math.max(c.y, d.y) < Math.min(a.y, b.y))
		return false;
	// Lines that only meet don't cross: one running on at a slight angle from
	// where the other ends, its first point a float's width off the other's
	// last, touches it. Each end must lie clearly (`near`) on its side.
	const s = [side(c, d, a), side(c, d, b), side(a, b, c), side(a, b, d)];
	if (s.some((v) => Math.abs(v) < near)) return false;
	return s[0] * s[1] < 0 && s[2] * s[3] < 0;
}

function segmentsTouch(a: Pt, b: Pt, c: Pt, d: Pt) {
	const on = (p: Pt, q: Pt, r: Pt) => {
		const [dx, dy] = [q.x - p.x, q.y - p.y];
		const f = Math.max(0, Math.min(1, ((r.x - p.x) * dx + (r.y - p.y) * dy) / (dx * dx + dy * dy)));
		return Math.hypot(p.x + dx * f - r.x, p.y + dy * f - r.y) < 1e-6;
	};
	return on(c, d, a) || on(c, d, b) || on(a, b, c) || on(a, b, d);
}

export function crossesItself(ring: Pt[], touching = false) {
	const n = ring.length;
	const span = (key: 'x' | 'y') =>
		Math.max(...ring.map((p) => p[key])) - Math.min(...ring.map((p) => p[key]));
	const key = span('x') >= span('y') ? 'x' : 'y';
	const edges = ring.map((a, i) => {
		const b = ring[(i + 1) % n];
		return { i, a, b, lo: Math.min(a[key], b[key]), hi: Math.max(a[key], b[key]) };
	});
	edges.sort((u, v) => u.lo - v.lo);
	for (let k = 0; k < n; k++) {
		const u = edges[k];
		for (let m = k + 1; m < n && edges[m].lo <= u.hi; m++) {
			const v = edges[m];
			const gap = Math.abs(u.i - v.i);
			if (gap <= 1 || gap === n - 1) continue;
			if (segmentsCross(u.a, u.b, v.a, v.b, 0.002)) return true;
			if (touching && segmentsTouch(u.a, u.b, v.a, v.b)) return true;
		}
	}
	return false;
}

// Test the renderer’s two triangles independently. A positive quad area can hide an inverted half.
export function folded({ left, right }: Ribbon) {
	for (let i = 1; i < left.length; i++) {
		const [a, b, c, d] = [left[i - 1], left[i], right[i], right[i - 1]];
		if (signedArea([a, b, c]) < -1e-9 || signedArea([a, c, d]) < -1e-9) return true;
	}
	return crossesItself([...left, ...[...right].reverse()]);
}

export function ribbonOf(left: Pt[], right: Pt[], faults: Pt[]): Ribbon | Ring[] {
	const ribbon = { left, right };
	if (!folded(ribbon)) return ribbon;
	const outline = union([toPath([...left, ...[...right].reverse()])]);
	return toRings(toRings(outline, faults).map(toPath), faults, 0.01);
}

export function within(rings: Pt[][], p: Pt) {
	return windingAt(rings.flatMap(edgesOf), p) !== 0;
}

type Edge = [Pt, Pt];
const edgesOf = (ring: Pt[]) => ring.map((c, k): Edge => [c, ring[(k + 1) % ring.length]]);

// How many times edges of rings wind round a point (those level with it are
// enough).
function windingAt(edges: Edge[], p: Pt) {
	let winding = 0;
	for (const [a, b] of edges) {
		const side = (b.x - a.x) * (p.y - a.y) - (p.x - a.x) * (b.y - a.y);
		if (a.y <= p.y && b.y > p.y && side > 0) winding++;
		else if (a.y > p.y && b.y <= p.y && side < 0) winding--;
	}
	return winding;
}

// Bucket edges by height so each line segment tests only nearby edges.
function stripsOf(rings: Pt[][]) {
	const edges = rings.flatMap(edgesOf);
	const ys = edges.map(([c]) => c.y);
	const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
	const n = Math.max(1, Math.ceil(edges.length / 2));
	const h = (y1 - y0) / n || 1;
	const row = (y: number) => Math.max(0, Math.min(n - 1, Math.floor((y - y0) / h)));
	const strips: Edge[][] = Array.from({ length: n }, () => []);
	for (const e of edges)
		for (let i = row(Math.min(e[0].y, e[1].y)); i <= row(Math.max(e[0].y, e[1].y)); i++)
			strips[i].push(e);
	const level = (ya: number, yb: number) => {
		const [i0, i1] = [row(Math.min(ya, yb)), row(Math.max(ya, yb))];
		if (i0 === i1) return strips[i0];
		return [...new Set(strips.slice(i0, i1 + 1).flat())];
	};
	return { level };
}

// Keep distances along the original line so dash phase survives clipping.
export function cutLine(line: Pt[], rings: Pt[][]) {
	const { level } = stripsOf(rings);
	const at = (a: Pt, b: Pt, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
	const pieces: { line: Pt[]; along: number[] }[] = [];
	let piece: { line: Pt[]; along: number[] } | null = null;
	let s = 0;
	for (let i = 1; i < line.length; i++) {
		const [a, b] = [line[i - 1], line[i]];
		const [dx, dy] = [b.x - a.x, b.y - a.y];
		const [sa, length] = [s, Math.hypot(dx, dy)];
		s += length;
		const cuts = [0, 1];
		const [x0, x1] = [Math.min(a.x, b.x), Math.max(a.x, b.x)];
		for (const [c, d] of level(a.y, b.y)) {
			if (Math.max(c.x, d.x) < x0 || Math.min(c.x, d.x) > x1) continue;
			const [ex, ey] = [d.x - c.x, d.y - c.y];
			const den = dx * ey - dy * ex;
			if (Math.abs(den) < 1e-12) continue;
			const t = ((c.x - a.x) * ey - (c.y - a.y) * ex) / den;
			const u = ((c.x - a.x) * dy - (c.y - a.y) * dx) / den;
			if (t > 0 && t < 1 && u >= 0 && u <= 1) cuts.push(t);
		}
		cuts.sort((x, y) => x - y);
		for (let j = 1; j < cuts.length; j++) {
			const [t0, t1] = [cuts[j - 1], cuts[j]];
			if (t1 - t0 < 1e-9) continue;
			const mid = at(a, b, (t0 + t1) / 2);
			if (windingAt(level(mid.y, mid.y), mid) !== 0) {
				piece ??= { line: [t0 === 0 ? a : at(a, b, t0)], along: [sa + length * t0] };
				piece.line.push(t1 === 1 ? b : at(a, b, t1));
				piece.along.push(sa + length * t1);
			} else if (piece) {
				pieces.push(piece);
				piece = null;
			}
		}
	}
	if (piece) pieces.push(piece);
	return pieces;
}

export const mix = (p: Pt, q: Pt, f: number) => ({
	x: p.x + (q.x - p.x) * f,
	y: p.y + (q.y - p.y) * f
});

export const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;
export const neg = (a: Pt) => ({ x: -a.x, y: -a.y });
export const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

export const crosses = (a: Pt, b: Pt, c: Pt, d: Pt) => segmentsCross(a, b, c, d, 0);

export const dedupe = (pts: Pt[]) => pts.filter((q, i) => i === 0 || dist(q, pts[i - 1]) > 0.01);

export function bars(points: Pt[], width: number): Paths {
	const out: Paths = [];
	let run = 0;
	let next = 0.5;
	for (let i = 1; i < points.length; i++) {
		const a = points[i - 1];
		const b = points[i];
		const l = dist(a, b);
		while (next <= run + l) {
			const f = (next - run) / (l || 1);
			const p = { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
			const t = { x: (b.x - a.x) / (l || 1), y: (b.y - a.y) / (l || 1) };
			const n = { x: -t.y, y: t.x };
			const h = width / 2 + 0.3;
			out.push(
				toPath([
					{ x: p.x - t.x * 0.25 + n.x * h, y: p.y - t.y * 0.25 + n.y * h },
					{ x: p.x + t.x * 0.25 + n.x * h, y: p.y + t.y * 0.25 + n.y * h },
					{ x: p.x + t.x * 0.25 - n.x * h, y: p.y + t.y * 0.25 - n.y * h },
					{ x: p.x - t.x * 0.25 - n.x * h, y: p.y - t.y * 0.25 - n.y * h }
				])
			);
			next += 1.0;
		}
		run += l;
	}
	return out;
}

export function quad(a: Pt, b: Pt, w: number): Pt[] {
	const l = dist(a, b) || 1;
	const n = { x: (-(b.y - a.y) / l) * w, y: ((b.x - a.x) / l) * w };
	return [
		{ x: a.x + n.x, y: a.y + n.y },
		{ x: b.x + n.x, y: b.y + n.y },
		{ x: b.x - n.x, y: b.y - n.y },
		{ x: a.x - n.x, y: a.y - n.y }
	];
}
