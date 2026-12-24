import { lateral, sidePoint } from '../road-model/connect';
import { NARROW } from '../road-model/defaults';
import { type EndInfo, laneEndOf } from '../road-model/ends';
import { type RoadPath, TAPER, dot, frameAt, projectAlong } from '../road-model/geometry';
import type { End, Junction, Pt } from '../road-model/model';

import type { Curve } from '../geometry/alignment';
import type { Segment } from './graph';

export interface Arm {
	segment: Segment;
	curve: Curve;
	end: End;
	out: Pt;
	n: Pt;
	full: { lo: number; hi: number };
	roadway: { lo: number; hi: number };
	half: number;
	// A path or a road with sidewalks or verges needs the full corner clear.
	walks: boolean;
}

const CORNER_ROOM = 3;
// A slight overlap keeps the sidewalk continuous across a side road.
const CURB_GAP = -0.1;
const MOUTH_ROOM = 0.5;
// A road crossing another at a slant is trimmed as if it crossed no more
// steeply than this (the sine of the angle between them).
const MIN_SIN = 0.3;
// Allow the intentional overlap at the curb before growing the junction.
const OVER = -CURB_GAP + 0.01;

export function linkSetbacks(a: Arm, b: Arm, reach: number[]) {
	const d = dot(a.out, b.out);
	const deflection = Math.PI - Math.acos(Math.max(-1, Math.min(1, d)));
	const r = (TAPER.BEND_RADIUS * Math.max(a.segment.totalWidth, b.segment.totalWidth)) / 2;
	const bend = d < -TAPER.STRAIGHT ? 0 : r * Math.tan(Math.min(deflection, TAPER.SHARPEST) / 2);
	return reach.map((x) => Math.max(TAPER.THROUGH_GAP, x, bend));
}

export function setbacks(arms: Arm[]) {
	const out = new Map<Arm, number>();
	const partner = new Map<Arm, Arm>();
	const pairs = arms
		.flatMap((a, i) => arms.slice(i + 1).map((b) => ({ a, b, d: dot(a.out, b.out) })))
		.filter((p) => p.d < -0.9)
		.sort((x, y) => x.d - y.d);
	for (const p of pairs) {
		if (partner.has(p.a) || partner.has(p.b)) continue;
		partner.set(p.a, p.b);
		partner.set(p.b, p.a);
	}
	const stopsOnCurb = (a: Arm) =>
		!a.walks && a.roadway.hi - a.roadway.lo < NARROW && !partner.has(a);
	const cornered = (a: Arm, b: Arm) => (a.walks || b.walks) && !stopsOnCurb(a) && !stopsOnCurb(b);
	for (const arm of arms) {
		let trim = 0;
		for (const other of arms) {
			if (other === arm || partner.get(arm) === other) continue;
			const cos = dot(arm.out, other.out);
			// How the arm crosses the other road: which side of it the arm
			// leaves on, and how steeply.
			const side = dot(arm.out, other.n);
			const sin = Math.max(MIN_SIN, Math.abs(side));
			// Leave turning room beyond the far edge unless the side road stops at the curb.
			const span = cornered(arm, other) ? other.full : other.roadway;
			const room = cornered(arm, other)
				? CORNER_ROOM
				: arm.walks && stopsOnCurb(other)
					? MOUTH_ROOM
					: CURB_GAP;
			const edge = side >= 0 ? span.hi : -span.lo;
			const clear = Math.max(0, edge + room);
			const need = cos > 0 ? (clear + arm.half * cos) / sin : clear;
			trim = Math.max(trim, need);
		}
		out.set(arm, trim);
	}
	return out;
}

export function parting(arms: Arm[], trims: number[]) {
	const reach = [...trims];
	const bodies = arms.map(bodyOf);
	const overlap = (i: number, k: number, to?: number) =>
		overlapOf(arms[i], bodies[i], arms[k], bodies[k], to);
	for (let i = 0; i < arms.length; i++)
		for (let k = i + 1; k < arms.length; k++) {
			const ri = clearAlong(arms[i], overlap(i, k), trims[i]);
			const rk = clearAlong(arms[k], overlap(k, i), trims[k]);
			if (ri === trims[i] && rk === trims[k]) continue;
			const near = (to: number) => to + bodies[i].wide + bodies[k].wide;
			const ti = lastOver(arms[i], bodies[i], overlap(i, k, rk), trims[i], near(rk));
			const tk = lastOver(arms[k], bodies[k], overlap(k, i, ri), trims[k], near(ri));
			reach[i] = Math.max(reach[i], ri, ti);
			reach[k] = Math.max(reach[k], rk, tk);
		}
	return reach;
}

function bodyOf({ curve, segment, full, roadway }: Arm) {
	const line: RoadPath = { curve, from: 0, length: curve.length };
	const { offsetStart: o0, offsetEnd: o1 } = segment;
	// Widths are relative to the shared node. The sampled axis already includes its displacement.
	const off = (full.lo + full.hi) / 2;
	const shift = (s: number) => o0 + ((o1 - o0) * s) / (curve.length || 1);
	const at = (w: { lo: number; hi: number }) => (s: number) => ({
		lo: w.lo - off + shift(s),
		hi: w.hi - off + shift(s)
	});
	const wide = (full.hi - full.lo) / 2 + Math.max(Math.abs(o0), Math.abs(o1));
	return { line, span: at(full), roadway: at(roadway), wide };
}

type Body = ReturnType<typeof bodyOf>;

function overlapOf(arm: Arm, own: Body, other: Arm, theirs: Body, to = Infinity) {
	const { line } = theirs;
	// A fork has no shared curb. Cut both branches clear of one another
	// so the junction and its banks can meet each whole end face.
	const fork = !arm.walks && !other.walks && dot(arm.out, other.out) > 0.9;
	const span = arm.walks ? theirs.span : theirs.roadway;
	const over = arm.walks ? 0 : fork ? -0.05 : OVER;
	return (d: number) => {
		const s = arm.end === 'start' ? d : own.line.length - d;
		const f = frameAt(own.line, s);
		const { lo, hi } = own.span(s);
		return [0, 0.25, 0.5, 0.75, 1].some((k) => {
			const x = lo + (hi - lo) * k;
			const p = { x: f.p.x + f.n.x * x, y: f.p.y + f.n.y * x };
			const at = projectAlong(line, p);
			const along = other.end === 'start' ? at : line.length - at;
			if (along <= 0 || along >= Math.min(to, line.length)) return false;
			const g = frameAt(line, at);
			const across = (p.x - g.p.x) * g.n.x + (p.y - g.p.y) * g.n.y;
			const { lo: l, hi: h } = span(at);
			return across > l + over && across < h - over;
		});
	};
}

// Search from the junction outwards. A curved branch can cross the same road again.
function clearAlong(arm: Arm, over: (d: number) => boolean, from: number) {
	let d = from;
	while (d < arm.curve.length && over(d)) d += 1;
	if (d === from) return from;
	return d >= arm.curve.length ? arm.curve.length : edge(over, d - 1, d);
}

function lastOver(arm: Arm, own: Body, over: (d: number) => boolean, from: number, near: number) {
	const length = arm.curve.length;
	const node = arm.end === 'start' ? arm.curve.a : arm.curve.b;
	let last = -1;
	for (let d = from; d < length; ) {
		if (over(d)) last = d;
		const p = frameAt(own.line, arm.end === 'start' ? d : length - d).p;
		d += Math.max(1, Math.hypot(p.x - node.x, p.y - node.y) - near);
	}
	if (last < 0) return from;
	return over(length) ? length : edge(over, last, Math.min(length, last + 1));
}

// Where a road stops lying over, between a distance where it does and one
// where it doesn't.
function edge(over: (d: number) => boolean, lo: number, hi: number) {
	for (let k = 0; k < 7; k++) {
		const mid = (lo + hi) / 2;
		if (over(mid)) lo = mid;
		else hi = mid;
	}
	return hi;
}

export function taperFor(junction: Junction, ends: EndInfo[]) {
	let shift = 0;
	let walkShift = 0;
	let roadway = false;
	for (const c of junction.connections) {
		const a = laneEndOf(ends, c.from);
		const b = laneEndOf(ends, c.to);
		if (!a || !b || a.end === b.end) continue;
		const walk = a.lane.lane.role === 'pedestrian';
		roadway ||= !walk;
		// Lanes of a road attached at an edge are read across the road it
		// joins (its own frame leans by the angle it joins at), at the point
		// it joins, so the taper's own trim never changes the shift.
		const attached = junction.sides?.includes(a.end.key) || junction.sides?.includes(b.end.key);
		const ref = ends.find((e) => !junction.sides?.includes(e.key)) ?? ends[0];
		const across = (p: Pt) => p.x * ref.frame.n.x + p.y * ref.frame.n.y;
		const moved = attached
			? Math.abs(
					across(sidePoint(a.end, a.lane, junction.anchors ?? {})) -
						across(sidePoint(b.end, b.lane, junction.anchors ?? {}))
				)
			: Math.abs(lateral(a.end, a.lane, true) - lateral(b.end, b.lane, false));
		if (walk) walkShift = Math.max(walkShift, moved);
		else shift = Math.max(shift, moved);
	}
	// On a bridge the outside edge carries a barrier even when an
	// unconnected sidewalk ends. Allow room for it to change width.
	if (ends.length === 2 && ends.some((e) => e.road.elevated)) {
		const extent = (e: EndInfo, into: boolean, side: number) =>
			e.lanes.length
				? Math.max(...e.lanes.map((l) => side * lateral(e, l, into) + (l.right - l.left) / 2))
				: 0;
		for (const side of [-1, 1]) {
			const delta = Math.abs(extent(ends[0], true, side) - extent(ends[1], false, side));
			if (roadway) shift = Math.max(shift, delta);
			else walkShift = Math.max(walkShift, delta);
		}
	}
	const [s, along, least] = roadway
		? [shift, TAPER.ALONG_PER_SHIFT, TAPER.LEAST_ALONG_PER_SHIFT]
		: [walkShift, TAPER.WALK_ALONG_PER_SHIFT, TAPER.LEAST_WALK_ALONG_PER_SHIFT];
	return {
		need: Math.max(TAPER.THROUGH_GAP * 2, s * along),
		least: Math.max(TAPER.THROUGH_GAP * 2, s * least)
	};
}
