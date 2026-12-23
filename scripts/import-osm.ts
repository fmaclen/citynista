// Turn an OpenStreetMap extract of a town into an example city: its roads in
// one file and the scenery around them in another.
//
//   curl -A curl --data-urlencode data@query.txt \
//     https://overpass-api.de/api/interpreter -o extract.json
//   bun scripts/import-osm.ts extract.json palmetto-bay
//
// The query for Palmetto Bay. The relation is the town's boundary, and the
// box is the square world around its centre, for the water and the parks.
//
//   [out:json][timeout:240];
//   rel(1217277)->.town;
//   .town map_to_area->.inside;
//   (way[highway](area.inside); way[highway](around.town:150);)->.roads;
//   (
//     .town;
//     .roads;
//     node(w.roads)[highway~"^(traffic_signals|stop|give_way)$"];
//     wr[building](area.inside);
//     wr[building](around.town:150);
//     wr[amenity=parking](area.inside);
//     wr[amenity=parking](around.town:150);
//     wr[leisure~"^(swimming_pool|pitch)$"](area.inside);
//     wr[leisure~"^(swimming_pool|pitch)$"](around.town:150);
//   );
//   out body geom;
//   (
//     wr[natural~"^(water|wood|scrub|wetland|grassland)$"](25.5895,-80.3568,25.6546,-80.2850);
//     wr[leisure~"^(park|nature_reserve|golf_course)$"](25.5895,-80.3568,25.6546,-80.2850);
//     wr[landuse~"^(forest|grass|meadow|recreation_ground)$"](25.5895,-80.3568,25.6546,-80.2850);
//     way[waterway~"^(canal|river)$"](25.5895,-80.3568,25.6546,-80.2850);
//     way[natural=coastline](25.5895,-80.3568,25.6546,-80.2850);
//   );
//   out body geom;
//
// The extract stays out of the repository. The same extract always gives the
// same file. The data is © OpenStreetMap contributors, ODbL.
import { readFileSync, writeFileSync } from 'node:fs';
import { SCHEMA_VERSION } from '../src/lib/core/city-store';
import { Graph } from '../src/lib/core/graph';
import { getTotalWidth, reverseLanes, serializeLanes } from '../src/lib/core/lane-template';
import { Network } from '../src/lib/core/place';
import type {
	Control,
	GraphData,
	JunctionConnection,
	Lane,
	NodeData,
	SegmentData
} from '../src/lib/core/types';
import { curveOf, station } from '../src/lib/geometry/alignment';
import { lateral, turnFrom } from '../src/lib/road-model/connect';
import { connectionKey } from '../src/lib/road-model/defaults';
import { type EndInfo, endsOf, type LaneEnd } from '../src/lib/road-model/ends';
import { frameAt, segmentsCross } from '../src/lib/road-model/geometry';
import { endKey, laneKey, type Pt } from '../src/lib/road-model/model';
import { dist, fitStreet, toSegment } from './fit-curves';
import { sceneryFrom } from './osm-scenery';

export type Tags = Record<string, string>;
type LatLon = { lat: number; lon: number };
export interface OsmWay {
	type: 'way';
	id: number;
	nodes: number[];
	geometry: LatLon[];
	tags?: Tags;
}
export interface OsmRelation {
	type: 'relation';
	id: number;
	bounds: { minlat: number; minlon: number; maxlat: number; maxlon: number };
	members: { type: string; ref: number; role: string; geometry?: LatLon[] }[];
	tags?: Tags;
}
export interface OsmNode {
	type: 'node';
	id: number;
	tags?: Tags;
}
export type OsmElement = OsmNode | OsmWay | OsmRelation;

// The editor's square world (WORLD_SIZE in rendering/scene.svelte.ts).
const WORLD = 7200;
// Roads run on past the boundary by this much, or to a junction just beyond.
export const MARGIN = 150;
const JUST_BEYOND = 60;

const CREDIT = '© OpenStreetMap contributors';

const ROADS =
	/^((trunk|primary|secondary|tertiary)(_link)?|residential|unclassified|living_street|busway)$/;

export type Project = (p: LatLon) => Pt;

export function projection({ bounds: b }: Pick<OsmRelation, 'bounds'>): Project {
	const lat = (b.minlat + b.maxlat) / 2;
	const lon = (b.minlon + b.maxlon) / 2;
	const phi = (lat * Math.PI) / 180;
	// WGS84 metres per degree.
	const north = 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi);
	const east = 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi);
	return (p) => ({ x: (p.lon - lon) * east, y: (lat - p.lat) * north });
}

export function townOf(elements: OsmElement[]) {
	const town = elements.find(
		(e): e is OsmRelation => e.type === 'relation' && e.tags?.boundary === 'administrative'
	);
	if (!town) throw new Error('The extract has no boundary relation');
	return town;
}

// Inside the town, or within the margin of its boundary.
export function regionOf(town: OsmRelation, project: Project) {
	const edges = town.members.flatMap(({ geometry }) => {
		const line = (geometry ?? []).map(project);
		return line.slice(1).map((b, i) => ({ a: line[i], b }));
	});
	const inTown = (p: Pt) =>
		edges.filter(
			({ a, b }) => a.y > p.y !== b.y > p.y && p.x < a.x + ((p.y - a.y) * (b.x - a.x)) / (b.y - a.y)
		).length %
			2 ===
		1;
	const inRegion = (p: Pt) => inTown(p) || edges.some(({ a, b }) => toSegment(p, a, b) <= MARGIN);
	return { inTown, inRegion };
}

// --- The mapped network ---

export interface MapPoint extends Pt {
	id: string;
	links: Link[];
}
// One straight stretch between two mapped points, along its way.
interface Link {
	a: MapPoint;
	b: MapPoint;
	way: OsmWay;
	lanes: Lane[];
}
// Links end to end between two junctions, or between changes of cross-section.
export interface Chain {
	points: MapPoint[];
	parts: { way: OsmWay; reversed: boolean }[];
	lanes: Lane[];
}

const oneWay = (t: Tags) =>
	t.oneway === '-1' ? -1 : t.oneway === 'yes' || t.junction === 'roundabout' ? 1 : 0;

const LANE_WIDTH: Record<string, number> = {
	trunk: 3.5,
	busway: 3.5,
	primary: 3.3,
	secondary: 3.3,
	tertiary: 3.3
};

// The vehicle lanes, left to right along the way.
export function vehicleLanes(t: Tags): Lane[] {
	const kind = t.highway.replace('_link', '');
	const way = oneWay(t);
	const major = ['trunk', 'primary', 'secondary'].includes(t.highway);
	const total = Number(t.lanes) || (way && !major ? 1 : 2);
	const given = [Number(t['lanes:backward']), Number(t['lanes:forward'])];
	const backward = way
		? way < 0
			? total
			: 0
		: Math.max(1, given[0] || (given[1] ? total - given[1] : Math.floor(total / 2)));
	const forward = way ? total - backward : Math.max(1, given[1] || total - backward);
	const count = backward + forward;
	const measured = Number(t.width) / count;
	const width =
		measured >= 2.5 && measured <= 5
			? Math.round(measured * 10) / 10
			: t.junction === 'roundabout'
				? count === 1
					? 5
					: 4.5
				: way && count === 1
					? 3.5
					: (LANE_WIDTH[kind] ?? 3);
	return Array.from({ length: count }, (_, i) => ({
		role: 'vehicle',
		material: 'asphalt',
		width,
		direction: i < backward ? 'backward' : 'forward'
	}));
}

const same = (a: Lane[], b: Lane[]) => serializeLanes(a) === serializeLanes(b);

function connect(link: Link) {
	link.a.links.push(link);
	link.b.links.push(link);
}

export function linksOf(ways: OsmWay[], project: Project) {
	const points = new Map<number, MapPoint>();
	const links: Link[] = [];
	const known = new Set<string>();
	for (const way of ways) {
		const lanes = vehicleLanes(way.tags!);
		const line = way.nodes.map((id, i) => {
			if (!points.has(id))
				points.set(id, { id: String(id), ...project(way.geometry[i]), links: [] });
			return points.get(id)!;
		});
		for (let i = 1; i < line.length; i++) {
			const [a, b] = [line[i - 1], line[i]];
			// A stretch drawn twice is one road.
			const key = [a.id, b.id].sort().join();
			if (a === b || known.has(key)) continue;
			known.add(key);
			const link = { a, b, way, lanes };
			links.push(link);
			connect(link);
		}
	}
	return links;
}

export function chainsOf(links: Link[], splits: (a: Link, b: Link, at: MapPoint) => boolean) {
	const used = new Set<Link>();
	const chains: Chain[] = [];
	const passes = (p: MapPoint) => p.links.length === 2 && !splits(p.links[0], p.links[1], p);
	const follow = (first: Link, from: MapPoint) => {
		const chain: Chain = { points: [from], parts: [], lanes: [] };
		for (let link: Link | undefined = first, at = from; link && !used.has(link); ) {
			used.add(link);
			const reversed: boolean = link.b === at;
			at = reversed ? link.a : link.b;
			chain.points.push(at);
			chain.parts.push({ way: link.way, reversed });
			link = passes(at) ? at.links.find((l) => l !== link) : undefined;
		}
		chain.lanes = chain.parts[0].reversed ? reverseLanes(first.lanes) : first.lanes;
		chains.push(chain);
	};
	for (const link of links)
		for (const end of [link.a, link.b]) if (!used.has(link) && !passes(end)) follow(link, end);
	// What is left are rings that meet nothing.
	for (const link of links) if (!used.has(link)) follow(link, link.a);
	return chains;
}

const lengthOf = (points: Pt[]) => points.slice(1).reduce((s, p, i) => s + dist(points[i], p), 0);

// Cut roads where they leave the region, but keep a junction just beyond the
// edge: arms cut short of it would lie across each other.
function crop(links: Link[], inRegion: (p: Pt) => boolean) {
	const kept: Link[] = [];
	for (const { points, parts } of chainsOf(links, () => false)) {
		const inside = points.map(inRegion);
		const linkAt = (i: number, a = points[i], b = points[i + 1]) => {
			const { way, reversed } = parts[i];
			const lanes = vehicleLanes(way.tags!);
			kept.push(reversed ? { a: b, b: a, way, lanes } : { a, b, way, lanes });
		};
		const edgeOf = (i: number, from: MapPoint, to: MapPoint): MapPoint => {
			let [lo, hi] = [0, 1];
			const at = (f: number) => ({
				x: from.x + (to.x - from.x) * f,
				y: from.y + (to.y - from.y) * f
			});
			while (hi - lo > 1e-4) {
				const mid = (lo + hi) / 2;
				if (inRegion(at(mid))) lo = mid;
				else hi = mid;
			}
			return { id: `edge-${from.id}-${to.id}-${i}`, ...at(lo), links: [] };
		};
		// Each run of points inside, from the first to the last.
		const end = points.length - 1;
		for (let next = 0; ; ) {
			let from = inside.indexOf(true, next);
			if (from < 0) break;
			const out = inside.indexOf(false, from);
			let to = out < 0 ? end : out - 1;
			next = out < 0 ? points.length : out;
			if (from > 0) {
				const edge = edgeOf(1, points[from], points[from - 1]);
				const first = inside.indexOf(true) === from;
				if (first && lengthOf([...points.slice(0, from), edge]) <= JUST_BEYOND) from = 0;
				else linkAt(from - 1, edge, points[from]);
			}
			if (to < end) {
				const edge = edgeOf(0, points[to], points[to + 1]);
				const final = inside.lastIndexOf(true) === to;
				if (final && lengthOf([edge, ...points.slice(to + 1)]) <= JUST_BEYOND) to = end;
				else linkAt(to, points[to], edge);
			}
			for (let i = from; i < to; i++) linkAt(i);
		}
	}
	return kept;
}

// The roads in the region that connect to one in the town.
export function networkOf(
	ways: OsmWay[],
	project: Project,
	{ inTown, inRegion }: ReturnType<typeof regionOf>
) {
	const attach = (links: Link[]) => {
		for (const { a, b } of links) a.links = b.links = [];
		for (const link of links)
			for (const p of [link.a, link.b]) p.links = [...new Set([...p.links, link])];
		return links;
	};
	const links = attach(crop(linksOf(ways, project), inRegion));
	const reached = new Set(links.flatMap(({ a, b }) => [a, b].filter(inTown)));
	for (const p of reached) for (const { a, b } of p.links) reached.add(a).add(b);
	const network = attach(links.filter(({ a }) => reached.has(a)));
	return chainsOf(network, (x, y, at) => {
		const toward = (l: Link) => (l.b === at ? l.lanes : reverseLanes(l.lanes));
		const away = (l: Link) => (l.a === at ? l.lanes : reverseLanes(l.lanes));
		return !same(toward(x), away(y));
	});
}

// --- Sidewalks ---

type Line = { a: Pt; b: Pt };
const CELL = 40;

export function index<T extends Line>(lines: T[]) {
	const cells = new Map<string, T[]>();
	const cover = (p: Pt, q: Pt, visit: (key: string) => void) => {
		for (let x = Math.floor(Math.min(p.x, q.x) / CELL); x <= Math.max(p.x, q.x) / CELL; x++)
			for (let y = Math.floor(Math.min(p.y, q.y) / CELL); y <= Math.max(p.y, q.y) / CELL; y++)
				visit(`${x},${y}`);
	};
	for (const line of lines)
		cover(line.a, line.b, (key) => {
			const cell = cells.get(key);
			if (cell) cell.push(line);
			else cells.set(key, [line]);
		});
	return (p: Pt, q: Pt) => {
		const found = new Set<T>();
		cover(p, q, (key) => cells.get(key)?.forEach((line) => found.add(line)));
		return [...found];
	};
}

const straights = (points: Pt[]) => points.slice(1).map((b, i) => ({ a: points[i], b }));

// How far beyond the curb a sidewalk still belongs to the road.
const REACH = 9;
const STEP = 4;

// The share of a chain with a sidewalk mapped alongside, left then right. A
// walk beyond another road is that road's.
type Near = ReturnType<typeof index>;
export function sidewalkCover(chain: Chain, nearWalks: Near, nearRoads: Near) {
	const half = getTotalWidth(chain.lanes) / 2;
	const hits = [0, 0];
	let count = 0;
	for (const { a, b } of straights(chain.points)) {
		const length = dist(a, b);
		const t = { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
		const n = Math.max(1, Math.round(length / STEP));
		for (let i = 0; i < n; i++) {
			const s = ((i + 0.5) * length) / n;
			const p = { x: a.x + t.x * s, y: a.y + t.y * s };
			count += length / n;
			for (const side of [0, 1]) {
				const out = side ? { x: -t.y, y: t.x } : { x: t.y, y: -t.x };
				const far = { x: p.x + out.x * (half + REACH), y: p.y + out.y * (half + REACH) };
				const first = (lines: Line[]) => {
					let best = Infinity;
					for (const { a: q, b: r } of lines) {
						const d = { x: r.x - q.x, y: r.y - q.y };
						// Only what runs along the road, not what crosses it.
						if (Math.abs(d.x * t.x + d.y * t.y) < 0.87 * Math.hypot(d.x, d.y)) continue;
						const den = out.x * d.y - out.y * d.x;
						const u = ((q.x - p.x) * d.y - (q.y - p.y) * d.x) / den;
						const v = ((q.x - p.x) * out.y - (q.y - p.y) * out.x) / den;
						if (v >= 0 && v <= 1 && u > 0.5 && u <= half + REACH) best = Math.min(best, u);
					}
					return best;
				};
				const walk = first(nearWalks(p, far));
				if (walk < Infinity && walk < first(nearRoads(p, far))) hits[side] += length / n;
			}
		}
	}
	return hits.map((hit) => hit / count);
}

const SIDEWALK: Lane = {
	role: 'pedestrian',
	material: 'concrete',
	width: 1.5,
	direction: 'bidirectional'
};

// --- Streets ---

interface Leg {
	chain: Chain;
	reversed: boolean;
	// Whether each side, left then right along the leg, has a sidewalk.
	walks: boolean[];
}

const DOUBT = 20;

// Which two arms at a point are one street running through it.
function pairs(at: MapPoint, ends: { chain: Chain; start: boolean }[]) {
	const arms = ends.map(({ chain, start }) => {
		const points = start ? chain.points : chain.points.toReversed();
		let i = 1;
		while (i < points.length - 1 && dist(at, points[i]) < 12) i++;
		const way = chain.parts.at(start ? 0 : -1)!;
		const flow = chain.lanes.map((l) => (l.direction === 'forward') === start);
		return {
			key: { chain, start },
			out: Math.atan2(points[i].y - at.y, points[i].x - at.x),
			tags: way.way.tags!,
			leaves: flow.some((f) => f),
			arrives: flow.some((f) => !f)
		};
	});
	const options = arms
		.flatMap((a, i) => arms.slice(i + 1).map((b) => ({ a, b })))
		.filter(({ a, b }) => (a.arrives && b.leaves) || (b.arrives && a.leaves))
		.map(({ a, b }) => {
			const turn = Math.abs(Math.PI - Math.abs(a.out - b.out)) * (180 / Math.PI);
			const ring = a.tags.junction === 'roundabout' && b.tags.junction === 'roundabout';
			const named = !!a.tags.name && a.tags.name === b.tags.name;
			const only = arms.length === 2;
			return { a, b, turn, rank: ring || only ? 0 : named ? 1 : 2 };
		})
		.filter(({ turn, rank }) => rank === 0 || turn < (rank === 1 ? 50 : 20))
		.sort((x, y) => x.rank - y.rank || x.turn - y.turn);
	const taken = new Set<unknown>();
	return options.flatMap(({ a, b }) => {
		if (taken.has(a) || taken.has(b)) return [];
		taken.add(a).add(b);
		return [[a.key, b.key]];
	});
}

export function streetsOf(chains: Chain[], walksOf: (chain: Chain) => boolean[]) {
	const key = (chain: Chain, start: boolean) => `${chains.indexOf(chain)}:${start}`;
	const at = new Map<MapPoint, { chain: Chain; start: boolean }[]>();
	for (const chain of chains)
		for (const start of [true, false]) {
			const p = chain.points.at(start ? 0 : -1)!;
			at.set(p, [...(at.get(p) ?? []), { chain, start }]);
		}
	const next = new Map<string, { chain: Chain; start: boolean }>();
	for (const [p, ends] of at)
		for (const [a, b] of pairs(p, ends)) {
			next.set(key(a.chain, a.start), b);
			next.set(key(b.chain, b.start), a);
		}
	const used = new Set<Chain>();
	const streets: { legs: Leg[]; closed: boolean }[] = [];
	const leg = (chain: Chain, start: boolean): Leg => {
		used.add(chain);
		const walks = walksOf(chain);
		return { chain, reversed: !start, walks: start ? walks : walks.toReversed() };
	};
	for (const chain of chains) {
		if (used.has(chain)) continue;
		const legs = [leg(chain, true)];
		let closed = false;
		for (const forward of [true, false]) {
			let on = next.get(key(chain, !forward));
			while (on && !used.has(on.chain)) {
				if (forward) legs.push(leg(on.chain, on.start));
				else legs.unshift(leg(on.chain, !on.start));
				on = next.get(key(on.chain, !on.start));
			}
			closed ||= on?.chain === chain;
		}
		// A few metres between two corners show no walk of their own.
		for (let i = 1; i < legs.length - 1; i++)
			if (lengthOf(legs[i].chain.points) < DOUBT)
				for (const side of [0, 1])
					if (legs[i - 1].walks[side] === legs[i + 1].walks[side])
						legs[i].walks[side] = legs[i - 1].walks[side];
		streets.push({ legs, closed });
	}
	return streets;
}

// --- The city ---

const round = (n: number) => Math.round(n * 100) / 100;

// What is mapped where a road reaches a junction: an arrow for each lane,
// left to right, and what stops its traffic.
export interface Approach {
	turns?: string[];
	control?: Control;
	ring: boolean;
}

const CONTROLS: Record<string, Control> = {
	traffic_signals: 'signal',
	stop: 'stop',
	give_way: 'yield'
};
const STOP_REACH = 40;

// The sign or signal facing traffic toward the end of a leg.
function controlAt({ chain, reversed }: Leg, end: 'start' | 'end', signs: Map<string, Tags>) {
	const last = (end === 'end') !== reversed;
	const points = last ? chain.points.toReversed() : chain.points;
	const parts = last ? chain.parts.toReversed() : chain.parts;
	const whole = lengthOf(points);
	for (let i = 0, along = 0; i < parts.length; i++) {
		if (along > Math.min(STOP_REACH, whole / 2)) return undefined;
		const t = signs.get(points[i].id);
		const facing = t?.['traffic_signals:direction'] ?? t?.direction ?? 'both';
		// Here `points` runs away from the junction, against its traffic.
		const toward = parts[i].reversed === last ? 'backward' : 'forward';
		if (t && (facing === 'both' || facing === toward)) return CONTROLS[t.highway];
		along += dist(points[i], points[i + 1]);
	}
}

const BESIDE = Math.PI / 5;

// Whether another road leaves a point in nearly the same direction.
function besideAnother(at: MapPoint, next: MapPoint) {
	const heading = (p: Pt) => Math.atan2(p.y - at.y, p.x - at.x);
	return at.links.some(({ a, b }) => {
		const other = a === at ? b : a;
		const apart = Math.abs(heading(other) - heading(next));
		return other !== next && Math.min(apart, 2 * Math.PI - apart) < BESIDE;
	});
}

const turnsOf = (t: Tags, into: 'forward' | 'backward') =>
	t[`turn:lanes:${into}`] ??
	(oneWay(t) === (into === 'forward' ? 1 : -1) ? t['turn:lanes'] : undefined);

export function layRoads(
	streets: ReturnType<typeof streetsOf>,
	signs: Map<string, Tags> = new Map()
) {
	const nodes = new Map<unknown, NodeData>();
	const segments: SegmentData[] = [];
	const approaches = new Map<string, Approach>();
	const nodeAt = (p: Pt, key: unknown = p) => {
		let node = nodes.get(key);
		if (!node) {
			node = { id: `node-${nodes.size}`, x: round(p.x), y: round(p.y) };
			nodes.set(key, node);
		}
		return node.id;
	};
	for (const { legs, closed } of streets) {
		const points: MapPoint[] = [];
		const starts: number[] = [];
		const sections = legs.map(({ chain, reversed, walks: [left, right] }) => {
			const line = reversed ? chain.points.toReversed() : chain.points;
			starts.push(points.length ? points.length - 1 : 0);
			points.push(...line.slice(points.length ? 1 : 0));
			const lanes = reversed ? reverseLanes(chain.lanes) : chain.lanes;
			return [...(left ? [SIDEWALK] : []), ...lanes, ...(right ? [SIDEWALK] : [])];
		});
		const fixed = new Set([...starts, points.length - 1]);
		const widest = Math.max(...sections.map(getTotalWidth));
		let leg = 0;
		const lean: [boolean, boolean] = [
			besideAnother(points[0], points[1]),
			besideAnother(points.at(-1)!, points.at(-2)!)
		];
		for (const piece of fitStreet(points, fixed, widest / 2 + 1, { closed, lean })) {
			while (starts[leg + 1] <= piece.from) leg++;
			const id = `segment-${segments.length}`;
			const lanes = sections[leg];
			const place = (at: number, p: Pt) => nodeAt(p, points[at] ?? p);
			const road: SegmentData = {
				id,
				startNodeId: place(piece.from, piece.a),
				endNodeId: place(piece.to, piece.b),
				...(piece.control && {
					controlX: round(piece.control.x),
					controlY: round(piece.control.y)
				}),
				lanes
			};
			// The mapped line is the middle of the roadway, not of a section
			// with a sidewalk on one side only.
			const { walks, chain } = legs[leg];
			const offset = (((walks[1] ? 1 : 0) - (walks[0] ? 1 : 0)) * SIDEWALK.width) / 2;
			if (offset) road.offsetStart = road.offsetEnd = offset;
			segments.push(road);
			for (const end of ['start', 'end'] as const) {
				const at = end === 'start' ? piece.from : piece.to;
				if (at !== (end === 'start' ? starts[leg] : (starts[leg + 1] ?? points.length - 1)))
					continue;
				const arrows = ({ chain, reversed }: Leg, last: boolean) => {
					const { way, reversed: against } = chain.parts.at(last !== reversed ? -1 : 0)!;
					const along = against === reversed;
					return turnsOf(way.tags!, along === (end === 'end') ? 'forward' : 'backward');
				};
				const turns = arrows(legs[leg], end === 'end');
				// Arrows that carry on across this junction are for the next one.
				const beyond = legs[leg + (end === 'end' ? 1 : -1)];
				const here = turns && !(beyond && arrows(beyond, end !== 'end') === turns);
				approaches.set(`${id}:${end}`, {
					...(here && { turns: turns.split('|') }),
					control: controlAt(legs[leg], end, signs),
					ring: chain.parts[0].way.tags!.junction === 'roundabout'
				});
			}
		}
	}
	return { graph: { nodes: [...nodes.values()], segments } as GraphData, approaches };
}

const fromLeft = (end: EndInfo, into: boolean) =>
	(into ? end.incoming : end.outgoing).toSorted(
		(a, b) => lateral(end, a, into) - lateral(end, b, into)
	);

const networkFor = (data: GraphData) => {
	const graph = new Graph();
	graph.fromJSON(data);
	return new Network().update(graph);
};

type Side = 'left' | 'through' | 'right';
const sideOf = (angle: number): Side =>
	Math.abs(angle) < Math.PI / 4 ? 'through' : angle < 0 ? 'left' : 'right';

// The exits each lane is mapped to take, left to right, or null when an
// arrow could mean more than one road.
function exitsBySign(sign: string[], from: EndInfo, exits: EndInfo[]): EndInfo[][] | null {
	const on = (side: Side) => exits.filter((to) => sideOf(turnFrom(from, to)) === side);
	const ahead = on('through');
	const arrows = sign.map((lane) =>
		lane.split(';').flatMap((turn): Side[] => {
			const side = turn.replace(/^(slight|sharp)_/, '');
			return side === 'left' || side === 'right' || side === 'through' ? [side] : [];
		})
	);
	const lanes = arrows.map((sides, i) => {
		// A lane with no arrow goes straight on. The outer ones also turn, unless
		// another lane is marked for that.
		if (!sides.length) {
			sides = ['through'];
			for (const [side, at] of [['left', 0] as const, ['right', arrows.length - 1] as const])
				if (i === at && on(side).length && !arrows.flat().includes(side)) sides.push(side);
		}
		// With no such road here, the arrow is for a junction further on.
		return [...new Set(sides.map((side) => (on(side).length ? on(side) : ahead)))];
	});
	if (lanes.flat().some((to) => to.length !== 1)) return null;
	return lanes.map((to) => to.flat());
}

// Which lane of an exit each of its lanes in takes, both left to right.
function spread(from: EndInfo, to: EndInfo, lanes: LaneEnd[], leadsBack: (l: LaneEnd) => boolean) {
	const every = fromLeft(to, false);
	const good = every.filter((l) => !leadsBack(l));
	const exits = good.length ? good : every;
	const spare = exits.length - lanes.length;
	const side = sideOf(turnFrom(from, to));
	const shifted = (by: number) =>
		lanes.reduce(
			(sum, lane, i) =>
				sum + Math.abs(lateral(from, lane, true) - lateral(to, exits[i + by], false)),
			0
		);
	let by = side === 'right' ? spare : 0;
	if (side === 'through')
		for (let k = 1; k <= spare; k++) if (shifted(k) < shifted(by) - 0.01) by = k;
	return lanes.map((lane, i) => ({
		from: lane.ref,
		to: exits[Math.max(0, Math.min(exits.length - 1, i + by))].ref
	}));
}

// Round the nose of a median, from one carriageway back into the other.
const back = (from: EndInfo, to: EndInfo) =>
	!from.outgoing.length && !to.incoming.length && Math.abs(turnFrom(from, to)) > (2 * Math.PI) / 3;

// Replace the automatic turns of an approach by the arrows mapped on it, and
// keep the rest from doubling back where a road divides.
export function applyTurns(data: GraphData, approaches: Map<string, Approach>) {
	// The lanes across a median first: a turn into one depends on where they lead.
	for (const links of [true, false]) layTurns(data, approaches, links);
}

const ACROSS = 40;

function layTurns(data: GraphData, approaches: Map<string, Approach>, links: boolean) {
	const { junctions, roadsById } = networkFor(data);
	const isLink = (road: string) => {
		const s = data.segments.find((x) => x.id === road)!;
		const joined = [s.startNodeId, s.endNodeId].every(
			(n) => (junctions.get(n)?.ends.length ?? 0) > 2
		);
		return joined && roadsById.get(road)!.path.curve.length < ACROSS;
	};
	for (const node of data.nodes) {
		const junction = junctions.get(node.id);
		if (!junction || junction.ends.length < 3) continue;
		const ends = endsOf(junction, roadsById);
		for (const from of ends) {
			if (isLink(from.ref.road) !== links) continue;
			// Across a median, where each lane goes next: not back beside the road
			// this approach came in by.
			const leadsBack = (l: LaneEnd) => {
				const { curve } = roadsById.get(l.ref.road)!.path;
				if (curve.length >= ACROSS) return false;
				const s = data.segments.find((x) => x.id === l.ref.road)!;
				const there = junctions.get(l.ref.end === 'start' ? s.endNodeId : s.startNodeId);
				const beyond = there ? endsOf(there, roadsById) : [];
				const on = (there?.connections ?? []).filter(
					(c) =>
						c.from.road === l.ref.road && c.from.end !== l.ref.end && c.from.lane === l.ref.lane
				);
				const out = on.flatMap((c) => beyond.find((e) => e.key === endKey(c.to))?.frame.out ?? []);
				const { x, y } = from.frame.out;
				return out.length > 0 && out.every((h) => h.x * x + h.y * y > 0.7);
			};
			const sign = approaches.get(from.key)?.turns;
			const exits = ends.filter((to) => to !== from && to.outgoing.length);
			const lanes = fromLeft(from, true);
			const taken = sign?.length === lanes.length ? exitsBySign(sign, from, exits) : null;
			const incoming = new Set(lanes.map((lane) => laneKey(lane.ref)));
			const automatic = junction.connections.filter((c) => incoming.has(laneKey(c.from)));
			const mapped = taken
				? exits.flatMap((to) => {
						const into = lanes.filter((_, i) => taken[i].includes(to));
						return into.length ? spread(from, to, into, leadsBack) : [];
					})
				: automatic.filter(
						(c) =>
							!exits.some((to) => to.key === endKey(c.to) && back(from, to) && exits.length > 1)
					);
			const others = (list: JunctionConnection[], than: JunctionConnection[]) =>
				list.filter((c) => !than.some((o) => connectionKey(o) === connectionKey(c)));
			const removed = others(automatic, mapped);
			const added = others(mapped, automatic);
			if (removed.length) ((node.junction ??= {}).removed ??= []).push(...removed);
			if (added.length) ((node.junction ??= {}).added ??= []).push(...added);
		}
	}
}

// Right of way as mapped, where the automatic one differs.
export function applyControls(data: GraphData, approaches: Map<string, Approach>) {
	const { junctions } = networkFor(data);
	for (const node of data.nodes) {
		const junction = junctions.get(node.id);
		if (!junction || junction.ends.length < 3) continue;
		const arms = Object.keys(junction.control).map((key) => ({ key, ...approaches.get(key) }));
		const signal = arms.some((arm) => arm.control === 'signal');
		const ring = arms.some((arm) => arm.ring);
		if (!ring && !arms.some((arm) => arm.control)) continue;
		for (const { key, control, ring: circulating } of arms) {
			// One signal means they all have one, the short links between two
			// carriageways included. A ring gives way to nobody.
			const rest = signal ? 'signal' : ring && !circulating ? 'yield' : 'none';
			const mapped = control ?? rest;
			if (mapped !== junction.control[key]) ((node.junction ??= {}).control ??= {})[key] = mapped;
		}
	}
}

// Where lanes narrow at a junction, a lane the editor leaves without an exit
// merges into the one beside it on the road ahead.
export function mergeStranded(data: GraphData) {
	const { junctions, roadsById } = networkFor(data);
	for (const node of data.nodes) {
		const junction = junctions.get(node.id);
		if (!junction) continue;
		const ends = endsOf(junction, roadsById);
		const leaving = new Set(junction.connections.map((c) => laneKey(c.from)));
		for (const from of ends) {
			const lanes = fromLeft(from, true);
			const [ahead] = ends
				.filter((to) => to !== from && to.outgoing.length)
				.sort((a, b) => Math.abs(turnFrom(from, a)) - Math.abs(turnFrom(from, b)));
			if (!ahead) continue;
			const exits = fromLeft(ahead, false);
			for (const [i, lane] of lanes.entries()) {
				if (leaving.has(laneKey(lane.ref))) continue;
				const to = exits[i < lanes.length / 2 ? 0 : exits.length - 1];
				((node.junction ??= {}).added ??= []).push({ from: lane.ref, to: to.ref });
			}
		}
	}
}

const CROSSING_REACH = 30;

// The editor paints a crosswalk on every arm with two sidewalks that has to
// stop. Follow the map instead: striped where it has a marked crossing.
export function markCrossings(data: GraphData, marked: Line[]) {
	const { crossings, spans, roadsById } = networkFor(data);
	const near = index(marked);
	for (const node of data.nodes)
		for (const { road, end, lanes, on } of crossings.get(node.id) ?? []) {
			const { path, lanes: section } = roadsById.get(road)!;
			const whole = { curve: path.curve, from: 0, length: path.curve.length };
			const reach = Math.min(whole.length / 2, spans.get(road)!.d0 + CROSSING_REACH);
			const line = Array.from({ length: 9 }, (_, i) => {
				const d = (reach * i) / 8;
				return frameAt(whole, end === 'start' ? d : whole.length - d).p;
			});
			const half = getTotalWidth(section) / 2;
			const mapped = straights(line).some(({ a, b }) =>
				near(
					{ x: Math.min(a.x, b.x) - half, y: Math.min(a.y, b.y) - half },
					{ x: Math.max(a.x, b.x) + half, y: Math.max(a.y, b.y) + half }
				).some((c) => segmentsCross(a, b, c.a, c.b))
			);
			if (mapped !== on)
				((node.junction ??= {}).crossings ??= []).push({ road, end, lanes, on: mapped });
		}
}

export function roadWays(elements: OsmElement[]) {
	return elements
		.filter((e): e is OsmWay => e.type === 'way' && ROADS.test(e.tags?.highway ?? ''))
		.sort((a, b) => a.id - b.id);
}

// The streets as they are drawn: the middle of each, and half its width.
function streetLines({ nodes, segments }: GraphData) {
	const at = new Map(nodes.map((n) => [n.id, n]));
	return segments.map((road) => {
		const shift = { offsetStart: road.offsetStart ?? 0, offsetEnd: road.offsetEnd ?? 0 };
		const curve = curveOf(road, at.get(road.startNodeId)!, at.get(road.endNodeId)!);
		const steps = curve.c ? 12 : 1;
		const line = Array.from(
			{ length: steps + 1 },
			(_, i) => station(shift, curve, i / steps).point
		);
		return { line, half: getTotalWidth(road.lanes) / 2 };
	});
}

// The narrowest lane worth having.
const LEAST_LANE = 2.65;
// Metres two roads keep between them, and run together before that matters.
const BETWEEN = 0.05;
const ALONGSIDE = 25;

// Two roads can be mapped closer together than they are wide. Narrow the lanes
// of both, where that is enough for them to fit side by side.
export function makeRoom(data: GraphData) {
	const roads = streetLines(data).map((r, i) => ({ ...r, road: data.segments[i] }));
	const near = index(roads.flatMap((r) => straights(r.line).map((l) => ({ ...l, ...r }))));
	const widest = Math.max(...roads.map((r) => r.half));
	const widths = new Map<SegmentData, number>();
	for (const { line, half, road } of roads) {
		const reach = half + widest;
		// The gaps to each road beside this one, a metre apart along it.
		const beside = new Map<SegmentData, number[]>();
		for (const { a, b } of straights(line)) {
			const n = Math.ceil(dist(a, b));
			for (let i = 0; i < n; i++) {
				const p = { x: a.x + ((b.x - a.x) * i) / n, y: a.y + ((b.y - a.y) * i) / n };
				const here = new Map<SegmentData, number>();
				for (const other of near(
					{ x: p.x - reach, y: p.y - reach },
					{ x: p.x + reach, y: p.y + reach }
				)) {
					const gap = toSegment(p, other.a, other.b);
					if (other.road !== road && gap < half + other.half + BETWEEN)
						here.set(other.road, Math.min(gap, here.get(other.road) ?? Infinity));
				}
				for (const [other, gap] of here) beside.set(other, [...(beside.get(other) ?? []), gap]);
			}
		}
		for (const [other, gaps] of beside) {
			const ends = [other.startNodeId, other.endNodeId];
			if (ends.includes(road.startNodeId) || ends.includes(road.endNodeId)) continue;
			if (gaps.length < ALONGSIDE) continue;
			const lanes = [...road.lanes, ...other.lanes];
			const cars = lanes.filter((l) => l.role === 'vehicle');
			const walks = getTotalWidth(lanes) - getTotalWidth(cars);
			const room = 2 * (Math.min(...gaps) - BETWEEN) - walks;
			const width = Math.floor((100 * room) / cars.length) / 100;
			if (width < LEAST_LANE) continue;
			for (const r of [road, other]) widths.set(r, Math.min(width, widths.get(r) ?? width));
		}
	}
	for (const [road, width] of widths)
		road.lanes = road.lanes.map((lane) =>
			lane.role === 'vehicle' ? { ...lane, width: Math.min(lane.width, width) } : lane
		);
}

export function importCity(elements: OsmElement[]) {
	const town = townOf(elements);
	const project = projection(town);
	const region = regionOf(town, project);
	const footways = (keep: (t: Tags) => boolean) =>
		elements.flatMap((e) =>
			e.type === 'way' && e.tags && keep(e.tags) ? straights(e.geometry.map(project)) : []
		);
	const chains = networkOf(roadWays(elements), project, region);
	const walks = index(footways((t) => t.footway === 'sidewalk'));
	const roads = index(chains.flatMap((c) => straights(c.points)));
	const streets = streetsOf(chains, (chain) =>
		sidewalkCover(chain, walks, roads).map((share, side) => {
			// Tagged as having none wins over a path that happens to be near.
			const tags = chain.parts.map(({ way, reversed }) => {
				const t = way.tags!;
				return t[`sidewalk:${(side === 1) !== reversed ? 'right' : 'left'}`] ?? t['sidewalk:both'];
			});
			return share >= 0.5 && !tags.every((t) => t === 'no');
		})
	);
	const signs = new Map(
		elements.flatMap((e) => (e.type === 'node' && e.tags ? [[String(e.id), e.tags]] : []))
	);
	const { graph, approaches } = layRoads(streets, signs);
	makeRoom(graph);
	applyTurns(graph, approaches);
	mergeStranded(graph);
	applyControls(graph, approaches);
	markCrossings(
		graph,
		footways(
			(t) =>
				t.footway === 'crossing' && t.crossing !== 'unmarked' && t['crossing:markings'] !== 'no'
		)
	);
	return {
		graph,
		scenery: sceneryFrom(elements, project, WORLD / 2, region.inRegion, streetLines(graph))
	};
}

if (import.meta.main) {
	const [file, id] = process.argv.slice(2);
	const { graph, scenery } = importCity(JSON.parse(readFileSync(file, 'utf8')).elements);
	const xs = graph.nodes.map((n) => n.x),
		ys = graph.nodes.map((n) => n.y);
	const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
	const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
	const camera = {
		targetX: Math.round((x0 + x1) / 2),
		targetZ: Math.round((y0 + y1) / 2),
		// The editor shows 500 m from top to bottom at zoom 1. Leave room for
		// its bars.
		zoom: Math.floor(500000 / (1.35 * (y1 - y0))) / 1000,
		azimuth: 0,
		polar: 0.001
	};
	// One item to a line: small, and still readable as a diff.
	const list = (items: unknown[]) => `[\n${items.map((i) => JSON.stringify(i)).join(',\n')}\n]`;
	writeFileSync(
		`static/examples/${id}.json`,
		`{"version":${SCHEMA_VERSION},"scenery":"${id}","camera":${JSON.stringify(camera)},"graph":{\n` +
			`"nodes":${list(graph.nodes)},\n"segments":${list(graph.segments)}}}\n`
	);
	writeFileSync(
		`static/examples/${id}.scenery.json`,
		`{"credit":"${CREDIT}",\n"water":${list(scenery.water)},\n` +
			`"parks":${list(scenery.parks)},\n"buildings":${list(scenery.buildings)},\n` +
			`"paving":{"asphalt":${list(scenery.paving.asphalt)},\n"concrete":${list(scenery.paving.concrete)}},\n` +
			`"stalls":${list(scenery.stalls)},\n"pools":${list(scenery.pools)},\n"pitches":${list(scenery.pitches)}}\n`
	);
	console.log(`${graph.nodes.length} nodes, ${graph.segments.length} segments`);
	console.log(
		`${scenery.water.length} bodies of water, ${scenery.parks.length} parks, ${scenery.buildings.length} buildings, ` +
			`${scenery.stalls.length} rows of parking, ${scenery.pools.length} pools, ${scenery.pitches.length} pitches`
	);
}
