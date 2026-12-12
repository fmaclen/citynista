// Setbacks: how far each road end stops short of its node, for curb corners
// or curb lines at a junction, and for the taper where two sides meet.

import { lateral, sidePoint } from '../road-model/connect';
import { NARROW } from '../road-model/defaults';
import { endsOf, laneEndOf, type RoadGeo } from '../road-model/ends';
import { type PathSample, TAPER, dot, frameAt, project } from '../road-model/geometry';
import type { End, Junction, Pt } from '../road-model/model';

import { type Curve, pointAt } from './segment-curve';
import type { Segment } from './segment.svelte';

export interface Arm {
	segment: Segment;
	curve: Curve;
	end: End;
	out: Pt;
	// Right normal of the segment's drawing direction at the node, and where
	// the road lies across it, offset included: its full width and its
	// roadway (kerb to kerb).
	n: Pt;
	full: { lo: number; hi: number };
	roadway: { lo: number; hi: number };
	half: number;
	// Whether the road has sidewalks or verges beyond its roadway.
	walks: boolean;
}

// Room past a crossing road's full width for a road's curb corners.
const CORNER_ROOM = 3;
// A narrow road without sidewalks of its own that only joins another
// (stopsOnCurb below) stops on that road's curb line (just inside it), so
// that road's sidewalk carries straight on across its mouth, as a crosswalk
// (road-model/corners.ts).
const CURB_GAP = -0.1;
// A road with sidewalks stops this far past the mouth of a road that stops
// on its curb line: its curb turns straight into that road's edge.
const MOUTH_ROOM = 0.5;
// A road crossing another at a slant is trimmed as if it crossed no more
// steeply than this (the sine of the angle between them).
const MIN_SIN = 0.3;
// A road without sidewalks lies over another where it does by more than
// this: one that stops on another's curb line laps it by design. Two roads
// lap most near their node, so as a drag takes the lap where one stops past
// this, the junction's reach along it grows from nothing.
const OVER = -CURB_GAP + 0.01;

// Where two sides of a node meet (its lanes find their way across), how far
// each side's lead road stops short: its side of the taper (`reach`: set by
// hand, held, or what the shifts need), never less than a little, nor less
// than a bend needs (TAPER in road-model/geometry.ts).
export function linkSetbacks(a: Arm, b: Arm, reach: number[]) {
	const d = dot(a.out, b.out);
	// A bend: both sides pull back far enough for the lanes to turn on a
	// curve (R tan(deflection / 2)).
	const deflection = Math.PI - Math.acos(Math.max(-1, Math.min(1, d)));
	const r = TAPER.BEND_RADIUS * Math.max(a.half, b.half);
	const bend = d < -TAPER.STRAIGHT ? 0 : r * Math.tan(Math.min(deflection, TAPER.SHARPEST) / 2);
	return reach.map((x) => Math.max(TAPER.THROUGH_GAP, x, bend));
}

// At a junction of three or more roads, how far each road stops short of the
// node when nothing is set by hand: far enough for curb corners or for the
// crossing roads' curb lines. These read each road as leaving straight, so
// two that curve apart slowly (the legs of a Y) can still lie over each
// other where they stop (parting, below).
export function setbacks(arms: Arm[]) {
	const out = new Map<Arm, number>();
	// Each arm's straight-on partner: the most nearly opposite arm, if it is
	// nearly opposite.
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
	// A road without sidewalks that is narrow from curb to curb (medians
	// included) and that no road faces across the node stops on the other
	// roads' curb lines, and they turn straight into its edges. Any other road
	// meets a road with sidewalks with curb corners, as one with sidewalks of
	// its own does. (The drawing asks more loosely, in
	// road-model/defaults.ts, joinsOnly: any narrow road nothing faces,
	// sidewalks or not, so a narrow street ending on another gets curb corners
	// here and the road it ends on is still carried across there.)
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
			// Past the other road's far edge on the arm's side, where that road
			// actually lies, and some, for curb corners; a road with sidewalks
			// only clears the mouth of a road stopping on its curb line, and
			// any other pair of roads stop on each other's curb lines.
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

// Where two roads at a junction still lie over each other where they stop
// (`trims`), the junction reaches along both until they are clear of each
// other, by two rules. Each road is taken as far as it lies over the other
// (all of it out from the node) without a break from where it stops. And
// each is taken as far as it lies over the stretch so taken of the other,
// so one that leaves clear of the other and swings back beside it is
// covered too. Contact further out, past a stretch where they lie apart
// (roads parting round a block and meeting again, or ending side by side),
// is no part of this junction. Returns how far it reaches along each road,
// in the order of `arms`.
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
			// How far the far end of contact can lie from the node.
			const near = (to: number) => to + bodies[i].wide + bodies[k].wide;
			const ti = lastOver(arms[i], bodies[i], overlap(i, k, rk), trims[i], near(rk));
			const tk = lastOver(arms[k], bodies[k], overlap(k, i, ri), trims[k], near(ri));
			reach[i] = Math.max(reach[i], ri, ti);
			reach[k] = Math.max(reach[k], rk, tk);
		}
	return reach;
}

// A road's line as drawn from its start, and where its width lies across
// that line's right normal a distance along it: its shift blends linearly
// from one end's to the other's (core/road-line.ts).
function bodyOf({ curve, segment, full, roadway }: Arm) {
	const line: PathSample = {
		pts: curve.arc.map((_, i) => pointAt(curve, i / (curve.arc.length - 1))),
		s: curve.arc,
		length: curve.length
	};
	const { offsetStart: o0, offsetEnd: o1 } = segment;
	// Widths are relative to the shared node. The sampled axis already includes its displacement.
	const off = (full.lo + full.hi) / 2;
	const shift = (s: number) => o0 + ((o1 - o0) * s) / (curve.length || 1);
	const at = (w: { lo: number; hi: number }) => (s: number) => ({
		lo: w.lo - off + shift(s),
		hi: w.hi - off + shift(s)
	});
	// How far any of it lies from its line, at most.
	const wide = (full.hi - full.lo) / 2 + Math.max(Math.abs(o0), Math.abs(o1));
	return { line, span: at(full), roadway: at(roadway), wide };
}

type Body = ReturnType<typeof bodyOf>;

// Whether a road, cut across a distance from its node, lies over another
// road out from the node, short of `to` and of its far end: by any amount
// if it has sidewalks, by more than OVER if not. A road without sidewalks of
// its own ends across another's sidewalk (it carries on there as a
// crossing), so it is read against that road's roadway alone.
function overlapOf(arm: Arm, own: Body, other: Arm, theirs: Body, to = Infinity) {
	const { line } = theirs;
	const [span, over] = arm.walks ? [theirs.span, 0] : [theirs.roadway, OVER];
	return (d: number) => {
		const s = arm.end === 'start' ? d : own.line.length - d;
		const f = frameAt(own.line, s);
		const { lo, hi } = own.span(s);
		return [0, 0.25, 0.5, 0.75, 1].some((k) => {
			const x = lo + (hi - lo) * k;
			const p = { x: f.p.x + f.n.x * x, y: f.p.y + f.n.y * x };
			const at = project(line, p).s;
			const along = other.end === 'start' ? at : line.length - at;
			if (along <= 0 || along >= Math.min(to, line.length)) return false;
			const g = frameAt(line, at);
			const across = (p.x - g.p.x) * g.n.x + (p.y - g.p.y) * g.n.y;
			const { lo: l, hi: h } = span(at);
			return across > l + over && across < h - over;
		});
	};
}

// The first distance from `from` on out along a road where it no longer lies
// over (to a centimetre or so), or all of it if it never gets clear.
function clearAlong(arm: Arm, over: (d: number) => boolean, from: number) {
	let d = from;
	while (d < arm.curve.length && over(d)) d += 1;
	if (d === from) return from;
	return d >= arm.curve.length ? arm.curve.length : edge(over, d - 1, d);
}

// How far out along a road from `from` it lies over (to a centimetre or so),
// read a metre at a time; `from` where it doesn't. Where its middle lies
// further than `near` from the node it can't, and it gets no closer by more
// than it goes on, so the reading skips ahead.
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

// The taper a node of two roads needs (long enough for the furthest any
// connection shifts sideways), and the shortest it may be set to. Sidewalks
// follow the roadway's taper; where only walks carry on (no car lane runs
// on across the node) the furthest a walk shifts sets it, at a walker's
// steeper rate.
export function taperFor(junction: Junction, geos: Map<string, RoadGeo>) {
	const ends = endsOf(junction, geos);
	let shift = 0;
	let walkShift = 0;
	let roadway = false;
	for (const c of junction.connections) {
		const a = laneEndOf(ends, c.from);
		const b = laneEndOf(ends, c.to);
		if (!a || !b || a.end === b.end) continue;
		const walk = a.lane.lane.kind === 'walk';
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
	const [s, along, least] = roadway
		? [shift, TAPER.ALONG_PER_SHIFT, TAPER.LEAST_ALONG_PER_SHIFT]
		: [walkShift, TAPER.WALK_ALONG_PER_SHIFT, TAPER.LEAST_WALK_ALONG_PER_SHIFT];
	return {
		need: Math.max(TAPER.THROUGH_GAP * 2, s * along),
		least: Math.max(TAPER.THROUGH_GAP * 2, s * least)
	};
}
