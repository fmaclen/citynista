import { type EndInfo, type LaneEnd, type Route } from './ends';
import { lateral, turnFrom } from './connect';
import { capacity } from './defaults';
import { dist, dot, neg } from './geometry';
import { pathLines } from './lines';
import type { Junction, Pt } from './model';
import { laneEdges } from './outline';
import type { Mark } from './road';

// Traffic crossing this much asphalt between two roads needs leading across
// it, signals or not.
const LARGE = 30;
// Lanes turning side by side find their own way round a shorter turn.
const LONG_TURN = 15;
// A turn leaves the road ahead (45 degrees) but does not come back (135).
const TURN = Math.PI / 4;
const turns = (turn: number) => Math.abs(turn) >= TURN && Math.abs(turn) <= 3 * TURN;

export interface Guide extends Mark {
	own: [EndInfo, EndInfo];
}

const drives = (routes: Route[]) => routes.filter((r) => r.travel && r.fromEnd !== r.toEnd);

// Whether a junction is big or busy enough that its through lanes and left
// turns are led across it.
export function isGuided(junction: Junction, routes: Route[]) {
	return (
		Object.values(junction.control).includes('signal') ||
		drives(routes).some(({ curve }) => dist(curve.from.point, curve.to.point) >= LARGE)
	);
}

// The lane lines of the main road straight across a junction where nobody
// goes first: the road with most lanes, or the first of several alike, and
// the other carriageway beside it.
export function throughGuides(ends: EndInfo[], routes: Route[]): Guide[] {
	const through = (a: EndInfo, b: EndInfo) =>
		drives(routes).filter(
			(r) => (r.fromEnd === a && r.toEnd === b) || (r.fromEnd === b && r.toEnd === a)
		);
	const pairs = ends.flatMap((a, i) =>
		ends
			.slice(i + 1)
			.filter((b) => dot(a.frame.out, b.frame.out) < -0.7 && through(a, b).length > 1)
			.map((b): [EndInfo, EndInfo] => (a.key < b.key ? [a, b] : [b, a]))
	);
	const lanes = ([a, b]: [EndInfo, EndInfo]) => capacity(a) + capacity(b);
	const [main] = pairs.sort((p, q) => lanes(q) - lanes(p) || p[0].key.localeCompare(q[0].key));
	return pairs
		.filter(([a]) => Math.abs(dot(a.frame.out, main[0].frame.out)) > 0.95)
		.flatMap((pair) =>
			pathLines(through(...pair), [pair[0]], [pair[1]])
				.filter((m) => m.dashed)
				.map((m) => ({ ...m, dashed: 'dotted' as const, own: pair }))
		);
}

// Lanes turning side by side are kept apart, and where `guided` a lane that
// only turns left is led round by its left edge.
export function turnGuides(ends: EndInfo[], routes: Route[], guided: boolean): Guide[] {
	const out: Guide[] = [];
	const edge = ({ fromEnd, toEnd, curve }: Route, side: 'left' | 'right') =>
		laneEdges(
			{ end: fromEnd, lane: curve.from },
			{ end: toEnd, lane: curve.to },
			Math.max(8, Math.ceil(dist(curve.from.point, curve.to.point)))
		)[side];
	const add = (r: Route, side: 'left' | 'right') =>
		out.push({ colour: 'white', dashed: 'dotted', pts: edge(r, side), own: [r.fromEnd, r.toEnd] });
	const lefts: Route[] = [];
	for (const from of ends) {
		const leaving = drives(routes).filter((r) => r.fromEnd === from);
		const across = (l: LaneEnd) => lateral(from, l, true);
		const order = [...from.incoming].sort((x, y) => across(x) - across(y));
		for (const to of ends) {
			const turn = turnFrom(from, to);
			if (!turns(turn)) continue;
			const turning = leaving
				.filter((r) => r.toEnd === to)
				.sort(
					(p, q) =>
						across(p.curve.from) - across(q.curve.from) ||
						lateral(to, p.curve.to, false) - lateral(to, q.curve.to, false)
				);
			turning.slice(1).forEach((r, i) => {
				const [x, y] = [turning[i], r].map(({ curve }) => order.indexOf(curve.from));
				const long = dist(r.curve.from.point, r.curve.to.point) >= LONG_TURN;
				if (long && y === x + 1 && turning[i].curve.to !== r.curve.to) add(turning[i], 'right');
			});
			const [first] = turning;
			if (
				guided &&
				turn < 0 &&
				first &&
				!leaving.some((r) => r.curve.from === first.curve.from && r !== first)
			)
				lefts.push(first);
		}
	}
	for (const r of lefts) add(r, 'left');
	return out;
}

// Paint already laid that a later line leaves a gap for.
export const GUIDE_GAP = 0.5;
export function strokeOf(line: Pt[], by: number): Pt[][] {
	return line.slice(1).flatMap((b, i) => {
		const a = line[i];
		const l = dist(a, b);
		if (l < 1e-6) return [];
		const t = { x: ((b.x - a.x) / l) * by, y: ((b.y - a.y) / l) * by };
		const n = { x: -t.y, y: t.x };
		const [p, q] = [neg(t), t].map((e, k) => ({ x: [a, b][k].x + e.x, y: [a, b][k].y + e.y }));
		return [
			[
				{ x: p.x + n.x, y: p.y + n.y },
				{ x: p.x - n.x, y: p.y - n.y },
				{ x: q.x - n.x, y: q.y - n.y },
				{ x: q.x + n.x, y: q.y + n.y }
			]
		];
	});
}
