import { area as areaOf, intersect, offset, type Paths, toPath } from './clip';
import type { Material, Role } from './description';
import { crossesAny, type Route, type EndInfo, lateral } from './ends';
import { curveBetween, dedupe, dist, dot, neg, offsetPoint, quad } from './geometry';
import { NARROW } from './defaults';
import { laneLines } from './lines';
import { type Lane, type LaneRef, type Pt, isRoadway, isTravel } from './model';
import { type Mark } from './road';

export interface Owned extends Mark {
	own: EndInfo[];
}

// The parts of an edge line with the edge of the road beside them.
export type Shoulder = (pts: Pt[], a: EndInfo, offset: number) => Pt[][];
export type CurbLine = (a: EndInfo, b: EndInfo, p: Pt, q: Pt) => Pt[] | undefined;

export interface Band {
	lane: LaneRef;
	role: Role;
	material: Material;
	left: Pt[];
	right: Pt[];
	line: 'white' | 'yellow';
	bars: Paths;
}

const singleLaneFork = (ends: EndInfo[], far: EndInfo[]) =>
	far.length === 2 &&
	ends.length === 3 &&
	ends.every((e) => e.lanes.length === 1 && isTravel(e.lanes[0].lane));

// Build the physical continuations once from the resolved movements.
// One wide carriageway can face several branches, but a narrower ramp
// beside a full continuation only joins it.
export function carriedRoads(ends: EndInfo[], routes: Route[], free: (end: EndInfo) => boolean) {
	const facing = new Map<EndInfo, EndInfo[]>();
	const links = new Map(ends.map((e) => [e, new Set<EndInfo>()]));
	for (const { fromEnd: a, toEnd: b } of routes) {
		if (dot(a.frame.out, b.frame.out) >= -0.7) continue;
		links.get(a)!.add(b);
		links.get(b)!.add(a);
	}
	for (const a of ends) {
		const far = ends.filter((e) => e.roadway && links.get(a)!.has(e));
		const wide = far.filter((e) => e.roadway!.width >= 0.6 * (a.roadway?.width ?? 0));
		facing.set(a, wide.length ? wide : far);
	}
	const joinsOnly = (e: EndInfo) =>
		!e.roadway ||
		(e.roadway.hi - e.roadway.lo < NARROW &&
			!facing.get(e)!.some((f) => facing.get(f)!.includes(e)));
	return [...facing].filter(([a, far]) => {
		if (!a.roadway || !far.length || !free(a)) return false;
		// A yield on one arm of a single-lane merge still leaves both
		// outside edges continuous around the junction.
		if (!far.every(free) && !singleLaneFork(ends, far)) return false;
		// Lay a crossing once, from the single road or the smaller key.
		if (far.length === 1) {
			const back = facing.get(far[0])!;
			if (back.length > 1 || (back.length === 1 && far[0].key < a.key)) return false;
		}
		return ends.every(
			(e) => e === a || far.includes(e) || dot(e.frame.out, a.frame.out) > 0.7 || joinsOnly(e)
		);
	});
}

function hatchBars(a: EndInfo, lo: number, hi: number, length: number): Paths {
	const w = hi - lo;
	const into = neg(a.frame.out);
	// The road paints a bar every 4 m in world terms along its heading; the
	// slant runs with the road's drawing direction.
	const sign = a.ref.end === 'end' ? 1 : -1;
	const t = { x: into.x * sign, y: into.y * sign };
	const along0 = dot(a.frame.p, t);
	const first = (((-along0 * sign) % 4) + 4) % 4;
	const out: Paths = [];
	for (let s = first - 8; s < length + 8; s += 4) {
		const base = offsetPoint(a.frame.p, into, s);
		const p0 = offsetPoint(base, a.frame.n, lo - 0.5);
		const p1 = offsetPoint(
			offsetPoint(base, into, sign * Math.max(w, 1) * 0.8),
			a.frame.n,
			hi + 0.5
		);
		out.push(toPath(quad(p0, p1, 0.25)));
	}
	return out;
}

const STRAIGHT_ON = Math.cos((10 * Math.PI) / 180);
// The least length over which lines shift from a road onto its branches.
const SHIFTING = 4;

// Lines from one road onto its branches hold their course, then shift across
// together, each by the same share of its own shift: two that start and end
// side by side never cross.
function branchLines<T extends { host: EndInfo; p: Pt; q: Pt }>(a: EndInfo, lines: T[]) {
	const { p: origin, run } = a.frame;
	const into = neg(run);
	const side = { x: -into.y, y: into.x };
	const at = (v: Pt) => ({ s: dot(v, into), x: dot(v, side) });
	const local = (p: Pt) => at({ x: p.x - origin.x, y: p.y - origin.y });
	const reach = Math.min(...lines.map((l) => local(l.q).s));
	const shifts = lines.map((line) => {
		const [from, to, heading] = [local(line.p).x, local(line.q), at(line.host.frame.run)];
		const slope = heading.x / heading.s;
		return { line, from, by: to.x - slope * (to.s - reach) - from, slope };
	});
	// Long enough that each line meets its branch along it.
	const wanted = shifts.map(({ by, slope }) => (2 * Math.abs(by)) / Math.max(0.1, Math.abs(slope)));
	const length = Math.min(reach, Math.max(SHIFTING, ...wanted));
	const steps = Math.max(4, Math.ceil(length));
	return new Map<unknown, Pt[]>(
		shifts.map(({ line, from, by }) => {
			const pts = Array.from({ length: steps + 1 }, (_, i) => {
				const u = i / steps;
				const along = offsetPoint(origin, into, reach - length * (1 - u));
				return offsetPoint(along, side, from + by * u * u);
			});
			return [line, dedupe([line.p, ...pts, line.q])];
		})
	);
}

export function carry(
	a: EndInfo,
	ends: EndInfo[],
	far: EndInfo[],
	routes: Route[],
	curbLine: CurbLine,
	shoulder: Shoulder,
	out: { bands: Band[]; marks: Owned[]; open: Owned[] }
) {
	const others = routes
		.filter(
			({ fromEnd: x, toEnd: y }) =>
				!(x === a && far.includes(y)) &&
				!(y === a && far.includes(x)) &&
				dot(neg(x.frame.out), y.frame.out) < Math.cos(Math.PI / 6)
		)
		.map((r) => r.curve);
	// Where the lanes to two branches cross each other, so would their lines.
	const own = routes.filter(
		({ fromEnd: x, toEnd: y }) => (x === a && far.includes(y)) || (y === a && far.includes(x))
	);
	if (
		own.some((r, i) =>
			crossesAny(
				r.curve.points,
				own.slice(i + 1).map((q) => q.curve)
			)
		)
	)
		return false;
	const into = neg(a.frame.out);
	const turn = dot({ x: -into.y, y: into.x }, a.frame.n) > 0 ? 1 : -1;
	const frameOf = (end: EndInfo) => {
		if (end === a) return { shift: 0, sign: 1 };
		// Across the heading halfway between A's and the far road's.
		const h = { x: into.x + end.frame.out.x, y: into.y + end.frame.out.y };
		const l = Math.hypot(h.x, h.y) || 1;
		const n = { x: (-h.y / l) * turn, y: (h.x / l) * turn };
		const sign = dot(end.frame.n, n) > 0 ? 1 : -1;
		const measured = dot({ x: end.frame.p.x - a.frame.p.x, y: end.frame.p.y - a.frame.p.y }, n);
		if (far.length === 1 && dot(into, end.frame.out) > STRAIGHT_ON)
			return { shift: measured, sign };
		const gaps: number[] = [];
		for (const { fromEnd, toEnd, curve, travel } of routes) {
			if (!travel) continue;
			if (fromEnd === a && toEnd === end)
				gaps.push(lateral(a, curve.from.point) - sign * lateral(end, curve.to.point));
			if (toEnd === a && fromEnd === end)
				gaps.push(lateral(a, curve.to.point) - sign * lateral(end, curve.from.point));
		}
		return {
			shift: gaps.length ? gaps.reduce((s, g) => s + g, 0) / gaps.length : measured,
			sign
		};
	};
	const frames = new Map([a, ...far].map((e) => [e, frameOf(e)]));
	const inFrame = (end: EndInfo) =>
		end.lanes.map((l) => {
			const { shift, sign } = frames.get(end)!;
			const c = shift + sign * lateral(end, l.point);
			const w = l.right - l.left;
			const flow = end === a ? l.flow : l.flow === 'in' ? 'out' : l.flow === 'out' ? 'in' : l.flow;
			const dir: Lane['direction'] = isTravel(l.lane)
				? (flow === 'out') === (a.ref.end === 'start')
					? 'forward'
					: 'backward'
				: l.lane.direction;
			return {
				lane: { ...l.lane, direction: dir },
				left: c - w / 2,
				right: c + w / 2,
				end,
				own: l
			};
		});
	const near = inFrame(a).sort((p, q) => p.left - q.left);
	const other = far.flatMap(inFrame).sort((p, q) => p.left - q.left);
	const roadwayOnly = (list: typeof near) => {
		const i0 = list.findIndex((s) => isRoadway(s.lane));
		const i1 = list.length - 1 - [...list].reverse().findIndex((s) => isRoadway(s.lane));
		return i0 < 0 ? [] : list.slice(i0, i1 + 1);
	};
	const group = (list: typeof near) => {
		const groups: { kind: string; items: typeof near }[] = [];
		for (const s of list) {
			const kind = isTravel(s.lane)
				? `${s.lane.role}:${s.lane.direction}`
				: s.lane.role === 'buffer'
					? `buffer:${s.lane.material === 'asphalt' ? 'hatch' : 'raised'}`
					: s.lane.role;
			const last = groups[groups.length - 1];
			if (last && last.kind === kind) last.items.push(s);
			else groups.push({ kind, items: [s] });
		}
		return groups;
	};
	const ga = group(roadwayOnly(near));
	const gb = group(roadwayOnly(other));
	if (ga.length !== gb.length || ga.some((g, i) => g.kind !== gb[i].kind)) return false;
	const edgeOf = (s: (typeof near)[number], side: -1 | 1) => {
		const e = s.end;
		const right = side * (dot(e.frame.n, a.frame.n) > 0 ? 1 : -1) > 0;
		return offsetPoint(e.frame.p, e.frame.n, right ? s.own.right : s.own.left);
	};
	// Allow intentional curb overlap, but stop the through surface where another mouth intrudes.
	const corners = [
		ga[0].items[0],
		ga.at(-1)!.items.at(-1)!,
		gb.at(-1)!.items.at(-1)!,
		gb[0].items[0]
	];
	const span = offset(
		[toPath(corners.map((s, i) => edgeOf(s, i === 0 || i === 3 ? -1 : 1)))],
		-0.3
	);
	for (const e of ends) {
		if (e === a || far.includes(e) || !e.roadway) continue;
		const lo = offsetPoint(e.frame.p, e.frame.n, e.roadway.lo);
		const hi = offsetPoint(e.frame.p, e.frame.n, e.roadway.hi);
		if (
			intersect(span, [
				toPath([lo, hi, offsetPoint(hi, e.frame.out, 0.05), offsetPoint(lo, e.frame.out, 0.05)])
			]).length
		)
			return false;
	}
	const steps = (p: Pt, q: Pt) => Math.max(4, Math.ceil(dist(p, q) / 1.5));
	const along = (p: Pt, q: Pt, qOut: Pt, samples = steps(p, q)) =>
		curveBetween(p, neg(a.frame.run), q, qOut, samples);
	ga.forEach((g, i) => {
		if (!g.kind.startsWith('buffer')) return;
		const h = gb[i];
		const aL = edgeOf(g.items[0], -1);
		const aR = edgeOf(g.items[g.items.length - 1], 1);
		const fl = h.items[0];
		const fr = h.items[h.items.length - 1];
		const bL = edgeOf(fl, -1);
		const bR = edgeOf(fr, 1);
		// Both edges in one count of points, so the band is a ribbon.
		const n = Math.max(steps(aL, bL), steps(aR, bR));
		const left = along(aL, bL, fl.end.frame.run, n);
		const right = along(aR, bR, fr.end.frame.run, n);
		const poly = [toPath([...left, ...[...right].reverse()])];
		const cut = others.some((c) =>
			c.points.some(
				(p, k) => k > 0 && intersect([toPath(quad(c.points[k - 1], p, 0.05))], poly).length > 0
			)
		);
		if (cut) return;
		const surface = g.items[0].lane.material;
		const l = ga[i - 1]?.items[0].lane;
		const r = ga[i + 1]?.items[0].lane;
		const opposing = !!(l && r && isTravel(l) && isTravel(r) && l.direction !== r.direction);
		const reach = Math.max(...left.map((q) => dist(q, aL)), 1);
		const bars =
			surface === 'asphalt'
				? intersect(
						hatchBars(a, g.items[0].left, g.items[g.items.length - 1].right, reach),
						poly
					).filter((bar) => Math.abs(areaOf(bar)) > 0.3)
				: [];
		out.bands.push({
			lane: g.items[0].own.ref,
			role:
				surface === 'asphalt'
					? 'lane'
					: surface === 'grass' || surface === 'concrete'
						? 'median'
						: 'verge',
			material: surface,
			left,
			right,
			line: opposing ? 'yellow' : 'white',
			bars
		});
	});
	const ma = laneLines(near).filter(
		(m) => m.o >= ga[0].items[0].left - 0.01 && m.o <= ga[ga.length - 1].items.at(-1)!.right + 0.01
	);
	const across = (list: typeof other) =>
		laneLines(list).filter(
			(m) =>
				m.o >= gb[0].items[0].left - 0.01 && m.o <= gb[gb.length - 1].items.at(-1)!.right + 0.01
		);
	// The same lines in the same order on both sides, however far the lanes
	// widen or the branches part. Failing that, the nearest line of a kind.
	const matches = (list: ReturnType<typeof across>) =>
		list.length === ma.length &&
		ma.every((m, i) => m.colour === list[i].colour && m.dashed === list[i].dashed);
	const inOrder = (list: ReturnType<typeof across>) => list.sort((x, y) => x.o - y.o);
	inOrder(ma);
	// Each branch brings its own lines: wide ones can overlap as they part.
	const lanesOf = (e: EndInfo) => other.filter((s) => s.end === e);
	const middle = (e: EndInfo) => lanesOf(e).reduce((sum, s) => sum + s.left + s.right, 0);
	const branches = [...far]
		.sort((x, y) => middle(x) / lanesOf(x).length - middle(y) / lanesOf(y).length)
		.flatMap((e) => inOrder(across(lanesOf(e))));
	const mb = matches(branches) ? branches : inOrder(across(other));
	const alike = matches(mb);
	const used = new Set<number>();
	const pairs = ma.flatMap((m, i) => {
		if (alike) return [{ m, to: mb[i] }];
		const k = mb.findIndex(
			(x, i) =>
				!used.has(i) && x.colour === m.colour && x.dashed === m.dashed && Math.abs(x.o - m.o) < 0.75
		);
		if (k < 0) return [];
		used.add(k);
		return [{ m, to: mb[k] }];
	});
	// The first and last lines run along the edges of the roadway.
	const edges = [ma[0], ma[ma.length - 1]].filter((m) => m && !m.dashed);
	const lines = pairs.map(({ m, to }) => {
		const edge = edges.includes(m);
		const { o } = to;
		// Both branches can inherit the same lane offset. Follow the
		// physical outside edge instead of painting across the other exit.
		const [lane] = to.of;
		const candidates = edge
			? other
					.filter((s) => o >= s.left - 0.3 && o <= s.right + 0.3)
					.sort((x, y) => m.side * (lateral(a, y.own.point) - lateral(a, x.own.point)))
			: other.filter((s) => s.left === lane.lo && s.right === lane.hi);
		const host = candidates[0]?.end ?? far[0];
		const { shift, sign } = frames.get(host)!;
		return {
			m,
			edge,
			host,
			p: offsetPoint(a.frame.p, a.frame.n, m.o),
			q: offsetPoint(host.frame.p, host.frame.n, sign * (o - shift))
		};
	});
	const inner = lines.filter((l) => !l.edge);
	const branching =
		far.length > 1 && !ga.some((g) => g.kind.startsWith('buffer'))
			? branchLines(a, inner)
			: new Map<unknown, Pt[]>();
	for (const line of lines) {
		const { m, edge, host, p, q } = line;
		const pts =
			(edge ? curbLine(a, host, p, q) : branching.get(line)) ?? along(p, q, host.frame.run);
		// Turning traffic drives over a lane line's dots, but not over a solid one.
		const crossed = crossesAny(pts, others);
		if (crossed && !m.dashed) continue;
		const mark = { colour: m.colour, dashed: crossed ? 'dotted' : m.dashed } as const;
		const own = [a, ...far];
		if (!edge || curbLine(a, host, p, q)) out.marks.push({ ...mark, pts, own });
		else out.open.push(...shoulder(pts, a, m.o).map((run) => ({ ...mark, pts: run, own })));
	}
	return true;
}
