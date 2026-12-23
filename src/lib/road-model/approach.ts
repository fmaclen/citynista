import { arrowOutline, arrowWidth, type Move } from './arrows';
import type { EndCut, NodeDescription, Sign } from './description';
import type { EndInfo, LaneEnd, Route } from './ends';
import { crossSection, dot, frameAt, neg, offsetPoint } from './geometry';
import { INSET } from './lines';
import { type Control, type End, endKey, type Junction, type Road, isTravel } from './model';
import { STOP_LINE, YIELD_HEIGHT } from './paint';

export const CROSSING_DEPTH = 3;
export const CROSSING_FROM_END = 0.5 + CROSSING_DEPTH / 2;
export const END_ROOM = CROSSING_FROM_END - CROSSING_DEPTH / 2;
export const crossingRoom = (depth: number) => END_ROOM + depth / 2;

const STOP_GAP = 1;
// Cosine of 15 degrees.
const STRAIGHT = 0.966;

const CROSSING_AT_END = 12;
const CROSSING_TO_STOP = 1;
export const STOP_ROOM = CROSSING_TO_STOP + STOP_GAP;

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

export function crossingsAtEnd(road: Road, length: number, end: 'start' | 'end') {
	const reach = crossingReach(road, length, end, true);
	const near = (road.crossings ?? []).filter((c) => {
		const d = end === 'start' ? c.at : length - c.at;
		return d - (c.depth ?? CROSSING_DEPTH) / 2 < reach + STOP_ROOM + 11;
	});
	return [reach, ...near.map((c) => `${c.at}:${c.depth ?? ''}`)].join();
}

function approachSetback(junction: Junction, road: Road, length: number, end: 'start' | 'end') {
	const controlled = (junction.control[endKey({ road: road.id, end })] ?? 'none') !== 'none';
	const reach = crossingReach(road, length, end, controlled);
	if (controlled) return reach + STOP_ROOM;
	return reach ? reach + CROSSING_TO_STOP : 0;
}

export const APPROACH_PAINT =
	CROSSING_FROM_END +
	CROSSING_DEPTH / 2 +
	CROSSING_TO_STOP +
	STOP_GAP / 2 +
	Math.max(STOP_GAP / 2, YIELD_HEIGHT);

export const SIGN_ROOM = APPROACH_PAINT - CROSSING_FROM_END - CROSSING_DEPTH / 2;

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

export function approachesOf(
	junction: Junction,
	ends: EndInfo[],
	resolved: Route[],
	crossDepth: Map<string, number>
) {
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
		const turnLane = incoming.some((l) => movesOf.has(l) && !movesOf.get(l)!.has('through'));
		if (control === 'none' && !turnLane) continue;
		if (control !== 'none') {
			// Keep the whole marking on the approach when the next junction is close.
			const back = setback - (control === 'yield' ? STOP_GAP : STOP_LINE) / 2;
			const extent = control === 'yield' ? YIELD_HEIGHT : STOP_LINE / 2;
			const f = at(Math.min(back, end.road.path.length - extent));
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
		// A straight arrow leaves a lane that bends sharply under it.
		const bent = dot(at(setback + 2).t, at(setback + 6).t) < STRAIGHT;
		const arrowed = incoming.filter(
			(l) =>
				movesOf.has(l) &&
				!onStripes &&
				!bent &&
				setback + 9 <=
					end.frame.distance +
						(end.ref.end === 'start' ? end.road.path.length - 2 * end.frame.distance : 0)
		);
		const scale = Math.min(
			1,
			...arrowed.map((l) => (l.right - l.left - 0.5) / arrowWidth(arrowOutline(movesOf.get(l)!)))
		);
		// Align arrow tips and tails across the approach, following each lane’s local tangent.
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
