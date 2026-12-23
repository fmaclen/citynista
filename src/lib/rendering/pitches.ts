import type { Pitch } from '../core/types';
import { bounds } from '../geometry/bounds';
import type { Pt } from '../road-model/model';
import { Surface } from './materials';
import { ringOf } from './paving';
import { PAVED } from './road-palette';

// A pitch as it is painted, bottom first. Lines are open unless they end where
// they began.
export interface Painted {
	areas: { ring: Pt[]; colour: string; surface: Surface; soft: number }[];
	lines: { points: Pt[]; width: number }[];
}

// Metres. `ends` and `sides` are the apron round a tennis court, wide enough to
// meet the next one's in a row.
const TENNIS = { long: 23.77, wide: 10.97, singles: 8.23, service: 6.4, ends: 6, sides: 4.5 };
const HOOPS = { long: 28, wide: 15, key: 5.8, lane: 4.9, circle: 1.8, arc: 6.75, hoop: 1.6 };
const SOCCER = {
	long: 105,
	wide: 68,
	box: 16.5,
	boxWide: 40.3,
	area: 5.5,
	areaWide: 18.3,
	circle: 9.15
};
const YARDS = 9.144;
const VOLLEY = { long: 16, wide: 8 };
const DIAMOND = { base: 27.4, reach: 1.06, mound: 0.67, share: 0.28, least: 15 };

const box = (x0: number, y0: number, x1: number, y1: number): Pt[] => [
	{ x: x0, y: y0 },
	{ x: x1, y: y0 },
	{ x: x1, y: y1 },
	{ x: x0, y: y1 }
];
const middle = (long: number, wide: number) => box(-long / 2, -wide / 2, long / 2, wide / 2);
const loop = (ring: Pt[]) => [...ring, ring[0]];
const arc = (x: number, y: number, r: number, from = 0, to = 2 * Math.PI) => {
	const steps = Math.max(6, Math.ceil((Math.abs(to - from) * Math.sqrt(r)) / 0.32));
	return Array.from({ length: steps + 1 }, (_, i) => {
		const turn = from + ((to - from) * i) / steps;
		return { x: x + r * Math.cos(turn), y: y + r * Math.sin(turn) };
	});
};
const across = (x: number, half: number) => [
	{ x, y: -half },
	{ x, y: half }
];
const flip = (points: Pt[]) => points.map(({ x, y }) => ({ x: -x, y: -y }));
const both = (points: Pt[]) => [points, flip(points)];

function tennis(long: number, wide: number) {
	const k = Math.min(1, long / TENNIS.long, wide / TENNIS.wide);
	const [l, w, s, v] = [TENNIS.long, TENNIS.wide, TENNIS.singles, TENNIS.service].map((n) => n * k);
	const apron = [
		Math.max(long, l + 2 * TENNIS.ends),
		Math.max(wide, w + 2 * TENNIS.sides)
	] as const;
	return {
		areas: [
			{ ring: middle(...apron), colour: PAVED.apron, surface: Surface.Asphalt, soft: 0.15 },
			{ ring: middle(l, w), colour: PAVED.court, surface: Surface.Asphalt, soft: 0 }
		],
		lines: [
			loop(middle(l, w)),
			...both(box(-l / 2, -s / 2, l / 2, -s / 2).slice(0, 2)),
			...both(across(v, s / 2)),
			[
				{ x: -v, y: 0 },
				{ x: v, y: 0 }
			],
			across(0, w / 2 + 0.9)
		],
		width: 0.08
	};
}

// One slab can hold several courts side by side.
function basketball(long: number, wide: number) {
	const upright = wide > 20;
	const count = Math.max(1, Math.round(long / (upright ? HOOPS.wide : HOOPS.long)));
	const each = long / count;
	const [l, w] = (upright ? [wide, each] : [each, wide]).map((n) => n - 1.6);
	const k = Math.min(1, w / HOOPS.wide);
	const { key, lane, circle, hoop } = HOOPS;
	const reach = Math.min(HOOPS.arc, w / 2 - 0.4);
	const court = [
		loop(middle(l, w)),
		across(0, w / 2),
		arc(0, 0, circle * k),
		...both(box(-l / 2, (-lane / 2) * k, -l / 2 + key * k, (lane / 2) * k)),
		...both(arc(-l / 2 + key * k, 0, circle * k, -Math.PI / 2, Math.PI / 2)),
		...both(arc(-l / 2 + hoop, 0, reach, -Math.PI / 2, Math.PI / 2))
	];
	const lines = Array.from({ length: count }, (_, i) => (i + 0.5) * each - long / 2).flatMap((at) =>
		court.map((line) => line.map(({ x, y }) => (upright ? { x: at - y, y: x } : { x: at + x, y })))
	);
	const ring = middle(long, wide);
	return {
		areas: [{ ring, colour: PAVED.blacktop, surface: Surface.Asphalt, soft: 0.2 }],
		lines,
		width: 0.08
	};
}

const grass = (ring: Pt[]) => ({ ring, colour: PAVED.turf, surface: Surface.Grass, soft: 1.2 });

function soccer(long: number, wide: number) {
	const [l, w] = [long - 2, wide - 2];
	const k = Math.min(l / SOCCER.long, w / SOCCER.wide, 1);
	const { box: deep, boxWide, area, areaWide, circle } = SOCCER;
	const goal = (d: number, half: number) => box(-l / 2, -half * k, -l / 2 + d * k, half * k);
	return {
		areas: [grass(middle(long, wide))],
		lines: [
			loop(middle(l, w)),
			across(0, w / 2),
			arc(0, 0, circle * k),
			...both(goal(deep, boxWide / 2)),
			...both(goal(area, areaWide / 2))
		],
		width: 0.12
	};
}

function football(long: number, wide: number) {
	const [l, w] = [Math.min(long, 12 * YARDS), Math.min(wide, 5.33 * YARDS)];
	const yards = Array.from({ length: 11 }, (_, i) => across(((i - 5) * l) / 12, w / 2));
	return {
		areas: [grass(middle(long, wide))],
		lines: [loop(middle(l, w)), ...yards],
		width: 0.12
	};
}

function volleyball(long: number, wide: number) {
	const [l, w] = [Math.min(long, VOLLEY.long), Math.min(wide, VOLLEY.wide)];
	return {
		areas: [{ ring: middle(long, wide), colour: PAVED.sand, surface: Surface.Dirt, soft: 0.5 }],
		lines: [loop(middle(l, w)), across(0, w / 2)],
		width: 0.07
	};
}

function hockey(long: number, wide: number, ring: Pt[]) {
	const r = Math.min(4.5, wide / 5);
	return {
		areas: [{ ring, colour: PAVED.concrete, surface: Surface.Concrete, soft: 0.2 }],
		lines: [across(0, wide / 2 - 0.5), arc(0, 0, r), ...both(across(-long / 4, wide / 2 - 0.5))],
		width: 0.15
	};
}

// The corner of the field where the two foul lines meet, and the way they run.
function homePlate(ring: Pt[]) {
	const n = ring.length;
	let best = { at: ring[0], a: 0, b: Math.PI / 2, side: 0 };
	// How far a line runs on before it bends.
	const run = (i: number, step: number) => {
		const at = ring[i];
		const first = ring[(i + step + n) % n];
		const turn = Math.atan2(first.y - at.y, first.x - at.x);
		let far = 0;
		for (let k = 1; k < n; k++) {
			const p = ring[(((i + step * k) % n) + n) % n];
			const off = Math.atan2(p.y - at.y, p.x - at.x) - turn;
			if (Math.abs(Math.sin(off)) > 0.09 || Math.cos(off) < 0) break;
			far = Math.hypot(p.x - at.x, p.y - at.y);
		}
		return { turn, far };
	};
	for (let i = 0; i < n; i++) {
		const [u, v] = [run(i, -1), run(i, 1)];
		const spread = Math.abs(Math.atan2(Math.sin(v.turn - u.turn), Math.cos(v.turn - u.turn)));
		const side = Math.min(u.far, v.far);
		if (Math.abs(spread - Math.PI / 2) < 0.35 && side > best.side)
			best = { at: ring[i], a: u.turn, b: v.turn, side };
	}
	return best;
}

function baseball(ring: Pt[]): Painted {
	const { at, a, b, side } = homePlate(ring);
	if (!side) return { areas: [grass(ring)], lines: [] };
	const span = Math.atan2(Math.sin(b - a), Math.cos(b - a));
	const base = Math.max(DIAMOND.least, Math.min(DIAMOND.base, side * DIAMOND.share));
	const out = (turn: number, far: number) => ({
		x: at.x + far * Math.cos(turn),
		y: at.y + far * Math.sin(turn)
	});
	// Skinned round the bases: a circle about the mound, between the foul lines.
	const mound = out(a + span / 2, base * DIAMOND.mound);
	const reach = base * DIAMOND.reach;
	const edge = Array.from({ length: 25 }, (_, i) => {
		const turn = a + (span * i) / 24;
		const way = { x: Math.cos(turn), y: Math.sin(turn) };
		const along = (mound.x - at.x) * way.x + (mound.y - at.y) * way.y;
		const off = (mound.x - at.x) * way.y - (mound.y - at.y) * way.x;
		return out(turn, along + Math.sqrt(reach * reach - off * off));
	});
	const clay = (ring: Pt[]) => ({ ring, colour: PAVED.clay, surface: Surface.Dirt, soft: 0.5 });
	const areas = [grass(ring), clay([at, ...edge])];
	const inner = (k: number, f: number) => out(a + span * f, base * k);
	if (base > 20) {
		// A larger field keeps its infield in grass.
		const square = [inner(0.12, 0.5), inner(0.93, 0.07), inner(1.3, 0.5), inner(0.93, 0.93)];
		areas.push({ ...grass(square), soft: 0.5 }, clay(arc(mound.x, mound.y, 2.7).slice(1)));
	}
	return { areas, lines: [a, b].map((turn) => ({ points: [at, out(turn, side)], width: 0.12 })) };
}

export function paintPitch({ sport, ring: flat }: Pitch): Painted {
	const ring = ringOf(flat);
	if (/^(baseball|softball)$/.test(sport)) return baseball(ring);
	const [p, q] = ring
		.map((a, i) => [a, ring[(i + 1) % ring.length]])
		.reduce((best, edge) => {
			const long = ([a, b]: Pt[]) => Math.hypot(b.x - a.x, b.y - a.y);
			return long(edge) > long(best) ? edge : best;
		});
	const turn = Math.atan2(q.y - p.y, q.x - p.x);
	const [c, s] = [Math.cos(turn), Math.sin(turn)];
	const local = ring.map(({ x, y }) => ({ x: x * c + y * s, y: y * c - x * s }));
	const { x0, y0, x1, y1 } = bounds(local);
	const mid = { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
	const [long, wide] = [x1 - x0, y1 - y0];
	const back = (points: Pt[]) =>
		points.map(({ x, y }) => ({
			x: (x + mid.x) * c - (y + mid.y) * s,
			y: (x + mid.x) * s + (y + mid.y) * c
		}));
	const own = local.map(({ x, y }) => ({ x: x - mid.x, y: y - mid.y }));
	const plain = (colour: string, surface: Surface) => ({
		areas: [{ ring: own, colour, surface, soft: 0.3 }],
		lines: [] as Pt[][],
		width: 0
	});
	const { areas, lines, width } =
		sport === 'tennis'
			? tennis(long, wide)
			: sport === 'basketball'
				? basketball(long, wide)
				: sport === 'soccer'
					? soccer(long, wide)
					: sport === 'american_football'
						? football(long, wide)
						: /volleyball$/.test(sport)
							? volleyball(long, wide)
							: /hockey$/.test(sport)
								? hockey(long, wide, own)
								: sport === 'skateboard'
									? plain(PAVED.concrete, Surface.Concrete)
									: plain(PAVED.turf, Surface.Grass);
	return {
		areas: areas.map((area) => ({ ...area, ring: back(area.ring) })),
		lines: lines.map((points) => ({ points: back(points), width }))
	};
}
