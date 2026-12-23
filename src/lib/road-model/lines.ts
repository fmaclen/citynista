import { laneSpans } from '../core/lane-types';
import { curveBetween, offsetPoint, segmentsCross, TAPER, within } from './geometry';
import type { Curve, EndInfo } from './ends';
import type { Lane, LanePaint } from '../core/types';
import { laneEdges } from './outline';
import { isHatched, type Pt, isTravel } from './model';
import type { Mark } from './road';

export const INSET = 0.2;
export const BESIDE = 0.6;
// Paths overlapping by more than this share road there: no line between.
const SHARED = 0.4;
// A width of exactly 0.5 or 2 m counts, however its two edges round.
const SLACK = 1e-6;

export interface Slot {
	lo: number;
	hi: number;
	kind: 'travel' | 'both' | 'hatch' | 'walk' | 'other';
	// A travel slot's direction: 1 has the driver's right at `hi`.
	way?: 1 | -1;
}

interface RowMark {
	o: number;
	colour: 'white' | 'yellow';
	dashed: boolean;
	p?: Pt;
	// What the mark follows (a path's edge, say): marks with one key at
	// consecutive rows are one line, however far apart across their rows.
	key?: string;
}

type SlotMark<S extends Slot> = RowMark & { of: S[]; side: -1 | 0 | 1; outer?: boolean };

const car = (s?: Slot) => s?.kind === 'travel' || s?.kind === 'both';
const wide = (s: Slot, least: number) => s.hi - s.lo >= least - SLACK;
const counts = (s: Slot) =>
	s.kind === 'travel' || s.kind === 'both' ? wide(s, 0.5) : s.hi - s.lo > 0.01;

export function linesAcross<S extends Slot>(
	all: S[],
	swap?: (p: S, q: S) => boolean,
	walks: Slot[] = []
) {
	const slots = all.filter(counts);
	const marks: SlotMark<S>[] = [];
	// Where paths that cross each other overlap, nothing is painted between
	// any of the paths overlapping there.
	const crossing = new Set<S>();
	for (let i = 0; swap && i < slots.length; ) {
		let j = i;
		while (j + 1 < slots.length && slots[j + 1].lo - slots[j].hi < -SHARED) j++;
		const group = slots.slice(i, j + 1);
		if (group.some((p) => group.some((q) => swap(p, q)))) for (const g of group) crossing.add(g);
		i = j + 1;
	}
	slots.forEach((s, i) => {
		if (s.kind === 'both')
			marks.push({ o: (s.lo + s.hi) / 2, colour: 'yellow', dashed: true, of: [s], side: 0 });
		const next = slots[i + 1];
		if (s.kind !== 'travel' || next?.kind !== 'travel') return;
		const gap = next.lo - s.hi;
		if (gap < -SHARED || gap > BESIDE || crossing.has(s) || crossing.has(next)) return;
		// Each of a double yellow's lines keeps to its own slot's edge while
		// the two are apart, so it runs on unbroken as they come together.
		const mid = (s.hi + next.lo) / 2;
		const [a, b] = gap > 0 ? [s.hi, next.lo] : [mid, mid];
		if (s.way !== next.way)
			marks.push(
				{ o: a - INSET, colour: 'yellow', dashed: false, of: [s], side: 1 },
				{ o: b + INSET, colour: 'yellow', dashed: false, of: [next], side: -1 }
			);
		else if (wide(s, 2) && wide(next, 2))
			marks.push({ o: mid, colour: 'white', dashed: true, of: [s, next], side: 0 });
	});
	const travelFrom = (i: number, side: 1 | -1) => {
		for (let k = i + side; slots[k]; k += side) {
			const [near, far] = side === 1 ? [slots[i].hi, slots[k].lo] : [slots[k].hi, slots[i].lo];
			if (walks.some((w) => (w.lo + w.hi) / 2 > near && (w.lo + w.hi) / 2 < far)) break;
			if (slots[k].kind === 'travel') return slots[k];
			if (slots[k].kind === 'walk') break;
		}
		return null;
	};
	const sides = [-1, 1] as const;
	slots.forEach((s, i) => {
		if (!car(s)) return;
		for (const side of sides) {
			const beside = slots[i + side];
			const gap = beside ? (side === 1 ? beside.lo - s.hi : s.lo - beside.hi) : 0;
			if (car(beside) && gap <= BESIDE) continue;
			const [near, own] = side === 1 ? [beside?.lo, s.hi] : [beside?.hi, s.lo];
			const o = (near !== undefined && !car(beside) ? near : own) - side * INSET;
			const white = s.kind === 'travel' && (side === s.way || travelFrom(i, side)?.way === s.way);
			const colour = white ? 'white' : 'yellow';
			marks.push({ o, colour, dashed: false, of: [s], side, outer: !beside });
		}
	});
	slots.forEach((s, i) => {
		if (s.kind !== 'hatch') return;
		const [a, b] = [travelFrom(i, -1), travelFrom(i, 1)];
		const colour = a && b && a.way !== b.way ? 'yellow' : 'white';
		for (const side of sides) {
			const beside = slots[i + side];
			if (!beside || car(beside) || beside.kind === 'hatch') continue;
			const o = (side === 1 ? s.hi : s.lo) - side * INSET;
			marks.push({ o, colour, dashed: false, of: [s], side });
		}
	});
	return marks;
}

type LaneSpan = { lane: Lane; left: number; right: number };
export function laneLines(spans: LaneSpan[]) {
	return sectionLines(spans).marks;
}

function sectionLines(spans: LaneSpan[]) {
	const slots = spans.map(({ lane, left: lo, right: hi }): Slot => {
		if (lane.role === 'vehicle' && lane.direction === 'bidirectional')
			return { lo, hi, kind: 'both' };
		if (lane.role === 'vehicle')
			return { lo, hi, kind: 'travel', way: lane.direction === 'forward' ? 1 : -1 };
		return {
			lo,
			hi,
			kind: isHatched(lane) ? 'hatch' : lane.role === 'pedestrian' ? 'walk' : 'other'
		};
	});
	let marks = linesAcross(slots);
	for (let i = 0; i <= spans.length; i++) {
		const paint = spans[i]?.lane.leftPaint ?? spans[i - 1]?.lane.rightPaint;
		if (!paint) continue;
		marks = overridePaint(marks, slots[i - 1], slots[i], paint);
	}
	return { marks, slots };
}

export function boundaryLines(lanes: Lane[]) {
	const { marks, slots } = sectionLines(laneSpans(lanes));
	const edges = Array.from({ length: lanes.length + 1 }, () => [] as RowMark[]);
	for (const mark of marks) {
		if (mark.side === 0 && mark.of.length === 1) continue;
		const i = slots.indexOf(mark.of[0]) + (mark.side === -1 ? 0 : 1);
		edges[i].push(mark);
	}
	return edges;
}

function overridePaint<S extends Slot>(
	marks: SlotMark<S>[],
	a: S | undefined,
	b: S | undefined,
	paint: LanePaint
) {
	const edges = marks.filter((m) => {
		if (m.side === 1) return m.of[0] === a;
		if (m.side === -1) return m.of[0] === b;
		return m.of.length === 2 && m.of[0] === a && m.of[1] === b;
	});
	marks = marks.filter((m) => !edges.includes(m));
	if (paint === 'none') return marks;
	// At a curb keep both strokes on the paved side. Between traffic
	// lanes a double straddles the boundary and a single sits on it.
	const shared = a && b && ((car(a) && car(b)) || (a.kind === 'hatch' && b.kind === 'hatch'));
	const side = shared ? 0 : car(a) || (!car(b) && a?.kind === 'hatch') ? 1 : -1;
	const own = side === 1 ? a : b;
	if (!own || (!car(own) && own.kind !== 'hatch')) return marks;
	const colour = edges[0]?.colour ?? (shared && a.way !== b.way ? 'yellow' : 'white');
	const edge = shared ? (a.hi + b.lo) / 2 : side === 1 ? own.hi : own.lo;
	const add = (o: number) =>
		marks.push({
			o,
			colour,
			dashed: paint === 'dashed',
			side,
			of: shared ? [a, b] : [own]
		});
	if (paint !== 'double') add(edge - side * INSET);
	else if (shared) {
		add(edge - INSET);
		add(edge + INSET);
	} else {
		const inset = Math.min(INSET, (own.hi - own.lo) / 4);
		add(edge - side * inset);
		add(edge - side * 3 * inset);
	}
	return marks;
}

// A marking carries around an ordinary bend if the lanes connect in order
// and the same boundary is painted the same way on both roads. Read both
// ends across the bend from a to b, regardless of their drawing directions.
function throughPaint(a: EndInfo, b: EndInfo, cars: { curve: Curve }[]) {
	if (!a.lanes.some(({ lane }) => lane.leftPaint || lane.rightPaint)) return [];
	const across = (e: EndInfo, flip: boolean) => {
		const lanes = flip ? [...e.lanes].reverse() : e.lanes;
		const path = lanes.map((l) =>
			cars.findIndex(({ curve }) => curve.from === l || curve.to === l)
		);
		const paint = (i: number) =>
			flip
				? (lanes[i - 1]?.lane.leftPaint ?? lanes[i]?.lane.rightPaint)
				: (lanes[i]?.lane.leftPaint ?? lanes[i - 1]?.lane.rightPaint);
		return { path, paint };
	};
	const from = across(a, a.ref.end === 'start');
	const to = across(b, b.ref.end === 'end');
	if (from.path.length !== to.path.length || from.path.some((p, i) => p !== to.path[i])) return [];
	if (from.path.filter((p) => p >= 0).length !== cars.length) return [];
	const edits = [];
	for (let i = 0; i <= from.path.length; i++) {
		const paint = from.paint(i);
		if (paint && paint === to.paint(i))
			edits.push({ left: from.path[i - 1], right: from.path[i], paint });
	}
	return edits;
}

// Match marks across consecutive samples without letting neighbouring lines swap places.
function chainLines(stations: { d: number; marks: RowMark[] }[], least = 1) {
	type Line = { mark: RowMark; d: number[]; o: number[]; marks: RowMark[] };
	const done: Line[] = [];
	let live: Line[] = [];
	for (const row of stations) {
		const marks = row.marks;
		const next: Line[] = [];
		const used = new Set<number>();

		const kinds = new Set(marks.map((m) => `${m.colour}${m.dashed}`));
		for (const line of live) kinds.add(`${line.mark.colour}${line.mark.dashed}`);
		for (const kind of kinds) {
			const carry = (line: Line, m: RowMark, k: number) => {
				used.add(k);
				line.d.push(row.d);
				line.o.push(m.o);
				line.marks.push(m);
				next.push(line);
			};
			const all = marks
				.map((m, k) => ({ m, k }))
				.filter(({ m }) => `${m.colour}${m.dashed}` === kind);
			const lines = live
				.filter((l) => `${l.mark.colour}${l.mark.dashed}` === kind)
				.filter((l) => {
					const key = l.marks[l.marks.length - 1].key;
					const same = key === undefined ? undefined : all.find((c) => c.m.key === key);
					if (!same || used.has(same.k)) return true;
					carry(l, same.m, same.k);
					return false;
				})
				.sort((p, q) => p.o[p.o.length - 1] - q.o[q.o.length - 1]);
			const cand = all.filter(({ k }) => !used.has(k)).sort((p, q) => p.m.o - q.m.o);
			let c = 0;
			for (const line of lines) {
				const last = line.o[line.o.length - 1];
				while (c < cand.length && cand[c].m.o < last - 0.75) c++;
				if (c < cand.length && Math.abs(cand[c].m.o - last) < 0.75) {
					carry(line, cand[c].m, cand[c].k);
					c++;
				} else done.push(line);
			}
		}
		marks.forEach((m, k) => {
			if (!used.has(k)) next.push({ mark: m, d: [row.d], o: [m.o], marks: [m] });
		});
		live = next;
	}
	done.push(...live);
	return done.filter((l) => l.d.length >= 2 && l.d[l.d.length - 1] - l.d[0] >= least);
}

const STATIONS = TAPER.STEPS;

const neg = (a: Pt) => ({ x: -a.x, y: -a.y });

function place(count: number, u: number) {
	const x = Math.max(0, Math.min(count - 1, u * (count - 1)));
	const i = Math.min(count - 2, Math.floor(x));
	return { i, f: x - i };
}

function lerp(list: number[], u: number) {
	const { i, f } = place(list.length, u);
	return list[i] + (list[i + 1] - list[i]) * f;
}
function along(pts: Pt[], u: number) {
	const { i, f } = place(pts.length, u);
	return {
		x: pts[i].x + (pts[i + 1].x - pts[i].x) * f,
		y: pts[i].y + (pts[i + 1].y - pts[i].y) * f
	};
}

function headings(curve: Curve, from: EndInfo, to: EndInfo) {
	const pts = curve.points;
	const last = pts.length - 1;
	const turn = (a: Pt, b: Pt) => Math.atan2(a.x * b.y - a.y * b.x, a.x * b.x + a.y * b.y);
	const t0 = turn(from.frame.run, from.frame.out);
	const t1 = turn(to.frame.run, to.frame.out);
	return pts.map((_, i) => {
		if (i === 0) return neg(from.frame.out);
		if (i === last) return to.frame.out;
		const a = pts[i - 1];
		const b = pts[i + 1];
		const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
		const along = { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
		const by = t0 + ((t1 - t0) * i) / last;
		if (!by) return along;
		const [c, s] = [Math.cos(by), Math.sin(by)];
		return { x: along.x * c - along.y * s, y: along.x * s + along.y * c };
	});
}

const lengthOf = (pts: Pt[]) =>
	pts.reduce((sum, p, i) => (i ? sum + Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y) : 0), 0);

function frameEdges(sa: EndInfo[], sb: EndInfo[]) {
	const edge = (side: EndInfo[], right: boolean, into: boolean) => {
		const ref = side[0];
		const sign = ((ref.ref.end === 'end') === into) === right ? 1 : -1;
		let best = ref.frame.p;
		let reach = -Infinity;
		for (const e of side)
			for (const l of e.lanes)
				for (const o of [l.left, l.right]) {
					const p = offsetPoint(e.frame.p, e.frame.n, o);
					const s =
						sign * ((p.x - ref.frame.p.x) * ref.frame.n.x + (p.y - ref.frame.p.y) * ref.frame.n.y);
					if (s > reach) {
						reach = s;
						best = e === ref ? p : offsetPoint(ref.frame.p, ref.frame.n, s * sign);
					}
				}
		return best;
	};
	const side = (right: boolean) =>
		curveBetween(
			edge(sa, right, true),
			neg(sa[0].frame.run),
			edge(sb, right, false),
			sb[0].frame.run,
			16
		);
	return { left: side(false), right: side(true) };
}

export function pathLines(
	cars: { fromEnd: EndInfo; toEnd: EndInfo; curve: Curve }[],
	sa: EndInfo[],
	sb: EndInfo[],
	walks: { fromEnd: EndInfo; curve: Curve }[] = []
) {
	const withCars = (side: EndInfo[]) => {
		const some = side.filter((e) => e.lanes.some((l) => isTravel(l.lane)));
		return some.length ? some : side;
	};
	const [a, b] = [withCars(sa)[0], withCars(sb)[0]];
	const { left, right } = frameEdges(withCars(sa), withCars(sb));
	const smooth = sa.length === 1 && sb.length === 1;
	const paths = cars.map((c, id) => ({
		id,
		curve: c.curve,
		edges: laneEdges(
			{ end: c.fromEnd, lane: c.curve.from },
			{ end: c.toEnd, lane: c.curve.to },
			c.curve.points.length - 1
		),
		forward: sa.includes(c.fromEnd),
		start: 0,
		part: 0
	}));
	const rows = Array.from({ length: STATIONS + 1 }, (_, k) => {
		const u = k / STATIONS;
		const lo = along(left, u);
		const hi = along(right, u);
		const span = Math.hypot(hi.x - lo.x, hi.y - lo.y) || 1;
		const across = { x: (hi.x - lo.x) / span, y: (hi.y - lo.y) / span };
		const project = (p: Pt) => (p.x - lo.x) * across.x + (p.y - lo.y) * across.y;
		const slots = paths.map((path) => {
			const f = path.forward ? u : 1 - u;
			const p = along(path.curve.points, f);
			const w = lerp(path.curve.widths, f);
			const c = project(p);
			// Transfer the fraction across the sampled slot to the actual lane so paint stays inside skewed edges.
			const [l, r] = [along(path.edges.left, f), along(path.edges.right, f)];
			const [e0, e1] = (r.x - l.x) * across.x + (r.y - l.y) * across.y < 0 ? [r, l] : [l, r];
			const on = (o: number) => {
				const g = (o - c) / w + 0.5;
				return { x: e0.x + (e1.x - e0.x) * g, y: e0.y + (e1.y - e0.y) * g };
			};
			const way = path.forward ? (1 as const) : (-1 as const);
			return { path, kind: 'travel' as const, way, c, lo: c - w / 2, hi: c + w / 2, on };
		});
		const walking = walks.map(({ fromEnd, curve }): Slot => {
			const f = sa.includes(fromEnd) ? u : 1 - u;
			const c = project(along(curve.points, f));
			const w = lerp(curve.widths, f);
			return { lo: c - w / 2, hi: c + w / 2, kind: 'walk' };
		});
		return { u, lo, across, project, slots, walking };
	});
	paths.forEach((path, i) => {
		path.start = rows[0].slots[i].c;
		path.part = rows[STATIONS].slots[i].c;
	});
	type Path = (typeof paths)[number];
	const swap = (p: Path, q: Path) => (p.start - q.start) * (p.part - q.part) < -0.25;
	const kerb = (side: 'lo' | 'hi') => {
		const [from, to] = [rows[0], rows[STATIONS]].map((row) => {
			const shown = row.slots.filter(counts);
			const edges = (shown.length ? shown : row.slots).map((q) => q[side]);
			return offsetPoint(
				row.lo,
				row.across,
				side === 'lo' ? Math.min(...edges) : Math.max(...edges)
			);
		});
		return curveBetween(from, neg(a.frame.run), to, b.frame.run, STATIONS);
	};
	const kerbs = paths.length && smooth ? { lo: kerb('lo'), hi: kerb('hi') } : null;
	const step = (lengthOf(left) + lengthOf(right)) / 2 / STATIONS || 1;
	const edits = smooth ? throughPaint(a, b, cars) : [];
	const stations = rows.map((row, k) => {
		// Paths on top of each other go in the order they part.
		const here = edits.length ? [...row.slots] : row.slots;
		here.sort((x, y) => x.lo + x.hi - (y.lo + y.hi) || x.path.part - y.path.part);
		let lines = linesAcross(here, (p, q) => swap(p.path, q.path), row.walking);
		for (const edit of edits) {
			lines = overridePaint(lines, row.slots[edit.left], row.slots[edit.right], edit.paint);
		}
		const marks = lines.map((m): RowMark => {
			const { colour, dashed } = m;
			if (m.outer && kerbs) {
				const curb = row.project(along(m.side === 1 ? kerbs.hi : kerbs.lo, row.u));
				return { o: curb - m.side * INSET, colour, dashed };
			}
			const [p, q = p] = m.of.map((s) => s.on(m.o));
			const key = m.side ? `${m.of[0].path.id}:${m.side}` : m.of.map((s) => s.path.id).join(':');
			return { o: m.o, colour, dashed, p: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }, key };
		});
		return { d: k * step, marks, lo: row.lo, across: row.across };
	});
	// However short the node, its lines join the roads' either side.
	return chainLines(stations, Math.min(1, step * STATIONS * 0.5)).map(
		(line): Mark => ({
			colour: line.mark.colour,
			dashed: line.mark.dashed,
			pts: line.d.map((d, i) => {
				const s = stations[Math.round(d / step)];
				return line.marks[i].p ?? offsetPoint(s.lo, s.across, line.o[i]);
			})
		})
	);
}

// A seam laps this far over the two paths it lies between.
const SEAM_LAP = 0.2;

interface Swept {
	pts: Pt[];
	widths: number[];
	dirs: Pt[];
	ground: Pt[];
}

function sweep(c: { fromEnd: EndInfo; toEnd: EndInfo; curve: Curve }): Swept {
	const { points: pts, widths } = c.curve;
	const { left, right } = laneEdges(
		{ end: c.fromEnd, lane: c.curve.from },
		{ end: c.toEnd, lane: c.curve.to },
		pts.length - 1
	);
	return {
		pts,
		widths,
		dirs: headings(c.curve, c.fromEnd, c.toEnd),
		ground: [...left, ...right.reverse()]
	};
}

function sectionOf(path: Swept, p: Pt, t: Pt) {
	const hits: number[] = [];
	const ring = path.ground;
	for (let k = 0; k < ring.length; k++) {
		const [a, b] = [ring[k], ring[(k + 1) % ring.length]];
		const da = (a.x - p.x) * t.x + (a.y - p.y) * t.y;
		const db = (b.x - p.x) * t.x + (b.y - p.y) * t.y;
		if (da > 0 === db > 0) continue;
		const u = da / (da - db);
		hits.push((a.x + (b.x - a.x) * u - p.x) * -t.y + (a.y + (b.y - a.y) * u - p.y) * t.x);
	}
	hits.sort((x, y) => x - y);
	let best: { lo: number; hi: number } | null = null;
	const off = (s: { lo: number; hi: number }) => Math.max(s.lo, -s.hi, 0);
	for (let k = 1; k < hits.length; k += 2) {
		const s = { lo: hits[k - 1], hi: hits[k] };
		if (!best || off(s) < off(best)) best = s;
	}
	if (!best) return null;
	const mid = offsetPoint(p, { x: -t.y, y: t.x }, (best.lo + best.hi) / 2);
	let near = 0;
	path.pts.forEach((q, k) => {
		if (
			Math.hypot(q.x - mid.x, q.y - mid.y) <
			Math.hypot(path.pts[near].x - mid.x, path.pts[near].y - mid.y)
		)
			near = k;
	});
	const way = path.dirs[near].x * t.x + path.dirs[near].y * t.y >= 0 ? (1 as const) : (-1 as const);
	return { ...best, way };
}

// The style set by hand for the boundary between two paths' lanes, for as long
// as they run side by side: at both ends alike, or at the one where they do.
function styledBetween(
	p: { fromEnd: EndInfo; toEnd: EndInfo; curve: Curve },
	q: { fromEnd: EndInfo; toEnd: EndInfo; curve: Curve }
) {
	const at = (a: EndInfo, b: EndInfo, x: Curve['from'], y: Curve['from']) => {
		const [i, k] = [a.lanes.indexOf(x), a.lanes.indexOf(y)].sort((m, n) => m - n);
		if (a !== b || i < 0 || k !== i + 1) return null;
		return a.lanes[k].lane.leftPaint ?? a.lanes[i].lane.rightPaint;
	};
	const from = at(p.fromEnd, q.fromEnd, p.curve.from, q.curve.from);
	const to = at(p.toEnd, q.toEnd, p.curve.to, q.curve.to);
	if (from === null || to === null) return from ?? to ?? undefined;
	return from === to ? from : undefined;
}

// At a fork the paths can diverge too far for a shared cross-section. Measure from each path instead.
export function linesBeside(
	cars: { fromEnd: EndInfo; toEnd: EndInfo; curve: Curve }[],
	walks: { fromEnd: EndInfo; toEnd: EndInfo; curve: Curve }[] = []
) {
	const paths = cars.map(sweep);
	const walked = walks.map(sweep);
	const crossed = paths.map((p, a) =>
		paths.map((q, b) => {
			if (a === b) return false;
			for (let i = 1; i < p.pts.length; i++)
				for (let k = 1; k < q.pts.length; k++)
					if (segmentsCross(p.pts[i - 1], p.pts[i], q.pts[k - 1], q.pts[k], 0)) return true;
			return false;
		})
	);
	type Beside = Slot & { path: number };
	const lines: Mark[] = [];
	const seams: Pt[][] = [];
	paths.forEach((path, a) => {
		const last = path.pts.length - 1;
		const normal = (i: number) => ({ x: -path.dirs[i].y, y: path.dirs[i].x });
		const cut = (other: Swept, i: number) => {
			const inward = i === 0 ? 1e-4 : i === last ? -1e-4 : 0;
			return sectionOf(other, offsetPoint(path.pts[i], path.dirs[i], inward), path.dirs[i]);
		};
		const across = (b: number, i: number) => cut(paths[b], i);
		const beside = (b: number, i: number) => {
			const here = across(b, i);
			if (!here || Math.abs(here.lo + here.hi) >= 1e-6) return here;
			const toward = i < last / 2 ? 1 : -1;
			for (let k = i + toward; k >= 0 && k <= last && Math.abs(k - i) <= 4; k += toward) {
				const c = across(b, k);
				const nudge = c && Math.abs(c.lo + c.hi) >= 1e-6 ? Math.sign(c.lo + c.hi) * 1e-7 : 0;
				if (nudge) return { ...here, lo: here.lo + nudge, hi: here.hi + nudge };
			}
			return here;
		};
		const marks = new Map<string, ({ p: Pt; colour: Mark['colour']; dashed: boolean } | null)[]>();
		const midway: Record<number, boolean[]> = { [-1]: [], 1: [] };
		const gaps = new Map<string, (number | null)[]>();
		const listed = <T>(lists: Map<string, (T | null)[]>, key: string) => {
			if (!lists.has(key))
				lists.set(
					key,
					path.pts.map(() => null)
				);
			return lists.get(key)!;
		};
		const span = path.pts.map((p, i) => {
			const half = path.widths[i] / 2;
			const s = cut(path, i);
			return s && s.lo < 0 && s.hi > 0 ? s : { lo: -half, hi: half };
		});
		path.pts.forEach((p, i) => {
			const own: Beside = { ...span[i], kind: 'travel', way: 1, path: a };
			const row: Beside[] = [own];
			paths.forEach((_, b) => {
				const s = b === a ? null : beside(b, i);
				if (s) row.push({ ...s, kind: 'travel', path: b });
			});
			row.sort((x, y) => x.lo + x.hi - (y.lo + y.hi));
			const walking = walked.flatMap((w): Slot[] => {
				const s = cut(w, i);
				return s ? [{ lo: s.lo, hi: s.hi, kind: 'walk' }] : [];
			});
			for (const m of linesAcross(row, (x, y) => crossed[x.path][y.path], walking)) {
				if (!m.of.includes(own)) continue;
				const other = m.of.find((s) => s !== own);
				if (other) midway[other.lo + other.hi > 0 ? 1 : -1][i] = true;
				if (other && other.path < a) continue;
				const style = other && styledBetween(cars[a], cars[other.path]);
				if (style === 'none') continue;
				for (const shift of style === 'double' ? [-INSET, INSET] : [0]) {
					const at = offsetPoint(p, normal(i), m.o + shift);
					// Under a path crossing this one there is no line.
					if (paths.some((q, b) => crossed[a][b] && within([q.ground], at))) continue;
					listed(marks, other ? `to ${other.path} ${shift}` : `${m.side}`)[i] = {
						p: at,
						colour: m.colour,
						dashed: style ? style === 'dashed' : m.dashed
					};
				}
			}
			const k = row.indexOf(own);
			for (const side of [-1, 1]) {
				const there = side === 1 ? row.slice(k + 1) : row.slice(0, k);
				const gap = Math.min(...there.map((s) => (side === 1 ? s.lo - own.hi : own.lo - s.hi)));
				if (gap <= BESIDE) listed(gaps, `${side}`)[i] = Math.max(0, gap);
			}
		});
		for (const [key, list] of marks) {
			// Overlap by one sample so the edge line meets the divider without a gap.
			const side = Number(key) || 0;
			const edge = (i: number) =>
				offsetPoint(path.pts[i], normal(i), side === 1 ? span[i].hi - INSET : span[i].lo + INSET);
			const runs: Mark[] = [];
			list.forEach((m, i) => {
				if (!m) return;
				let run = list[i - 1] ? runs[runs.length - 1] : undefined;
				if (run && run.colour === m.colour && run.dashed === m.dashed) run.pts.push(m.p);
				else {
					const from = run
						? [run.pts[run.pts.length - 1]]
						: midway[side]?.[i - 1]
							? [edge(i - 1)]
							: [];
					run = { colour: m.colour, dashed: m.dashed, pts: [...from, m.p] };
					runs.push(run);
				}
				if (!list[i + 1] && midway[side]?.[i + 1]) run.pts.push(edge(i + 1));
			});
			lines.push(...runs.filter((run) => run.pts.length > 1 && lengthOf(run.pts) >= 1));
		}
		for (const [key, list] of gaps) {
			const side = Number(key);
			const edge = (i: number, gap: number) =>
				offsetPoint(path.pts[i], normal(i), side === 1 ? span[i].hi + gap : span[i].lo - gap);
			for (let i = 1; i <= last; i++) {
				const [g0, g1] = [list[i - 1], list[i]];
				if (g0 === null || g1 === null || (g0 === 0 && g1 === 0)) continue;
				seams.push([
					edge(i - 1, -SEAM_LAP),
					edge(i, -SEAM_LAP),
					edge(i, g1 + SEAM_LAP),
					edge(i - 1, g0 + SEAM_LAP)
				]);
			}
		}
	});
	return { lines, seams };
}
