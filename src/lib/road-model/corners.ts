import { getQuadraticBezierPoint } from '../geometry/bezier';
import type { Band } from './carry';
import {
	fromPath,
	inside,
	intersect,
	offset,
	type Paths,
	subtract,
	toPath,
	toRings,
	union
} from './clip';
import type { Crossing } from './description';
import { type EndInfo, type LaneEnd, laneEndOf, lateral } from './ends';
import { bars, curveBetween, dedupe, dist, dot, neg, offsetPoint } from './geometry';
import { type Junction, type Lane, type Pt, isRaised, isRoadway } from './model';
import { chainBetween, type Outline } from './outline';
import { laneStrips, roadRows } from './road';

// Two road ends whose headings are within this (a cosine, about 11°) of the
// line between their curb points carry straight on into each other.
const IN_LINE = 0.98;

function facingEdge(end: EndInfo, toward: Pt) {
	const length = end.road.path.length;
	const depth = Math.min(length, 80);
	const [from, to] = end.ref.end === 'start' ? [0, depth] : [length - depth, length];
	let rows = roadRows(end.road, from, to);
	if (end.ref.end === 'end') rows = [...rows].reverse();
	const out: Pt[] = [];
	for (const row of rows) {
		const spans = row.spans.filter((sp) => sp.right - sp.left > 0.01);
		if (spans.length === 0) return null;
		const side = (toward.x - row.p.x) * row.n.x + (toward.y - row.p.y) * row.n.y;
		const edge = side >= 0 ? spans[spans.length - 1] : spans[0];
		if (edge.lane.material !== 'grass' || !isRaised(edge.lane)) return null;
		out.push(offsetPoint(row.p, row.n, side >= 0 ? edge.right : edge.left));
	}
	return out.length >= 2 ? out : null;
}

export function nearEnd(end: EndInfo, depth: number, keep: (lane: Lane) => boolean) {
	const length = end.road.path.length;
	const [from, to] =
		end.ref.end === 'start' ? [0, Math.min(length, depth)] : [Math.max(0, length - depth), length];
	const rows = roadRows(end.road, from, to);
	return union([...laneStrips(rows, keep).values()].map(toPath));
}

export const endPoints = ({ frame }: EndInfo) =>
	[...frame.spans.map((s) => s.left), ...frame.spans.slice(-1).map((s) => s.right)].map((o) =>
		offsetPoint(frame.p, frame.n, o)
	);

export function densify(pts: Pt[], step: number) {
	const out: Pt[] = [pts[0]];
	for (let i = 1; i < pts.length; i++) {
		const a = pts[i - 1];
		const b = pts[i];
		const n = Math.max(1, Math.ceil(dist(a, b) / step));
		for (let k = 1; k <= n; k++)
			out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
	}
	return dedupe(out);
}

// Which side of a curb line is outside the asphalt: +1 for the left normal.
function outwardSide(pts: Pt[], asphalt: Paths) {
	const i = Math.floor(pts.length / 2);
	const a = pts[Math.max(0, i - 1)];
	const b = pts[Math.min(pts.length - 1, i + 1)];
	const l = dist(a, b) || 1;
	const probe = { x: pts[i].x - ((b.y - a.y) / l) * 0.3, y: pts[i].y + ((b.x - a.x) / l) * 0.3 };
	return inside(asphalt, probe) ? -1 : 1;
}

function outerEdge(end: EndInfo, walk: LaneEnd, curb: Pt) {
	const c = lateral(end, curb);
	const o = Math.abs(walk.left - c) > Math.abs(walk.right - c) ? walk.left : walk.right;
	return offsetPoint(end.frame.p, end.frame.n, o);
}

// Borrow length from the straight approaches if the corner is too short to blend widths.
function blendAlong(pts: Pt[], given: [number, number], give: [number, number]) {
	const lengths = [0];
	for (let i = 1; i < pts.length; i++) lengths.push(lengths[i - 1] + dist(pts[i], pts[i - 1]));
	const total = lengths[lengths.length - 1];
	const held = [Math.max(0, given[0] - give[0]), Math.max(0, given[1] - give[1])];
	const short = Math.max(0, Math.max(...give) - (total - held[0] - held[1]));
	const lead: [number, number] = [Math.max(0, held[0] - short), Math.max(0, held[1] - short)];
	const turning = total - lead[0] - lead[1];
	const at = lengths.map((l) => {
		const f = Math.min(1, Math.max(0, (l - lead[0]) / (turning > 1e-6 ? turning : 1)));
		return f * f * (3 - 2 * f);
	});
	return { lead, at };
}

function fillet(a: Pt, da: Pt, b: Pt, db: Pt) {
	const cross = da.x * db.y - da.y * db.x;
	if (Math.abs(cross) < 0.05) return null;
	const rx = b.x - a.x;
	const ry = b.y - a.y;
	const sa = (rx * db.y - ry * db.x) / cross;
	const sb = (rx * da.y - ry * da.x) / cross;
	if (sa < 0.05 || sb < 0.05) return null;
	const c = offsetPoint(a, da, sa);
	const out: Pt[] = [];
	for (let i = 0; i <= 24; i++)
		out.push(getQuadraticBezierPoint(a.x, a.y, c.x, c.y, b.x, b.y, i / 24));
	return out;
}

function normalsOf(pts: Pt[], side: number) {
	const out: Pt[] = [];
	for (let k = 0; k + 1 < pts.length; k++) {
		const l = dist(pts[k], pts[k + 1]) || 1;
		out.push({
			x: (-(pts[k + 1].y - pts[k].y) / l) * side,
			y: ((pts[k + 1].x - pts[k].x) / l) * side
		});
	}
	return out;
}

const alongEnd = (n: Pt, near: Pt) => (dot(n, near) < 0 ? neg(n) : n);

function edgeAlong(
	pts: Pt[],
	blend: number[],
	d0: number,
	d1: number,
	side: number,
	ends: [Pt, Pt]
) {
	const normals = normalsOf(pts, side);
	const last = pts.length - 1;
	return pts.map((p, i) => {
		const [a, b] = [pts[Math.max(0, i - 1)], pts[Math.min(last, i + 1)]];
		const l = dist(a, b) || 1;
		const n =
			i === 0
				? alongEnd(ends[0], normals[0])
				: i === last
					? alongEnd(ends[1], normals[last - 1])
					: { x: (-(b.y - a.y) / l) * side, y: ((b.x - a.x) / l) * side };
		return offsetPoint(p, n, d0 + (d1 - d0) * blend[i]);
	});
}

function ribbon(
	pts: Pt[],
	blend: number[],
	i0: number,
	i1: number,
	o0: number,
	o1: number,
	side: number,
	ends: [Pt, Pt]
): Paths {
	const at = (i: number) => {
		const f = blend[i];
		return { i: i0 + (i1 - i0) * f, o: o0 + (o1 - o0) * f };
	};
	const normals = normalsOf(pts, side);
	const pieces: Paths = [];
	for (let k = 0; k + 1 < pts.length; k++) {
		if (dist(pts[k], pts[k + 1]) < 1e-4) continue;
		const n0 = k === 0 ? alongEnd(ends[0], normals[k]) : normals[k];
		const n1 = k === pts.length - 2 ? alongEnd(ends[1], normals[k]) : normals[k];
		const a = at(k);
		const b = at(k + 1);
		const [ai, bi, bo, ao] = [
			offsetPoint(pts[k], n0, a.i),
			offsetPoint(pts[k + 1], n1, b.i),
			offsetPoint(pts[k + 1], n1, b.o),
			offsetPoint(pts[k], n0, a.o)
		];
		// An end piece's two ends lie along different lines and can cross where
		// the curb turns tightly at the road's end: laid as two triangles, no
		// part of it is wound against the rest.
		if (n0 === n1) pieces.push(toPath([ai, bi, bo, ao]));
		else pieces.push(toPath([ai, bi, bo]), toPath([ai, bo, ao]));
	}
	for (let k = 1; k + 1 < pts.length; k++) {
		const n0 = normals[k - 1];
		const n1 = normals[k];
		const a0 = Math.atan2(n0.y, n0.x);
		let sweep = Math.atan2(n1.y, n1.x) - a0;
		while (sweep > Math.PI) sweep -= 2 * Math.PI;
		while (sweep < -Math.PI) sweep += 2 * Math.PI;
		// Only where the line turns away from the band's side.
		if (side * sweep >= 0) continue;
		const { i, o } = at(k);
		const steps = Math.max(1, Math.ceil(Math.abs(sweep) / 0.25));
		const arc = (r: number) =>
			Array.from({ length: steps + 1 }, (_, s) => {
				const t = a0 + (sweep * s) / steps;
				return { x: pts[k].x + Math.cos(t) * r, y: pts[k].y + Math.sin(t) * r };
			});
		pieces.push(toPath([...arc(o), ...arc(i).reverse()]));
	}
	return pieces;
}

export function crossingOver(
	id: string,
	line: Pt[],
	over: Paths,
	stripes: Paths,
	faults: Pt[],
	refuge: Paths = []
): Crossing {
	return {
		id,
		line,
		runs: (
			[
				{ kind: 'paved', rings: toRings(refuge, faults, LAP) },
				// No stripes over a refuge: it is paved.
				{
					kind: 'zebra',
					rings: toRings(intersect(stripes, subtract(over, refuge)), faults, STRIPE)
				}
			] as const
		).filter((run) => run.rings.length > 0),
		body: toRings(union([...over, ...refuge]), faults)
	};
}

export function stripesOver(piece: Pt[], origin: Pt, along: Pt, across: Pt): Paths {
	const local = piece.map((q) => ({ x: q.x - origin.x, y: q.y - origin.y }));
	const depth = local.map((d) => dot(d, along));
	const side = local.map((d) => dot(d, across));
	const [lo, hi] = [Math.min(...depth), Math.max(...depth)];
	const mid = offsetPoint(origin, along, (lo + hi) / 2);
	const [from, to] = [Math.floor(Math.min(...side)), Math.ceil(Math.max(...side))];
	return bars([offsetPoint(mid, across, from), offsetPoint(mid, across, to)], hi - lo);
}

export const STRIPE = -0.05;

// A crossing's paving (a refuge) is cut on clipper's millimetre grid against
// the exact edges of the roads and the paving, so it is drawn a centimetre
// wider: no hair of ground opens along those edges.
const LAP = 0.01;

export function cornersOf(
	junction: Junction,
	ends: EndInfo[],
	outline: Outline,
	asphalt: Paths,
	bands: Band[],
	faults: Pt[]
) {
	const roadways = new Map(ends.map((e) => [e, nearEnd(e, 8 + e.frame.distance, isRoadway)]));
	const pavedAll = union([...asphalt, ...[...roadways.values()].flat()]);
	const pavement: Paths = [];
	const crossings: Crossing[] = [];
	const across: Paths = [];
	const verges: Paths = [];
	// Two roads leaving side by side with grass on their facing edges (the
	// halves of a split avenue): the median carries on between them as
	// grass, however far apart they are moved, instead of bare ground.
	for (let i = 0; i < ends.length; i++) {
		for (let k = i + 1; k < ends.length; k++) {
			const a = ends[i];
			const b = ends[k];
			if (dot(a.frame.out, b.frame.out) < 0.9) continue;
			const ea = facingEdge(a, b.frame.p);
			const eb = facingEdge(b, a.frame.p);
			if (!ea || !eb) continue;
			const gap = dist(ea[0], eb[0]);
			const together = [...nearEnd(a, 80, () => true), ...nearEnd(b, 80, () => true)];
			const fill = subtract(
				intersect([toPath([...ea, ...[...eb].reverse()])], offset(union(together), gap / 2 + 1)),
				union([...together, ...asphalt])
			);
			verges.push(...fill);
		}
	}
	const crossDepth = new Map<string, number>();
	const raised = bands
		.filter((b) => b.role !== 'lane')
		.map((b) => toPath([...b.left, ...[...b.right].reverse()]));
	const refuges = union(raised);
	const rings: Paths = [];
	const landings: Paths = [];
	const vergeRings: Paths = [];
	for (const w of junction.connections) {
		if (!w.corner) continue;
		const ea = laneEndOf(ends, w.from);
		const eb = laneEndOf(ends, w.to);
		if (!ea || !eb) continue;
		const ca = outline.curbs.get(ea.end.key);
		const cb = outline.curbs.get(eb.end.key);
		if (!ca || !cb) continue;
		const chain = chainBetween(outline, ea.end.key, eb.end.key);
		if (!chain) continue;
		// The band sits where the roads' sidewalks sit: from the curb out past
		// any verge, so the verge stays grass round the corner.
		const reach = (end: EndInfo, l: LaneEnd, at: Pt) => {
			const a = Math.abs(l.left - lateral(end, at));
			const b = Math.abs(l.right - lateral(end, at));
			return [Math.min(a, b), Math.max(a, b)];
		};
		const [ia, oa] = reach(ea.end, ea.lane, ca.leave);
		const [ib, ob] = reach(eb.end, eb.lane, cb.arrive);
		const width = (oa + ob) / 2;
		const verge = ia > 0.3 || ib > 0.3;
		const curbLine = (run: Pt[]) =>
			densify(
				[
					ca.leave,
					...run.filter((p) => dist(p, ca.leave) > 0.01 && dist(p, cb.arrive) > 0.01),
					cb.arrive
				],
				0.5
			);
		const outward = outwardSide(curbLine(chain.pts), asphalt);
		// A crossing between aligned sidewalks should stay straight even at a skewed mouth.
		const span = dist(ca.leave, cb.arrive) || 1;
		const on = { x: (cb.arrive.x - ca.leave.x) / span, y: (cb.arrive.y - ca.leave.y) / span };
		const off = (p: Pt) => Math.abs((p.x - ca.leave.x) * on.y - (p.y - ca.leave.y) * on.x);
		const straight =
			chain.crossed.length > 0 &&
			dot(ea.end.frame.out, on) < -IN_LINE &&
			dot(eb.end.frame.out, on) > IN_LINE &&
			chain.crossed.every((key) => outline.curbs.get(key)!.mouth.some((p) => off(p) < 0.5));
		const run = straight
			? curveBetween(
					ca.leave,
					neg(ea.end.frame.run),
					cb.arrive,
					eb.end.frame.run,
					Math.max(2, Math.ceil(span / 0.5))
				)
			: chain.pts;
		const pts = curbLine(run);
		const square: [Pt, Pt] = [ea.end.frame.n, eb.end.frame.n];
		const [ra, rb] = [neg(ea.end.frame.run), neg(eb.end.frame.run)];
		// Metres along per metre of width (blendAlong): one over the tangent of
		// half the turn from one road's curb to the other's.
		const along = (1 - dot(ra, rb)) / Math.max(Math.abs(ra.x * rb.y - ra.y * rb.x), 1e-3);
		const give: [number, number] = [
			Math.max(0, ob - oa, ib - ia) * along,
			Math.max(0, oa - ob, ia - ib) * along
		];
		const { lead, at: blend } = blendAlong(pts, straight ? [0, 0] : chain.lead, give);
		const band = ribbon(pts, blend, ia, ib, oa, ob, outward, square);
		const inside = straight ? ribbon(pts, blend, 0, 0, 1, 1, -outward, square) : [];
		// Round the outer edge inside the corner to avoid a spike where the sidewalks meet.
		const [oa0, ob0] = [
			outerEdge(ea.end, ea.lane, ca.leave),
			outerEdge(eb.end, eb.lane, cb.arrive)
		];
		const curve = chain.crossed.length
			? null
			: fillet(offsetPoint(oa0, ra, lead[0]), ra, offsetPoint(ob0, rb, lead[1]), rb);
		const outer = curve && [oa0, ...curve, ob0];
		const farthest = Math.max(oa, ob);
		const rounded = outer
			? intersect(
					[toPath([...edgeAlong(pts, blend, ia, ib, outward, square), ...[...outer].reverse()])],
					ribbon(pts, blend, ia, ib, farthest, farthest, outward, square)
				)
			: [];
		const own = [...roadways.get(ea.end)!, ...roadways.get(eb.end)!];
		const inLine = straight ? subtract(intersect(band, pavedAll), own) : [];
		const onLine = (e: EndInfo) =>
			dot({ x: e.frame.p.x - ca.leave.x, y: e.frame.p.y - ca.leave.y }, on);
		const mouths = chain.crossed
			.map((key) => ends.find((x) => x.key === key)!)
			.sort((a, b) => onLine(a) - onLine(b));
		let landed: Paths = [];
		const over: Paths = [];
		const stripes: Paths = [];
		mouths.forEach((e, i) => {
			const { lo, hi } = e.roadway!;
			const at = (along: number, across: number) =>
				offsetPoint(offsetPoint(e.frame.p, e.frame.out, along), e.frame.n, across);
			const box = (d: number, from: number, to: number) =>
				toPath([at(0, from), at(d, from), at(d, to), at(0, to)]);
			const far = width + 8;
			const road = nearEnd(e, far + e.frame.distance, isRoadway);
			let piece: Paths;
			if (straight) {
				const half = (k: number) => (onLine(mouths[k]) + onLine(e)) / 2;
				const [from, to] = [i > 0 ? half(i - 1) : -1e3, i + 1 < mouths.length ? half(i + 1) : 1e3];
				const q = (s: number, side: number) =>
					offsetPoint(offsetPoint(ca.leave, on, s), { x: -on.y, y: on.x }, side);
				piece = intersect(inLine, [toPath([q(from, -1e3), q(to, -1e3), q(to, 1e3), q(from, 1e3)])]);
			} else {
				const clear = subtract([box(far, lo - far, hi + far)], road);
				landed = [...subtract(landed, clear), box(width, lo - width, hi + width)];
				piece = intersect(
					[toPath([at((ia + ib) / 2, lo), at(width, lo), at(width, hi), at((ia + ib) / 2, hi)])],
					road
				);
			}
			// The stop line stands behind its deepest point over the roadway.
			const deep = intersect(piece, road).flatMap(fromPath);
			if (!deep.length) return;
			const depth = deep.map((p) =>
				dot({ x: p.x - e.frame.p.x, y: p.y - e.frame.p.y }, e.frame.out)
			);
			crossDepth.set(e.key, Math.max(crossDepth.get(e.key) ?? 0, ...depth));
			const laid = stripesOver(piece.flatMap(fromPath), at(0, lo), e.frame.out, e.frame.n);
			stripes.push(...intersect(laid, piece));
			over.push(...piece);
		});
		rings.push(...band, ...(verge ? [] : inside), ...rounded);
		landings.push(...landed);
		if (verge) vergeRings.push(...ribbon(pts, blend, 0, 0, ia, ib, outward, square), ...inside);
		const refuge = intersect(band, refuges);
		if (over.length === 0) continue;
		crossings.push(crossingOver(w.corner, run, over, stripes, faults, refuge));
		across.push(...over, ...refuge);
	}
	const reached = [...rings, ...landings, ...vergeRings].flatMap(fromPath);
	const footprints = union(
		ends.flatMap((e) => {
			const { p, spans } = e.frame;
			const reach = reached.reduce((r, q) => Math.max(r, dist(q, p)), 0);
			const half = Math.max(...spans.map((s) => Math.max(-s.left, s.right)));
			return nearEnd(e, (Math.PI / 2) * (reach + half), () => true);
		})
	);
	// The junction trims every corner at once: nothing of it lies over the
	// paving or a road, so each meets a road's end edge to edge.
	pavement.push(...subtract([...rings, ...landings], [...pavedAll, ...footprints]));
	verges.push(...subtract(vergeRings, [...pavedAll, ...footprints]));
	return { roadways, raised, verges, pavement, crossings, across, crossDepth };
}
