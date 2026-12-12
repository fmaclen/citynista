// A road's approach to a node: crossing and stop sizes, how far back its
// paint stops (`approachSetback`), and what the node asks of the road's end
// (`endCut`).

import { arrowOutline, arrowWidth, type Move } from './arrows';
import type { EndCut, NodeDescription, Sign } from './description';
import type { EndInfo, LaneEnd, Route } from './ends';
import { crossSection, dot, frameAt, neg, offsetPoint } from './geometry';
import { INSET } from './lines';
import { type Control, type End, endKey, type Junction, type Road, isTravel } from './model';
import { STOP_LINE, YIELD_HEIGHT } from './paint';

export const CROSSING_DEPTH = 3;
// Where a junction's crossing sits by default: its middle this far from the
// road's end, just clear of the corners.
export const CROSSING_FROM_END = 0.5 + CROSSING_DEPTH / 2;
// How near either end of its road a crossing's band comes at most, so it
// stays as clear of the corners however deep it is.
export const END_ROOM = CROSSING_FROM_END - CROSSING_DEPTH / 2;
// How far from either end of its road a crossing `depth` deep sits at least.
export const crossingRoom = (depth: number) => END_ROOM + depth / 2;

const STOP_GAP = 1;

// A crossing across a road counts as at its end, with the stop line behind
// it, when it starts no further back than this: far enough that it never
// sits among the turn arrows before a stop line at the end.
const CROSSING_AT_END = 12;
// The gap between a crossing at a road's end (or the road's end itself,
// where there's none) and the stop line behind it.
const CROSSING_TO_STOP = 1;
// How far a stop line's back edge sits behind the crossing or road end in
// front of it: room enough for a median's nose to come forward past the stop
// line, so the lines along the median run straight beside its end.
export const STOP_ROOM = CROSSING_TO_STOP + STOP_GAP;

// How far back from a road's end (its `end`, a road of `length`) the crossing
// at that end reaches, or 0 when none lies there. A crosswalk point's
// (`whole`) is none, changing nothing of the junction at either end, unless
// it took the place of the junction's crossing there (its `end`), or the
// end has a sign (`signed`, a controlled approach) and the point lies within
// the sign's room of it (SIGN_ROOM): the sign stands behind it.
export function crossingReach(road: Road, length: number, end: 'start' | 'end', signed = false) {
	let reach = 0;
	for (const c of road.crossings ?? []) {
		const d = end === 'start' ? c.at : length - c.at;
		const half = (c.depth ?? CROSSING_DEPTH) / 2;
		if (c.whole && !c.end && !(signed && d - half < SIGN_ROOM)) continue;
		// Only the end it is nearer counts it: on a short road between two
		// junctions, the far end keeps its stop line where it was.
		if (d - half <= CROSSING_AT_END && d <= length / 2) reach = Math.max(reach, d + half);
	}
	return reach;
}

// All a junction's drawing reads of the crossings on a road at its `end`:
// how far the crossing there reaches back (crossingReach), and each crossing
// near enough that the approach's arrows could lie on it (approachesOf): at
// most a stop line's room, a mouth crossing and the arrows' 6 m beyond.
export function crossingsAtEnd(road: Road, length: number, end: 'start' | 'end') {
	const reach = crossingReach(road, length, end, true);
	const near = (road.crossings ?? []).filter((c) => {
		const d = end === 'start' ? c.at : length - c.at;
		return d - (c.depth ?? CROSSING_DEPTH) / 2 < reach + STOP_ROOM + 11;
	});
	return [reach, ...near.map((c) => `${c.at}:${c.depth ?? ''}`)].join();
}

// How far back from a road end its paint stops: behind the crossing at its
// end, if there is one, and at the stop line when the approach is
// controlled (its back edge, so the lane's lines run up to it).
function approachSetback(junction: Junction, road: Road, length: number, end: 'start' | 'end') {
	const controlled = (junction.control[endKey({ road: road.id, end })] ?? 'none') !== 'none';
	const reach = crossingReach(road, length, end, controlled);
	if (controlled) return reach + STOP_ROOM;
	return reach ? reach + CROSSING_TO_STOP : 0;
}

// How far back along an approach a junction's paint reaches at most, with
// its crossing where it sits by default: past the crossing and its gap, the
// stop line (its back edge on the paint's setback) or the give-way teeth
// (their base half a stop gap short of it, pointing back up the road).
export const APPROACH_PAINT =
	CROSSING_FROM_END +
	CROSSING_DEPTH / 2 +
	CROSSING_TO_STOP +
	STOP_GAP / 2 +
	Math.max(STOP_GAP / 2, YIELD_HEIGHT);

// How far behind a crossing the sign on its approach reaches at most: the
// stop line, or the give-way teeth pointing back up the road.
export const SIGN_ROOM = APPROACH_PAINT - CROSSING_FROM_END - CROSSING_DEPTH / 2;

// What a crosswalk point's control lays on its road (`d` metres along it):
// a stop line, or a row of give-way teeth pointing back up the road, across
// the travel lanes running toward it on each side, as at a junction's
// approach (approachesOf below): the stop line's back edge STOP_ROOM short
// of the crossing (`depth` deep), the teeth half a stop gap nearer. On a
// side with a sign the road's lines stop at that back edge (describeRoad in
// road.ts).
export function crosswalkSigns(
	road: Road,

	d: number,
	control: Control,
	depth = CROSSING_DEPTH
) {
	const { path } = road;
	const signs: Sign[] = [];
	if (control === 'none') return signs;
	const back = depth / 2 + STOP_ROOM - (control === 'yield' ? STOP_GAP : STOP_LINE) / 2;
	for (const [dir, k] of [
		['forward', -1],
		['backward', 1]
	] as const) {
		const s = d + k * back;
		if (s < 0 || s > path.length) continue;
		const spans = crossSection(road, s).filter(
			(sp) => sp.lane.direction === dir && isTravel(sp.lane)
		);
		if (!spans.length) continue;
		const f = frameAt(path, s);
		const a = offsetPoint(f.p, f.n, Math.min(...spans.map((sp) => sp.left)) + 0.15);
		const b = offsetPoint(f.p, f.n, Math.max(...spans.map((sp) => sp.right)) - 0.15);
		const end: End = dir === 'forward' ? 'end' : 'start';
		const lanes = spans.map((sp) => ({ road: road.id, end, lane: sp.lane.id }));
		const toward = k < 0 ? neg(f.t) : f.t;
		signs.push(
			control === 'yield' ? { kind: 'yield', lanes, a, b, toward } : { kind: 'stop', lanes, a, b }
		);
	}
	return signs;
}

// What a node asks of a road ending at it (`end` of the road `geo`): where
// its paint stops and its median ends. Lanes carried on across the node
// (`carried`) run on, their medians up to the outline; lines carried on alone
// (`linesOn`) meet the node's at the outline, the medians keeping their
// noses. Otherwise the paint stops `setback` back, at least half a metre
// short of the outline, clear of anything painted across the node.
export function endCut(
	junction: Junction,
	road: Road,
	end: End,
	{ carried, linesOn, setback }: { carried: boolean; linesOn: boolean; setback: number }
): EndCut {
	const { path } = road;
	const crossing = crossingReach(road, path.length, end) > 0;
	if (!crossing && carried) return { paint: 0, nose: 0 };
	if (!crossing && linesOn) return { paint: 0, nose: 0.5 };
	const paint = Math.max(0.5, setback);
	// A median's nose stops half a metre behind the paint; at a stop line it
	// comes forward past it, its lines (the inset round it) stopping half a
	// metre short of the crossing or the road's end.
	const stops = (junction.control[endKey({ road: road.id, end })] ?? 'none') !== 'none';
	return { paint, nose: stops ? paint - STOP_ROOM + 0.5 + INSET : paint + 0.5 };
}

// Each approach of a junction where roads meet (roadsMeeting in node.ts),
// given its connections (`resolved`) and how deep a walkway lies across each
// road's mouth (`crossDepth`): its badge, its stop line or give-way teeth,
// its arrows, and how far back its road's paint stops (`setbackOf`).
export function approachesOf(
	junction: Junction,
	ends: EndInfo[],
	resolved: Route[],
	crossDepth: Map<string, number>
) {
	// How far back each road's paint stops: past a crossing laid across its
	// mouth, too.
	const setbackOf = (end: EndInfo) => {
		const depth = crossDepth.get(end.key);
		const { road } = end;
		const { path } = road;
		return approachSetback(junction, road, path.length, end.ref.end) + (depth ? depth + 0.3 : 0);
	};
	// Derive arrows from the exact movements used to draw this junction.
	const movesOf = new Map<LaneEnd, Set<Move>>();
	for (const { fromEnd, toEnd, curve, travel } of resolved) {
		if (!travel) continue;
		const from = neg(fromEnd.frame.out),
			to = toEnd.frame.out;
		const moves = movesOf.get(curve.from) ?? new Set<Move>();
		moves.add(
			fromEnd === toEnd
				? 'u'
				: dot(from, to) > 0.7
					? 'through'
					: from.x * to.y > from.y * to.x
						? 'right'
						: 'left'
		);
		movesOf.set(curve.from, moves);
	}
	// Stop and yield lines across each controlled approach, arrows, badges.
	const signs: Sign[] = [];
	const approaches: NodeDescription['approaches'] = [];
	for (const end of ends) {
		const { incoming } = end;
		if (incoming.length === 0) continue;
		const control = junction.control[end.key] ?? 'none';
		const setback = setbackOf(end);
		// Distances back from the road end.
		const at = (back: number) =>
			frameAt(
				end.road.path,
				end.ref.end === 'start' ? end.frame.distance + back : end.frame.distance - back
			);
		const lo = Math.min(...incoming.map((l) => l.left));
		const hi = Math.max(...incoming.map((l) => l.right));
		const fb = at(6);
		approaches.push({
			end: end.key,
			control,
			badge: offsetPoint(fb.p, fb.n, (lo + hi) / 2 > 0 ? hi + 2 : lo - 2)
		});
		// Arrows where traffic stops, and on any approach with a lane that
		// can't go straight on (a turn lane) even where it doesn't.
		const turnLane = incoming.some((l) => movesOf.has(l) && !movesOf.get(l)!.has('through'));
		if (control === 'none' && !turnLane) continue;
		// One bar (or one row of give-way teeth, pointing back up the road)
		// across the incoming lanes. The stop line's back edge is where the
		// road's paint stops, so the lines either side run into its ends; the
		// teeth sit half a stop gap short of it.
		if (control !== 'none') {
			const f = at(setback - (control === 'yield' ? STOP_GAP : STOP_LINE) / 2);
			const a = offsetPoint(f.p, f.n, lo + 0.15);
			const b = offsetPoint(f.p, f.n, hi - 0.15);
			const lanes = incoming.map((l) => l.ref);
			signs.push(
				control === 'yield'
					? { kind: 'yield', lanes, a, b, toward: end.frame.out }
					: { kind: 'stop', lanes, a, b }
			);
		}
		// Arrows only where they fit (3 m to spare) and lie on no crosswalk.
		const along = (back: number) =>
			end.ref.end === 'start' ? end.frame.distance + back : end.frame.distance - back;
		const [a0, a1] = [along(setback + 2), along(setback + 6)].sort((p, q) => p - q);
		const onStripes = (end.road.crossings ?? []).some((c) => {
			const half = (c.depth ?? CROSSING_DEPTH) / 2;
			return c.at + half > a0 && c.at - half < a1;
		});
		const arrowed = incoming.filter(
			(l) =>
				movesOf.has(l) &&
				!onStripes &&
				setback + 9 <=
					end.frame.distance +
						(end.ref.end === 'start' ? end.road.path.length - 2 * end.frame.distance : 0)
		);
		// Every arrow on an approach is drawn at one size: full size unless one
		// of them is wider than its lane allows.
		const scale = Math.min(
			1,
			...arrowed.map((l) => (l.right - l.left - 0.5) / arrowWidth(arrowOutline(movesOf.get(l)!)))
		);
		// Each arrow's tail is 6 m back from where the paint stops and its tip
		// 2 m, so all of an approach's arrows start and end level (see
		// `arrows.ts`), pointing along the lane where it sits (the road may
		// curve).
		const fa = at(setback + 6);
		for (const l of arrowed)
			signs.push({
				kind: 'arrow',
				lane: l.ref,
				at: offsetPoint(fa.p, fa.n, (l.left + l.right) / 2),
				dir: end.ref.end === 'end' ? fa.t : neg(fa.t),
				moves: [...movesOf.get(l)!],
				scale
			});
	}
	return { signs, approaches, setbackOf };
}
