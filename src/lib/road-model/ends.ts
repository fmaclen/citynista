// A node's road ends: each end's frame and the lanes that reach it
// (`endsOf`), a lane end looked up by reference, and the curve a
// connection drives from one lane end to another.

import { toPath } from './clip';
import {
	crosses,
	curveBetween,
	dist,
	dot,
	type EndFrame,
	endFrame,
	neg,
	offsetPoint,
	stepsAcross,
	TAPER
} from './geometry';
import {
	endKey,
	isRoadway,
	isWalk,
	type EndRef,
	type Junction,
	type Lane,
	type LaneRef,
	type Pt,
	type Road
} from './model';

export interface LaneEnd {
	ref: LaneRef;
	lane: Lane;
	point: Pt;
	left: number;
	right: number;
	flow: 'in' | 'out' | 'both' | 'none';
}

export interface EndInfo {
	ref: EndRef;
	key: string;
	road: Road;
	frame: EndFrame;
	// Lateral origin for matching lanes across a bend.
	centre: number;
	lanes: LaneEnd[];
	incoming: LaneEnd[];
	outgoing: LaneEnd[];
	roadway: ReturnType<typeof roadwayOf>;
	walkLeft?: LaneEnd;
	walkRight?: LaneEnd;
}

// The span includes raised medians. Paved width excludes them.
function roadwayOf(lanes: LaneEnd[], counts?: (lane: LaneEnd) => boolean) {
	let lo = Infinity,
		hi = -Infinity,
		width = 0;
	for (const l of lanes) {
		if (!isRoadway(l.lane) || (counts && !counts(l))) continue;
		lo = Math.min(lo, l.left);
		hi = Math.max(hi, l.right);
		width += l.right - l.left;
	}
	return width ? { lo, hi, width } : null;
}

export function endsOf(junction: Junction, roads: Map<string, Road>): EndInfo[] {
	const out: EndInfo[] = [];
	for (const ref of junction.ends) {
		const road = roads.get(ref.road);
		if (!road) continue;
		const frame = endFrame(road, ref.end);
		const lanes = frame.spans
			.filter((span) => span.right - span.left > 0.05)
			.map((span) => {
				const lane = span.lane;
				let flow: LaneEnd['flow'] = 'none';
				if (lane.role !== 'vehicle') flow = 'none';
				else if (lane.direction === 'bidirectional') flow = 'both';
				else if (lane.direction === 'forward') flow = ref.end === 'end' ? 'in' : 'out';
				else if (lane.direction === 'backward') flow = ref.end === 'start' ? 'in' : 'out';
				return {
					ref: { ...ref, lane: lane.id },
					lane,
					point: offsetPoint(frame.p, frame.n, (span.left + span.right) / 2),
					left: span.left,
					right: span.right,
					flow
				};
			});
		const roadway = roadwayOf(lanes);
		const incoming: LaneEnd[] = [];
		const outgoing: LaneEnd[] = [];
		let walkLeft, walkRight;
		for (const lane of lanes) {
			if (lane.flow === 'in') incoming.push(lane);
			if (lane.flow === 'out') outgoing.push(lane);
			if (isWalk(lane.lane)) {
				if (!roadway || lane.right <= roadway.lo + 0.01) walkLeft ??= lane;
				if (!roadway || lane.left >= roadway.hi - 0.01) walkRight = lane;
			}
		}
		out.push({
			ref,
			key: endKey(ref),
			road,
			frame,
			centre: 0,
			lanes,
			incoming,
			outgoing,
			roadway,
			walkLeft,
			walkRight
		});
	}
	// A shared axis endpoint already gives both roads a stable origin.
	// When the axes end apart, measure from the visible joint so moving
	// the whole bend sideways cannot count as a lane changing sides.
	if (out.length === 2 && !junction.sides?.length && dist(out[0].frame.p, out[1].frame.p) > 1e-7) {
		const [a, b] = out.map(({ road, frame }) =>
			offsetPoint(frame.p, frame.n, road.offset + (road.lean ?? 0) * frame.distance)
		);
		const joint = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
		for (const end of out) {
			const { p, n } = end.frame;
			end.centre = (joint.x - p.x) * n.x + (joint.y - p.y) * n.y;
		}
	}
	return out;
}

export interface Curve {
	from: LaneEnd;
	to: LaneEnd;
	points: Pt[];
	widths: number[];
}

export interface Route {
	fromEnd: EndInfo;
	toEnd: EndInfo;
	curve: Curve;
	travel: boolean;
}

export function connectionCurve(
	from: LaneEnd,
	fromEnd: EndInfo,
	to: LaneEnd,
	toEnd: EndInfo,
	samples = stepsAcross(dist(from.point, to.point))
): Curve {
	const p0 = from.point;
	const p3 = to.point;
	const points = curveBetween(p0, neg(fromEnd.frame.run), p3, toEnd.frame.run, samples);
	const w0 = from.right - from.left;
	const w1 = to.right - to.left;
	// Widths blend as the path moves across (TAPER.EASE).
	const widths = points.map((_, i) => w0 + (w1 - w0) * TAPER.EASE(i / samples));
	return { from, to, points, widths };
}

// The ground a car path sweeps, as wide as its widths, run 0.3 m back over
// the road at either end: what lies beside a line is asked of it.
export function band(curve: Curve) {
	const pts = curve.points;
	const last = pts.length - 1;
	const left: Pt[] = [];
	const right: Pt[] = [];
	pts.forEach((q, i) => {
		const a = pts[Math.max(0, i - 1)];
		const b = pts[Math.min(last, i + 1)];
		const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
		const t = { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
		// Right of the direction of travel (y grows downward).
		const r = { x: -t.y, y: t.x };
		const h = curve.widths[i] / 2;
		const p = offsetPoint(q, t, i === 0 ? -0.3 : i === last ? 0.3 : 0);
		left.push(offsetPoint(p, r, -h));
		right.push(offsetPoint(p, r, h));
	});
	return { left, right, path: toPath([...right, ...[...left].reverse()]) };
}

// A node's two sides, when its lanes find their way across it from one to
// the other: its two ends, or the sides core/place.ts sorted its ends into
// (`junction.link`), each led by its first. Nothing here reads a heading:
// where the roads are trimmed back to must never change which side one is on.
export function linkSides(junction: Junction, ends: EndInfo[]): [EndInfo[], EndInfo[]] | null {
	if (ends.length === 2) return [[ends[0]], [ends[1]]];
	if (!junction.link) return null;
	const side = (keys: string[]) => keys.flatMap((key) => ends.filter((e) => e.key === key));
	const [a, b] = junction.link.map(side);
	return a.length && b.length ? [a, b] : null;
}

// Whether a polyline crosses any of the curves (a turning movement over a
// lane line).
export function crossesAny(pts: Pt[], curves: Curve[]) {
	for (const c of curves)
		for (let i = 1; i < pts.length; i++)
			for (let k = 1; k < c.points.length; k++)
				if (crosses(pts[i - 1], pts[i], c.points[k - 1], c.points[k])) return true;
	return false;
}

// One cyclic order and one orientation for both curbs and sidewalks.
// For a taper only lanes physically connected to the opposite end count.
export function perimeter(ends: EndInfo[], counts?: (lane: LaneEnd) => boolean) {
	const mouths = ends.flatMap((end) => {
		const span = counts ? roadwayOf(end.lanes, counts) : end.roadway;
		return span ? [{ end, ...span }] : [];
	});
	const centre = { x: 0, y: 0 };
	for (const { end } of mouths) {
		centre.x += end.frame.p.x / mouths.length;
		centre.y += end.frame.p.y / mouths.length;
	}
	const angle = (p: Pt) => Math.atan2(p.y - centre.y, p.x - centre.x);
	return mouths
		.map(({ end, lo, hi }) => {
			const { p, n } = end.frame;
			const direction = angle(p);
			const relative = (edge: Pt) => {
				const d = angle(edge) - direction;
				return d > Math.PI ? d - 2 * Math.PI : d <= -Math.PI ? d + 2 * Math.PI : d;
			};
			const left = offsetPoint(p, n, lo),
				right = offsetPoint(p, n, hi);
			return { end, lo, hi, left, right, direction, rightLeads: relative(right) > relative(left) };
		})
		.sort((a, b) => a.direction - b.direction || a.end.key.localeCompare(b.end.key));
}

export function laneEndOf(ends: EndInfo[], ref: LaneRef) {
	const end = ends.find((e) => e.ref.road === ref.road && e.ref.end === ref.end);
	const lane = end?.lanes.find((l) => l.ref.lane === ref.lane);
	return end && lane ? { end, lane } : null;
}

export const lateral = (end: EndInfo, p: Pt) =>
	dot({ x: p.x - end.frame.p.x, y: p.y - end.frame.p.y }, end.frame.n);
