import type { Material } from './description';
import { approachesOf, endCut } from './approach';
import { type Band, carry, carriedRoads, type CurbLine, type Owned, type Shoulder } from './carry';
import {
	area as areaOf,
	fromPath,
	inset,
	inside,
	intersect,
	offset,
	open,
	type Paths,
	subtract,
	toPath,
	clippedRings,
	toRings,
	union
} from './clip';
import {
	cornersOf,
	crossingOver,
	densify,
	endPoints,
	nearEnd,
	STRIPE,
	stripesOver
} from './corners';
import { sameLanes } from './defaults';
import type {
	Crossing,
	EndCut,
	Marking,
	NodeDescription,
	Sign,
	Surface as Ground
} from './description';
import {
	band,
	connectionCurve,
	crossesAny,
	type EndInfo,
	type LaneEnd,
	type Route,
	laneEndOf,
	lateral,
	linkSides
} from './ends';
import {
	bars,
	crossSection,
	curveBetween,
	cutLine,
	dedupe,
	dist,
	dot,
	frameAt,
	neg,
	offsetPoint,
	quad,
	ribbonOf,
	TAPER
} from './geometry';
import { GUIDE_GAP, isGuided, strokeOf, throughGuides, turnGuides } from './guides';
import { INSET, laneLines, linesBeside, pathLines } from './lines';
import { type Junction, type Pt, isHatched, isRaised, isRoadway, isTravel, laneKey } from './model';
import { type Curb, laneEdges, type Outline, outlineOf, outlinesAcross } from './outline';
import { LINE, MIN_PIECE } from './paint';
import { alongOf, barColour, hatchBar, roleOf } from './road';

const EDGE_PROBES = [INSET + 0.05, 0.6];
// A shorter piece of centre line that reaches neither road says nothing.
const FLOATING = 10;

function runsOf(pts: Pt[], keep: boolean[]) {
	const runs: Pt[][] = [];
	let run: Pt[] = [];
	pts.forEach((p, k) => {
		if (keep[k]) run.push(p);
		else if (run.length) {
			runs.push(run);
			run = [];
		}
	});
	if (run.length) runs.push(run);
	return runs.filter((r) => r.length > 1);
}

// Leave out where a line doubles back, as an inset does inside a sharp kink.
function unfold<T>(list: T[], at: (item: T) => Pt) {
	const out: T[] = [];
	for (const item of list) {
		const p = at(item);
		while (out.length > 1) {
			const [a, b] = [at(out[out.length - 2]), at(out[out.length - 1])];
			if (dot({ x: p.x - b.x, y: p.y - b.y }, { x: b.x - a.x, y: b.y - a.y }) > 0) break;
			out.pop();
		}
		out.push(item);
	}
	return out;
}

function insetLine(line: Pt[], toward: Pt, by: number) {
	const pts = unfold(densify(dedupe(line), 0.5), (p) => p);
	if (pts.length < 2) return null;
	const left = (k: number) => {
		const l = dist(pts[k], pts[k + 1]) || 1;
		return { x: -(pts[k + 1].y - pts[k].y) / l, y: (pts[k + 1].x - pts[k].x) / l };
	};
	const side = dot({ x: toward.x - pts[0].x, y: toward.y - pts[0].y }, left(0)) < 0 ? -1 : 1;
	const normals = pts.map((_, k) => {
		const n0 = left(Math.max(0, k - 1));
		const n1 = left(Math.min(pts.length - 2, k));
		const m = { x: n0.x + n1.x, y: n0.y + n1.y };
		const l = Math.hypot(m.x, m.y) || 1;
		const n = { x: m.x / l, y: m.y / l };
		const reach = by / Math.max(0.3, dot(n, n1));
		return { n: { x: n.x * side, y: n.y * side }, reach };
	});
	const kept = unfold(
		pts.map((p, k) => ({
			p: offsetPoint(p, normals[k].n, normals[k].reach),
			out: neg(normals[k].n)
		})),
		(x) => x.p
	);
	return { pts: kept.map((x) => x.p), out: kept.map((x) => x.out) };
}

// The line a stroke's inset from the curb between two road ends, if both of
// its ends lie there.
function alongCurb(outline: Outline, a: EndInfo, b: EndInfo, p: Pt, q: Pt) {
	for (const c of outline.corners) {
		const pts =
			c.a === a.key && c.b === b.key
				? c.pts
				: c.a === b.key && c.b === a.key
					? [...c.pts].reverse()
					: null;
		if (!pts || pts.length < 2) continue;
		const near = (curb: Pt, mark: Pt) => Math.abs(dist(curb, mark) - INSET) < 0.05;
		if (!near(pts[0], p) || !near(pts[pts.length - 1], q)) continue;
		const line = insetLine(pts, p, INSET);
		if (line) return { ...line, pts: [p, ...line.pts.slice(1, -1), q], corner: c };
	}
	return null;
}

const groundOf = (b: Band, faults: Pt[], stripe = STRIPE): Ground => {
	const ground: Ground = {
		role: b.role,
		material: b.material,
		shape: ribbonOf(b.left, b.right, faults),
		lane: { road: b.lane.road, lane: b.lane.lane }
	};
	if (!b.bars.length) return ground;
	return { ...ground, bars: { colour: b.line, rings: toRings(b.bars, faults, stripe) } };
};

// How far a line's stroke may graze past the edge of where it runs: a line
// guessed as a curve between two road ends can run along a corner's curb a
// hair closer than half a stroke for metres.
const GRAZE = 0.005;

interface Across {
	surfaces: Ground[];
	banded: Paths;
	markings: Marking[];
	signs: Sign[];
	crossings: Crossing[];
	approaches: NodeDescription['approaches'];
	cut: (end: EndInfo) => { carried: boolean; linesOn: boolean; setback: number; landing?: number };
}

const SLIVER = 0.002;

export function describeJunction(
	junction: Junction,
	ends: EndInfo[],
	paving: Material
): NodeDescription {
	const faults: Pt[] = [];
	const sides = linkSides(junction, ends);
	const uncurbed = ends.every((end) => !end.roadway);
	const routes: Route[] = [];
	for (const c of junction.connections) {
		if (c.corner) continue;
		const a = laneEndOf(ends, c.from);
		const b = laneEndOf(ends, c.to);
		if (!a || !b) continue;
		// Across a node of two sides every path is sampled as its bands' edges
		// and its lines are, so the three follow one curve.
		const curve = sides
			? connectionCurve(a.lane, a.end, b.lane, b.end, TAPER.STEPS)
			: connectionCurve(a.lane, a.end, b.lane, b.end);
		routes.push({ curve, fromEnd: a.end, toEnd: b.end, travel: isTravel(a.lane.lane) });
	}
	let across: Across;
	let outline: { corners: Outline['corners']; curbs: Iterable<Curb> };
	let asphalt: Paths;
	let hasSeams = false;
	if (sides) {
		const lanes = lanesAcross(junction, ends, sides, routes, faults);
		hasSeams = lanes.seams.length > 0;
		const outlines = outlinesAcross(lanes.between);
		asphalt = union([...outlines.polygons, ...lanes.seams].map(toPath));
		[across, outline] = [lanes, outlines];
	} else {
		// Footpaths crossing a bend leave the two street curbs on their through curves.
		const streets = ends.filter((e) => e.roadway);
		const whole = outlineOf(
			ends,
			streets.length === 2 ? [[streets[0]], [streets[1]]] : null,
			undefined,
			junction.curbs
		);
		asphalt = whole.polygon.length >= 3 ? union([toPath(whole.polygon)]) : [];
		across = uncurbed
			? {
					surfaces: [],
					banded: [],
					markings: [],
					signs: [],
					crossings: [],
					approaches: [],
					cut: () => ({ carried: true, linesOn: false, setback: 0 })
				}
			: roadsMeeting(junction, ends, whole, asphalt, routes, faults);
		outline = { corners: whole.corners, curbs: whole.curbs.values() };
	}

	const curbs = outline.corners.length ? [...outline.curbs] : [];
	const mouths = [
		...new Map(curbs.flatMap((c) => c.mouth).map((p) => [`${p.x},${p.y}`, p])).values()
	];
	const rings = clippedRings(asphalt, faults, mouths);
	let bare = rings;
	if (across.banded.length) {
		const uncovered = subtract(asphalt, across.banded);
		// The seam between diverging lanes tapers to a point. Trimming slivers
		// there would cut off its tip and expose the ground between the lanes.
		bare = hasSeams
			? clippedRings(uncovered, faults, mouths)
			: clippedRings(open(uncovered, SLIVER), faults, mouths, SLIVER);
	}
	const surfaces: Ground[] = [
		{ role: uncurbed ? 'walk' : 'paving', material: paving, shape: bare },
		...across.surfaces
	];
	return {
		ends,
		outline: {
			rings,
			corners: outline.corners.map((c) => ({ a: c.a, b: c.b, line: c.pts })),
			mouths: curbs.map((c) => ({ end: c.end.key, line: c.mouth, out: c.end.frame.out }))
		},
		paths: routes.map(({ curve }) => ({
			from: curve.from.ref,
			to: curve.to.ref,
			kind:
				curve.from.lane.role === 'vehicle'
					? 'drive'
					: curve.from.lane.role === 'pedestrian'
						? 'walk'
						: 'buffer',
			line: curve.points,
			widths: curve.widths
		})),
		surfaces: surfaces.filter((s) => 'left' in s.shape || s.shape.length > 0),
		markings: across.markings,
		signs: across.signs,
		crossings: across.crossings,
		approaches: across.approaches,
		cuts: new Map<string, EndCut>(
			ends.map((e) => {
				const trim = across.cut(e);
				const cut = endCut(junction, e.road, e.ref.end, trim);
				if (trim.landing && e.road.elevated)
					cut.landing = Math.min(trim.landing + 0.25, e.road.path.length / 2);
				return [e.key, cut];
			})
		),
		faults
	};
}

// Bands sharing more ground than this (m²) lie over each other.
const SHARED = 0.02;
// What is left of a hatch bar a car path cuts through, smaller than this
// (m²), is a crumb.
const MIN_BAR = 0.05;

function rhythm(left: Pt[], right: Pt[], end: EndInfo, lane: LaneEnd, atStart: boolean) {
	const w = lane.right - lane.left;
	if (w < 1) return null;
	const [a, b] = atStart ? [left, right] : [[...left].reverse(), [...right].reverse()];
	const laneLeft = offsetPoint(end.frame.p, end.frame.n, lane.left);
	const [lo, hi] = dist(a[0], laneLeft) < dist(b[0], laneLeft) ? [a, b] : [b, a];
	const mid = lo.map((p, i) => ({ x: (p.x + hi[i].x) / 2, y: (p.y + hi[i].y) / 2 }));
	const s = [0];
	for (let i = 1; i < mid.length; i++) s.push(s[i - 1] + dist(mid[i], mid[i - 1]));
	const total = s[s.length - 1];
	const last = mid.length - 1;
	const unit = (p: Pt, q: Pt) => {
		const l = dist(p, q) || 1;
		return { x: (q.x - p.x) / l, y: (q.y - p.y) / l };
	};
	const at = (edge: Pt[], d: number) => {
		if (d <= 0) return offsetPoint(edge[0], unit(mid[0], mid[1]), d);
		if (d >= total) return offsetPoint(edge[last], unit(mid[last - 1], mid[last]), d - total);
		let k = 0;
		while (s[k + 1] < d) k++;
		const f = (d - s[k]) / (s[k + 1] - s[k] || 1);
		return {
			x: edge[k].x + (edge[k + 1].x - edge[k].x) * f,
			y: edge[k].y + (edge[k + 1].y - edge[k].y) * f
		};
	};
	const past = (edge: Pt[], other: Pt[], d: number) => {
		const p = at(edge, d);
		return offsetPoint(p, unit(at(other, d), p), 0.5);
	};
	// The road's bars lie every 4 m from a phase set by where it starts
	// (describeRoad); along the band they run on past its end, or back
	// before its start.
	const path = end.road.path;
	const { p: start, t: t0 } = frameAt(path, 0);
	const phase = (((start.x * t0.x + start.y * t0.y) % 4) + 4) % 4;
	const forward = end.ref.end === 'end';
	const offset = forward ? (4 - phase - path.length) % 4 : (phase - 4) % 4;
	const grid: number[] = [];
	for (let d = (((offset % 4) + 4) % 4) - 8; d < total + 4; d += 4) grid.push(d);
	const slant = forward ? 0.8 * w : -0.8 * w;
	const { road } = end;
	const span = crossSection(road, 0).find((x) => x.lane.id === lane.lane.id)!;
	return {
		total,
		grid,
		slant,
		bar: (d: number) => toPath(quad(past(lo, hi, d), past(hi, lo, d + slant), 0.25)),
		roadBar: (d: number) =>
			hatchBar(path, forward ? path.length + d : -d, span.left, span.right, road.lean ?? 0)
	};
}

function barsAlong(
	left: Pt[],
	right: Pt[],
	end: EndInfo,
	lane: LaneEnd,
	atStart: boolean,
	far?: { end: EndInfo; lane: LaneEnd }
) {
	const own = rhythm(left, right, end, lane, atStart);
	if (!own) return [];
	const other = far && rhythm(left, right, far.end, far.lane, !atStart);
	if (!other) return own.grid.map(own.bar);
	const reaching = (r: typeof other) => r.grid.filter((d) => Math.min(d, d + r.slant) < 0);
	const mine = reaching(own);
	const theirs = reaching(other);
	const from = mine[mine.length - 1] + own.slant / 2;
	const to = own.total - (theirs[theirs.length - 1] + other.slant / 2);
	const n = Math.max(1, Math.round((to - from) / 4));
	const between = Array.from(
		{ length: n - 1 },
		(_, i) => from + ((to - from) * (i + 1)) / n - own.slant / 2
	);
	return [...mine.map(own.roadBar), ...between.map(own.bar), ...theirs.map(other.roadBar)];
}

function zebra({ curve }: Route, over: Paths, driving: Route[], faults: Pt[]) {
	const stripes = over.flatMap((piece) => {
		const pts = fromPath(piece);
		const middle = {
			x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
			y: pts.reduce((s, p) => s + p.y, 0) / pts.length
		};
		const nearest = (paths: Pt[][]) => {
			let best: { at: Pt; along: Pt } | undefined;
			let distance = Infinity;
			for (const points of paths) {
				for (const [k, q] of points.entries()) {
					const d = dist(q, middle);
					if (distance <= d) continue;
					const [a, b] = [points[Math.max(0, k - 1)], points[k + 1] ?? q];
					const l = dist(a, b) || 1;
					best = { at: q, along: { x: (b.x - a.x) / l, y: (b.y - a.y) / l } };
					distance = d;
				}
			}
			return best;
		};
		const lane = nearest(driving.map((r) => r.curve.points));
		const walk = nearest([curve.points]);
		// At a shallow merge, traffic-aligned bars stretch along the sidewalk.
		if (!lane || (walk && Math.abs(dot(lane.along, walk.along)) > 0.9))
			return intersect([piece], bars(curve.points, Math.max(...curve.widths)));
		return stripesOver(pts, lane.at, lane.along, { x: -lane.along.y, y: lane.along.x });
	});
	return crossingOver(
		`${laneKey(curve.from.ref)}~${laneKey(curve.to.ref)}`,
		curve.points,
		over,
		union(stripes),
		faults
	);
}

// A barrier needs a continuous deck even when an outside lane or
// sidewalk has no onward connection. Taper the extra width to the
// corresponding edge without inventing a route.
function deckEdges(a: EndInfo, b: EndInfo, joined: Set<LaneEnd>, faults: Pt[]) {
	const surfaces: Ground[] = [];
	for (const left of [true, false]) {
		const side = (end: EndInfo, into: boolean) => {
			const forward = (end.ref.end === 'end') === into;
			const low = forward === left;
			const lanes = low ? end.lanes : end.lanes.slice().reverse();
			const first = lanes.findIndex((l) => joined.has(l));
			const edge = lanes[0];
			const at = low ? edge.left : edge.right;
			return {
				outer: lanes.slice(0, first).reverse(),
				collapsed: { ...edge, left: at, right: at }
			};
		};
		const x = side(a, true),
			y = side(b, false);
		for (let i = 0; i < Math.max(x.outer.length, y.outer.length); i++) {
			const lane = x.outer[i] ?? y.outer[i];
			const from = x.outer[i] ?? x.collapsed;
			const to = y.outer[i] ?? y.collapsed;
			const edges = laneEdges({ end: a, lane: from }, { end: b, lane: to }, TAPER.STEPS);
			surfaces.push({
				// The strip beyond the last walkable section belongs to the
				// shoulder, even when it shares the sidewalk's material.
				role: isRoadway(lane.lane) ? 'lane' : 'verge',
				material: lane.lane.material,
				shape: ribbonOf(edges.left, edges.right, faults)
			});
		}
	}
	return surfaces;
}

// Connect corresponding lane edges first. Clip overlapping bands before assigning the remaining pavement.
function lanesAcross(
	junction: Junction,
	ends: EndInfo[],
	sides: [EndInfo[], EndInfo[]],
	routes: Route[],
	faults: Pt[]
): Across & { between: { a: EndInfo; b: EndInfo; lanes: Set<LaneEnd> }[]; seams: Pt[][] } {
	const steps = TAPER.STEPS;
	const split = Math.round(steps * TAPER.SPLIT);
	const first = (e: EndInfo) => sides[0].includes(e);
	const bands: (Band & { car: boolean })[] = [];
	const corners = new Map<string, Pt>();
	const between = new Map<string, { a: EndInfo; b: EndInfo; lanes: Set<LaneEnd> }>();
	for (const r of routes) {
		if (r.fromEnd === r.toEnd) continue;
		// Read from the first side to the second, whichever way it runs (two
		// ends of one side, the way it runs).
		const from = { end: r.fromEnd, lane: r.curve.from };
		const to = { end: r.toEnd, lane: r.curve.to };
		const [x, y] = first(to.end) && !first(from.end) ? [to, from] : [from, to];
		const pair = [x.end, y.end].sort((p, q) => ends.indexOf(p) - ends.indexOf(q));
		const key = pair.map((e) => e.key).join('|');
		if (!between.has(key)) between.set(key, { a: x.end, b: y.end, lanes: new Set() });
		between.get(key)!.lanes.add(x.lane).add(y.lane);
		const { left, right, corners: own } = laneEdges(x, y, steps);
		for (const p of own) corners.set(`${p.x},${p.y}`, p);
		const part = ({ end, lane }: typeof x, i0: number, i1: number, far?: typeof x) => {
			const k = end.lanes.indexOf(lane);
			const [l, r1] = [left.slice(i0, i1 + 1), right.slice(i0, i1 + 1)];
			return {
				lane: lane.ref,
				role: roleOf(end.lanes, k),
				material: lane.lane.material,
				left: l,
				right: r1,
				line: barColour(end.lanes, k),
				bars: isHatched(lane.lane)
					? intersect(barsAlong(left, right, end, lane, end === x.end, far), [
							toPath([...l, ...[...r1].reverse()])
						]).filter((bar) => Math.abs(areaOf(bar)) > 0.3)
					: [],
				car: r.curve.from.lane.role === 'vehicle'
			};
		};
		const surface = (at: typeof x) =>
			`${roleOf(at.end.lanes, at.end.lanes.indexOf(at.lane))}|${at.lane.lane.material}`;
		if (surface(x) === surface(y)) bands.push(part(from, 0, steps, to));
		else bands.push(part(x, 0, split), part(y, split, steps));
	}
	const driven = routes.filter((r) => r.travel && r.fromEnd !== r.toEnd);
	const walked = routes.filter(
		(r) => r.curve.from.lane.role === 'pedestrian' && r.fromEnd !== r.toEnd
	);
	const { lines, seams } =
		ends.length > 2
			? linesBeside(driven, walked)
			: { lines: pathLines(driven, sides[0], sides[1], walked), seams: [] };
	const shapeOf = (b: Band) => toPath([...b.left, ...[...b.right].reverse()]);
	const sum = (paths: Paths) => paths.reduce((total, q) => total + areaOf(q), 0);
	const cars = union([...bands.filter((b) => b.car).map(shapeOf), ...seams.map(toPath)]);
	// Where a vehicle path cuts a walkway, the shared patch becomes a zebra crossing.
	const driving = routes.filter(
		(r) => r.curve.from.lane.role === 'vehicle' && r.fromEnd !== r.toEnd
	);
	const crossings: Crossing[] = [];
	for (const r of walked) {
		const from = { end: r.fromEnd, lane: r.curve.from };
		const to = { end: r.toEnd, lane: r.curve.to };
		const [x, y] = first(to.end) && !first(from.end) ? [to, from] : [from, to];
		const ground = laneEdges(x, y, steps);
		const over = intersect([toPath([...ground.left, ...[...ground.right].reverse()])], cars);
		if (sum(over) <= SHARED) continue;
		crossings.push(zebra(r, over, driving, faults));
	}
	const bodies = crossings.flatMap((c) => c.body);
	const clear = (m: (typeof lines)[number]): Marking[] => {
		const whole = { colour: m.colour, dashed: m.dashed, line: m.pts, along: alongOf(m.pts) };
		if (!bodies.length) return [whole];
		const xs = [...m.pts, ...bodies.flat()].map((p) => p.x);
		const ys = [...m.pts, ...bodies.flat()].map((p) => p.y);
		const box = [
			{ x: Math.min(...xs) - 1, y: Math.min(...ys) - 1 },
			{ x: Math.max(...xs) + 1, y: Math.min(...ys) - 1 },
			{ x: Math.max(...xs) + 1, y: Math.max(...ys) + 1 },
			{ x: Math.min(...xs) - 1, y: Math.max(...ys) + 1 }
		];
		const keep = subtract([toPath(box)], offset(bodies.map(toPath), LINE / 2)).map(fromPath);
		// Cut pieces keep the whole line's dashes.
		const rhythm: [number, number] = [0, whole.along[whole.along.length - 1]];
		return cutLine(m.pts, keep)
			.map(({ line, along }) => ({ colour: m.colour, dashed: m.dashed, line, along, rhythm }))
			.filter((piece) => piece.along[piece.along.length - 1] - piece.along[0] >= MIN_PIECE - LINE);
	};
	for (const b of bands)
		if (b.bars.length && cars.length)
			b.bars = subtract(b.bars, cars).filter((q) => Math.abs(areaOf(q)) > MIN_BAR);
	const exact = [...corners.values()];
	const surfaces: Ground[] = [];
	const groups = new Map<string, typeof bands>();
	for (const b of bands) {
		const key = `${b.role}|${b.material}`;
		groups.set(key, [...(groups.get(key) ?? []), b]);
	}
	for (const group of groups.values()) {
		const { role, material } = group[0];
		const shapes = group.map(shapeOf);
		const one = group.length > 1 ? union(shapes) : shapes;
		const lapped = sum(shapes) - sum(one) > SHARED;
		const crossed = role !== 'lane' && sum(intersect(shapes, cars)) > SHARED;
		if (!lapped && !crossed) {
			surfaces.push(...group.map((b) => groundOf(b, faults, 0)));
			continue;
		}
		const ground: Ground = {
			role,
			material,
			shape: toRings(crossed ? subtract(one, cars) : one, faults, 0, exact)
		};
		const barred = group.filter((b) => b.bars.length);
		if (barred.length)
			ground.bars = {
				colour: barred[0].line,
				rings: toRings(
					barred.flatMap((b) => b.bars),
					faults
				)
			};
		surfaces.push(ground);
	}

	if (ends.length === 2 && ends.some((e) => e.road.elevated)) {
		for (const { a, b, lanes } of between.values())
			surfaces.push(...deckEdges(a, b, lanes, faults));
	}

	const controlled = (e: EndInfo) => (junction.control[e.key] ?? 'none') !== 'none';
	const { signs, approaches, setbackOf } = approachesOf(
		junction,
		ends.filter(controlled),
		[],
		new Map()
	);
	for (const e of ends)
		for (const l of e.lanes) {
			if (!isTravel(l.lane) || l.flow !== 'in' || driven.some((r) => r.curve.from === l)) continue;
			const at = offsetPoint(e.frame.p, e.frame.out, LINE / 2 + 0.05);
			signs.push({
				kind: 'end',
				lane: l.ref,
				a: offsetPoint(at, e.frame.n, l.left),
				b: offsetPoint(at, e.frame.n, l.right)
			});
		}
	return {
		surfaces,
		banded: seams.length
			? [
					...bands.filter((b) => b.car).map(shapeOf),
					...subtract(bands.filter((b) => !b.car).map(shapeOf), seams.map(toPath))
				]
			: bands.map(shapeOf),
		markings: lines.flatMap(clear),
		signs,
		crossings,
		approaches,
		cut: (e) => ({
			carried: !controlled(e),
			linesOn: false,
			setback: controlled(e) ? setbackOf(e) : 0
		}),
		between: [...between.values()],
		seams
	};
}

function roadsMeeting(
	junction: Junction,
	ends: EndInfo[],
	outline: Outline,
	asphalt: Paths,
	resolved: Route[],
	faults: Pt[]
): Across {
	const out = { bands: [] as Band[], marks: [] as Owned[], open: [] as Owned[] };
	const carriedEnds = new Set<string>();
	const free = (e: EndInfo) => (junction.control[e.key] ?? 'none') === 'none';
	const lined = new Set<Outline['corners'][number]>();
	const followCurb = (a: EndInfo, b: EndInfo, p: Pt, q: Pt) => {
		const line = alongCurb(outline, a, b, p, q);
		if (line) lined.add(line.corner);
		return line;
	};
	const curbLine: CurbLine = (a, b, p, q) => followCurb(a, b, p, q)?.pts;
	const shoulder: Shoulder = (pts, a, offset) => {
		const [lo, hi] = [a.lanes[0].left, a.lanes[a.lanes.length - 1].right];
		const away = offset > (lo + hi) / 2 ? a.frame.n : neg(a.frame.n);
		const open = union([
			...asphalt,
			...ends.filter((e) => e !== a).flatMap((e) => nearEnd(e, 1, isRoadway))
		]);
		const beside = pts.map((q, k) => {
			const [p0, p1] = [pts[Math.max(0, k - 1)], pts[Math.min(pts.length - 1, k + 1)]];
			const l = dist(p0, p1) || 1;
			let n = { x: -(p1.y - p0.y) / l, y: (p1.x - p0.x) / l };
			if (dot(n, away) < 0) n = neg(n);
			return !inside(open, offsetPoint(q, n, EDGE_PROBES[1]));
		});
		return runsOf(pts, beside).filter((run) => alongOf(run).at(-1)! >= 1);
	};
	for (const [a, facing] of carriedRoads(ends, resolved, free)) {
		if (carry(a, ends, facing, resolved, curbLine, shoulder, out)) {
			carriedEnds.add(a.key);
			for (const e of facing) if (free(e)) carriedEnds.add(e.key);
		}
	}
	const linesOn = new Set<string>();
	for (const [from, to] of junction.priority) {
		const a = ends.find((e) => e.key === from);
		const b = ends.find((e) => e.key === to);
		if (!a || !b || carriedEnds.has(a.key) || !free(a) || !free(b)) continue;
		const through = (r: (typeof resolved)[number]) =>
			(r.fromEnd === a && r.toEnd === b) || (r.fromEnd === b && r.toEnd === a);
		const own = resolved.filter((r) => r.travel && through(r));
		const dashes = (own.length < 2 ? [] : pathLines(own, [a], [b])).filter((m) => m.dashed);
		const turning = resolved.filter((r) => r.travel && !through(r)).map((r) => r.curve);
		for (const m of dashes) {
			const dashed = crossesAny(m.pts, turning) ? 'dotted' : m.dashed;
			out.marks.push({ ...m, dashed, own: [a, b] });
		}
		let painted = dashes.length > 0;
		if (sameLanes(a, b)) {
			// A median stopping in its nose has its lines wrapped round the nose
			// on the road (road.ts), so none carry on from beside it.
			const nosed = (e: EndInfo, o: number) =>
				e.lanes.some(
					(l, i) =>
						isRaised(l.lane) &&
						(Math.abs(l.left - INSET - o) < 0.02 || Math.abs(l.right + INSET - o) < 0.02) &&
						e.lanes.slice(0, i).some((x) => isRoadway(x.lane)) &&
						e.lanes.slice(i + 1).some((x) => isRoadway(x.lane))
				);
			const edges = (e: EndInfo) =>
				laneLines(e.lanes)
					.filter((m) => !m.dashed && !nosed(e, m.o))
					.map((m) => ({ colour: m.colour, o: m.o, p: offsetPoint(e.frame.p, e.frame.n, m.o) }))
					.sort((p, q) => lateral(a, p.p) - lateral(a, q.p));
			const ea = edges(a);
			const eb = edges(b);
			const mouths = union(
				ends.filter((e) => e !== a && e !== b).flatMap((e) => nearEnd(e, 1, isRoadway))
			);
			const beside = union([
				...resolved
					.filter((r) => !through(r) && r.curve.from.lane.role === 'vehicle')
					.map((r) => band(r.curve).path),
				...mouths
			]);
			const mid =
				(Math.min(...a.lanes.map((l) => l.left)) + Math.max(...a.lanes.map((l) => l.right))) / 2;
			if (ea.length === eb.length)
				ea.forEach((m, i) => {
					if (eb[i].colour !== m.colour) return;
					const curb = followCurb(a, b, m.p, eb[i].p);
					const pts =
						curb?.pts ??
						curveBetween(
							m.p,
							neg(a.frame.run),
							eb[i].p,
							b.frame.run,
							Math.max(12, Math.ceil(dist(m.p, eb[i].p) / 0.5))
						);
					const away = Math.sign(m.o - mid);
					const bare = pts.map((q, k) => {
						const p0 = pts[Math.max(0, k - 1)];
						const p1 = pts[Math.min(pts.length - 1, k + 1)];
						const l = dist(p0, p1) || 1;
						let n = curb?.out[k] ?? { x: -(p1.y - p0.y) / l, y: (p1.x - p0.x) / l };
						if (!curb && dot(n, a.frame.n) * away < 0) n = neg(n);
						// Past a curb line lies only the curb: a path that seems to
						// lie there is a turn guessed wide of the asphalt.
						const past = curb ? mouths : beside;
						return !EDGE_PROBES.some((d) => inside(past, offsetPoint(q, n, d)));
					});
					for (const run of runsOf(pts, bare)) {
						const length = alongOf(run).at(-1)!;
						const floats = run[0] !== pts[0] && run[run.length - 1] !== pts[pts.length - 1];
						if (length < (floats && m.colour === 'yellow' ? FLOATING : 1)) continue;
						out.marks.push({ colour: m.colour, dashed: false, pts: run, own: [a, b] });
						painted = true;
					}
				});
		}
		if (painted) {
			linesOn.add(a.key);
			linesOn.add(b.key);
		}
	}
	// An edge line follows the curb straight on past a road that joins from the
	// other side, and round from a one-way road into the one it feeds.
	const feeds = (from: EndInfo, to: EndInfo) =>
		!from.outgoing.length &&
		!to.incoming.length &&
		resolved.some((r) => r.travel && r.fromEnd === from && r.toEnd === to);
	const edgesOf = (e: EndInfo) =>
		laneLines(e.lanes)
			.filter((m) => !m.dashed)
			.map((m) => ({ colour: m.colour, p: offsetPoint(e.frame.p, e.frame.n, m.o) }));
	for (const corner of outline.corners) {
		const [a, b] = [corner.a, corner.b].map((key) => ends.find((e) => e.key === key)!);
		const on = dot(a.frame.out, b.frame.out) < -0.7;
		if (lined.has(corner) || !(on || feeds(a, b) || feeds(b, a))) continue;
		for (const { colour, p } of edgesOf(a))
			for (const to of edgesOf(b)) {
				const joined = out.marks.some((m) => {
					const [from, on] = [m.pts[0], m.pts[m.pts.length - 1]];
					return [p, to.p].every((x) => Math.min(dist(x, from), dist(x, on)) < 0.05);
				});
				const line = !joined && to.colour === colour && followCurb(a, b, p, to.p);
				if (!line) continue;
				out.marks.push({ colour, dashed: false, pts: line.pts, own: [a, b] });
				for (const e of [a, b]) if (free(e)) linesOn.add(e.key);
			}
	}

	const guided = isGuided(junction, resolved);
	const led = out.marks.some((m) => m.dashed);
	const guides = [
		...(guided && !led ? throughGuides(ends, resolved) : []),
		...turnGuides(ends, resolved, guided)
	];

	const { roadways, raised, verges, pavement, crossings, across, crossDepth } = cornersOf(
		junction,
		ends,
		outline,
		asphalt,
		out.bands,
		faults
	);

	// The same walking band is pavement outside the curb and a crossing
	// inside it. Clip paint afterwards so both pieces keep their dash phase.
	const extra: Paths = [];
	for (const route of resolved) {
		if (route.fromEnd.roadway && route.toEnd.roadway) continue;
		if (route.curve.from.lane.role !== 'pedestrian') continue;
		const { left, right } = laneEdges(
			{ end: route.fromEnd, lane: route.curve.from },
			{ end: route.toEnd, lane: route.curve.to },
			TAPER.STEPS
		);
		const strip = [toPath([...left, ...right.reverse()])];
		extra.push(...subtract(strip, asphalt));
		const over = subtract(intersect(strip, asphalt), union(across));
		if (over.reduce((area, path) => area + areaOf(path), 0) <= SHARED) continue;
		crossings.push(
			zebra(
				route,
				over,
				resolved.filter((r) => r.travel),
				faults
			)
		);
		across.push(...over);
	}

	const blocked = out.marks.length || guides.length ? union([...across, ...verges, ...raised]) : [];
	const regions = new Map<string, { keep: Pt[][]; others: Pt[][] }>();
	const regionOf = (own: EndInfo[]) => {
		const key = own.map((e) => e.key).join('|');
		let region = regions.get(key);
		if (!region) {
			const others = ends.filter((e) => !own.includes(e)).flatMap((e) => roadways.get(e)!);
			const paved = union([...asphalt, ...own.flatMap((e) => roadways.get(e)!)]);
			region = {
				keep: inset(subtract(paved, union([...blocked, ...others])), LINE / 2 - GRAZE).map(
					fromPath
				),
				others: offset(union(others), -0.1).map(fromPath)
			};
			regions.set(key, region);
		}
		return region;
	};
	const lay = (m: Owned, within: (keep: Pt[][]) => Pt[][] = (keep) => keep): Marking[] => {
		const { keep, others } = regionOf(m.own);
		if (cutLine(m.pts, others).length) return [];
		const rhythm: [number, number] = [0, alongOf(m.pts).at(-1)!];
		return cutLine(m.pts, within(keep))
			.map(({ line, along }) => ({ colour: m.colour, dashed: m.dashed, line, along, rhythm }))
			.filter((piece) => piece.along[piece.along.length - 1] - piece.along[0] >= MIN_PIECE - LINE);
	};
	const markings = out.marks.flatMap((m) => lay(m));
	// An edge line across a mouth gives way to the ones that follow the curb,
	// and guide lines leave a gap for whatever they would cross.
	for (const guide of [...out.open, ...guides]) {
		const laid = markings.flatMap((m) => strokeOf(m.line, GUIDE_GAP)).map(toPath);
		markings.push(
			...lay(guide, (keep) =>
				laid.length ? subtract(keep.map(toPath), union(laid)).map(fromPath) : keep
			)
		);
	}

	const { signs, approaches, setbackOf } = approachesOf(junction, ends, resolved, crossDepth);
	const onEnds = ends.flatMap(endPoints);

	return {
		surfaces: [
			...out.bands.map((b) => groundOf(b, faults)),
			{
				role: 'walk',
				material: 'concrete',
				shape: clippedRings(
					extra.length ? union([...pavement, ...extra]) : pavement,
					faults,
					onEnds
				)
			},
			{ role: 'verge', material: 'grass', shape: clippedRings(verges, faults, onEnds) }
		],
		banded: out.bands
			.filter((b) => b.material === 'asphalt')
			.map((b) => toPath([...b.left, ...[...b.right].reverse()])),
		markings,
		signs,
		crossings,
		approaches,
		cut: (e) => ({
			carried: carriedEnds.has(e.key),
			linesOn: linesOn.has(e.key),
			setback: setbackOf(e),
			landing: crossDepth.get(e.key)
		})
	};
}
