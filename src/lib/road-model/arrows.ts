// FHWA Standard Highway Signs (2004, metric), pp. 10-8 and 10-10.
// Extend the tails to 4 m so adjacent arrows line up. Local +y follows traffic.

import { union, toPath, fromPath, area } from './clip';
import { cubic } from './geometry';
import type { Pt } from './model';

export type Move = 'through' | 'left' | 'right' | 'u';

const ARROW_LENGTH = 4;

// A point, or a cubic Bézier from the previous point: two controls, then
// the end point.
type Step = [number, number] | [number, number, number, number, number, number];

function trace(steps: Step[]): Pt[] {
	const out: Pt[] = [];
	for (const s of steps) {
		if (s.length === 2) {
			out.push({ x: s[0], y: s[1] });
			continue;
		}
		const a = out[out.length - 1];
		const [b, c, d] = [
			{ x: s[0], y: s[1] },
			{ x: s[2], y: s[3] },
			{ x: s[4], y: s[5] }
		];
		for (let i = 1; i <= 8; i++) out.push(cubic(a, b, c, d, i / 8));
	}
	return out;
}

const lengthen = (pts: Pt[], by: number) => pts.map((p) => (p.y > 0 ? { x: p.x, y: p.y + by } : p));
const mirror = (pts: Pt[]) => pts.map((p) => ({ x: -p.x, y: p.y })).reverse();

// Straight arrow (page 10-10): head 1.6 m long and 1.0 m across.
const THROUGH = lengthen(
	trace([
		[-0.5, 1.4],
		[0, 3],
		[0.5, 1.4],
		[0.15, 1.7],
		[0.15, 0],
		[-0.15, 0],
		[-0.15, 1.7]
	]),
	1
);

// Left turn arrow (page 10-10): the arm leaves the stem round a 0.7 m
// bend inside and widens to 0.5 m at the head.
const LEFT = lengthen(
	trace([
		[-1.75, 1.7],
		[-0.85, 2.5],
		[-1.05, 1.8],
		[-0.85, 1.8],
		[-0.255, 1.754, 0.062, 1.439, 0.15, 0.9],
		[0.15, 0],
		[-0.15, 0],
		[-0.15, 0.6],
		[-0.215, 1.023, -0.427, 1.281, -0.85, 1.3],
		[-1.05, 1.3],
		[-0.95, 0.6]
	]),
	1.5
);

// Straight-and-left arrow (page 10-8): the turn arm branches low off a
// straight arrow's stem.
const THROUGH_LEFT = trace([
	[-0.95, 0.6],
	[-1.75, 1.7],
	[-0.85, 2.5],
	[-1.05, 1.8],
	[-0.66, 1.819, -0.369, 1.742, -0.15, 1.55],
	[-0.15, 2.7],
	[-0.5, 2.4],
	[0, 4],
	[0.5, 2.4],
	[0.15, 2.7],
	[0.15, 0],
	[-0.15, 0],
	[-0.15, 0.5],
	[-0.163, 0.971, -0.367, 1.265, -0.85, 1.3],
	[-1.05, 1.3]
]);

// MUTCD Figure 3B-21 (D) gives no dimensions. Use the turn radius and the straight arrowhead.
function uTurn(): Pt[] {
	const c = { x: -0.85, y: ARROW_LENGTH - 1 };
	const arc = (r: number, from: number, to: number) =>
		Array.from({ length: 17 }, (_, i) => {
			const a = from + ((to - from) * i) / 16;
			return { x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) };
		});
	const leg = c.x - 0.85;
	return [
		{ x: -0.15, y: 0 },
		{ x: 0.15, y: 0 },
		...arc(1, 0, Math.PI),
		{ x: leg - 0.15, y: 1.9 },
		{ x: leg - 0.5, y: 1.6 },
		{ x: leg, y: 0 },
		{ x: leg + 0.5, y: 1.6 },
		{ x: leg + 0.15, y: 1.9 },
		...arc(0.7, Math.PI, 0)
	];
}

const RIGHT = mirror(LEFT);
const THROUGH_RIGHT = mirror(THROUGH_LEFT);
const U = uTurn();

// Combine unsupported movements on one stem and discard interior holes.
function merged(parts: Pt[][]): Pt[] {
	if (parts.length === 1) return parts[0];
	const rings = union(parts.map(toPath));
	return fromPath(rings.reduce((a, b) => (area(b) > area(a) ? b : a)));
}

function outlineOf(moves: ReadonlySet<Move>): Pt[] {
	const through = moves.has('through');
	const parts: Pt[][] = [];
	if (moves.has('left')) parts.push(through ? THROUGH_LEFT : LEFT);
	if (moves.has('right')) parts.push(through ? THROUGH_RIGHT : RIGHT);
	if (through && parts.length === 0) parts.push(THROUGH);
	// Both bend off the stem to the left and would cross, so a lane that
	// also turns left shows the left arrow alone: US left-turn lanes allow
	// U-turns unless a sign says otherwise.
	if (moves.has('u') && !moves.has('left')) parts.push(U);
	return merged(parts);
}

const cache = new Map<string, Pt[]>();

export function arrowOutline(moves: ReadonlySet<Move>): Pt[] {
	const key = (['through', 'left', 'right', 'u'] as const).filter((m) => moves.has(m)).join('+');
	let pts = cache.get(key);
	if (!pts) {
		const raw = outlineOf(moves);
		const xs = raw.map((p) => p.x);
		const mid = (Math.min(...xs) + Math.max(...xs)) / 2;
		pts = raw.map((p) => ({ x: p.x - mid, y: p.y }));
		cache.set(key, pts);
	}
	return pts;
}

export function arrowWidth(outline: Pt[]) {
	return 2 * Math.max(...outline.map((p) => Math.abs(p.x)));
}
