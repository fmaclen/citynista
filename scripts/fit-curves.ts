// Fit a mapped street with as few smooth quadratics as stay close to it.
import type { Pt } from '../src/lib/road-model/model';

// How far a curve may leave the mapped line, in metres.
const TOLERANCE = 0.9;
// Beyond this a corner is a corner, not a bend mapped with too few points.
const CORNER = 40;
const SHORT = 12;

export interface Piece {
	// Positions along the street, as indices into its mapped points. A piece
	// can also begin or end between two of them.
	from: number;
	to: number;
	a: Pt;
	b: Pt;
	control?: Pt;
}

interface Knot {
	at: number;
	p: Pt;
	// Headings arriving and leaving. A loose end has neither, unless it leaves
	// close beside another road and should lean the way it is mapped.
	in?: Pt;
	out?: Pt;
	lean?: Pt;
	cost: number;
}

export const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
const unit = (a: Pt, b: Pt) => {
	const l = dist(a, b) || 1;
	return { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
};
const between = (a: Pt, b: Pt, f: number) => ({
	x: a.x + (b.x - a.x) * f,
	y: a.y + (b.y - a.y) * f
});
const cross = (a: Pt, b: Pt) => a.x * b.y - a.y * b.x;
const degrees = (a: Pt, b: Pt) =>
	(Math.abs(Math.atan2(cross(a, b), a.x * b.x + a.y * b.y)) * 180) / Math.PI;

// The nearest point of a straight line between two others, and how far it is.
export function onSegment(p: Pt, a: Pt, b: Pt) {
	const dx = b.x - a.x,
		dy = b.y - a.y;
	const f = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1);
	return between(a, b, Math.max(0, Math.min(1, f)));
}
export const toSegment = (p: Pt, a: Pt, b: Pt) => dist(p, onSegment(p, a, b));

// A kink under a degree can't be seen. From there on it soon costs more than
// another curve, up to a real corner, where no curve is an alternative.
function kink(angle: number) {
	return angle <= 1 ? 0 : 0.03 * Math.min(angle, CORNER) ** 2;
}

const LEAN = 5;

function leaning(points: Pt[]) {
	return unit(points[0], points.find((p) => dist(points[0], p) >= LEAN) ?? points.at(-1)!);
}

function knots(points: Pt[], closed: boolean, lean: [boolean, boolean]): Knot[][] {
	const n = points.length;
	const edge = (i: number) => {
		const k = closed ? (i + n - 1) % (n - 1) : i;
		return points[k] && points[k + 1] ? { a: points[k], b: points[k + 1] } : null;
	};
	const list: Knot[][] = [];
	for (let i = 0; i < n; i++) {
		const [before, after] = [edge(i - 1), edge(i)];
		const p = points[i];
		const at: Knot[] = [];
		if (!before) at.push({ at: i, p, cost: 0, ...(lean[0] && { lean: leaning(points) }) });
		else if (!after) {
			const back = leaning(points.toReversed());
			at.push({ at: i, p, cost: 0, ...(lean[1] && { lean: { x: -back.x, y: -back.y } }) });
		} else {
			const u = unit(before.a, before.b),
				v = unit(after.a, after.b);
			const turn = degrees(u, v);
			// On an arc the shorter chord is nearer the heading at the point.
			const [lu, lv] = [dist(before.a, before.b), dist(after.a, after.b)];
			const mean = unit({ x: 0, y: 0 }, { x: u.x * lv + v.x * lu, y: u.y * lv + v.y * lu });
			for (const d of turn < CORNER ? [mean, u, v] : [])
				at.push({ at: i, p, in: d, out: d, cost: 0 });
			at.push({ at: i, p, in: u, out: v, cost: kink(turn) });
		}
		list.push(at);
		if (i === n - 1) break;
		// Leave a straight just before its bend, and halfway along.
		const { a, b } = edge(i)!;
		const length = dist(a, b);
		const d = unit(a, b);
		const room = (other: ReturnType<typeof edge>) => {
			if (!other) return length;
			const angle = degrees(unit(other.a, other.b), d);
			return (2 * TOLERANCE) / Math.sin((Math.max(angle, 0.5) * Math.PI) / 360);
		};
		const stops = [0.95 * room(before), length / 2, length - 0.95 * room(edge(i + 1))];
		for (const s of [...new Set(stops)].sort((x, y) => x - y))
			if (s > 1 && s < length - 1)
				list.push([{ at: i + s / length, p: between(a, b, s / length), in: d, out: d, cost: 0 }]);
	}
	return list;
}

function controlFor(a: Knot, b: Knot, inner: Pt[]): Pt | null {
	const { p: p0, out: u } = a;
	const { p: p1, in: v } = b;
	if (u && v) {
		const den = cross(u, v);
		if (Math.abs(den) < 1e-6) return null;
		const s = cross({ x: p1.x - p0.x, y: p1.y - p0.y }, v) / den;
		const t = cross({ x: p1.x - p0.x, y: p1.y - p0.y }, u) / den;
		return s > 0.5 && t < -0.5 ? { x: p0.x + u.x * s, y: p0.y + u.y * s } : null;
	}
	if (!inner.length) return null;
	// Least squares, with the points spaced along the curve as along the map.
	const line = [p0, ...inner, p1];
	const along = [0];
	for (let i = 1; i < line.length; i++) along.push(along[i - 1] + dist(line[i - 1], line[i]));
	let x = 0,
		y = 0,
		sum = 0;
	inner.forEach((q, i) => {
		const t = along[i + 1] / along.at(-1)!;
		const k = 2 * t * (1 - t);
		x += k * (q.x - (1 - t) ** 2 * p0.x - t * t * p1.x);
		y += k * (q.y - (1 - t) ** 2 * p0.y - t * t * p1.y);
		sum += k * k;
	});
	const c = { x: x / sum, y: y / sum };
	const heading = u ?? v;
	if (!heading) return c;
	const from = u ? p0 : p1;
	const s = (c.x - from.x) * heading.x + (c.y - from.y) * heading.y;
	if (u ? s < 0.5 : s > -0.5) return null;
	return { x: from.x + heading.x * s, y: from.y + heading.y * s };
}

function sample(a: Pt, c: Pt, b: Pt, steps: number) {
	return Array.from({ length: steps + 1 }, (_, i) => {
		const t = i / steps;
		return between(between(a, c, t), between(c, b, t), t);
	});
}

// The farthest any point is from a line. Stops once that is too far.
function farthest(points: Pt[], line: Pt[]) {
	let far = 0;
	for (const p of points) {
		let best = Infinity;
		for (let i = 1; i < line.length; i++) {
			const a = line[i - 1],
				b = line[i];
			const dx = b.x - a.x,
				dy = b.y - a.y;
			const along = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1);
			const f = along < 0 ? 0 : along > 1 ? 1 : along;
			const x = a.x + dx * f - p.x,
				y = a.y + dy * f - p.y;
			best = Math.min(best, x * x + y * y);
		}
		far = Math.max(far, best);
		if (far > TOLERANCE * TOLERANCE) break;
	}
	return Math.sqrt(far);
}

// The tightest radius along a quadratic.
function radius(a: Pt, c: Pt, b: Pt) {
	const u = { x: c.x - a.x, y: c.y - a.y };
	const w = { x: b.x - 2 * c.x + a.x, y: b.y - 2 * c.y + a.y };
	const t = Math.max(0, Math.min(1, -(u.x * w.x + u.y * w.y) / (w.x * w.x + w.y * w.y || 1)));
	const speed = Math.hypot(u.x + w.x * t, u.y + w.y * t);
	return (2 * speed ** 3) / (Math.abs(cross(u, w)) || 1e-9);
}

const effort = (length: number, off: number) =>
	1 + 0.3 * (off / TOLERANCE) ** 2 + Math.max(0, 1 - length / SHORT);

function join(a: Knot, b: Knot, points: Pt[], tightest: number) {
	const inner = points.slice(Math.floor(a.at) + 1, Math.ceil(b.at));
	const chord = dist(a.p, b.p);
	if (chord < 0.5) return null;
	let best: { cost: number; control?: Pt } | null = null;
	const strain = (heading: Pt | undefined, d: Pt) => (heading ? kink(degrees(heading, d)) : 0);
	const off = farthest(inner, [a.p, b.p]);
	if (off <= TOLERANCE) {
		const d = unit(a.p, b.p);
		best = { cost: effort(chord, off) + strain(a.out ?? a.lean, d) + strain(b.in ?? b.lean, d) };
	}
	const control = controlFor(a, b, inner);
	if (!control || radius(a.p, control, b.p) < tightest) return best;
	const curve = sample(a.p, control, b.p, 16);
	const passed = farthest(inner, curve);
	if (passed > TOLERANCE) return best;
	const away = Math.max(passed, farthest(curve, [a.p, ...inner, b.p]));
	if (away > TOLERANCE) return best;
	const cost =
		effort(chord, away) +
		0.2 +
		strain(a.lean, unit(a.p, control)) +
		strain(b.lean, unit(control, b.p));
	return !best || cost < best.cost ? { cost, control } : best;
}

// `fixed` are the points where a node must stay: junctions and changes of
// cross-section. A closed street runs on smoothly through its first point,
// which it repeats at the end.
export function fitStreet(
	points: Pt[],
	fixed: Set<number>,
	tightest: number,
	{ closed = false, lean = [false, false] as [boolean, boolean] } = {}
): Piece[] {
	const last = points.length - 1;
	const list = knots(points, closed, lean);
	let best: { cost: number; pieces: Piece[] } | null = null;
	for (const start of closed ? list[0] : [undefined]) {
		type State = { knot: Knot; cost: number; prior?: State; control?: Pt };
		const states: State[][] = list.map(() => []);
		states[0] = (start ? [start] : list[0]).map((knot) => ({ knot, cost: 0 }));
		for (let j = 1; j < list.length; j++) {
			const ends =
				j === list.length - 1 && start ? [start].map((k) => ({ ...k, at: last })) : list[j];
			for (const knot of ends) {
				let state: State | null = null;
				for (let i = j - 1; i >= 0; i--) {
					for (const prior of states[i]) {
						const joined = join(prior.knot, knot, points, tightest);
						if (!joined) continue;
						const cost = prior.cost + joined.cost + knot.cost;
						if (!state || cost < state.cost - 1e-9)
							state = { knot, cost, prior, control: joined.control };
					}
					if (fixed.has(list[i][0].at)) break;
				}
				if (state) states[j].push(state);
			}
		}
		const end = states
			.at(-1)!
			.reduce<State | null>((a, b) => (a && a.cost <= b.cost ? a : b), null);
		if (!end || (best && best.cost <= end.cost)) continue;
		const pieces: Piece[] = [];
		for (let s = end; s.prior; s = s.prior)
			pieces.unshift({
				from: s.prior.knot.at,
				to: s.knot.at,
				a: s.prior.knot.p,
				b: s.knot.p,
				...(s.control && { control: s.control })
			});
		best = { cost: end.cost, pieces };
	}
	if (!best) throw new Error(`No fit for the street at ${points[0].x}, ${points[0].y}`);
	return best.pieces;
}
