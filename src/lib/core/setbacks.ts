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
	// A climbing branch is level only until it parts from the others.
	sloped: boolean;
}

const CORNER_ROOM = 3;
// A slight overlap keeps the sidewalk continuous across a side road.
const CURB_GAP = -0.1;
const MOUTH_ROOM = 0.5;
// Beyond where two roads part, to round the ground between them.
const NOSE_ROOM = 1.5;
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

// Each arm comes with the road it follows, past every node where that road
// only carries on. A junction would like `least` along it, room to round every
// corner included, or `stop` where the roads lie together further than that.
// It can't do without `clear`: short of it the arm's end lies on another road.
export function reaches(runs: Arm[][]) {
	const arms = runs.map((run) => run[0]);
	// A road that loops back to its own junction gives each end half of itself.
	const loops = (run: Arm[]) =>
		runs.some((other) => other !== run && other[0].segment === run[run.length - 1].segment);
	const bodies = runs.map((run) => bodyOf(run, loops(run) ? 0.5 : 1));
	const bends = runs.map((run) => run.some((a) => a.curve.c || dot(a.out, run[0].out) < 0.9999));
	// Curved roads can part sooner than their headings at the node say.
	const parted = (i: number, k: number, estimate: number) => {
		if (!bends[i] && !bends[k]) return Infinity;
		const over = overlapOf(bodies[i], bodies[k]);
		return over(estimate) ? Infinity : clearAlong(bodies[i], over, 0);
	};
	const trims = setbacks(arms, parted);
	const reach = parting(
		bodies,
		trims.map((t) => t.least)
	);
	return trims.map(({ least, clear }, i) => ({
		least,
		stop: reach[i] > least && !arms[i].walks && !arms[i].sloped ? reach[i] + NOSE_ROOM : reach[i],
		clear: reach[i] > least ? reach[i] : clear,
		// Another bare road leans toward this one, with ground between the two.
		beside: arms.some((b) => !arms[i].walks && !b.walks && b !== arms[i] && leans(b, arms[i]))
	}));
}

const leans = (a: Arm, b: Arm) => dot(a.out, b.out) > 0.2;

function setbacks(arms: Arm[], parted: (i: number, k: number, estimate: number) => number) {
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
	return arms.map((arm, i) => {
		let [least, clear] = [0, 0];
		for (const [k, other] of arms.entries()) {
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
			const past = ({ lo, hi }: typeof span, room: number) => {
				const edge = Math.max(0, (side >= 0 ? hi : -lo) + room);
				return cos > 0 ? (edge + arm.half * cos) / sin : edge;
			};
			const rounded = past(span, room);
			const beyond = cos > 0 && !cornered(arm, other) ? parted(i, k, rounded) : Infinity;
			least = Math.max(least, Math.min(rounded, beyond + NOSE_ROOM));
			clear = Math.max(clear, Math.min(past(other.roadway, CURB_GAP), beyond));
		}
		return { least, clear: Math.min(least, clear) };
	});
}

function parting(bodies: Body[], trims: number[]) {
	const reach = [...trims];
	const overlap = (i: number, k: number, to?: number) => overlapOf(bodies[i], bodies[k], to);
	for (let i = 0; i < bodies.length; i++)
		for (let k = i + 1; k < bodies.length; k++) {
			const ri = clearAlong(bodies[i], overlap(i, k), trims[i]);
			const rk = clearAlong(bodies[k], overlap(k, i), trims[k]);
			if (ri === trims[i] && rk === trims[k]) continue;
			const near = (to: number) => to + bodies[i].wide + bodies[k].wide;
			const ti = lastOver(bodies[i], overlap(i, k, rk), trims[i], near(rk));
			const tk = lastOver(bodies[k], overlap(k, i, ri), trims[k], near(ri));
			reach[i] = Math.max(reach[i], ri, ti);
			reach[k] = Math.max(reach[k], rk, tk);
		}
	return reach;
}

function pieceOf({ curve, segment, full, roadway, end }: Arm, from: number) {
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
	return { line, end, from, span: at(full), roadway: at(roadway), wide };
}

function bodyOf(run: Arm[], share: number) {
	let length = 0;
	const pieces = run.map((arm) => {
		const piece = pieceOf(arm, length);
		length += arm.curve.length;
		return piece;
	});
	const frame = (d: number) => {
		const piece = pieces.findLast((p) => p.from <= d) ?? pieces[0];
		const s = piece.end === 'start' ? d - piece.from : piece.line.length - (d - piece.from);
		return { ...frameAt(piece.line, s), span: piece.span(s) };
	};
	const wide = Math.max(...pieces.map((p) => p.wide));
	return { arm: run[0], pieces, length: length * share, frame, wide };
}

type Body = ReturnType<typeof bodyOf>;

function overlapOf(own: Body, theirs: Body, limit = Infinity) {
	const to = Math.min(limit, theirs.length);
	const [arm, other] = [own.arm, theirs.arm];
	// A fork has no shared curb. Cut both branches clear of one another
	// so the junction and its banks can meet each whole end face.
	const fork = !arm.walks && !other.walks && dot(arm.out, other.out) > 0.9;
	const over = arm.walks ? 0 : fork ? -0.05 : OVER;
	const last = theirs.pieces[theirs.pieces.length - 1];
	const under = (p: Pt, piece: Body['pieces'][number]) => {
		const { line, end, from } = piece;
		if (from >= to) return false;
		const at = projectAlong(line, p);
		const along = end === 'start' ? at : line.length - at;
		const g = frameAt(line, at);
		const [dx, dy] = [p.x - g.p.x, p.y - g.p.y];
		// Past either end of the whole road is clear of it. Where its pieces
		// meet at a slight bend, the outside of the bend is not.
		if (along <= 0 && (from === 0 || Math.abs(dx * g.t.x + dy * g.t.y) > 1)) return false;
		if (along >= Math.min(to - from, line.length)) {
			if (piece === last || along < line.length) return false;
			if (Math.abs(dx * g.t.x + dy * g.t.y) > 1) return false;
		}
		const across = dx * g.n.x + dy * g.n.y;
		const { lo, hi } = arm.walks ? piece.span(at) : piece.roadway(at);
		return across > lo + over && across < hi - over;
	};
	return (d: number) => {
		const f = own.frame(d);
		const { lo, hi } = f.span;
		return [0, 0.25, 0.5, 0.75, 1].some((k) => {
			const x = lo + (hi - lo) * k;
			const p = { x: f.p.x + f.n.x * x, y: f.p.y + f.n.y * x };
			return theirs.pieces.some((piece) => under(p, piece));
		});
	};
}

// Search from the junction outwards. A curved branch can cross the same road again.
function clearAlong({ length }: Body, over: (d: number) => boolean, from: number) {
	let d = from;
	while (d < length && over(d)) d += 1;
	if (d === from) return from;
	return d >= length ? length : edge(over, d - 1, d);
}

function lastOver(
	{ frame, length }: Body,
	over: (d: number) => boolean,
	from: number,
	near: number
) {
	const node = frame(0).p;
	let last = -1;
	for (let d = from; d < length; ) {
		if (over(d)) last = d;
		const { p } = frame(d);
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
