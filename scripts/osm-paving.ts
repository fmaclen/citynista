// The paved ground between the streets of an OpenStreetMap extract: service
// roads, car parks and their stalls, drives, pools and courts.
import { EndType, inflatePaths, JoinType, simplifyPaths } from 'clipper2-ts';
import type { Building, Scenery } from '../src/lib/core/types';
import { curveOf, pointAt } from '../src/lib/geometry/alignment';
import { bounds } from '../src/lib/geometry/bounds';
import { Region } from '../src/lib/rendering/land';
import { ringOf, shapesOf, STALL, stallRing, TILE } from '../src/lib/rendering/paving';
import {
	area,
	close,
	fromPath,
	intersect,
	offset,
	subtract,
	toPath,
	union,
	type Paths
} from '../src/lib/road-model/clip';
import { densify } from '../src/lib/road-model/corners';
import { offsetPoint, segmentsCross } from '../src/lib/road-model/geometry';
import type { Pt } from '../src/lib/road-model/model';
import { dist, fitStreet, onSegment, toSegment } from './fit-curves';
import type { OsmElement, OsmWay, Project, Tags } from './import-osm';
import { outlines } from './osm-scenery';

export interface StreetLine {
	line: Pt[];
	half: number;
}

const WIDTH: Record<string, number> = {
	driveway: 3.4,
	'drive-through': 3.6,
	alley: 4.6,
	parking_aisle: 6.4
};
// The curve where one strip turns into another or into a street, and round the
// corners of a car park.
const TURN = 2.5;
const LOT_TURN = 4;
const DRIVE_TURN = 1.2;
const DECK = 1.8;
const DETAIL = 0.12;
// Clear ground between the end of a row of stalls and what stands beyond it.
const ISLAND = 1;
const LEAST_ROW = 3;
const LEAST = 1;
const STEP = 0.45;
// A service road this close to a shop or an office has people parking along it.
const SHOPFRONT = 30;
// How near a drive ends to the house it is for, and how deep a front yard gets.
const SERVES = 9;
const FRONT = 45;

const isUnpaved = (t: Tags) =>
	/^(unpaved|gravel|dirt|ground|grass|sand|artificial_turf)$/.test(t.surface);
const isConcrete = (t: Tags) =>
	t.surface ? /^(concrete|paving_stones|bricks?)/.test(t.surface) : t.service === 'driveway';

export function stripWidth(t: Tags) {
	const measured = parseFloat(t.width);
	if (measured >= 2 && measured <= 20) return measured;
	const lanes = Number(t.lanes) || (t.oneway === 'yes' ? 1 : 0);
	const usual = WIDTH[t.service] ?? 5.6;
	return lanes === 1 ? Math.min(usual, 4.4) : lanes ? Math.max(usual, 3.1 * lanes) : usual;
}

// `clip.ts` works in millimetres.
const MM = 1000;
const strip = (line: Pt[], width: number, end = EndType.Round): Paths =>
	inflatePaths(
		[line.map(({ x, y }) => ({ x: Math.round(x * MM), y: Math.round(y * MM) }))],
		(width / 2) * MM,
		JoinType.Round,
		end,
		2,
		0.05 * MM
	);
const filled = ([outside, ...holes]: Pt[][]) => subtract([toPath(outside)], holes.map(toPath));
const regionOf = (paths: Paths) => new Region(paths.map(fromPath)).has;

// The bends a driver would take along a line, still passing through `joins`.
function curved(line: Pt[], joins: Set<number>, width: number): Pt[] {
	const pieces = fitStreet(line, joins, width / 2 + 0.5);
	return [
		pieces[0].a,
		...pieces.flatMap(({ a, b, control }) => {
			if (!control) return [b];
			const curve = curveOf({ controlX: control.x, controlY: control.y }, a, b);
			const steps = Math.max(4, Math.ceil(curve.length / 2.5));
			return Array.from({ length: steps }, (_, i) => pointAt(curve, (i + 1) / steps));
		})
	];
}

// Straight stretches of a line, whatever number of points each is mapped with.
function* straights(line: Pt[]) {
	for (let i = 0; i < line.length - 1; ) {
		let j = i + 1;
		while (
			j + 1 < line.length &&
			line.slice(i + 1, j + 1).every((p) => toSegment(p, line[i], line[j + 1]) < 0.3)
		)
			j++;
		if (dist(line[i], line[j]) > 0.1) yield [line[i], line[j]];
		i = j;
	}
}

// Rows of stalls along both sides of the aisles, wherever a car would fit.
// Each is the line the cars pull in from, with the stalls on its right.
export function stallsAlong(
	aisles: { line: Pt[]; width: number; anywhere: boolean }[],
	solid: Paths,
	lots: Paths
): number[][] {
	const [blocked, crowded, inLot] = [solid, offset(solid, ISLAND), lots].map(regionOf);
	const rows: number[][] = [];
	const taken = new Map<string, { from: Pt; run: Pt; out: Pt; long: number }[]>();
	const cellOf = (p: Pt) => `${Math.floor(p.x / 20)},${Math.floor(p.y / 20)}`;
	const isTaken = (p: Pt) =>
		(taken.get(cellOf(p)) ?? []).some(({ from, run, out, long }) => {
			const by = { x: p.x - from.x, y: p.y - from.y };
			const [s, d] = [by.x * run.x + by.y * run.y, by.x * out.x + by.y * out.y];
			return s > 0 && s < long && d > 0 && d < STALL.deep;
		});
	for (const { line, width, anywhere } of aisles)
		for (const [a, b] of straights(line))
			for (const [p, q] of [
				[a, b],
				[b, a]
			]) {
				const long = dist(p, q);
				const run = { x: (q.x - p.x) / long, y: (q.y - p.y) / long };
				const out = { x: -run.y, y: run.x };
				const at = (s: number, d: number) =>
					offsetPoint(offsetPoint(p, run, s), out, width / 2 + d);
				const lotted = inLot(offsetPoint(p, run, long / 2));
				if (!anywhere && !lotted) continue;
				const free = (s: number) =>
					!blocked(at(s, 0.4)) &&
					[STALL.deep / 2, STALL.deep - 0.4].every((d) => {
						const spot = at(s, d);
						return !crowded(spot) && !isTaken(spot) && (!lotted || inLot(spot));
					});
				for (let s = STEP; s < long; s += STEP) {
					const from = s;
					while (s < long && free(s)) s += STEP;
					const count = Math.floor((s - from) / STALL.wide);
					if (count < LEAST_ROW) continue;
					const row = count * STALL.wide;
					const start = from + (s - from - row) / 2;
					const [c, d] = [at(start, 0), at(start + row, 0)];
					rows.push([c.x, c.y, d.x, d.y]);
					const one = { from: c, run, out, long: row };
					const cells = new Set<string>();
					for (let u = 0; u <= row; u += 5)
						for (const v of [0, STALL.deep]) cells.add(cellOf(at(start + u, v)));
					for (const cell of cells) taken.set(cell, [...(taken.get(cell) ?? []), one]);
				}
			}
	return rows;
}

const tenths = (n: number) => Math.round(n * 10) / 10;
const numbers = (line: Pt[]) => line.flatMap(({ x, y }) => [tenths(x), tenths(y)]);

// Cut to the renderer's tiles, each piece as its outside ring and any holes.
function tiled(paths: Paths): number[][][] {
	const boxes = paths.map((path) => bounds(fromPath(path)));
	const { x0, y0, x1, y1 } = bounds(paths.flatMap(fromPath));
	const out: number[][][] = [];
	for (let i = Math.floor(x0 / TILE); i * TILE < x1; i++)
		for (let j = Math.floor(y0 / TILE); j * TILE < y1; j++) {
			const [left, top, right, bottom] = [i * TILE, j * TILE, (i + 1) * TILE, (j + 1) * TILE];
			const near = paths.filter((_, k) => {
				const box = boxes[k];
				return box.x0 < right && box.x1 > left && box.y0 < bottom && box.y1 > top;
			});
			const tile = toPath([
				{ x: left, y: top },
				{ x: right, y: top },
				{ x: right, y: bottom },
				{ x: left, y: bottom }
			]);
			const pieces = intersect(union(near), [tile]).filter((path) => Math.abs(area(path)) > LEAST);
			out.push(...shapesOf(pieces).map((rings) => rings.map(numbers)));
		}
	return out;
}

// Marks the houses that need no drive laid for them: the map has one that ends
// beside the house, or a lane between it and the street.
function markServed(
	buildings: Building[],
	strips: { t: Tags; line: Pt[]; loose: Pt[] }[],
	streets: StreetLine[]
) {
	const houses = buildings.flatMap((b) => {
		const ring = ringOf(b.slice(2));
		return b[0] === 0 ? [{ b, ring, box: bounds(ring) }] : [];
	});
	const around = (p: Pt, q: Pt, far: number) =>
		houses.filter(
			({ box }) =>
				box.x1 > Math.min(p.x, q.x) - far &&
				box.x0 < Math.max(p.x, q.x) + far &&
				box.y1 > Math.min(p.y, q.y) - far &&
				box.y0 < Math.max(p.y, q.y) + far
		);
	const lanes = new Map<Building, [Pt, Pt][]>();
	for (const { t, line, loose } of strips) {
		for (const p of t.service === 'driveway' ? line : loose) {
			const [nearest] = around(p, p, SERVES)
				.map(({ b, ring }) => ({
					b,
					far: Math.min(...ring.map((a, i) => toSegment(p, a, ring[(i + 1) % ring.length])))
				}))
				.sort((a, b) => a.far - b.far);
			if (nearest?.far < SERVES) nearest.b[0] = 2;
		}
		for (let i = 1; i < line.length; i++)
			for (const { b } of around(line[i - 1], line[i], FRONT))
				lanes.set(b, [...(lanes.get(b) ?? []), [line[i - 1], line[i]]]);
	}
	const kerbs = streets.flatMap(({ line }) => line.slice(1).map((q, i) => [line[i], q] as const));
	for (const { b, box } of houses) {
		const beside = lanes.get(b);
		if (!beside || b[0] === 2) continue;
		const at = { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 };
		const [p, q] = kerbs.reduce((best, edge) =>
			toSegment(at, ...edge) < toSegment(at, ...best) ? edge : best
		);
		const to = onSegment(at, p, q);
		if (beside.some(([u, v]) => segmentsCross(at, to, u, v))) b[0] = 2;
	}
}

export function pavingFrom(
	elements: OsmElement[],
	project: Project,
	inRegion: (p: Pt) => boolean,
	streets: StreetLine[],
	{ buildings, water }: Pick<Scenery, 'buildings' | 'water'>
): Pick<Scenery, 'paving' | 'stalls' | 'pools' | 'pitches'> {
	const uses = new Map<number, number>();
	for (const e of elements)
		if (e.type === 'way' && e.tags?.highway)
			for (const node of new Set(e.nodes)) uses.set(node, (uses.get(node) ?? 0) + 1);
	const isService = (e: OsmElement): e is OsmWay =>
		e.type === 'way' && e.tags?.highway === 'service' && !isUnpaved(e.tags);
	const strips = elements.filter(isService).flatMap(({ tags, nodes, geometry }) => {
		const mapped = geometry.map(project);
		if (!mapped.some(inRegion)) return [];
		const width = stripWidth(tags!);
		const ends = [0, mapped.length - 1];
		const joins = nodes.flatMap((node, i) => (uses.get(node)! > 1 ? [i] : []));
		return [
			{
				t: tags!,
				line: curved(mapped, new Set([...ends, ...joins]), width),
				width,
				loose: ends.filter((i) => uses.get(nodes[i]) === 1).map((i) => mapped[i])
			}
		];
	});
	const areas = (keep: (t: Tags) => boolean) =>
		elements.flatMap((e) => {
			const rings = e.tags && keep(e.tags) ? outlines(e, project) : [];
			return rings.some((ring) => ring.some(inRegion)) ? [{ t: e.tags!, rings }] : [];
		});
	const pitches = areas((t) => t.leisure === 'pitch' && !!t.sport).flatMap(({ t, rings }) =>
		rings.map((ring) => ({ sport: t.sport.split(';')[0], ring: ring.slice(0, -1) }))
	);
	const pools = areas((t) => t.leisure === 'swimming_pool').map(({ rings }) =>
		rings[0].slice(0, -1)
	);
	const lots = union(
		areas(
			(t) => t.amenity === 'parking' && !/^(multi-storey|rooftop|underground)$/.test(t.parking)
		).flatMap(({ rings }) => filled(rings))
	);

	const street = union(streets.flatMap(({ line, half }) => strip(line, 2 * half, EndType.Square)));
	const [drives, roads] = [true, false].map((concrete) =>
		union(
			strips
				.filter(({ t }) => isConcrete(t) === concrete)
				.flatMap(({ line, width }) => strip(line, width))
		)
	);
	const decks = offset(union(pools.map(toPath)), DECK);
	const solid = union([
		...roads,
		...drives,
		...decks,
		...water.flatMap(filled),
		...offset(street, 0.6),
		...offset(union(buildings.map((b) => toPath(ringOf(b.slice(2))))), 0.6),
		...offset(union(pitches.map(({ ring }) => toPath(ring))), 1)
	]);
	const shops = regionOf(
		offset(
			union(buildings.flatMap((b) => (b[0] === 1 ? [toPath(ringOf(b.slice(2)))] : []))),
			SHOPFRONT
		)
	);
	const isAisle = ({ t, line }: (typeof strips)[number]) => {
		if (t.service) return t.service === 'parking_aisle';
		const along = densify(line, 3);
		return along.filter(shops).length > along.length / 2;
	};
	const aisles = strips.filter(isAisle);
	const stalls = stallsAlong(
		strips
			.filter(({ t }) => t.service !== 'driveway' && t.service !== 'drive-through')
			.map((strip) => ({ ...strip, anywhere: isAisle(strip) })),
		solid,
		lots
	);

	// The curves a strip needs where it leaves a street, but not the medians
	// and verges that the same rounding would pave over.
	const mouths = (strips: Paths, by: number) =>
		subtract(close(union([...strips, ...street]), by), close(street, by));
	const parking = union([...lots, ...stalls.map((row) => toPath(stallRing(row)))]);
	const asphalt = union([
		...close(union([...roads, ...parking]), TURN),
		...close(
			union([...aisles.flatMap(({ line, width }) => strip(line, width)), ...parking]),
			LOT_TURN
		),
		...mouths(roads, TURN)
	]);
	const concrete = union([...close(drives, DRIVE_TURN), ...mouths(drives, DRIVE_TURN), ...decks]);
	markServed(buildings, strips, streets);
	const plain = (paths: Paths) => tiled(simplifyPaths(paths, DETAIL * MM, true));
	return {
		paving: { asphalt: plain(asphalt), concrete: plain(concrete) },
		stalls: stalls.map((row) => row.map(tenths)),
		pools: pools.map(numbers),
		pitches: pitches.map(({ sport, ring }) => ({ sport, ring: numbers(ring) }))
	};
}
