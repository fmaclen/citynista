import { perimeter, type EndInfo, type LaneEnd, lateral } from './ends';
import { cubic, curveBetween, dedupe, dist, dot, neg, offsetPoint, TAPER } from './geometry';
import type { Junction, Pt } from './model';

export interface Curb {
	end: EndInfo;
	lo: Pt;
	hi: Pt;
	leave: Pt;
	arrive: Pt;
	// No sidewalk or verge beyond the curb on that side.
	bareLeave: boolean;
	bareArrive: boolean;
	mouth: Pt[];
}

const OVERLAP = 1;

type Counts = (lane: LaneEnd) => boolean;

function curbsOf(ends: EndInfo[], counts?: Counts) {
	const curbs = new Map<string, Curb>();
	for (const { end, lo, hi, left, right, rightLeads } of perimeter(ends, counts)) {
		const mouth: Pt[] = [];
		for (const l of end.lanes) {
			if (l.left < lo - 0.01 || l.right > hi + 0.01) continue;
			mouth.push(
				offsetPoint(end.frame.p, end.frame.n, l.left),
				offsetPoint(end.frame.p, end.frame.n, l.right)
			);
		}
		const bareHi = !end.lanes.some((l) => l.left >= hi - 0.01);
		const bareLo = !end.lanes.some((l) => l.right <= lo + 0.01);
		curbs.set(end.key, {
			end,
			lo: left,
			hi: right,
			leave: rightLeads ? right : left,
			arrive: rightLeads ? left : right,
			mouth: dedupe(rightLeads ? mouth : mouth.reverse()),
			bareLeave: rightLeads ? bareHi : bareLo,
			bareArrive: rightLeads ? bareLo : bareHi
		});
	}
	return curbs;
}

function ending(pts: Pt[], gap: number) {
	const out = pts.filter((q, i, list) => i === 0 || dist(q, list[i - 1]) > gap);
	const last = pts[pts.length - 1];
	if (out.length > 1) out[out.length - 1] = last;
	else if (last !== out[0]) out.push(last);
	return out;
}

const none: [number, number] = [0, 0];

function cornerCurve(a: Curb, b: Curb) {
	const p0 = a.leave;
	const p3 = b.arrive;
	const d0 = neg(a.end.frame.run);
	const d3 = b.end.frame.run;
	const chord = dist(p0, p3);
	// Two roads leaving side by side (a busway beside a highway, two halves of
	// a split): the curb runs straight across between them.
	if (dot(a.end.frame.out, b.end.frame.out) > 0.9) {
		if (a.bareLeave && b.bareArrive) return { pts: [p0, p3], lead: none };
		// Two roads leaving side by side (a busway beside a highway, the two
		// halves of a split): the curb swings across in front of whichever end
		// sits further in, never behind either.
		const u = neg(a.end.frame.out);
		const ta = dot(p0, u);
		const tb = dot(p3, u);
		const facing = (e: EndInfo, toward: Pt) => {
			const sign = Math.sign(lateral(e, toward));
			return e.lanes
				.filter((l) => Math.sign((l.left + l.right) / 2) === sign)
				.flatMap((l) => [l.left, l.right])
				.map((o) => dot(offsetPoint(e.frame.p, e.frame.n, o), u));
		};
		const t = Math.max(ta, tb, ...facing(a.end, p3), ...facing(b.end, p0));
		return {
			pts: ending([p0, offsetPoint(p0, u, t - ta), offsetPoint(p3, u, t - tb), p3], 0.05),
			lead: none
		};
	}
	const turn = Math.acos(Math.max(-1, Math.min(1, dot(d0, d3))));
	const cross = d0.x * d3.y - d0.y * d3.x;
	if (turn > 0.05 && Math.abs(cross) > 1e-6) {
		// p0 + s d0 = p3 - t d3
		const rx = p3.x - p0.x;
		const ry = p3.y - p0.y;
		const sAt = (rx * d3.y - ry * d3.x) / cross;
		const tAt = (d0.x * ry - d0.y * rx) / cross;
		if (sAt > 0.05 && tAt > 0.05) {
			const x = offsetPoint(p0, d0, sAt);
			const tangent = Math.min(sAt, tAt);
			const radius = tangent / Math.tan(turn / 2);
			const from = offsetPoint(x, d0, -tangent);
			const to = offsetPoint(x, d3, tangent);
			const side = Math.sign(cross);
			const centre = offsetPoint(from, { x: -d0.y * side, y: d0.x * side }, radius);
			const a0 = Math.atan2(from.y - centre.y, from.x - centre.x);
			const steps = Math.max(2, Math.min(64, Math.ceil((radius * turn) / 0.4)));
			const arc: Pt[] = [];
			for (let i = 0; i <= steps; i++) {
				const t = a0 + (side * turn * i) / steps;
				arc.push({ x: centre.x + Math.cos(t) * radius, y: centre.y + Math.sin(t) * radius });
			}
			arc[arc.length - 1] = to;
			const lead: [number, number] = [sAt - tangent, tAt - tangent];
			return { pts: ending([p0, ...arc, p3], 0.02), lead };
		}
		// A fillet behind the curb point would pinch the other mouth. Follow the edges to their intersection.
		const reaches = (s: number, bare: boolean) => s > 0.05 || (bare && s > -OVERLAP);
		if (reaches(sAt, a.bareLeave) && reaches(tAt, b.bareArrive)) {
			return { pts: ending([p0, offsetPoint(p0, d0, sAt), p3], 0.02), lead: none };
		}
	}
	let k =
		turn < 1e-3
			? chord / 3
			: (chord * (2 / 3) * Math.tan(turn / 4)) / Math.sin(Math.max(turn / 2, 0.2));
	k = Math.min(k, chord / 3);
	// Neither handle may reach behind the other road's end line, or the curve
	// would cut across that road's sidewalk.
	const limit = (from: Pt, dir: Pt, line: Pt, out: Pt) => {
		const toward = dot(dir, out);
		if (toward <= 1e-6) return k;
		return Math.max(0, Math.min(k, -dot({ x: from.x - line.x, y: from.y - line.y }, out) / toward));
	};
	const p1 = offsetPoint(p0, d0, limit(p0, d0, p3, b.end.frame.out));
	const p2 = offsetPoint(p3, neg(d3), limit(p3, neg(d3), p0, a.end.frame.out));
	const n = Math.max(2, Math.min(64, Math.ceil(chord / 0.4)));
	const pts: Pt[] = [];
	for (let i = 0; i <= n; i++) pts.push(cubic(p0, p1, p2, p3, i / n));
	return { pts, lead: none };
}

export interface Outline {
	polygon: Pt[];
	corners: { a: string; b: string; pts: Pt[]; lead: [number, number] }[];
	curbs: Map<string, Curb>;
}

export const edgeAcross = (p: Pt, a: EndInfo, q: Pt, b: EndInfo, steps: number) =>
	curveBetween(p, neg(a.frame.run), q, b.frame.run, steps);

export function laneEdges(
	from: { end: EndInfo; lane: LaneEnd },
	to: { end: EndInfo; lane: LaneEnd },
	steps: number
) {
	const ends = (end: EndInfo, lane: LaneEnd, into: boolean) => {
		const [l, r] =
			(end.ref.end === 'end') === into ? [lane.left, lane.right] : [lane.right, lane.left];
		return [offsetPoint(end.frame.p, end.frame.n, l), offsetPoint(end.frame.p, end.frame.n, r)];
	};
	const [fl, fr] = ends(from.end, from.lane, true);
	const [tl, tr] = ends(to.end, to.lane, false);
	return {
		corners: [fl, fr, tl, tr],
		left: edgeAcross(fl, from.end, tl, to.end, steps),
		right: edgeAcross(fr, from.end, tr, to.end, steps)
	};
}

export function outlineOf(
	ends: EndInfo[],
	sides: [EndInfo[], EndInfo[]] | null = null,
	counts?: Counts,
	known: Junction['curbs'] = {}
): Outline {
	const curbs = curbsOf(ends, counts);
	const cycle = [...curbs.values()];
	const corners: Outline['corners'] = [];
	for (let i = 0; cycle.length > 1 && i < cycle.length; i++) {
		const a = cycle[i];
		const b = cycle[(i + 1) % cycle.length];
		const first = sides?.[0].includes(a.end);
		const round = known[`${a.end.key}~${b.end.key}`];
		const { pts, lead } = round
			? { pts: [a.leave, ...round, b.arrive], lead: none }
			: !sides || first === sides[0].includes(b.end)
				? cornerCurve(a, b)
				: {
						pts: first
							? edgeAcross(a.leave, a.end, b.arrive, b.end, TAPER.STEPS)
							: edgeAcross(b.arrive, b.end, a.leave, a.end, TAPER.STEPS).reverse(),
						lead: none
					};
		corners.push({ a: a.end.key, b: b.end.key, pts, lead });
	}
	// Each corner ends where the next end's mouth begins; the mouth runs on
	// across to where the next corner leaves.
	const polygon = corners.flatMap((c) => [...c.pts, ...curbs.get(c.b)!.mouth.slice(1, -1)]);
	return { polygon, corners, curbs };
}

export function outlinesAcross(between: { a: EndInfo; b: EndInfo; lanes: Set<LaneEnd> }[]) {
	const outlines = between
		.map(({ a, b, lanes }) => outlineOf([a, b], [[a], [b]], (l) => lanes.has(l)))
		.filter((o) => o.polygon.length >= 3);
	return {
		polygons: outlines.map((o) => o.polygon),
		corners: outlines.flatMap((o) => o.corners),
		curbs: outlines.flatMap((o) => [...o.curbs.values()])
	};
}

export function chainBetween(outline: Outline, from: string, to: string) {
	const start = outline.corners.findIndex((c) => c.a === from);
	if (start < 0) return null;
	const pts: Pt[] = [];
	const crossed: string[] = [];
	for (let k = 0; k < outline.corners.length; k++) {
		const c = outline.corners[(start + k) % outline.corners.length];
		pts.push(...c.pts);
		if (c.b === to) {
			const lead: [number, number] = [outline.corners[start].lead[0], c.lead[1]];
			return { pts, crossed, lead };
		}
		crossed.push(c.b);
		pts.push(...outline.curbs.get(c.b)!.mouth.slice(1, -1));
	}
	return null;
}
