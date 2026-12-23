// What stands around the roads in an OpenStreetMap extract: water, parks,
// buildings, and the paving between them.
import {
	area,
	booleanOpWithPolyTree,
	ClipType,
	EndType,
	FillRule,
	inflatePaths,
	JoinType,
	type Path64 as Path,
	type Paths64 as Paths,
	type PolyPath64,
	PolyTree64,
	simplifyPath,
	simplifyPaths
} from 'clipper2-ts';
import type { Building, Park, Scenery } from '../src/lib/core/types';
import type { Pt } from '../src/lib/road-model/model';
import type { OsmElement, Project, Tags } from './import-osm';
import { dist } from './fit-curves';
import { pavingFrom, type StreetLine } from './osm-paving';

const CANAL_WIDTH = 12;
const DETAIL = 0.5;
// Smaller than this is a garden pond or a verge.
const LEAST = 100;
const BUILDING_DETAIL = 0.3;
const SHED = 12;
const HOUSE = 700;
// Work in tenths of a metre, the precision of the file.
const SCALE = 10;

const toPath = (line: Pt[]): Path =>
	line.map((p) => ({ x: Math.round(p.x * SCALE), y: Math.round(p.y * SCALE) }));
const fromPath = (path: Path): Pt[] => path.map((p) => ({ x: p.x / SCALE, y: p.y / SCALE }));
const closed = (line: Pt[]) => dist(line[0], line.at(-1)!) < 0.01;

// Join lines end to end, each in its own direction. Water relations don't
// promise one, so they may be turned round.
export function stitch(lines: Pt[][], turn: boolean): Pt[][] {
	const left = lines.filter((l) => l.length > 1).map((l) => [...l]);
	const out: Pt[][] = [];
	while (left.length) {
		const line = left.shift()!;
		for (let grown = true; grown && !closed(line); ) {
			grown = false;
			for (const [i, other] of left.entries()) {
				const meets = (a: Pt, b: Pt) => dist(a, b) < 0.01;
				if (turn && (meets(line.at(-1)!, other.at(-1)!) || meets(line[0], other[0])))
					other.reverse();
				if (meets(line.at(-1)!, other[0])) line.push(...other.slice(1));
				else if (meets(line[0], other.at(-1)!)) line.unshift(...other.slice(0, -1));
				else continue;
				left.splice(i, 1);
				grown = true;
				break;
			}
		}
		out.push(line);
	}
	return out;
}

// The sea lies to the right of a coastline. Cut the coast at the edge of the
// world, then follow that edge clockwise from where each piece leaves to
// where the next one enters.
export function seaFrom(coast: Pt[][], half: number): Pt[][] {
	const within = (p: Pt) => Math.max(Math.abs(p.x), Math.abs(p.y)) <= half;
	const rings: Pt[][] = [];
	const pieces: Pt[][] = [];
	for (const joined of stitch(coast, false)) {
		const outside = joined.findIndex((p) => !within(p));
		if (closed(joined) && outside < 0) {
			rings.push(joined);
			continue;
		}
		// Start an islet on the edge of the world from its part outside.
		const line = closed(joined)
			? [...joined.slice(outside, -1), ...joined.slice(0, outside + 1)]
			: joined;
		let piece: Pt[] | null = null;
		for (let i = 1; i < line.length; i++) {
			const [a, b] = [line[i - 1], line[i]];
			let [lo, hi] = [0, 1];
			for (const axis of ['x', 'y'] as const) {
				const d = b[axis] - a[axis];
				const cuts = [(-half - a[axis]) / d, (half - a[axis]) / d].sort((x, y) => x - y);
				if (d) [lo, hi] = [Math.max(lo, cuts[0]), Math.min(hi, cuts[1])];
				else if (Math.abs(a[axis]) > half) lo = 2;
			}
			if (lo >= hi) continue;
			const at = (f: number) => ({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f });
			if (!piece || lo > 0) pieces.push((piece = [at(lo)]));
			piece.push(at(hi));
			if (hi < 1) piece = null;
		}
	}
	// Distance clockwise round the square from its top left corner.
	const around = (p: Pt) => {
		if (Math.abs(p.y + half) < 1e-6) return p.x + half;
		if (Math.abs(p.x - half) < 1e-6) return 3 * half + p.y;
		if (Math.abs(p.y - half) < 1e-6) return 5 * half - p.x;
		return 7 * half - p.y;
	};
	const corners = [
		{ x: half, y: -half },
		{ x: half, y: half },
		{ x: -half, y: half },
		{ x: -half, y: -half }
	].map((p, i) => ({ p, at: 2 * half * (i + 1) }));
	const onEdge = (p: Pt) => Math.abs(Math.max(Math.abs(p.x), Math.abs(p.y)) - half) < 1e-6;
	for (const piece of pieces)
		if (!onEdge(piece[0]) || !onEdge(piece.at(-1)!))
			throw new Error('A coastline stops inside the world: widen the extract');
	const left = new Set(pieces);
	for (const first of pieces) {
		if (!left.delete(first)) continue;
		const ring = [...first];
		for (;;) {
			const from = around(ring.at(-1)!);
			const ahead = (at: number) => (at - from + 8 * half) % (8 * half);
			const next = [first, ...left].reduce((a, b) =>
				ahead(around(b[0])) < ahead(around(a[0])) ? b : a
			);
			const reach = ahead(around(next[0]));
			ring.push(
				...corners
					.filter(({ at }) => ahead(at) < reach)
					.sort((a, b) => ahead(a.at) - ahead(b.at))
					.map(({ p }) => p)
			);
			if (next === first) break;
			left.delete(next);
			ring.push(...next);
		}
		rings.push(ring);
	}
	return rings;
}

const op = (type: ClipType, subject: Paths, clip: Paths, rule: FillRule) => {
	const tree = new PolyTree64();
	booleanOpWithPolyTree(type, subject, clip, tree, rule);
	return tree;
};

function flat(tree: PolyPath64): Paths {
	const out: Paths = [];
	for (let i = 0; i < tree.count; i++) {
		const child = tree.child(i);
		out.push(child.poly!, ...flat(child));
	}
	return out;
}

// Each body's outside, then its islands. Water on an island is another body.
function bodies(tree: PolyPath64): Pt[][][] {
	const out: Pt[][][] = [];
	for (let i = 0; i < tree.count; i++) {
		const outer = tree.child(i);
		if (Math.abs(outer.area()) < LEAST * SCALE * SCALE) continue;
		const rings = [outer.poly!];
		for (let k = 0; k < outer.count; k++) {
			const island = outer.child(k);
			rings.push(island.poly!);
			out.push(...bodies(island));
		}
		out.push(rings.map(fromPath));
	}
	return out;
}

// The outlines of a closed way or a multipolygon, holes included.
export function outlines(e: OsmElement, project: Project): Pt[][] {
	if (e.type === 'node') return [];
	if (e.type === 'way') return [e.geometry.map(project)].filter(closed);
	const lines = e.members.flatMap(({ geometry }) => (geometry ? [geometry.map(project)] : []));
	return stitch(lines, true).filter(closed);
}

const fill = (rings: Pt[][]) => flat(op(ClipType.Union, rings.map(toPath), [], FillRule.EvenOdd));

const square = (half: number) =>
	toPath([
		{ x: -half, y: -half },
		{ x: half, y: -half },
		{ x: half, y: half },
		{ x: -half, y: half }
	]);

// Merge what overlaps, within the world and outside `except`.
function merged(filled: Paths, half: number, except: Paths = []) {
	const whole = flat(op(ClipType.Intersection, filled, [square(half)], FillRule.NonZero));
	// Simplifying can make close edges touch, so merge once more.
	const plain = simplifyPaths(whole, DETAIL * SCALE, true);
	return op(ClipType.Difference, plain, except, FillRule.NonZero);
}

function waterOf(elements: OsmElement[], project: Project, half: number) {
	const filled: Paths = [];
	const coast: Pt[][] = [];
	for (const e of elements) {
		const t = e.tags ?? {};
		if (t.natural === 'water') filled.push(...fill(outlines(e, project)));
		else if (e.type !== 'way') continue;
		else if (t.natural === 'coastline') coast.push(e.geometry.map(project));
		else if (/^(canal|river)$/.test(t.waterway ?? '') && !t.tunnel) {
			const width = Number(t.width) || CANAL_WIDTH;
			const line = toPath(e.geometry.map(project));
			filled.push(
				...inflatePaths([line], (width / 2) * SCALE, JoinType.Round, EndType.Round, 2, 2)
			);
		}
	}
	filled.push(...fill(seaFrom(coast, half)));
	return merged(filled, half);
}

const isWooded = (t: Tags) =>
	/^(wood|scrub)$/.test(t.natural ?? '') || t.wetland === 'mangrove' || t.landuse === 'forest';
const isGreen = (t: Tags) =>
	/^(park|nature_reserve|golf_course)$/.test(t.leisure ?? '') ||
	/^(wetland|grassland)$/.test(t.natural ?? '') ||
	/^(grass|meadow|recreation_ground)$/.test(t.landuse ?? '');

// Mapped heights are surveyed from the air and reach the top of everything:
// the ridge of a house, or the sign and the plant on a shop. Walls stop short.
function wallHeight(kind: number, top: number, levels: number) {
	if (kind) return levels ? levels * 4.2 : top ? Math.max(4.2, top * 0.55) : 5;
	if (levels) return levels * 3;
	return !top || top < 6.2 ? 3.1 : Math.min(9, top - 2);
}

// Woods lie on top of the park around them, and neither covers water.
function parksOf(elements: OsmElement[], project: Project, half: number, water: Paths): Park[] {
	const all = (keep: (t: Tags) => boolean) =>
		elements.flatMap((e) => (e.tags && keep(e.tags) ? fill(outlines(e, project)) : []));
	const woods = merged(all(isWooded), half, water);
	const open = merged(
		all((t) => isGreen(t) && !isWooded(t)),
		half,
		[...water, ...flat(woods)]
	);
	return [
		...bodies(woods).map((rings) => ({ wooded: true, rings })),
		...bodies(open).map((rings) => ({ wooded: false, rings }))
	];
}

const LARGER =
	/^(apartments|church|college|commercial|hospital|hotel|industrial|library|office|public|retail|roof|school|university|warehouse)$/;

export function buildingFrom(t: Tags, ring: Pt[]): Building | null {
	const path = simplifyPath(toPath(ring.slice(0, -1)), BUILDING_DETAIL * SCALE, true);
	const size = Math.abs(area(path)) / (SCALE * SCALE);
	if (path.length < 3 || size < SHED) return null;
	const trade = t.shop ?? t.office ?? t.amenity;
	const kind = LARGER.test(t.building) || trade || size >= HOUSE ? 1 : 0;
	const height = wallHeight(kind, parseFloat(t.height), parseFloat(t['building:levels']));
	return [
		kind,
		Math.round(height * SCALE) / SCALE,
		...fromPath(path).flatMap(({ x, y }) => [x, y])
	];
}

export function sceneryFrom(
	elements: OsmElement[],
	project: Project,
	half: number,
	inRegion: (p: Pt) => boolean,
	streets: StreetLine[] = []
): Omit<Scenery, 'credit'> {
	const water = waterOf(elements, project, half);
	const standing = {
		water: bodies(water),
		parks: parksOf(elements, project, half, flat(water)),
		buildings: elements.flatMap((e) => {
			if (!e.tags?.building || e.type === 'node') return [];
			// Only the outside: a courtyard is drawn as part of the roof.
			const outside =
				e.type === 'way' ? e : { ...e, members: e.members.filter((m) => m.role === 'outer') };
			return outlines(outside, project).flatMap((ring) => {
				const building = inRegion(ring[0]) ? buildingFrom(e.tags!, ring) : null;
				return building ? [building] : [];
			});
		})
	};
	return { ...standing, ...pavingFrom(elements, project, inRegion, streets, standing) };
}
