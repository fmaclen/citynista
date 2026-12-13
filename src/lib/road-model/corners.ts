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
import { roadRows } from './road';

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
	if (rows.length < 2) return [];
	const strips: Paths = [];
	// Keep every lane boundary at the mouth. After millimetre rounding a
	// single edge across several lanes can leave a slit in the junction paint.
	for (const [k, span] of rows[0].spans.entries()) {
		if (!keep(span.lane) || span.right - span.left < 0.02) continue;
		const left = rows.map((r) => offsetPoint(r.p, r.n, r.spans[k].left));
		const right = rows.map((r) => offsetPoint(r.p, r.n, r.spans[k].right));
		strips.push(toPath([...left, ...right.reverse()]));
	}
	return end.road.path.curve.c ? union(strips) : strips;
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

// Clip only where the two finite outer edges meet. A tight bend can turn
// back before the intersection, in which case the pieces need a full union.
function meet(a: Pt, b: Pt, c: Pt, d: Pt) {
	const dx = b.x - a.x,
		dy = b.y - a.y,
		ex = d.x - c.x,
		ey = d.y - c.y;
	const det = dx * ey - dy * ex;
	if (!det) return null;
	const t = ((c.x - a.x) * ey - (c.y - a.y) * ex) / det;
	const u = ((c.x - a.x) * dy - (c.y - a.y) * dx) / det;
	return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? { x: a.x + t * dx, y: a.y + t * dy } : null;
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
	const inner: Pt[] = [],
		outer: Pt[] = [];
	const finish = () => {
		if (inner.length > 1) pieces.push(toPath([...inner, ...outer.reverse()]));
		inner.length = outer.length = 0;
	};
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
		// A skewed end can fold. Lay its triangles separately.
		const flipped = (a: Pt, b: Pt, c: Pt) =>
			side * ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) < 0;
		const folded = n0 !== n1 && (flipped(ai, bi, bo) || flipped(ai, bo, ao));
		if (k) {
			const prev = normals[k - 1];
			const sweep = Math.atan2(
				prev.x * normals[k].y - prev.y * normals[k].x,
				dot(prev, normals[k])
			);
			if (side * sweep < 0) {
				// Fill the outside of the bend with the same round join on both edges.
				const steps = Math.ceil(Math.abs(sweep) / 0.25);
				const start = Math.atan2(prev.y, prev.x);
				for (let j = 1; j < steps; j++) {
					const t = start + (sweep * j) / steps;
					const n = { x: Math.cos(t), y: Math.sin(t) };
					inner.push(offsetPoint(pts[k], n, a.i));
					outer.push(offsetPoint(pts[k], n, a.o));
				}
			} else if (Math.abs(sweep) > 1e-10) {
				const join =
					!folded && a.i < 1e-9 && outer.length >= 2 && meet(outer.at(-2)!, outer.at(-1)!, ao, bo);
				if (join) {
					outer[outer.length - 1] = join;
					inner.push(bi);
					outer.push(bo);
					continue;
				}
				finish();
			}
		}
		inner.push(ai);
		outer.push(ao);
		if (folded) {
			finish();
			pieces.push(toPath([ai, bi, bo]), toPath([ai, bo, ao]));
		}
		inner.push(bi);
		outer.push(bo);
	}
	finish();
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
		body: toRings([...over, ...refuge], faults)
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
	const pavedAll = [...asphalt, ...[...roadways.values()].flat()];

	const crossings: Crossing[] = [];
	const across: Paths = [];
	const medians: Paths = [];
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
			medians.push(...fill);
		}
	}
	const crossDepth = new Map<string, number>();
	const raised = bands
		.filter((b) => b.role !== 'lane')
		.map((b) => toPath([...b.left, ...[...b.right].reverse()]));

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
		const curb = curbLine(chain.pts);
		const outward = outwardSide(curb, asphalt);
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
		const pts = straight ? curbLine(run) : curb;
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
		rings.push(...band);
		if (!verge) rings.push(...inside);
		// With equal reaches the fillet is already contained in the sidewalk band.
		if (!chain.crossed.length && Math.abs(oa - ob) > 1e-9) {
			const a = outerEdge(ea.end, ea.lane, ca.leave);
			const b = outerEdge(eb.end, eb.lane, cb.arrive);
			const curve = fillet(offsetPoint(a, ra, lead[0]), ra, offsetPoint(b, rb, lead[1]), rb);
			if (curve) {
				const far = Math.max(oa, ob);
				const edge = edgeAlong(pts, blend, ia, ib, outward, square);
				rings.push(
					...intersect(
						[toPath([...edge, b, ...curve.reverse(), a])],
						ribbon(pts, blend, oa, ob, far, far, outward, square)
					)
				);
			}
		}
		if (verge) vergeRings.push(...ribbon(pts, blend, 0, 0, ia, ib, outward, square), ...inside);
		if (!chain.crossed.length) continue;

		const inLine = straight
			? subtract(intersect(band, pavedAll), [...roadways.get(ea.end)!, ...roadways.get(eb.end)!])
			: [];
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
			const road =
				8 + e.frame.distance >= e.road.path.length
					? roadways.get(e)!
					: nearEnd(e, far + e.frame.distance, isRoadway);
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
			const deep = (straight ? intersect(piece, road) : piece).flatMap(fromPath);
			if (!deep.length) return;
			const depth = deep.map((p) =>
				dot({ x: p.x - e.frame.p.x, y: p.y - e.frame.p.y }, e.frame.out)
			);
			crossDepth.set(e.key, Math.max(crossDepth.get(e.key) ?? 0, ...depth));
			const laid = stripesOver(piece.flatMap(fromPath), at(0, lo), e.frame.out, e.frame.n);
			stripes.push(...intersect(laid, piece));
			over.push(...piece);
		});
		landings.push(...landed);
		if (over.length === 0) continue;
		const refuge = intersect(band, raised);
		crossings.push(crossingOver(w.corner, run, over, stripes, faults, refuge));
		across.push(...over, ...refuge);
	}
	let reached: Pt[] | undefined;
	const footprints = ends.flatMap((e) => {
		// A straight road has only two sections, however far it reaches.
		if (!e.road.path.curve.c) return nearEnd(e, e.road.path.length, () => true);
		reached ??= [...rings, ...landings, ...vergeRings].flatMap(fromPath);
		const { p, spans } = e.frame;
		const reach = Math.sqrt(
			reached.reduce((r, q) => Math.max(r, (q.x - p.x) ** 2 + (q.y - p.y) ** 2), 0)
		);
		const half = Math.max(...spans.map((s) => Math.max(-s.left, s.right)));
		return [...roadways.get(e)!, ...nearEnd(e, (Math.PI / 2) * (reach + half), () => true)];
	});
	// The junction trims every corner at once: nothing of it lies over the
	// paving or a road, so each meets a road's end edge to edge.
	const blocked = [...asphalt, ...footprints];
	const pavement = subtract([...rings, ...landings], blocked);
	const grass = subtract(vergeRings, blocked);
	const verges = medians.length ? union([...medians, ...grass]) : grass;
	return { roadways, raised, verges, pavement, crossings, across, crossDepth };
}
