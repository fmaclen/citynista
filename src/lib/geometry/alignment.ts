import type { End, Pt } from '../road-model/model';
import { getQuadraticBezierPoint, getQuadraticBezierTangent } from './bezier';

// A trimmed road is an interval on the original alignment. Distances, normals
// and offsets stay in that frame through picking, junction cuts and drawing.
export interface Curve {
	a: Pt;
	c: Pt | null;
	b: Pt;
	arc: number[];
	length: number;
}

export interface RoadPath {
	curve: Curve;
	from: number;
	length: number;
}

export const STEPS = 64;
type Shape = { controlX?: number; controlY?: number };
const measured = new WeakMap<Shape, Curve>();

function velocity({ a, b, c }: Curve, t: number) {
	return c
		? getQuadraticBezierTangent(a.x, a.y, c.x, c.y, b.x, b.y, t)
		: { x: b.x - a.x, y: b.y - a.y };
}

function speed(curve: Curve, t: number) {
	const d = velocity(curve, t);
	return Math.hypot(d.x, d.y);
}

// Integrating speed also handles a straight-looking quadratic whose handle is
// near one end. Its Bézier parameter is very far from a distance fraction.
function integral(curve: Curve, lo: number, hi: number) {
	return ((hi - lo) * (speed(curve, lo) + 4 * speed(curve, (lo + hi) / 2) + speed(curve, hi))) / 6;
}

export function curveOf(segment: Shape, start: Pt, end: Pt): Curve {
	const { controlX, controlY } = segment;
	const prior = measured.get(segment);
	if (
		prior &&
		prior.a.x === start.x &&
		prior.a.y === start.y &&
		prior.b.x === end.x &&
		prior.b.y === end.y &&
		prior.c?.x === controlX &&
		prior.c?.y === controlY
	)
		return prior;
	const a = { x: start.x, y: start.y },
		b = { x: end.x, y: end.y };
	const c = controlX !== undefined && controlY !== undefined ? { x: controlX, y: controlY } : null;
	const curve: Curve = { a, b, c, arc: [0], length: Math.hypot(b.x - a.x, b.y - a.y) };
	if (c) {
		for (let i = 1; i <= STEPS; i++)
			curve.arc.push(curve.arc[i - 1] + integral(curve, (i - 1) / STEPS, i / STEPS));
		curve.length = curve.arc[STEPS];
	}
	measured.set(segment, curve);
	return curve;
}

export function distanceAt(curve: Curve, t: number) {
	if (!curve.c) return curve.length * t;
	const i = Math.floor(t * STEPS);
	return curve.arc[i] + (t === i / STEPS ? 0 : integral(curve, i / STEPS, t));
}

export function tAt(curve: Curve, d: number) {
	if (d <= 0 || !curve.length) return 0;
	if (d >= curve.length) return 1;
	if (!curve.c) return d / curve.length;
	let lo = 0,
		hi = STEPS;
	while (hi - lo > 1) {
		const i = (lo + hi) >> 1;
		if (curve.arc[i] < d) lo = i;
		else hi = i;
	}
	let t = (lo + (d - curve.arc[lo]) / (curve.arc[hi] - curve.arc[lo])) / STEPS;
	for (let i = 0; i < 16; i++) {
		const error = distanceAt(curve, t) - d;
		if (Math.abs(error) < 1e-9) break;
		t = Math.min(hi / STEPS, Math.max(lo / STEPS, t - error / (speed(curve, t) || 1)));
	}
	return t;
}

export function pointAt({ a, b, c }: Curve, t: number): Pt {
	return c
		? getQuadraticBezierPoint(a.x, a.y, c.x, c.y, b.x, b.y, t)
		: { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function basis(curve: Curve, t: number) {
	const d = velocity(curve, t);
	const v = curve.c ? Math.hypot(d.x, d.y) : curve.length;
	// A handle on an endpoint has zero speed but a definite limiting heading.
	const fallback =
		!v && (t === 0 || t === 1) ? { x: curve.b.x - curve.a.x, y: curve.b.y - curve.a.y } : d;
	const norm = v || Math.hypot(fallback.x, fallback.y) || 1;
	const axis = { x: fallback.x / norm, y: fallback.y / norm };
	const normal = { x: -axis.y, y: axis.x };
	const { a, b, c } = curve;
	const curvature =
		c && v
			? (2 * (normal.x * (a.x - 2 * c.x + b.x) + normal.y * (a.y - 2 * c.y + b.y))) / (v * v)
			: 0;
	return { axis, normal, curvature, v };
}

export function headingFrom(curve: Curve, end: End, u: number) {
	const { axis } = basis(curve, end === 'start' ? u : 1 - u);
	return end === 'start' ? axis : { x: -axis.x, y: -axis.y };
}

export function frameAt(path: RoadPath, distance: number) {
	const t = tAt(path.curve, path.from + Math.max(0, Math.min(path.length, distance)));
	const { axis, normal, curvature } = basis(path.curve, t);
	return { p: pointAt(path.curve, t), t: axis, n: normal, curvature };
}

export function pathEnds(path: RoadPath) {
	return [frameAt(path, 0).p, frameAt(path, path.length).p];
}

// The derivative of a displaced curve is (1 - curvature * shift) T + rate N.
export function travel(axis: Pt, normal: Pt, curvature: number, shift: number, rate: number) {
	const along = 1 - curvature * shift;
	const scale = Math.hypot(along, rate);
	const tangent =
		rate === 0 && along > 0
			? axis
			: {
					x: (axis.x * along + normal.x * rate) / (scale || 1),
					y: (axis.y * along + normal.y * rate) / (scale || 1)
				};
	return { tangent, scale };
}

export interface Shift {
	offsetStart: number;
	offsetEnd: number;
}
const center: Shift = { offsetStart: 0, offsetEnd: 0 };
export function station(segment: Shift, curve: Curve, t: number) {
	const line = pointAt(curve, t);
	const { axis, normal, curvature, v } = basis(curve, t);
	const rate = (segment.offsetEnd - segment.offsetStart) / (curve.length || 1);
	const shift = segment.offsetStart + (rate ? rate * distanceAt(curve, t) : 0);
	const point = { x: line.x + normal.x * shift, y: line.y + normal.y * shift };
	const { tangent, scale } = travel(axis, normal, curvature, shift, rate);
	return { line, point, tangent, normal, shift, curvature, speed: v * scale };
}

// Keep the search chords off the graph and out of serialized geometry. They
// only seed the projection, whose result always lies on the continuous curve.
const samples = new WeakMap<
	Curve,
	{ axis: Pt[]; shifted?: { start: number; end: number; pts: Pt[] } }
>();
export function chords(curve: Curve, shift: Shift) {
	let cached = samples.get(curve);
	const steps = curve.c ? STEPS : 1;
	if (!cached) {
		cached = { axis: Array.from({ length: steps + 1 }, (_, i) => pointAt(curve, i / steps)) };
		samples.set(curve, cached);
	}
	const { offsetStart: start, offsetEnd: end } = shift;
	if (!start && !end) return cached.axis;
	if (cached.shifted?.start !== start || cached.shifted.end !== end)
		cached.shifted = {
			start,
			end,
			pts: cached.axis.map((_, i) => station(shift, curve, i / steps).point)
		};
	return cached.shifted.pts;
}

export function nearest(curve: Curve, x: number, y: number, shift = center, lo = 0, hi = 1) {
	const pts = chords(curve, shift);
	const steps = pts.length - 1;
	let best = Infinity,
		t = lo;
	for (let i = Math.floor(lo * steps); i < Math.ceil(hi * steps); i++) {
		const a = pts[i],
			b = pts[i + 1];
		const dx = b.x - a.x,
			dy = b.y - a.y;
		const f = Math.max(
			0,
			Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1))
		);
		const d = (a.x + dx * f - x) ** 2 + (a.y + dy * f - y) ** 2;
		if (d < best) {
			best = d;
			t = (i + f) / steps;
		}
	}
	// Near a collapsed handle, a fraction of the first chord is a
	// distance fraction, but can be far from the same fraction of t.
	if (curve.c && (t < 1 / STEPS || t > 1 - 1 / STEPS)) {
		const i = Math.min(STEPS - 1, Math.floor(t * STEPS));
		t = tAt(curve, curve.arc[i] + (t * STEPS - i) * (curve.arc[i + 1] - curve.arc[i]));
	}
	t = Math.max(lo, Math.min(hi, t));
	let at = station(shift, curve, t);
	let distance = Math.hypot(x - at.point.x, y - at.point.y);
	for (let i = 0; curve.c && i < 5; i++) {
		const { point, tangent, speed } = at;
		const delta = (x - point.x) * tangent.x + (y - point.y) * tangent.y;
		if (Math.abs(delta) < 1e-9 || speed < 1e-9) break;
		const next = Math.max(lo, Math.min(hi, t + delta / speed));
		if (next === t) break;
		const candidate = station(shift, curve, next);
		const error = Math.hypot(x - candidate.point.x, y - candidate.point.y);
		if (error >= distance) break;
		t = next;
		at = candidate;
		distance = error;
	}
	return { t, distance, ...at.point };
}

export function projectAlong({ curve, from, length }: RoadPath, p: Pt) {
	let distance: number;
	if (curve.c) {
		const hit = nearest(curve, p.x, p.y, center, tAt(curve, from), tAt(curve, from + length));
		distance = distanceAt(curve, hit.t);
	} else {
		const { a, b } = curve;
		const dx = b.x - a.x,
			dy = b.y - a.y;
		const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1);
		distance = t * curve.length;
	}
	return Math.max(0, Math.min(length, distance - from));
}

// Split each chord at the point nearest the centre. Even a single straight
// chord can enter and leave a small circle between its two endpoints.
export function* circleIntersections(curve: Curve, shift: Shift, centre: Pt, r: number) {
	const pts = chords(curve, shift);
	const steps = pts.length - 1;
	const outside = (p: Pt) => Math.hypot(p.x - centre.x, p.y - centre.y) > r;
	const at = (t: number) => station(shift, curve, t).point;
	for (let i = 0; i < steps; i++) {
		const a = pts[i],
			b = pts[i + 1];
		const dx = b.x - a.x,
			dy = b.y - a.y;
		const f = ((centre.x - a.x) * dx + (centre.y - a.y) * dy) / (dx * dx + dy * dy || 1);
		const start = i / steps,
			end = (i + 1) / steps;
		const mid = (i + f) / steps;
		const cuts = f > 0 && f < 1 ? [start, mid, end] : [start, end];
		let out = outside(a);
		for (let j = 1; j < cuts.length; j++) {
			let lo = cuts[j - 1],
				hi = cuts[j];
			const next = outside(hi === end ? b : at(hi));
			if (out === next) continue;
			for (let k = 0; k < 40; k++) {
				const t = (lo + hi) / 2;
				if (outside(at(t)) === out) lo = t;
				else hi = t;
			}
			const t = (lo + hi) / 2;
			yield { t, point: at(t) };
			out = next;
		}
	}
}
