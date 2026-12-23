import {
	area as areaOf,
	close,
	fromPath,
	intersect,
	offset,
	open,
	subtract,
	toPath,
	clippedRings,
	toRings,
	union,
	type Paths
} from './clip';
import type {
	Crossing,
	EndCut,
	Marking,
	RoadDescription,
	Role,
	Sign,
	Surface as Ground
} from './description';
import {
	bars,
	crossSection,
	frameAt,
	mix,
	offsetPoint,
	projectAlong,
	quad,
	ribbonOf,
	type LaneSpan,
	type RoadPath
} from './geometry';
import { CROSSING_DEPTH, crosswalkSigns, STOP_ROOM } from './approach';
import { INSET, laneLines } from './lines';
import {
	isRaised,
	isRoadway,
	isTravel,
	isWalk,
	type Lane,
	type Pt,
	type Road,
	isHatched
} from './model';
import { type Dashes, LINE, MIN_PIECE } from './paint';

export interface Mark {
	colour: 'white' | 'yellow';
	dashed: Dashes;
	pts: Pt[];
}

export interface Row {
	d: number;
	p: Pt;
	n: Pt;
	t: Pt;
	spans: LaneSpan[];
}

export function roadRows(road: Road, from = 0, to = road.path.length): Row[] {
	const { path } = road;
	// Keep bends and vertically curved decks on their sampling grid even
	// when drawing a clipped interval. Flat straights only need their ends.
	const distances = [from];
	if (road.elevated || path.curve.c)
		for (let d = 2 * (Math.floor(from / 2) + 1); d < to; d += 2) distances.push(d);
	if (to !== from) distances.push(to);
	const fixed = !road.lean ? crossSection(road, 0) : null;
	return distances.map((d) => {
		const f = frameAt(path, d);
		return { d, p: f.p, n: f.n, t: f.t, spans: fixed ?? crossSection(road, d) };
	});
}

export function alongOf(pts: Pt[]) {
	let s = 0;
	return pts.map((p, i) => (s += i ? Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y) : 0));
}

const MIN_PAINTED = 4;

interface Draft {
	colour: 'white' | 'yellow';
	dashed: boolean;
	pts: Pt[];
	along: number[];
	ends: [number, number];
	rhythm?: [number, number];
}

const follows = (m: Draft, k: number, o: number) => Math.abs(m.ends[k === 0 ? 0 : 1] - o) < 0.1;

function wrapNose(
	path: RoadPath,
	lines: Draft[],
	median: LaneSpan,
	lean: number,
	nose: Paths,
	end: 'start' | 'end',
	at: number
) {
	if (at <= 0 || at >= path.length || median.right - median.left < 0.2) return;
	const f = frameAt(path, at);
	const ahead = end === 'end' ? 1 : -1;
	const beyond = (d: number) => (d - at) * ahead > 0;
	const sides = [median.left - INSET, median.right + INSET];
	// A median's nose comes forward past a stop line, past where paint
	// stops: a line along either side that ends short of `at` runs on
	// straight beside the median to just past it.
	for (const o of sides) {
		for (const m of lines) {
			if (m.dashed) continue;
			const k = [m.pts.length - 1, 0].find(
				(i) => !beyond(m.along[i]) && (at - m.along[i]) * ahead <= 3 && follows(m, i, o)
			);
			if (k === undefined) continue;
			const s = m.along[k];
			const steps = Math.ceil(Math.abs(at - s) / 0.5) + 1;
			const more = Array.from({ length: steps }, (_, i) =>
				i === steps - 1 ? at + 0.05 * ahead : s + ((at - s) * (i + 1)) / (steps - 1)
			);
			const pts = more.map((d) => {
				const h = frameAt(path, d);
				return offsetPoint(h.p, h.n, o + lean * at);
			});
			if (k === 0) {
				m.pts = [...pts.reverse(), ...m.pts];
				m.along = [...more.reverse(), ...m.along];
			} else {
				m.pts = [...m.pts, ...pts];
				m.along = [...m.along, ...more];
			}
		}
	}
	const ends: { m: Draft; k: number; cut: number; p: Pt }[] = [];
	for (const m of lines) {
		if (m.dashed) continue;
		for (const k of [0, m.pts.length - 1]) {
			if (!beyond(m.along[k])) continue;
			const step = k === 0 ? 1 : -1;
			let i = k;
			while (i + step >= 0 && i + step < m.pts.length && beyond(m.along[i + step])) i += step;
			const j = i + step;
			if (j < 0 || j >= m.pts.length) continue;
			const p = mix(m.pts[i], m.pts[j], (at - m.along[i]) / (m.along[j] - m.along[i]));
			ends.push({ m, k, cut: i, p });
		}
	}
	const lo = ends.find((e) => follows(e.m, e.k, sides[0]));
	const hi = ends.find((e) => follows(e.m, e.k, sides[1]));
	if (!lo || !hi || lo.m.colour !== hi.m.colour || (lo.m === hi.m && lo.k === hi.k)) return;
	const along = (q: Pt) => (q.x - f.p.x) * f.t.x + (q.y - f.p.y) * f.t.y;
	const across = (q: Pt) => (q.x - f.p.x) * f.n.x + (q.y - f.p.y) * f.n.y;
	const [left, right] = [sides[0] + lean * at, sides[1] + lean * at];
	let arc: Pt[] = [];
	for (const ring of offset(nose, INSET)) {
		const pts = fromPath(ring);
		const keep = pts.map((q) => {
			const a = along(q) * ahead;
			const o = across(q);
			return a > 0 && a < 5 && o > left - 0.5 && o < right + 0.5;
		});
		const first = keep.findIndex((x, i) => x && !keep[(i - 1 + pts.length) % pts.length]);
		if (first < 0) continue;
		const run: Pt[] = [];
		for (let i = first; keep[i % pts.length] && run.length < pts.length; i++)
			run.push(pts[i % pts.length]);
		if (run.length < 2 || keep.filter(Boolean).length !== run.length) continue;
		arc = run;
	}
	if (arc.length < 2) return;
	const d = (p: Pt, q: Pt) => Math.hypot(p.x - q.x, p.y - q.y);
	if (d(arc[0], lo.p) > d(arc[0], hi.p)) arc.reverse();
	const alongArc = arc.map((q) => at + along(q));
	const lead = (e: (typeof ends)[number]) => {
		const pts = e.k === 0 ? e.m.pts.slice(e.cut + 1).reverse() : e.m.pts.slice(0, e.cut);
		const s = e.k === 0 ? e.m.along.slice(e.cut + 1).reverse() : e.m.along.slice(0, e.cut);
		return { pts: [...pts, e.p], s: [...s, at] };
	};
	if (lo.m === hi.m) {
		// Both sides are already one line, joined round the other end: it
		// closes into a loop.
		const m = lo.m;
		const [first, last] = lo.k === 0 ? [lo, hi] : [hi, lo];
		const round = last === lo ? arc : [...arc].reverse();
		const s = last === lo ? alongArc : [...alongArc].reverse();
		m.pts = [first.p, ...m.pts.slice(first.cut + 1, last.cut), last.p, ...round, first.p];
		m.along = [at, ...m.along.slice(first.cut + 1, last.cut), at, ...s, at];
		return;
	}
	const a = lead(lo);
	const b = lead(hi);
	const far = (e: (typeof ends)[number]) => e.m.ends[e.k === 0 ? 1 : 0];
	lo.m.ends = [far(lo), far(hi)];
	lines.splice(lines.indexOf(hi.m), 1);
	lo.m.pts = [...a.pts, ...arc, ...[...b.pts].reverse()];
	lo.m.along = [...a.s, ...alongArc, ...[...b.s].reverse()];
}

function cutAlong(path: RoadPath, m: Draft, gaps: [number, number][]): Draft[] {
	if (!gaps.length) return [m];
	const [lo, hi] = [Math.min(...m.along), Math.max(...m.along)];
	if (!gaps.some(([g0, g1]) => g1 + LINE > lo && g0 - LINE < hi)) return [m];
	const out: Draft[] = [];
	const rhythm: [number, number] = [m.along[0], m.along[m.along.length - 1]];
	let piece: Draft | null = null;
	for (let i = 1; i < m.pts.length; i++) {
		const [a, b] = [m.pts[i - 1], m.pts[i]];
		const [sa, sb] = [m.along[i - 1], m.along[i]];
		const n = frameAt(path, (sa + sb) / 2).n;
		const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
		const c = ((LINE / 2) * Math.abs((b.x - a.x) * n.x + (b.y - a.y) * n.y)) / l;
		const held = gaps.map(([g0, g1]) => [g0 - c, g1 + c]);
		const breaks = [
			0,
			1,
			...held.flat().flatMap((s) => ((s - sa) * (s - sb) < 0 ? [(s - sa) / (sb - sa)] : []))
		];
		breaks.sort((x, y) => x - y);
		for (let j = 1; j < breaks.length; j++) {
			const [f0, f1] = [breaks[j - 1], breaks[j]];
			const mid = sa + ((sb - sa) * (f0 + f1)) / 2;
			if (held.some(([g0, g1]) => mid > g0 && mid < g1)) {
				if (piece) out.push(piece);
				piece = null;
			} else if (f1 > f0) {
				piece ??= { ...m, pts: [mix(a, b, f0)], along: [sa + (sb - sa) * f0], rhythm };
				piece.pts.push(mix(a, b, f1));
				piece.along.push(sa + (sb - sa) * f1);
			}
		}
	}
	if (piece) out.push(piece);
	return out.filter((p) => alongOf(p.pts)[p.pts.length - 1] >= MIN_PIECE - LINE);
}

function merged(spans: [number, number][]) {
	const out: [number, number][] = [];
	for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
		const last = out[out.length - 1];
		if (last && from - last[1] < MIN_PIECE) last[1] = Math.max(last[1], to);
		else out.push([from, to]);
	}
	return out;
}

type Span = { lane: Lane; left: number; right: number };

export function roleOf(lanes: Span[], k: number): Role {
	const lane = lanes[k].lane;
	const carries = (list: Span[]) => list.some((s) => isRoadway(s.lane) && s.right - s.left > 0.05);
	if (isRaised(lane) && carries(lanes.slice(0, k)) && carries(lanes.slice(k + 1))) return 'median';
	return isRoadway(lane) ? 'lane' : isWalk(lane) ? 'walk' : 'verge';
}

export function barColour(lanes: Span[], k: number): 'white' | 'yellow' {
	const travel = (list: Span[]) => list.find((s) => isTravel(s.lane) && s.right - s.left > 0.02);
	const l = travel(lanes.slice(0, k).reverse());
	const r = travel(lanes.slice(k + 1));
	return l && r && l.lane.direction !== r.lane.direction ? 'yellow' : 'white';
}

export function hatchBar(path: RoadPath, d: number, left: number, right: number, lean: number) {
	const at = Math.max(0, d);
	const here = frameAt(path, at);
	const ahead = frameAt(path, d + (right - left) * 0.8);
	const p0 = offsetPoint(here.p, here.t, d - at);
	const a = offsetPoint(p0, here.n, left + lean * at - 0.5);
	const b = offsetPoint(ahead.p, ahead.n, right + lean * at + 0.5);
	return toPath(quad(a, b, 0.25));
}

export function describeRoad(
	road: Road,
	cut: { start: EndCut; end: EndCut },
	roads?: Map<string, Road>
): RoadDescription {
	const { path } = road;
	const length = path.length;
	const rows = roadRows(road);
	// The road and the landing must share the same section on curves.
	for (const d of [cut.start.landing, cut.end.landing && length - cut.end.landing]) {
		if (!d) continue;
		const i = rows.findIndex((row) => row.d >= d);
		if (i > 0 && rows[i].d !== d) rows.splice(i, 0, roadRows(road, d, d)[0]);
	}
	const lanes = rows[0].spans;
	const lean = road.lean ?? 0;
	const edges = lanes.map((_, k) => rows.map((r) => offsetPoint(r.p, r.n, r.spans[k].left)));
	if (lanes.length)
		edges.push(rows.map((r) => offsetPoint(r.p, r.n, r.spans[lanes.length - 1].right)));
	const along = rows.map((r) => r.d);
	const band = (k0: number, k1: number, from = 0, to = length): Paths => {
		[from, to] = [Math.max(0, from), Math.min(length, to)];
		if (to - from < 1e-6) return [];
		const slice = (line: Pt[]) => {
			const at = (d: number) => {
				const k = Math.max(0, along.findIndex((s) => s >= d) - 1);
				const j = Math.min(along.length - 1, k + 1);
				const f = along[j] > along[k] ? (d - along[k]) / (along[j] - along[k]) : 0;
				return mix(line[k], line[j], Math.min(1, Math.max(0, f)));
			};
			const inner = line.filter((_, i) => along[i] > from + 1e-6 && along[i] < to - 1e-6);
			return [at(from), ...inner, at(to)];
		};
		return [toPath([...slice(edges[k0]), ...slice(edges[k1]).reverse()])];
	};
	const strip = (k: number) => band(k, k + 1);

	const surfaces: Ground[] = [];
	const faults: Pt[] = [];
	// Round exposed walking ends with a semicircle sharing the final section.
	if (lanes.length && lanes.every(({ lane }) => isWalk(lane))) {
		for (const end of ['start', 'end'] as const) {
			if (cut[end].nose !== null) continue;
			const row = end === 'start' ? rows[0] : rows.at(-1)!;
			const lo = row.spans[0].left,
				hi = row.spans.at(-1)!.right;
			const direction = end === 'start' ? -1 : 1;
			const radius = (hi - lo) / 2;
			const arc = Array.from({ length: 13 }, (_, i) => {
				const a = (Math.PI * i) / 12;
				const p = offsetPoint(row.p, row.n, (lo + hi) / 2 + radius * Math.cos(a));
				return offsetPoint(p, row.t, direction * radius * Math.sin(a));
			});
			surfaces.push({
				role: 'walk',
				material: lanes[0].lane.material,
				shape: toRings([toPath(arc)], faults)
			});
		}
	}
	const hatched = new Map<number, Ground>();
	const roadway: Paths = [];
	const medians: Paths = [];
	const others = new Map<number, Paths>();
	const noses: { span: LaneSpan; r: number; from: number; to: number; shape: Paths }[] = [];
	lanes.forEach((span, k) => {
		const lane = span.lane;
		if (span.right - span.left < 0.02) return;
		const material = lane.material;
		const role = roleOf(lanes, k);
		const median = role === 'median';
		const ref = { road: road.id, lane: lane.id };
		if (!median || !(cut.start.nose || cut.end.nose)) {
			const surface: Ground = {
				role,
				material,
				// Straight alignments with linear offsets cannot fold back on themselves.
				shape: path.curve.c
					? ribbonOf(edges[k], edges[k + 1], faults)
					: { left: edges[k], right: edges[k + 1] },
				lane: ref
			};
			surfaces.push(surface);
			if (isHatched(lane)) hatched.set(k, surface);
			if (road.crossings?.length) {
				if (isRoadway(lane)) roadway.push(...strip(k));
				else if (median) medians.push(...strip(k));
				else if (lane.material !== 'asphalt' && !isWalk(lane)) others.set(k, strip(k));
			}
			return;
		}
		const paths = strip(k);
		const from = cut.start.nose ?? 0;
		const to = length - (cut.end.nose ?? 0);
		const kept = to - from > 0.5 ? band(k, k + 1, from, to) : [];
		const r = Math.min(1.2, Math.max(lane.width, 0.2) * 0.45);
		const square: Paths = [];
		if (!cut.start.nose) square.push(...band(k, k + 1, 0, 2 * r + 0.5));
		if (!cut.end.nose) square.push(...band(k, k + 1, length - 2 * r - 0.5));
		const shaped = union([...open(kept, r), ...intersect(kept, square)]);
		const freed = subtract(paths, shaped);
		surfaces.push(
			{ role: 'median', material, shape: clippedRings(shaped, faults), lane: ref },
			{ role: 'lane', material: 'asphalt', shape: toRings(freed, faults), lane: ref }
		);
		medians.push(...shaped);
		roadway.push(...freed);
		if (kept.length) noses.push({ span, r, from, to, shape: shaped });
	});

	// The host owns the shared ground, including the inner half of a slanted cap.
	if (road.landings) {
		const landings = Object.values(road.landings);
		const hosts = landings.flatMap((landing) => {
			const host = roads?.get(landing.road);
			if (!host) return [];
			const rows = roadRows(host);
			const left = rows.map((r) => offsetPoint(r.p, r.n, r.spans[0].left));
			const right = rows.map((r) => offsetPoint(r.p, r.n, r.spans.at(-1)!.right));
			return [toPath([...left, ...right.reverse()])];
		});
		for (const s of surfaces) {
			const rings =
				'left' in s.shape ? [[...s.shape.left, ...[...s.shape.right].reverse()]] : s.shape;
			let strip = rings.map(toPath);
			// Round the narrow wedge left between a shallow path and its sidewalk.
			if (s.lane && lanes.length === 1 && landings.some((l) => l.lane && !l.crosswalk)) {
				const joined = union([...strip, ...hosts]);
				const corners = subtract(close(joined, 0.45), joined).filter((r) => areaOf(r) > 0.01);
				if (corners.length) strip = union([...strip, ...intersect(corners, offset(strip, 1))]);
			}
			s.shape = toRings(subtract(strip, hosts), faults);
		}
	}

	// Clip later crossings against earlier ones so coincident stripes have one owner.
	const crossings: Crossing[] = [];
	const signs: Sign[] = [];
	const depths: [number, number][] = [];
	const laid: Paths = [];
	for (const c of road.crossings ?? []) {
		const depth = c.depth ?? CROSSING_DEPTH;
		const half = depth / 2;
		const d = Math.max(0, Math.min(length, c.at));
		const spans = crossSection(road, d);
		const sides = c.lanes.map((id) => spans.findIndex((sp) => sp.lane.id === id));
		if (sides.includes(-1)) continue;
		const [p, q] = [Math.min(...sides), Math.max(...sides)];
		const f = frameAt(path, d);
		const [k0, k1] = c.whole ? [p, q + 1] : [p + 1, q];
		const edge = (k: number) =>
			offsetPoint(f.p, f.n, k < spans.length ? spans[k].left : spans[k - 1].right);
		const centre = [edge(k0), edge(k1)];
		const square = [...centre, ...[...centre].reverse()].map((e, i) =>
			offsetPoint(e, f.t, i < 2 ? half : -half)
		);
		const body = [toPath(square)];
		const outline = crosswalkCorners(road, d, depth, c.whole ? undefined : c.lanes)!;
		const curbs = [mix(outline[0], outline[3], 0.5), mix(outline[1], outline[2], 0.5)];
		const fresh = subtract(body, laid);
		laid.push(...body);
		const between = [...others].flatMap(([k, s]) => (k >= k0 && k < k1 ? s : []));
		const own = c.control ? crosswalkSigns(road, d, c.control, depth) : [];
		const room = (end: 'start' | 'end') =>
			own.some((s) => 'lanes' in s && s.lanes[0].end === end) ? STOP_ROOM : 0;
		// A square band reaches further along on a bend's inside, never more
		// than its depth from its middle (a corner on a hairpin can lie
		// nearest the other leg).
		const reach = square.map((q) =>
			Math.max(d - depth, Math.min(d + depth, projectAlong(path, q)))
		);
		depths.push([Math.min(...reach) - room('end'), Math.max(...reach) + room('start')]);
		signs.push(...own);
		crossings.push({
			id: `${road.id}#${crossings.length}`,
			node: c.node,
			line: c.whole
				? centre
				: sides.map((k) => offsetPoint(f.p, f.n, (spans[k].left + spans[k].right) / 2)),
			runs: (
				[
					{ kind: 'paved', rings: clippedRings(intersect(fresh, between), faults) },
					{ kind: 'refuge', rings: clippedRings(intersect(fresh, medians), faults) },
					{
						kind: 'zebra',
						rings: clippedRings(
							intersect(
								bars(curbs, depth),
								c.whole
									? intersect(intersect(fresh, roadway), [toPath(outline)])
									: intersect(fresh, roadway)
							),
							faults
						)
					}
				] as const
			).filter((run) => run.rings.length > 0),
			body: [square]
		});
	}
	const bodies = hatched.size ? union(crossings.flatMap((c) => c.body.map(toPath))) : [];
	const gaps = merged(depths);

	const from = cut.start.paint;
	const to = length - cut.end.paint;
	// Lines carrying on past an end run through however short a piece.
	const least = from === 0 || to === length ? 1e-6 : MIN_PAINTED;
	const painted =
		to - from < least ? [] : from === 0 && to === length ? rows : roadRows(road, from, to);
	const lines: Draft[] = painted.length
		? laneLines(painted[0].spans).map((m) => {
				const o = m.o - lean * painted[0].d;
				return {
					colour: m.colour,
					dashed: m.dashed,
					pts: painted.map((row) => offsetPoint(row.p, row.n, o + lean * row.d)),
					along: painted.map((row) => row.d),
					ends: [o, o]
				};
			})
		: [];
	for (const nose of noses) {
		if (cut.start.nose)
			wrapNose(path, lines, nose.span, lean, nose.shape, 'start', nose.from + nose.r + 0.25);
		if (cut.end.nose)
			wrapNose(path, lines, nose.span, lean, nose.shape, 'end', nose.to - nose.r - 0.25);
	}

	for (const [k, surface] of hatched) {
		const area = band(k, k + 1, from, to);
		const { left, right } = lanes[k];
		if (!area.length || right - left < 1) continue;
		// Bars every 4 m in world terms along the road's heading, so pieces of
		// one road either side of a junction keep the same rhythm.
		const { p: start, t: t0 } = frameAt(path, 0);
		const phase = (((start.x * t0.x + start.y * t0.y) % 4) + 4) % 4;
		const kept: Paths = [];
		for (let d = ((4 - phase) % 4) - 4; d < length; d += 4) {
			const bar = hatchBar(path, d, left, right, lean);
			// A bar cut down to a stub where the paint stops is left out: it
			// reads as a stray tick.
			const pieces = intersect([bar], area);
			const sum = pieces.reduce((s, q) => s + Math.abs(areaOf(q)), 0);
			if (sum >= 0.3 && sum >= 0.4 * Math.abs(areaOf(bar))) kept.push(...pieces);
		}
		const rings = toRings(subtract(kept, bodies), faults);
		if (rings.length) surface.bars = { colour: barColour(lanes, k), rings };
	}

	return {
		path,
		lanes,
		edges,
		along,
		surfaces,
		markings: lines
			.flatMap((m) => cutAlong(path, m, gaps))
			.map(
				(m): Marking => ({
					colour: m.colour,
					dashed: m.dashed,
					line: m.pts,
					along: m.along,
					...(m.rhythm && { rhythm: m.rhythm })
				})
			),
		crossings,
		...(signs.length && { signs }),
		cut,
		faults
	};
}

export function crosswalkCorners(road: Road, at: number, depth: number, lanes?: string[]) {
	const { path } = road;
	const spans = crossSection(road, at);
	const outer = (from: number, step: number) => {
		for (let k = from; k >= 0 && k < spans.length; k += step) {
			if (isRoadway(spans[k].lane)) return -1;
			if (isWalk(spans[k].lane)) return k;
		}
		return -1;
	};
	const sides = lanes?.map((id) => spans.findIndex((sp) => sp.lane.id === id));
	if (sides?.includes(-1)) return null;
	const [a, b] = sides
		? [Math.min(...sides), Math.max(...sides)]
		: [outer(0, 1), outer(spans.length - 1, -1)];
	const f = frameAt(path, at);
	const curbs = [
		a < 0 ? spans[0].left : spans[a].right,
		b < 0 ? spans[spans.length - 1].right : spans[b].left
	].map((k) => offsetPoint(f.p, f.n, k));
	return [...curbs, ...[...curbs].reverse()].map((e, i) =>
		offsetPoint(e, f.t, ((i < 2 ? 1 : -1) * depth) / 2)
	);
}
