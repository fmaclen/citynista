import type { Building } from '../core/types';
import { nearest } from '../geometry/alignment';
import { bounds } from '../geometry/bounds';
import { nearby } from '../modes/draw-index';
import type { Drawing } from '../road-model/drawing';
import { dot, offsetPoint } from '../road-model/geometry';
import { isDrive, isWalk, type Pt, type Road } from '../road-model/model';
import { chance, nameChance } from './chance';
import { alongEdge } from './frontage';

// A suburban lot, in metres: how much street it fronts, and how far from the
// end of the street the middle of the first one keeps.
const LOT = { front: 23, end: 11 };
const LANES = 3;
const REACH = 60;
// From a house to any street but its own, and to the houses beside it.
const SIDE = 6.5;
const APART = 4;
const EAVES = 3.1;
const CELL = 40;

// House plans seen from the street: x runs along it and y away from it.
const PLANS: [number, number][][] = [
	[
		[-8, 0],
		[8, 0],
		[8, 10],
		[-8, 10]
	],
	[
		[-8.5, 4],
		[2, 4],
		[2, 0],
		[8.5, 0],
		[8.5, 13],
		[-8.5, 13]
	],
	[
		[-8.5, 2.5],
		[1.5, 2.5],
		[1.5, 0],
		[8.5, 0],
		[8.5, 9],
		[3, 9],
		[3, 14],
		[-4.5, 14],
		[-4.5, 11],
		[-8.5, 11]
	],
	[
		[-7.5, 0],
		[7.5, 0],
		[7.5, 6.5],
		[4, 6.5],
		[4, 12.5],
		[-7.5, 12.5]
	]
];

const widthOf = (road: Road) =>
	road.lanes.reduce((sum, lane) => sum + lane.width, 0) / 2 +
	Math.max(Math.abs(road.offset), Math.abs(road.offset + (road.lean ?? 0) * road.path.length));

const residential = (road: Road) => {
	const drives = road.lanes.filter(isDrive).length;
	return drives > 0 && drives <= LANES && road.lanes.some(isWalk) && !road.elevated && !road.sloped;
};

// A plan's outline as a rectangle: its middle, the way it faces, and its reach.
interface Frame {
	at: Pt;
	run: Pt;
	half: [number, number];
}

// Whether two rectangles, however they are turned, come within `gap`.
function touch(a: Frame, b: Frame, gap: number) {
	const by = { x: b.at.x - a.at.x, y: b.at.y - a.at.y };
	return [a, b].every(({ run }) =>
		[run, { x: -run.y, y: run.x }].every((axis) => {
			const reach = [a, b].reduce(
				(sum, { run: r, half: [w, d] }) =>
					sum + w * Math.abs(dot(r, axis)) + d * Math.abs(r.x * axis.y - r.y * axis.x),
				gap
			);
			return Math.abs(dot(by, axis)) < reach;
		})
	);
}

// The houses the streets would be lined with, one to a lot. Where two streets
// want the same corner it goes to one of them, always the same one.
export function housesAlong(drawing: Drawing): Building[] {
	const roads = [...drawing.roadsById.values()];
	const half = new Map(roads.map((road) => [road, widthOf(road)]));
	const near = nearby(roads, (road) => {
		const { a, b, c } = road.path.curve;
		const { x0, y0, x1, y1 } = bounds([a, b, c ?? a]);
		const by = half.get(road)!;
		return { x0: x0 - by, y0: y0 - by, x1: x1 + by, y1: y1 + by };
	});
	const houses: Building[] = [];
	const taken = new Map<string, Frame[]>();
	const first = (road: Road) => nameChance(road.id, 5);
	for (const road of roads.filter(residential).sort((a, b) => first(a) - first(b))) {
		const drawn = drawing.road(road.id);
		if (!drawn) continue;
		// Neighbours mostly keep their garages on the same side.
		const usual = nameChance(road.alignmentId ?? road.id, 3) < 0.5;
		for (const side of ['left', 'right'] as const)
			for (const { p, out } of alongEdge(drawn, side, LOT.end, LOT.front)) {
				const seed = (salt: number) => chance(p.x * 10, p.y * 10, salt);
				const plan = PLANS[Math.floor(seed(1) * PLANS.length)];
				const hand = seed(2) < 0.2 !== usual ? 1 : -1;
				const run = { x: -out.y * hand, y: out.x * hand };
				const setback = 7 + 2 * seed(4);
				const at = (x: number, y: number) => offsetPoint(offsetPoint(p, run, x), out, y + setback);
				const house = plan.map(([x, y]) => at(x, y));
				const paved = house.some((q) =>
					near(q.x, q.y, SIDE).some(
						(other) =>
							other !== road &&
							nearest(other.path.curve, q.x, q.y).distance < half.get(other)! + SIDE
					)
				);
				if (paved) continue;
				const { x0, y0, x1, y1 } = bounds(plan.map(([x, y]) => ({ x, y })));
				const frame: Frame = {
					at: at((x0 + x1) / 2, (y0 + y1) / 2),
					run,
					half: [(x1 - x0) / 2, (y1 - y0) / 2]
				};
				const [i, j] = [Math.floor(frame.at.x / CELL), Math.floor(frame.at.y / CELL)];
				const beside = [-1, 0, 1].flatMap((u) =>
					[-1, 0, 1].flatMap((v) => taken.get(`${i + u},${j + v}`) ?? [])
				);
				if (beside.some((other) => touch(frame, other, APART))) continue;
				taken.set(`${i},${j}`, [...(taken.get(`${i},${j}`) ?? []), frame]);
				houses.push([0, EAVES, ...house.flatMap(({ x, y }) => [x, y])]);
			}
	}
	return houses;
}

// Answers with the nearest spot on the edge of any street, looking as far as
// a drive would reach.
export function streets(drawing: Drawing) {
	const roads = [...drawing.roadsById.values()].filter((road) => road.lanes.some(isDrive));
	const near = nearby(roads, (road) => {
		const { a, b, c } = road.path.curve;
		return bounds([a, b, c ?? a]);
	});
	return (p: Pt): Pt | null => {
		let best: Pt | null = null;
		let least = Infinity;
		for (const road of near(p.x, p.y, REACH)) {
			const hit = nearest(road.path.curve, p.x, p.y);
			const half = widthOf(road);
			const gap = hit.distance - half;
			if (gap <= 0 || gap >= least) continue;
			least = gap;
			const f = half / hit.distance;
			best = { x: hit.x + (p.x - hit.x) * f, y: hit.y + (p.y - hit.y) * f };
		}
		return best;
	};
}
