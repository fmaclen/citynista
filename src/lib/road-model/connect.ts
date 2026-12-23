import type { EndInfo, LaneEnd } from './ends';
import { dot, frameAt } from './geometry';
import { laneKey, type Connection, type Lane, type Pt, isTravel } from './model';

// Lane ids are local to a road. They mean the same thing either side of a
// cut, but two unrelated roads can both have an l0.
export function sameAlignment(a: EndInfo, b: EndInfo) {
	const id = a.road.alignmentId;
	return id !== undefined && id === b.road.alignmentId;
}

// Positive turns go right (y grows downward).
const between = (a: Pt, b: Pt) => Math.atan2(a.y * b.x - a.x * b.y, -a.x * b.x - a.y * b.y);
export const turnFrom = (from: EndInfo, to: EndInfo) => between(from.frame.out, to.frame.out);

// Metres over which a change of curvature counts as turning off.
const COURSE = 10;

// How far one road turns off another's course at their node. A road that goes
// on bending as it did holds its course, and one that straightens leaves it.
export function courseFrom(from: EndInfo, to: EndInfo) {
	const leaving = ({ road: { path }, ref, frame }: EndInfo) => {
		const { curve } = path;
		if (!curve.c) return { out: frame.out, bend: 0 };
		const start = ref.end === 'start';
		const at = frameAt({ curve, from: 0, length: curve.length }, start ? 0 : curve.length);
		return start
			? { out: at.t, bend: at.curvature }
			: { out: { x: -at.t.x, y: -at.t.y }, bend: -at.curvature };
	};
	const [a, b] = [leaving(from), leaving(to)];
	return between(a.out, b.out) + Math.max(-1, Math.min(1, (a.bend + b.bend) * COURSE));
}

// At a balanced fork, prefer the left exit within one degree of straightest.
// A small move or a change of insertion order should not swap all the lanes.
export const TURN_TIE = Math.PI / 180;

export function kindOf(lane: Lane) {
	if (lane.role === 'buffer') return lane.material === 'grass' ? 'grass' : 'buffer';
	return lane.role === 'vehicle' ? 'drive' : 'walk';
}

export function lateral(end: EndInfo, lane: LaneEnd, into: boolean) {
	const mid = (lane.left + lane.right) / 2 - end.centre;
	// Offsets grow to the right of the drawing direction; a road's start faces
	// the node against it.
	const along = (end.ref.end === 'end') === into;
	return along ? mid : -mid;
}

function fromKerb(end: EndInfo, into: boolean) {
	const kerb = Math.max(
		...end.lanes
			.filter((l) => isTravel(l.lane))
			.map((l) => lateral(end, l, into) + (l.right - l.left) / 2)
	);
	return (lane: LaneEnd) => kerb - lateral(end, lane, into);
}

type Position = (l: LaneEnd) => number;

function pairInOrder(a: LaneEnd[], b: LaneEnd[], pa: Position, pb: Position, tie = 0) {
	const short = a.length <= b.length;
	const [s, l] = short ? [a, b] : [b, a];
	const [ps, pl] = short ? [pa, pb] : [pb, pa];
	let best = 0;
	let bestCost = Infinity;
	for (let k = 0; k + s.length <= l.length; k++) {
		const cost = s.reduce((sum, x, i) => sum + Math.abs(ps(x) - pl(l[k + i])), 0);
		if (cost < bestCost - tie) {
			bestCost = cost;
			best = k;
		}
	}
	const pairs: [LaneEnd, LaneEnd][] = s.map((x, i) =>
		short ? [x, l[best + i]] : [l[best + i], x]
	);
	const rest = l.filter((_, i) => i < best || i >= best + s.length);
	return { pairs, restA: short ? [] : rest, restB: short ? rest : [] };
}

const nearest = <T>(pool: T[], to: number, at: (x: T) => number) =>
	pool.reduce((best, x) => (Math.abs(at(x) - to) < Math.abs(at(best) - to) ? x : best));

// How far right of an approach an exit starts. Of two that part gradually the
// one further right is the right turn, whichever way each points by then.
function rightOf(from: EndInfo, to: EndInfo) {
	const { p, out } = from.frame;
	const right = { x: out.y, y: -out.x };
	const starts = to.outgoing.map(({ point }) => dot({ x: point.x - p.x, y: point.y - p.y }, right));
	return starts.reduce((sum, x) => sum + x, 0) / starts.length;
}

// A turn this sharp (45 degrees) leaves the road ahead.
const ASIDE = Math.PI / 4;

// Keep lane identities across a split. Fit the remaining run to the
// smallest lateral shift, preferring the kerb in a tie within 1 cm.
function straight(from: EndInfo, to: EndInfo, others: EndInfo[]) {
	const pi = (l: LaneEnd) => lateral(from, l, true);
	const po = (l: LaneEnd) => lateral(to, l, false);
	const fixed: [LaneEnd, LaneEnd][] = [];
	const aligned = sameAlignment(from, to);
	const rest = from.incoming.filter((a) => {
		const b = aligned && to.outgoing.find((b) => b.ref.lane === a.ref.lane);
		if (b) fixed.push([a, b]);
		return !b;
	});
	const available = to.outgoing.filter((b) => !fixed.some((pair) => pair[1] === b));
	rest.sort((a, b) => pi(b) - pi(a));
	available.sort((a, b) => po(b) - po(a));
	// Where the road ahead is itself a turn, the lanes on that side take it.
	// Otherwise the lanes left over lie on the side there is a turn to take.
	const turn = turnFrom(from, to);
	const over = rest.length - available.length;
	const sides = new Set(others.map((e) => rightOf(from, e) >= rightOf(from, to)));
	if (over > 0 && (Math.abs(turn) > ASIDE || sides.size === 1)) {
		const first = (Math.abs(turn) > ASIDE ? turn > 0 : sides.has(false)) ? 0 : over;
		const taking = rest.splice(first, available.length);
		const pairs = taking.map((x, i): [LaneEnd, LaneEnd] => [x, available[i]]);
		return { pairs: fixed.concat(pairs), spare: rest, extra: [] };
	}
	const fit = pairInOrder(rest, available, pi, po, 0.01);
	return { pairs: fixed.concat(fit.pairs), spare: fit.restA, extra: fit.restB };
}

function matchSurfaces(
	out: Connection[],
	a: LaneEnd[],
	b: LaneEnd[],
	pa: Position,
	pb: Position,
	attached?: (l: LaneEnd) => boolean
) {
	const others = (lanes: LaneEnd[], pos: Position) =>
		lanes.filter((l) => !isTravel(l.lane)).sort((x, y) => pos(x) - pos(y));
	const left = others(a, pa),
		right = others(b, pb);
	for (const kind of new Set(left.map((l) => kindOf(l.lane)))) {
		const keep = (l: LaneEnd) => kindOf(l.lane) === kind;
		let x = left.filter(keep),
			y = right.filter(keep);
		if (attached) {
			const host = (l: LaneEnd) => !attached(l);
			const { pairs } = pairInOrder(x.filter(host), y.filter(host), pa, pb);
			for (const [p, q] of pairs) out.push({ from: p.ref, to: q.ref });
			x = x.filter((l) => !pairs.some(([p]) => p === l));
			y = y.filter((l) => !pairs.some(([, q]) => q === l));
		}
		for (const [p, q] of pairInOrder(x, y, pa, pb).pairs) out.push({ from: p.ref, to: q.ref });
	}
}

// Two one-way roads leaving side by side are the halves of one road, so going
// from one into the other is a U-turn, for where there is any other way on.
const halves = (from: EndInfo, to: EndInfo) =>
	!from.outgoing.length && !to.incoming.length && dot(from.frame.out, to.frame.out) > 0.7;

// Where each lane of a short road out of a junction leads at its far end.
export type Onward = Map<string, Pt[]>;

// A turn this sharp (135 degrees) goes back the way it came.
const BACK = (3 * Math.PI) / 4;

export function defaultConnections(ends: EndInfo[], onward: Onward = new Map()): Connection[] {
	const out: Connection[] = [];
	const add = (from: LaneEnd, to: LaneEnd) => out.push({ from: from.ref, to: to.ref });
	for (const from of ends) {
		if (!from.incoming.length) continue;
		const exits = ends.filter(
			(e) => e !== from && e.outgoing.length && (ends.length === 2 || !halves(from, e))
		);
		if (!exits.length) continue;
		const aligned = exits.filter((e) => sameAlignment(from, e));
		const possible = aligned.length ? aligned : exits;
		const turn = (to: EndInfo) => courseFrom(from, to);
		const least = Math.min(...possible.map((e) => Math.abs(turn(e))));
		const ahead = possible
			.filter((e) => Math.abs(turn(e)) <= least + TURN_TIE)
			.sort((a, b) => turn(a) - turn(b) || a.key.localeCompare(b.key))[0];

		const isBack = (to: EndInfo) => Math.abs(turnFrom(from, to)) > BACK;
		const aside = exits.filter((e) => e !== ahead && !isBack(e));
		const { pairs, spare, extra } = straight(from, ahead, aside);
		for (const [x, y] of pairs) add(x, y);
		const across = (l: LaneEnd) => lateral(from, l, true);
		const through = pairs.map(([x]) => x).sort((x, y) => across(x) - across(y));
		const lo = across(through[0]),
			hi = across(through.at(-1)!);
		if (extra.length || spare.length) {
			const into = fromKerb(from, true),
				away = fromKerb(ahead, false);
			for (const y of extra) add(nearest(from.incoming, away(y), into), y);
			for (const x of spare)
				if (ends.length === 2 || (across(x) >= lo && across(x) <= hi))
					add(x, nearest(ahead.outgoing, into(x), away));
		}
		// Each turn uses spare lanes on that side or the outer through lane.
		// Match both sides from the outside in, even on a reversed road.
		const onRight = (to: EndInfo) => rightOf(from, to) >= rightOf(from, ahead);
		const turned = new Set<LaneEnd>();
		for (const to of exits) {
			if (to === ahead) continue;
			const right = onRight(to);
			// Nobody turns back where there is a turn to take on that side.
			if (isBack(to) && aside.some((e) => onRight(e) === right)) continue;
			const turning = spare.filter((x) => (right ? across(x) > hi : across(x) < lo));
			if (!right) turning.reverse();
			if (!turning.length) turning.push(right ? through.at(-1)! : through[0]);
			const reverse = (to.ref.end === 'start') === right;
			// Nor into a lane that only leads back beyond the median.
			const leadsBack = (l: LaneEnd) => {
				const headings = onward.get(laneKey(l.ref));
				return !!headings?.length && headings.every((h) => dot(h, from.frame.out) > 0.7);
			};
			const good = to.outgoing.filter((l) => !leadsBack(l));
			const targets = good.length ? good : to.outgoing;
			turning.forEach((x, i) => {
				const k = Math.min(i, targets.length - 1);
				add(x, targets[reverse ? targets.length - 1 - k : k]);
				turned.add(x);
			});
		}
		// A lane with no turn on its side merges into the road ahead.
		if (ends.length > 2)
			for (const x of spare)
				if (!turned.has(x) && (across(x) < lo || across(x) > hi))
					add(x, nearest(ahead.outgoing, fromKerb(from, true)(x), fromKerb(ahead, false)));
	}
	if (ends.length === 2) {
		const [a, b] = ends;
		matchSurfaces(
			out,
			a.lanes,
			b.lanes,
			(l) => lateral(a, l, true),
			(l) => lateral(b, l, false)
		);
	}
	return out;
}

export function sidePoint(end: EndInfo, lane: LaneEnd, anchors: Record<string, Pt>) {
	const anchor = anchors[end.key];
	if (!anchor) return lane.point;
	const { p, n } = end.frame;
	const across = (lane.point.x - p.x) * n.x + (lane.point.y - p.y) * n.y;
	return { x: anchor.x + n.x * across, y: anchor.y + n.y * across };
}

// Read attached ends together across the host's normal. There are no
// turns, but an unmatched lane may merge into the adjacent host lane.
export function sideConnections(
	groups: [EndInfo[], EndInfo[]],
	anchors: Record<string, Pt> = {}
): Connection[] {
	const out: Connection[] = [];
	const ref = groups[0][0];
	const at = new Map<LaneEnd, Pt>();
	const endOf = new Map<LaneEnd, EndInfo>();
	for (const e of [...groups[0], ...groups[1]])
		for (const l of e.lanes) {
			at.set(l, sidePoint(e, l, anchors));
			endOf.set(l, e);
		}
	const pos = (l: LaneEnd) => {
		const p = at.get(l) ?? l.point;
		return (p.x - ref.frame.p.x) * ref.frame.n.x + (p.y - ref.frame.p.y) * ref.frame.n.y;
	};
	const lanes = (g: EndInfo[], keep: (l: LaneEnd) => boolean) =>
		g.flatMap((e) => e.lanes.filter(keep)).sort((x, y) => pos(x) - pos(y));
	const travel = (flow: string) => (l: LaneEnd) => isTravel(l.lane) && l.flow === flow;
	const attached = (l: LaneEnd) => !!anchors[endOf.get(l)!.key];
	const hosts = groups.flatMap((g, side) =>
		lanes(
			g.filter((e) => !anchors[e.key]),
			(l) => isTravel(l.lane)
		).map((lane) => ({ lane, from: lane.flow === 'in' ? side : 1 - side }))
	);
	const through = groups.every((g) => g.some((e) => !anchors[e.key]));
	const beside = (x: LaneEnd, y: LaneEnd) => {
		const [own, host] = attached(x) ? [x, y] : [y, x];
		if (!through || !attached(own) || attached(host))
			return Math.abs(pos(x) - pos(y)) <= x.right - x.left + y.right - y.left;
		const there = endOf.get(host)!.lanes.filter((l) => isTravel(l.lane));
		return nearest(there, pos(own), pos) === host;
	};
	const join = (ins: LaneEnd[], outs: LaneEnd[]) => {
		if (!ins.length || !outs.length) return;
		const own = (pool: LaneEnd[]) => pool.filter((l) => !attached(l));
		const [ahead, on] = [own(ins), own(outs)];
		// A road that carries on lane for lane does so first. Whatever joins or
		// leaves at its edges then shares the lane beside it.
		const carries = ahead.length > 0 && ahead.length === on.length;
		const { pairs, restA, restB } = carries
			? {
					pairs: ahead.map((a, i) => [a, on[i]]),
					restA: ins.filter(attached),
					restB: outs.filter(attached)
				}
			: pairInOrder(ins, outs, pos, pos);
		for (const [a, b] of pairs) out.push({ from: a.ref, to: b.ref });
		// A lane left over joins the nearest going its way, if that is next to
		// it.
		for (const b of restB) {
			const a = nearest(carries ? ahead : ins, pos(b), pos);
			if (beside(a, b)) out.push({ from: a.ref, to: b.ref });
		}
		for (const a of restA) {
			const b = nearest(carries ? on : outs, pos(a), pos);
			if (beside(a, b)) out.push({ from: a.ref, to: b.ref });
		}
		if (!carries) return;
		// One that joins where another leaves the same edge also runs on into it.
		for (const far of [false, true]) {
			const [joining, leaving] = [restA, restB].map((rest) =>
				rest.filter((l) => pos(l) > pos(ahead[0]) === far)
			);
			for (const [a, b] of pairInOrder(joining, leaving, pos, pos).pairs)
				out.push({ from: a.ref, to: b.ref });
		}
	};
	const [a, b] = groups;
	join(lanes(a, travel('in')), lanes(b, travel('out')));
	join(lanes(b, travel('in')), lanes(a, travel('out')));
	// Traffic against the side its road heads off on: with the lane at the
	// edge, whose traffic comes in on one side (`from`) and leaves on the other.
	const joined = new Set(out.flatMap((c) => [laneKey(c.from), laneKey(c.to)]));
	for (const l of through ? [...a, ...b].flatMap((e) => e.lanes) : []) {
		if (!attached(l) || !isTravel(l.lane) || joined.has(laneKey(l.ref))) continue;
		if (!hosts.length) continue;
		const edge = nearest(hosts, pos(l), (h) => pos(h.lane));
		const arriving = l.flow === 'in';
		const pool = hosts
			.filter((h) => h.from === edge.from && (h.lane.flow === 'in') !== arriving)
			.map((h) => h.lane);
		if (!pool.length) continue;
		const host = nearest(pool, pos(l), pos);
		if (beside(l, host))
			out.push(arriving ? { from: l.ref, to: host.ref } : { from: host.ref, to: l.ref });
	}
	matchSurfaces(
		out,
		a.flatMap((e) => e.lanes),
		b.flatMap((e) => e.lanes),
		pos,
		pos,
		through ? attached : undefined
	);
	return out;
}
