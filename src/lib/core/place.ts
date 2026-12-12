// Each segment becomes a road with one cross-section. Two or more car
// roads meeting at a node form a junction. Roads stop short of
// their junctions by a setback worked out here, so the junction has room for
// its curb corners or for lanes to find their way across; the junction's
// connections are the defaults plus the user's edits stored on the node.

import {
	APPROACH_PAINT,
	CROSSING_DEPTH,
	crossingRoom,
	crossingsAtEnd
} from '../road-model/approach';
import { kindOf } from '../road-model/connect';
import { defaultCrossings, defaults, SHORT_LINK } from '../road-model/defaults';
import { endsOf, type RoadGeo } from '../road-model/ends';
import {
	crossSection,
	dot,
	frameAt,
	offsetPoint,
	type PathSample,
	samplePath,
	TAPER
} from '../road-model/geometry';
import { effectiveJunctions } from '../road-model/merge';
import {
	type Connection,
	type DrawnJunction,
	type End,
	endKey,
	type Joint,
	type Junction,
	type Lane,
	type Place,
	type Pt,
	type Road
} from '../road-model/model';
import { work } from '../road-model/work';
import { roadwayOf, segmentEnds } from './attach';

import type { Graph } from './graph.svelte';
import { carries } from './lane-types';
import { crossingPlace, crosswalkAt, crosswalkKey, joinedAt, offsetAt, shownAt } from './road-line';
import type { Drawn, ShownCrosswalk, Span } from './road-line';
import {
	type Curve,
	curveOf,
	distanceAt,
	headingFrom,
	outward,
	piece,
	pointAt,
	STEPS
} from './segment-curve';
import { crosswalkDepth, gapBetween, leastDepth, metWidths, sameCrossing } from './crosswalks';
import type { Segment } from './segment.svelte';
import { type Arm, linkSetbacks, parting, setbacks, taperFor } from './setbacks';
import type { Control, JunctionCrossing, JunctionData, Lane as EditorLane } from './types';

// The role says what a lane carries, the material what it is made of. A
// buffer's material also decides its shape: asphalt is a painted (hatched)
// median, concrete or grass a raised one.
export function modelLane(lane: EditorLane, fallbackId: string): Lane {
	const id = lane.id ?? fallbackId;
	const paint = {
		...(lane.leftPaint && { leftPaint: lane.leftPaint }),
		...(lane.rightPaint && { rightPaint: lane.rightPaint })
	};
	const buffer = lane.role === 'buffer';
	const surface =
		lane.material === 'asphalt'
			? buffer
				? 'hatch'
				: 'asphalt'
			: lane.material === 'concrete'
				? buffer
					? 'concrete'
					: 'pavement'
				: lane.material;
	if (lane.role === 'vehicle') {
		const dir =
			lane.direction === 'forward' ? 'fwd' : lane.direction === 'backward' ? 'back' : 'both';
		return { ...paint, id, kind: 'drive', width: lane.width, dir, surface };
	}
	if (lane.role === 'pedestrian') {
		return { ...paint, id, kind: 'walk', width: lane.width, dir: 'none', surface };
	}
	return { ...paint, id, kind: 'buffer', width: lane.width, dir: 'none', surface };
}

// A segment's road from d0 past its start to d1 short of its end. The shift
// blends from one end's to the other's with distance along the whole segment
// (road-line.ts); the road starts d0 in.
function roadOf(segment: Segment, curve: Curve, d0: number, d1: number) {
	const lean = (segment.offsetEnd - segment.offsetStart) / (curve.length || 1);
	const road: Road = {
		id: segment.id,
		alignmentId: segment.alignmentId,
		points: piece(curve, d0, curve.length - d1),
		lanes: segment.lanes.map((l, i) => modelLane(l, `l${i}`)),
		offset: segment.offsetStart + lean * d0
	};
	if (lean) road.lean = lean;
	return road;
}

// A footpath node's joint (Joint in road-model/model.ts), read off the
// widest footpath ending there: centred where its end shows, as wide as it,
// in the surface of its widest lane. Footpaths are paved node to node and
// never trimmed (only car roads are arms of a node), so the joint is all
// that fills the notch between paths meeting at an angle, or rounds off a
// path's end.
function jointOf(id: string, segment: Segment, curve: Curve, end: End): Joint {
	const p = end === 'start' ? curve.a : curve.b;
	const out = outward(curve, end);
	// The drawing direction's right normal there.
	const n = end === 'start' ? { x: -out.y, y: out.x } : { x: out.y, y: -out.x };
	const off = offsetAt(segment, end);
	const lanes = segment.lanes.map((l, i) => modelLane(l, `l${i}`));
	const widest = lanes.reduce((a, b) => (b.width > a.width ? b : a));
	const width = lanes.reduce((sum, l) => sum + l.width, 0);
	const at = { x: p.x + n.x * off, y: p.y + n.y * off };
	return { id, at, width, surface: widest.surface, roads: [] as string[] };
}

// A taper never eats the last of its road: at least this much is left beyond
// it before the road's far end (or the far node's own setback).
const ROAD_LEFT = 5;

// Where a cross-section's roadway lies across it, from its centre, and
// whether anything lies beyond it.
function curbOf(lanes: EditorLane[]) {
	const total = lanes.reduce((sum, l) => sum + l.width, 0);
	const { lo, hi } = roadwayOf(lanes);
	return { total, lo, hi, walks: lo > -total / 2 + 0.05 || hi < total / 2 - 0.05 };
}

const laneSig = (lane: EditorLane, flip: boolean) => {
	const dir =
		lane.direction === 'bidirectional' ? 'b' : (lane.direction === 'forward') !== flip ? 'o' : 'i';
	return `${lane.role}:${lane.material}:${lane.width}:${lane.role === 'vehicle' ? dir : ''}`;
};

function armKey(segment: Segment, end: End) {
	const lanes = end === 'start' ? segment.lanes : [...segment.lanes].reverse();
	return lanes.map((l) => laneSig(l, end === 'end')).join(',');
}

const mirror = (key: string) =>
	key
		.split(',')
		.reverse()
		.map((s) => s.replace(/:o$/, ':x').replace(/:i$/, ':o').replace(/:x$/, ':i'))
		.join(',');

// Whether two roads meeting at a node carry the same lanes on through it (a
// plain bend or continuation rather than a change of cross-section).
export const carriesOn = (a: Segment, aEnd: End, b: Segment, bEnd: End) =>
	mirror(armKey(a, aEnd)) === armKey(b, bEnd);

// The way a road attached at an edge heads off from its node, which decides
// the side of the node it goes with: its heading where it has got clear of
// the node, the first point out along it where none of its width lies over
// what stands side by side at the node (the roads it joins, `hosts`, carried
// straight on along `lead`, and its own place beside them). A curve arriving
// across the road it joins can point either way before that; from there on
// it has settled which way it came from. A road that never gets clear is
// read where it leaves the node. Only the roads' lines and widths are read, never a
// trim or a picked distance: the trims follow from the connections this
// decides, and the answer is the same at any scale.
function wayOf(arm: Arm, lead: Arm, hosts: Arm[]) {
	const { curve, end } = arm;
	if (!curve.c) return arm.out;
	const at = lead.end === 'start' ? lead.curve.a : lead.curve.b;
	const across = (p: Pt) => (p.x - at.x) * lead.n.x + (p.y - at.y) * lead.n.y;
	const half = (arm.full.hi - arm.full.lo) / 2;
	const own = across(end === 'start' ? curve.a : curve.b);
	let lo = own - half;
	let hi = own + half;
	for (const host of hosts) {
		const same = dot(host.n, lead.n) >= 0;
		lo = Math.min(lo, same ? host.full.lo : -host.full.hi);
		hi = Math.max(hi, same ? host.full.hi : -host.full.lo);
	}
	for (let i = 1; i < STEPS; i++) {
		const u = i / STEPS;
		const x = across(pointAt(curve, end === 'start' ? u : 1 - u));
		if (x - half > hi || x + half < lo) return headingFrom(curve, end, u);
	}
	return arm.out;
}

// How far a node reaches along each of its two sides (`groups`) at least,
// for the roads attached there beside roads carrying on through it: as far
// along each as it lies over a road it joins, that road's sidewalks and
// verges included, to the point where none of its width does (give or take
// 5 cm). A road it joins lies along its own line out of the node, from where
// it stops short of it at the least (TAPER.THROUGH_GAP), so the attached road
// is over it where it reaches that far to that road's side of the node,
// within its width. So wherever an attached road's lanes cut through the
// sidewalk or verge of the road it joins, they do so across the node, where
// a car lane comes first and a sidewalk carries on as a crossing
// (road-model/node.ts); two roads' own surfaces never lie over each other
// beyond it. A road that never gets clear counts whole.
function clearOf(groups: [Arm[], Arm[]], attached: NonNullable<JunctionData['sides']>) {
	const hosts = groups.flat().filter((a) => !attached[a.segment.id]);
	if (!groups.every((g) => g.some((a) => hosts.includes(a)))) return [0, 0];
	return groups.map((group) => {
		let reach = 0;
		for (const arm of group) {
			if (hosts.includes(arm)) continue;
			const { curve, end } = arm;
			const half = (arm.full.hi - arm.full.lo) / 2;
			// Whether it lies over a road it joins, a fraction u of the way
			// along it from the node.
			const over = (u: number) => {
				const p = pointAt(curve, end === 'start' ? u : 1 - u);
				const heading = headingFrom(curve, end, u);
				return hosts.some((host) => {
					const at = host.end === 'start' ? host.curve.a : host.curve.b;
					const off = { x: p.x - at.x, y: p.y - at.y };
					// Its width as it lies along and across that road there.
					const along = half * Math.abs(dot(heading, host.n));
					const across = half * Math.abs(dot(heading, host.out));
					const x = dot(off, host.n);
					return (
						dot(off, host.out) + along > TAPER.THROUGH_GAP &&
						x + across > host.full.lo + 0.05 &&
						x - across < host.full.hi - 0.05
					);
				});
			};
			// How far along it from the node a fraction u of it is.
			const distance = (u: number) => {
				const d = distanceAt(curve, end === 'start' ? u : 1 - u);
				return end === 'start' ? d : curve.length - d;
			};
			// Its sampled points from the node on: the first that lies over a
			// road (within its own width or so of the node, or it never does),
			// then the first after that which is clear, then the point between
			// that one and the one before where it gets clear.
			let i = 0;
			while (i < STEPS && !over(i / STEPS) && distance(i / STEPS) <= 2 * half + 1) i++;
			if (!over(i / STEPS)) continue;
			while (i <= STEPS && over(i / STEPS)) i++;
			let u = 1;
			if (i <= STEPS) {
				let [lo, hi] = [(i - 1) / STEPS, i / STEPS];
				for (let k = 0; k < 12; k++) {
					const mid = (lo + hi) / 2;
					if (over(mid)) lo = mid;
					else hi = mid;
				}
				u = hi;
			}
			reach = Math.max(reach, distance(u));
		}
		return reach;
	});
}

// A node's two sides, when its lanes find their way across it from one to
// the other instead of meeting at a junction: two roads, or roads attached
// at an edge (`sides`) beside the ones they join, each with the road going
// its way. Each side is led by a road not attached at an edge where there is
// one. This is the one place the sides are decided: the junction carries
// them (`Junction.link`) to its connections and its drawing.
function linkGroups(arms: Arm[], sides: JunctionData['sides']): [Arm[], Arm[]] | null {
	// Connections and setbacks measure across the leading road. Keep the
	// chosen host first even when splitting it changes the arm order.
	if (sides) {
		const edge = Object.values(sides)[0];
		if (edge) {
			const rank = (a: Arm) => (a.segment.id === edge.road ? 0 : sides[a.segment.id] ? 2 : 1);
			arms.sort((a, b) => rank(a) - rank(b));
		}
	}
	if (arms.length === 2) return [[arms[0]], [arms[1]]];
	const attached = (a: Arm) => !!sides?.[a.segment.id];
	if (!arms.some(attached)) return null;
	const mains = arms.filter((a) => !attached(a));
	if (mains.length > 2) return null;
	const lead = mains[0] ?? arms[0];
	const hosts = mains.length ? mains : [lead];
	const a = arms.filter(
		(x) => x === lead || (x !== mains[1] && attached(x) && dot(wayOf(x, lead, hosts), lead.out) > 0)
	);
	const b = arms.filter((x) => !a.includes(x));
	if (!b.length) return null;
	// The other side led by its own road where it has one.
	b.sort((x, y) => Number(attached(x)) - Number(attached(y)));
	return [a, b];
}

// A node's junction: its ends, its connections (the defaults, less those
// removed by hand, plus those added by hand) and its approaches, read off
// the roads in `geos`. Roads attached at an edge are anchored where their
// drawn ends lie. A node of two sides (`groups`) carries them, so its
// connections here and its drawing later sort its roads the same way.
function junctionOf(
	nodeId: string,
	arms: Arm[],
	stored: JunctionData | undefined,
	geos: Map<string, RoadGeo>,
	curves: Map<string, Curve>,
	groups?: [Arm[], Arm[]]
) {
	const ends = arms.map((a) => ({ road: a.segment.id, end: a.end }));
	const junction: Junction = {
		id: nodeId,
		ends,
		connections: [],
		walkways: [],
		control: {}
	};
	const keys = (group: Arm[]) => group.map((a) => endKey({ road: a.segment.id, end: a.end }));
	if (groups) junction.link = [keys(groups[0]), keys(groups[1])];
	const sides = arms
		.filter((a) => stored?.sides?.[a.segment.id])
		.map((a) => endKey({ road: a.segment.id, end: a.end }));
	if (sides.length) {
		junction.sides = sides;
		junction.anchors = {};
		for (const a of arms) {
			const key = endKey({ road: a.segment.id, end: a.end });
			const curve = curves.get(a.segment.id);
			if (sides.includes(key) && curve)
				junction.anchors[key] = a.end === 'start' ? curve.a : curve.b;
		}
	}
	const d = defaults(junction, geos);
	const keyOf = (r: Connection['from']) => `${endKey(r)}/${r.lane}`;
	const same = (x: Connection, y: Connection) =>
		(keyOf(x.from) === keyOf(y.from) && keyOf(x.to) === keyOf(y.to)) ||
		(keyOf(x.from) === keyOf(y.to) && keyOf(x.to) === keyOf(y.from));
	const here = new Set(
		ends.flatMap((e) => (geos.get(e.road)?.road.lanes ?? []).map((l) => `${endKey(e)}/${l.id}`))
	);
	const removed = stored?.removed ?? [];
	// An added connection stands while both its lanes exist and are still
	// of one kind.
	const kinds = new Map(
		ends.flatMap((e) =>
			(geos.get(e.road)?.road.lanes ?? []).map((l) => [`${endKey(e)}/${l.id}`, kindOf(l)])
		)
	);
	const added = (stored?.added ?? []).filter(
		(c) =>
			here.has(keyOf(c.from)) &&
			here.has(keyOf(c.to)) &&
			kinds.get(keyOf(c.from)) === kinds.get(keyOf(c.to))
	);
	junction.connections = [
		...d.connections.filter((c) => !removed.some((r) => same(r, c))),
		...added.filter((c) => !d.connections.some((x) => same(x, c)))
	];
	junction.walkways = d.walkways;
	// The defaults, with the approaches set by hand.
	junction.control = { ...d.control };
	for (const [key, c] of Object.entries(stored?.control ?? {}))
		if (key in d.control) junction.control[key] = c;
	return junction;
}

export interface Derived extends Drawn {
	place: Place;
	// Every road, merged away or not, with its sampled path.
	geos: Map<string, RoadGeo>;
	// Each node's junction, by node id.
	junctions: Map<string, Junction>;
	// Each node's crossings, defaults and hand-placed alike.
	crossings: Map<string, NodeCrossing[]>;
}

// How a crosswalk point `depth` deep, `at` metres along its built road
// (`geo`, spanning `span`), is drawn: square across the road's whole width
// there. Null on a road too short to have room for it (crossingRoom in
// road-model/approach.ts).
export function crosswalkShown(geo: RoadGeo, span: Span, at: number, depth: number) {
	if (span.length < 2 * crossingRoom(depth)) return null;
	const f = frameAt(geo.path, at);
	const across = crossSection(geo.road, at);
	const left = offsetPoint(f.p, f.n, across[0].left);
	const right = offsetPoint(f.p, f.n, across[across.length - 1].right);
	const point = { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 };
	return { point, normal: f.n, left, right, depth, along: at };
}

// A crossing as the editor sees it: on or off, and where along its road it
// landed (`place`, metres from the road's start)
// when it is drawn.
export interface NodeCrossing extends JunctionCrossing {
	on: boolean;
	place?: number;
}

type Shape = { key: string; road: Road; path: PathSample; version: number };

// The car roads as built: each a copy of its shape carrying its junctions'
// crossings, with its path, span and curve, and the junctions they meet at.
interface Cars {
	curves: Map<string, Curve>;
	roads: Road[];
	geos: Map<string, RoadGeo>;
	spans: Map<string, Span>;
	junctions: Map<string, Junction>;
	junctionKeys: Map<string, string>;
	crossings: Map<string, NodeCrossing[]>;
	// Each road's shape version, which `crossed` keys its roads by.
	shapeKeys: Map<string, string>;
}

// Where a crosswalk point is drawn along its road, as the road lays its band.
type Band = { node: string; road: string; at: number; depth: number; control?: Control };

// Whether two stages' inputs are the same, item by item.
const unchanged = (a: unknown[], b: unknown[]) =>
	a.length === b.length && a.every((x, i) => x === b[i]);

export class PlaceBuilder {
	private junctionCache = new Map<string, { key: string; junction: Junction }>();
	// Per cross-section some road has: its curb, read once.
	private sections = new Map<string, ReturnType<typeof curbOf>>();
	// Each car road's and each footpath's curve, and its road's shape (with
	// the path sampled along it), kept while what they're made from stays
	// the same; junction keys name roads by the shape's number.
	private carCurves = new Map<string, { key: string; curve: Curve }>();
	private footCurves = new Map<string, { key: string; curve: Curve }>();
	private carShapes = new Map<string, Shape>();
	private footShapes = new Map<string, Shape>();
	// Each road's shape and crossings together, numbered.
	private roadVersions = new Map<string, { json: string; shape: string; version: number }>();
	// Each junction's default crossings, kept while it and the links it ends
	// stay the same.
	private crossingCache = new Map<string, { key: string; list: NodeCrossing[] }>();
	// Whether a short road's two junctions touch (they merge), by road id,
	// kept while both junctions stay the same.
	private touching = new Map<string, { key: string; touching: boolean }>();
	// How far each junction reaches along each of its roads (parting), by the
	// road's place among its arms.
	private parts = new Map<string, { key: string; reach: number[] }>();
	private version = 0;
	// Each road ending at a node of two sides, whole (not yet trimmed back
	// from its nodes), numbered: that node's lanes are read off it.
	private wholeRoads = new Map<string, { key: string; geo: RoadGeo; version: number }>();
	// Each node of two sides' junction, read off its whole roads, with the
	// taper its connections' shifts need, the shortest it may be set to, and
	// how far it reaches along each side at least (clearOf). Kept while those
	// roads and the node's stored edits stay the same.
	private linkCache = new Map<
		string,
		{ key: string; junction: Junction; need: number; least: number; clear: number[] }
	>();
	// Each stage's last output, kept while what it read stays the same.
	private lastCars: { inputs: unknown[]; cars: Cars } | null = null;
	private lastFeet: {
		inputs: unknown[];
		roads: Road[];
		geos: Map<string, RoadGeo>;
		joints: Joint[];
	} | null = null;
	private lastCrossed: {
		inputs: unknown[];
		roads: Road[];
		geos: Map<string, RoadGeo>;
		junctions: DrawnJunction[];
	} | null = null;
	// How far each road may be set to stop short of a node (node id, then
	// segment id), for the handles: at a node of two roads, its side of the
	// taper; at a junction of more, its setback.
	limits = new Map<string, Map<string, { min: number; max: number }>>();
	// A node whose tapers hold still (its connections are being edited), each
	// side's setback by segment id.
	private held: { node: string; setbacks: Map<string, number> } | null = null;

	// Keeps a node's tapers where they are until released.
	hold(nodeId: string | null) {
		this.held = nodeId ? { node: nodeId, setbacks: new Map(this.used.get(nodeId)) } : null;
	}
	// How far each side of each node of two sides stopped short of it in the
	// last build, by the segment id of the side's leading road.
	private used = new Map<string, Map<string, number>>();

	// A node's stored junction data as JSON, read once per object: edits
	// always replace the object.
	private jsonMemo = new WeakMap<object, string>();
	private json(data: object | undefined) {
		if (!data) return 'null';
		let text = this.jsonMemo.get(data);
		if (text === undefined) {
			text = JSON.stringify(data);
			this.jsonMemo.set(data, text);
		}
		return text;
	}

	// A segment's road untrimmed, keyed on what it is made of (lay).
	private wholeRoad(segment: Segment, curve: Curve, key: string) {
		let cached = this.wholeRoads.get(segment.id);
		if (cached?.key !== key) {
			const road = roadOf(segment, curve, 0, 0);
			cached = { key, geo: { road, path: samplePath(road) }, version: ++this.version };
			this.wholeRoads.set(segment.id, cached);
		}
		return cached;
	}

	// A node of two sides read at the node itself, off its roads untrimmed,
	// so the trims its taper sets never feed back into it. The key holds
	// each arm's whole-road number in arm order (which covers every heading,
	// anchor and lane that sorting its roads into sides and pairing their
	// lanes read) and the node's stored edits.
	private linkOf(
		nodeId: string,
		arms: Arm[],
		groups: [Arm[], Arm[]],
		stored: JunctionData | undefined,
		curves: Map<string, Curve>,
		madeOf: Map<string, string>
	) {
		const whole = arms.map((a) =>
			this.wholeRoad(a.segment, curves.get(a.segment.id)!, madeOf.get(a.segment.id)!)
		);
		const key = `${whole.map((w) => w.version).join()}|${this.json(stored)}`;
		const cached = this.linkCache.get(nodeId);
		if (cached?.key === key) return cached;
		const geos = new Map(arms.map((a, i) => [a.segment.id, whole[i].geo]));
		const junction = junctionOf(nodeId, arms, stored, geos, curves, groups);
		const link = {
			key,
			junction,
			...taperFor(junction, geos),
			clear: clearOf(groups, stored?.sides ?? {})
		};
		this.linkCache.set(nodeId, link);
		return link;
	}

	private crossingsAt(
		nodeId: string,
		junction: Junction,
		geos: Map<string, RoadGeo>,
		shortLink: (road: string) => boolean,
		junctionKey: string
	) {
		const key = `${junctionKey}|${junction.ends.map((e) => shortLink(e.road)).join()}`;
		const cached = this.crossingCache.get(nodeId);
		if (cached?.key === key) return cached;
		const list: NodeCrossing[] = defaultCrossings(junction, endsOf(junction, geos), shortLink).map(
			(d) => ({ road: d.end.ref.road, end: d.end.ref.end, lanes: d.lanes, on: d.on })
		);
		return { key, list };
	}

	// A cross-section's curb, moved into `live`: the sections this build's
	// roads have, which is all the next build keeps.
	private section(segment: Segment, live: typeof this.sections) {
		let s = live.get(segment.lanesKey);
		if (!s) {
			s = this.sections.get(segment.lanesKey) ?? curbOf(segment.lanes);
			live.set(segment.lanesKey, s);
		}
		return s;
	}

	// The curves of `segments`, from their ends as drawn (an end attached at
	// another road's edge moved there), each kept in `cache` while its ends
	// and control point stay put, and what each road is made of besides its
	// trims (`madeOf`): that curve, the shifts at both ends and the lanes
	// with their ids. `inputs` lists all a stage reads of them: that and
	// their nodes.
	private lay(graph: Graph, segments: Segment[], cache: typeof this.carCurves) {
		const curves = new Map<string, Curve>();
		const madeOf = new Map<string, string>();
		const inputs: unknown[] = [];
		for (const segment of segments) {
			if (segment.startNodeId === segment.endNodeId) continue;
			const ends = segmentEnds(graph, segment);
			if (!ends) continue;
			const { a, b } = ends;
			const key = `${a.x},${a.y},${b.x},${b.y},${segment.controlX},${segment.controlY}`;
			let cached = cache.get(segment.id);
			if (cached?.key !== key) {
				cached = { key, curve: curveOf(segment, a, b) };
				cache.set(segment.id, cached);
			}
			curves.set(segment.id, cached.curve);
			const ids = segment.lanes.map((l) => l.id).join();
			const made = `${key}|${segment.alignmentId}|${segment.offsetStart},${segment.offsetEnd}|${segment.lanesKey}|${ids}`;
			madeOf.set(segment.id, made);
			inputs.push(segment, segment.startNodeId, segment.endNodeId, made);
		}
		for (const id of [...cache.keys()]) if (!curves.has(id)) cache.delete(id);
		return { curves, madeOf, inputs };
	}

	// A road's shape trimmed `d0` past its start and `d1` short of its end,
	// kept in `cache` while that and what it is made of (lay) stay the same.
	private shapeOf(
		segment: Segment,
		curve: Curve,
		made: string,
		d0: number,
		d1: number,
		cache: Map<string, Shape>
	) {
		const key = `${made}|${d0}|${d1}`;
		let shape = cache.get(segment.id);
		if (shape?.key !== key) {
			const road = roadOf(segment, curve, d0, d1);
			shape = { key, road, path: samplePath(road), version: ++this.version };
			cache.set(segment.id, shape);
		}
		return shape;
	}

	// The drawing in stages: the car roads; `settle`, which places the
	// crosswalk points and the footpath ends joined to the car roads, run
	// every build; the car roads' crosswalk bands and junctions as drawn
	// (`crossed`); and the footpaths, which run to where those ends were
	// placed. Each stage but `settle` is skipped while what it reads is
	// unchanged.
	build(graph: Graph): Derived {
		const carRoads: Segment[] = [];
		const footpaths: Segment[] = [];
		for (const segment of graph.segments.values())
			(carries(segment.lanes) ? carRoads : footpaths).push(segment);
		const built = this.cars(graph, carRoads);
		const { shown, bands } = this.settle(graph, built);
		const crossed = this.crossed(built, bands);
		const paths = this.feet(graph, footpaths);
		const place: Place = {
			roads: [...crossed.roads, ...paths.roads],
			junctions: crossed.junctions,
			joints: paths.joints
		};
		const geos = new Map([...crossed.geos, ...paths.geos]);
		const { junctions, crossings, spans } = built;
		return { place, geos, junctions, crossings, spans, shown };
	}

	// The car roads, each trimmed back from its nodes, and the junctions
	// they meet at. Only car roads are arms of a node, so a footpath node is
	// no junction.
	private cars(graph: Graph, segments: Segment[]): Cars {
		const { curves, madeOf, inputs } = this.lay(graph, segments, this.carCurves);
		for (const s of segments)
			inputs.push(graph.nodes.get(s.startNodeId)?.junction, graph.nodes.get(s.endNodeId)?.junction);
		inputs.push(this.held);
		if (this.lastCars && unchanged(this.lastCars.inputs, inputs)) return this.lastCars.cars;
		work.stages++;
		// Setbacks per segment end.
		const trims = new Map<string, number>();
		const armsAt = new Map<string, Arm[]>();
		// Nodes where lanes find their way across from one side to the other:
		// two roads, or roads attached at an edge with the ones they join.
		const links = new Map<string, [Arm[], Arm[]]>();
		const sections: typeof this.sections = new Map();
		for (const node of graph.nodes.values()) {
			const arms: Arm[] = [];
			for (const id of node.connectedSegments) {
				const segment = graph.segments.get(id);
				const curve = curves.get(id);
				if (!segment || !curve) continue;
				const end: End = segment.startNodeId === node.id ? 'start' : 'end';
				const section = this.section(segment, sections);
				const origin = end === 'start' ? segment.startOrigin : segment.endOrigin;
				const at = shownAt(segment, curve.a, curve.b, end === 'start' ? 0 : 1);
				const off = at.shift + (origin ? dot(origin, at.normal) : 0);
				const out = end === 'start' ? at.tangent : { x: -at.tangent.x, y: -at.tangent.y };
				arms.push({
					segment,
					curve,
					end,
					out,
					n: at.normal,
					full: { lo: -section.total / 2 + off, hi: section.total / 2 + off },
					roadway: { lo: section.lo + off, hi: section.hi + off },
					half: section.total / 2 + Math.abs(off),
					walks: section.walks
				});
			}
			if (arms.length < 2) continue;
			armsAt.set(node.id, arms);
			const groups = linkGroups(arms, node.junction?.sides);
			if (groups) links.set(node.id, groups);
			else
				for (const [arm, trim] of setbacks(arms)) trims.set(`${arm.segment.id}:${arm.end}`, trim);
		}
		this.sections = sections;
		// How much of a road its node at `end` may take: half of it when the
		// far node is one where lanes find their way across (the two may meet
		// in its middle), otherwise up to the far node's setback, leaving
		// `left`.
		const roomOf = (arm: Arm, left = ROAD_LEFT) => {
			const other = arm.end === 'start' ? arm.segment.endNodeId : arm.segment.startNodeId;
			const farEnd = arm.end === 'start' ? 'end' : 'start';
			const length = curves.get(arm.segment.id)?.length ?? 0;
			return links.has(other)
				? length / 2
				: length - (trims.get(`${arm.segment.id}:${farEnd}`) ?? 0) - left;
		};
		// Roads still lying over each other where they stop (parting): the
		// junction reaches along each as far as that asks and the road has
		// room past the far node's setback, leaving the room its paint needs.
		// Rooms are read off the trims above, so this reads the same whichever
		// node comes first, and it comes before hand setbacks, so a handle's
		// shortest includes it. Each node's reaches are kept while its roads
		// and where they stop stay the same.
		const left = Math.max(ROAD_LEFT, APPROACH_PAINT);
		const reaches: [string, number][] = [];
		const parts: typeof this.parts = new Map();
		for (const [nodeId, arms] of armsAt) {
			if (links.has(nodeId)) continue;
			const keys = arms.map((a) => `${a.segment.id}:${a.end}`);
			const stops = keys.map((k) => trims.get(k)!);
			const read = arms.map((a, i) => `${keys[i]}|${madeOf.get(a.segment.id)}|${stops[i]}`).join();
			let part = this.parts.get(nodeId);
			if (part?.key !== read) part = { key: read, reach: parting(arms, stops) };
			parts.set(nodeId, part);
			part.reach.forEach((d, i) => {
				const room = Math.max(0, roomOf(arms[i], left));
				reaches.push([keys[i], Math.max(stops[i], Math.min(d, room))]);
			});
		}
		this.parts = parts;
		for (const [key, d] of reaches) trims.set(key, d);
		// Junctions of three or more: a road's setback set by hand makes the
		// junction bigger on it, never smaller than its curb corners need nor
		// past the far node's setback, leaving the road room for the paint
		// the junction lays on it (its crossing and stop line). Every automatic setback is known first,
		// so this reads the same whichever node comes first.
		this.limits.clear();
		const hand: [string, number][] = [];
		for (const [nodeId, arms] of armsAt) {
			if (links.has(nodeId)) continue;
			const set = graph.nodes.get(nodeId)?.junction?.setbacks;
			const limits = new Map<string, { min: number; max: number }>();
			for (const arm of arms) {
				const key = `${arm.segment.id}:${arm.end}`;
				const min = trims.get(key) ?? 0;
				const max = Math.max(min, roomOf(arm, left));
				limits.set(arm.segment.id, { min, max });
				const value = set?.[arm.segment.id];
				if (value !== undefined) hand.push([key, Math.min(max, Math.max(min, value))]);
			}
			this.limits.set(nodeId, limits);
		}
		for (const [key, trim] of hand) trims.set(key, trim);
		// Nodes of two sides: their connections, and the taper those need,
		// read at the node before anything is trimmed. Each side's taper (set
		// by hand, held, or half what the shifts need) is never shorter than
		// the shifts allow nor so long it runs into the road's far node, nor
		// short of where a road attached on that side gets clear of the roads it
		// joins (clearOf). Left
		// to itself the taper is the same length both sides, as long as the
		// side with least room allows; past that the other side takes what it
		// can of the rest (a short road between this node and a junction
		// leaves its lanes to ease across on the road behind).
		const linked = new Map<string, Junction>();
		const allUsed: typeof this.used = new Map();
		for (const [nodeId, groups] of links) {
			const node = graph.nodes.get(nodeId)!;
			const arms = armsAt.get(nodeId)!;
			const link = this.linkOf(nodeId, arms, groups, node.junction, curves, madeOf);
			linked.set(nodeId, link.junction);
			const lead = [groups[0][0], groups[1][0]];
			const rooms = groups.map((group) => Math.min(...group.map((arm) => roomOf(arm))));
			const shared = Math.min(...rooms);
			const limits = new Map<string, { min: number; max: number }>();
			const reach = lead.map((arm, k) => {
				const id = arm.segment.id;
				const max = Math.max(0, rooms[k]);
				const min = Math.min(link.least / 2, max);
				limits.set(id, { min, max });
				const set = node.junction?.setbacks?.[id];
				// Never short of where the roads attached on this side get clear.
				const far = (value: number) => Math.min(max, Math.max(value, link.clear[k]));
				if (set !== undefined) return { value: far(Math.max(min, set)), room: rooms[k] };
				const held = this.held?.node === nodeId ? this.held.setbacks.get(id) : undefined;
				const rest = held ?? link.need - Math.min(Math.max(0, shared), link.need / 2);
				const value = far(rest);
				return { value, room: Math.max(shared, value) };
			});
			if (groups.every((g) => g.length === 1)) this.limits.set(nodeId, limits);
			const result = linkSetbacks(lead[0], lead[1], [reach[0].value, reach[1].value]);
			const used = new Map<string, number>();
			for (const [k, group] of groups.entries()) {
				// A road too short for its far junction's setback and a taper
				// leaves no room here, but its end never reaches past the node.
				const trim = Math.min(result[k], Math.max(TAPER.THROUGH_GAP, reach[k].room));
				used.set(lead[k].segment.id, trim);
				for (const arm of group) trims.set(`${arm.segment.id}:${arm.end}`, trim);
			}
			allUsed.set(nodeId, used);
		}
		this.used = allUsed;

		const roads: Road[] = [];
		const shapeKeys = new Map<string, string>();
		// Where each road starts along its segment, and how long it is.
		const spans = new Map<string, Span>();
		for (const segment of segments) {
			const curve = curves.get(segment.id);
			if (!curve) continue;
			let d0 = trims.get(`${segment.id}:start`) ?? 0;
			let d1 = trims.get(`${segment.id}:end`) ?? 0;
			// Never trim a road away: two close junctions share what length
			// there is.
			const between = links.has(segment.startNodeId) && links.has(segment.endNodeId);
			const room = between
				? curve.length - TAPER.THROUGH_GAP
				: Math.max(curve.length - ROAD_LEFT, curve.length / 2);
			if (d0 + d1 > room) {
				const k = room / (d0 + d1);
				d0 *= k;
				d1 *= k;
			}
			// Junctions are keyed on the road's shape (numbered). Its junction
			// crossings go onto this copy below, which is kept while the stage
			// is skipped; its crosswalk bands are added in `crossed`.
			const made = madeOf.get(segment.id)!;
			const shape = this.shapeOf(segment, curve, made, d0, d1, this.carShapes);
			roads.push({ ...shape.road });
			spans.set(segment.id, { d0, length: curve.length - d0 - d1, total: curve.length });
			shapeKeys.set(segment.id, String(shape.version));
		}
		const geos = new Map<string, RoadGeo>(
			roads.map((r) => [r.id, { road: r, path: this.carShapes.get(r.id)!.path }])
		);
		const junctions = new Map<string, Junction>();
		const junctionKeys = new Map<string, string>();
		for (const [nodeId, arms] of armsAt) {
			const stored = graph.nodes.get(nodeId)!.junction;
			const key = `${arms.map((a) => shapeKeys.get(a.segment.id)).join()}|${this.json(stored)}`;
			junctionKeys.set(nodeId, key);
			// A node of two sides was read before the trims.
			let junction = linked.get(nodeId);
			if (!junction) {
				const cached = this.junctionCache.get(nodeId);
				junction =
					cached?.key === key ? cached.junction : junctionOf(nodeId, arms, stored, geos, curves);
				this.junctionCache.set(nodeId, { key, junction });
			}
			junctions.set(nodeId, junction);
		}
		for (const id of [...this.junctionCache.keys()])
			if (!armsAt.has(id) || links.has(id)) this.junctionCache.delete(id);
		for (const id of [...this.linkCache.keys()]) if (!links.has(id)) this.linkCache.delete(id);
		for (const id of [...this.wholeRoads.keys()]) if (!curves.has(id)) this.wholeRoads.delete(id);
		for (const id of [...this.carShapes.keys()]) if (!shapeKeys.has(id)) this.carShapes.delete(id);

		// Crossings: each junction's defaults, as stored edits move or switch
		// them, and those added by hand, placed on their roads.
		const arms = new Map<string, number>();
		for (const list of armsAt.values())
			for (const a of list) arms.set(`${a.segment.id}:${a.end}`, list.length);
		const shortLink = (road: string) =>
			(arms.get(`${road}:start`) ?? 0) > 2 &&
			(arms.get(`${road}:end`) ?? 0) > 2 &&
			(curves.get(road)?.length ?? Infinity) < SHORT_LINK;
		const crossings = new Map<string, NodeCrossing[]>();
		const crossingCache: typeof this.crossingCache = new Map();
		const byId = new Map(roads.map((r) => [r.id, r]));
		// Every junction, and any dead end holding a crossing of its own: a
		// node a car road ends at, so its edits are among this stage's inputs
		// (a crossing stored on a node no car road ends at is not drawn).
		const ends = new Set(segments.flatMap((s) => [s.startNodeId, s.endNodeId]));
		const holders = [
			...junctions.keys(),
			...[...ends].filter(
				(id) => !junctions.has(id) && graph.nodes.get(id)?.junction?.crossings?.length
			)
		];
		for (const nodeId of holders) {
			const junction = junctions.get(nodeId);
			const stored = graph.nodes.get(nodeId)?.junction?.crossings ?? [];
			const kept = junction
				? this.crossingsAt(nodeId, junction, geos, shortLink, junctionKeys.get(nodeId)!)
				: undefined;
			if (kept) crossingCache.set(nodeId, kept);
			const list = kept?.list ?? [];
			const all: NodeCrossing[] = [
				...list.map((d) => {
					const s = stored.find(sameCrossing(d));
					return { ...d, ...s, on: s?.on ?? d.on };
				}),
				...stored
					.filter((s) => !list.some(sameCrossing(s)))
					.map((s) => ({ ...s, on: s.on ?? true }))
			];
			for (const c of all) {
				const road = byId.get(c.road);
				const span = spans.get(c.road);
				const segment = graph.segments.get(c.road);
				if (!road || !span || !segment) continue;
				if (!c.lanes.every((id) => road.lanes.some((l) => l.id === id))) continue;
				const least = leastDepth(metWidths(graph, segment, { lanes: c.lanes }));
				const depth = crosswalkDepth(least, c.depth, span.length);
				const room = crossingRoom(depth);
				if (span.length < 2 * room) continue;
				c.place = crossingPlace(c, span, room);
				const deep = depth === CROSSING_DEPTH ? {} : { depth };
				if (c.on)
					road.crossings = [
						...(road.crossings ?? []),
						{ node: nodeId, end: c.end, at: c.place, lanes: c.lanes, ...deep }
					];
			}
			crossings.set(nodeId, all);
		}
		this.crossingCache = crossingCache;
		const built = { curves, roads, geos, spans, junctions, junctionKeys, crossings, shapeKeys };
		this.lastCars = { inputs, cars: built };
		return built;
	}

	// Crosswalk points (core/crosswalks.ts): each is drawn at its place, or
	// the nearest place the built road has room for one, as crosswalkShown
	// lays it; none on a road too short. That is the one answer for
	// where it is (`shown`, read by crosswalkAt in road-line.ts). A crosswalk
	// is as deep as crosswalkDepth in core/crosswalks.ts says, and needs room
	// for that depth along its road.
	//
	// The one stage that writes, and only node coordinates: each crosswalk
	// node and each footpath end joined to it are stored where they show
	// (its middle, the end's side), and so is each footpath end joined to a
	// road's side, on its sidewalk (joinedAt in road-line.ts), so every
	// reader of a node's place finds them there and the footpaths run to them.
	private settle(graph: Graph, cars: Cars) {
		const shown = new Map<string, ShownCrosswalk>();
		const bands: Band[] = [];
		// In the graph's order, as a reload reads it: the first of two
		// overlapping crosswalk bands on a road owns the ground they share.
		const anchored = [...graph.nodes.values()].filter((n) => n.crosswalk || n.joined);
		for (const node of anchored) {
			const c = node.crosswalk;
			const curve = c && cars.curves.get(c.road);
			const span = c && cars.spans.get(c.road);
			const shape = c && cars.geos.get(c.road);
			const segment = c && graph.segments.get(c.road);
			if (!c || !curve || !span || !shape || !segment) continue;
			const least = leastDepth(metWidths(graph, segment, { node: node.id }));
			const depth = crosswalkDepth(least, c.depth, span.length);
			const room = crossingRoom(depth);
			const at = crossingPlace({ end: 'start', at: distanceAt(curve, c.t) }, span, room);
			const here = crosswalkShown(shape, span, at, depth);
			if (!here) continue;
			shown.set(crosswalkKey(node.id, c), here);
			bands.push({ node: node.id, road: c.road, at, depth, control: c.control });
		}
		const drawn = { shown, spans: cars.spans };
		for (const node of anchored) {
			const at = node.crosswalk
				? crosswalkAt(graph, drawn, node)?.point
				: joinedAt(graph, drawn, node);
			if (at && (at.x !== node.x || at.y !== node.y)) [node.x, node.y] = [at.x, at.y];
		}
		return { shown, bands };
	}

	// The car roads with their crosswalk points' bands, keyed, and the
	// junctions they meet at as drawn. A junction's crossing nearer a
	// crosswalk point than two crosswalks keep apart (gapBetween in
	// core/crosswalks.ts) is not drawn: the point, there by hand and with any footpath joined to it, is
	// the crossing there, and takes its place at that road end (`end`,
	// crossingReach in road-model/approach.ts).
	private crossed(cars: Cars, bands: Band[]) {
		const inputs: unknown[] = [cars];
		for (const b of bands) inputs.push(b.node, b.road, b.at, b.depth, b.control);
		if (this.lastCrossed && unchanged(this.lastCrossed.inputs, inputs)) return this.lastCrossed;
		work.stages++;
		const roads = cars.roads.map((r) => ({ ...r }));
		const byId = new Map(roads.map((r) => [r.id, r]));
		for (const { node, road: id, at, depth, control } of bands) {
			const road = byId.get(id)!;
			const lanes: [string, string] = [road.lanes[0].id, road.lanes[road.lanes.length - 1].id];
			const stop = control && control !== 'none' ? { control } : {};
			// At exactly the gap, where a slide stops one, both stay.
			const clear = (c: NonNullable<Road['crossings']>[number]) =>
				c.whole || Math.abs(c.at - at) > gapBetween(depth, c.depth ?? CROSSING_DEPTH) - 1e-6;
			const under = (road.crossings ?? []).find((c) => !clear(c))?.end;
			road.crossings = [
				...(road.crossings ?? []).filter(clear),
				{ node, at, depth, lanes, whole: true, ...(under && { end: under }), ...stop }
			];
		}
		for (const road of roads) {
			const json = JSON.stringify(road.crossings ?? []);
			const known = this.roadVersions.get(road.id);
			const shape = cars.shapeKeys.get(road.id)!;
			const version =
				known?.json === json && known.shape === shape ? known.version : ++this.version;
			this.roadVersions.set(road.id, { json, shape, version });
			road.key = String(version);
		}
		for (const id of [...this.roadVersions.keys()]) if (!byId.has(id)) this.roadVersions.delete(id);

		// Junctions too close together draw as one (road-model/merge.ts). A drawn
		// junction's key holds its nodes' keys (the shapes of the roads they
		// end, the roads merged away between them included) and all it reads
		// of those roads' crossings (crossingsAtEnd in road-model/approach.ts).
		const { junctions, junctionKeys } = cars;
		const geos = new Map(roads.map((r) => [r.id, { ...cars.geos.get(r.id)!, road: r }]));
		const touching = new Map<string, { key: string; touching: boolean }>();
		const merged = effectiveJunctions(roads, [...junctions.values()], geos, (road, a, b, test) => {
			const key = `${junctionKeys.get(a.id)}|${junctionKeys.get(b.id)}`;
			let known = this.touching.get(road);
			if (known?.key !== key) known = { key, touching: test() };
			touching.set(road, known);
			return known.touching;
		});
		this.touching = touching;
		const drawn = merged.junctions.map(
			(j): DrawnJunction => ({
				...j,
				key: [
					...j.members.map((id) => junctionKeys.get(id)),
					...j.members.flatMap((id) =>
						junctions.get(id)!.ends.map((e) => {
							const { road, path } = geos.get(e.road)!;
							return crossingsAtEnd(road, path.length, e.end);
						})
					)
				].join('|')
			})
		);
		this.lastCrossed = {
			inputs,
			roads: roads.filter((r) => !merged.hidden.has(r.id)),
			geos,
			junctions: drawn
		};
		return this.lastCrossed;
	}

	// The footpaths, paved node to node and never trimmed, and each footpath
	// node's joint, off the widest footpath ending there.
	private feet(graph: Graph, segments: Segment[]) {
		const { curves, madeOf, inputs } = this.lay(graph, segments, this.footCurves);
		if (this.lastFeet && unchanged(this.lastFeet.inputs, inputs)) return this.lastFeet;
		work.stages++;
		const roads: Road[] = [];
		const geos = new Map<string, RoadGeo>();
		const nodes = new Set<string>();
		for (const segment of segments) {
			const curve = curves.get(segment.id);
			if (!curve) continue;
			const shape = this.shapeOf(segment, curve, madeOf.get(segment.id)!, 0, 0, this.footShapes);
			const road = { ...shape.road, key: String(shape.version) };
			roads.push(road);
			geos.set(road.id, { road, path: shape.path });
			nodes.add(segment.startNodeId).add(segment.endNodeId);
		}
		for (const id of [...this.footShapes.keys()]) if (!geos.has(id)) this.footShapes.delete(id);
		const joints: Joint[] = [];
		for (const id of nodes) {
			const node = graph.nodes.get(id);
			let joint: Joint | null = null;
			const ends: string[] = [];
			for (const sid of node?.connectedSegments ?? []) {
				const segment = graph.segments.get(sid);
				const curve = curves.get(sid);
				if (!segment || !curve) continue;
				ends.push(sid);
				const end: End = segment.startNodeId === id ? 'start' : 'end';
				if (segment.totalWidth > (joint?.width ?? 0)) joint = jointOf(id, segment, curve, end);
			}
			if (joint) joints.push({ ...joint, roads: ends });
		}
		this.lastFeet = { inputs, roads, geos, joints };
		return this.lastFeet;
	}
}
