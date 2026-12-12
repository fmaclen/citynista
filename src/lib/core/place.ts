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

import { defaultCrossings, solveJunction, SHORT_LINK } from '../road-model/defaults';
import { endsOf } from '../road-model/ends';
import { crossSection, dot, frameAt, offsetPoint, TAPER } from '../road-model/geometry';
import { effectiveJunctions } from '../road-model/merge';
import {
	type DrawnJunction,
	type End,
	endKey,
	type Joint,
	type Junction,
	type Place,
	type Pt,
	type Road
} from '../road-model/model';
import { work } from '../road-model/work';
import { laneLayout } from './lane-template';
import { segmentEnds } from './attach';

import type { Graph, Segment } from './graph';
import { carries } from './lane-types';
import { crossingPlace, crosswalkAt, crosswalkKey, joinedAt } from './road-line';
import type { Drawn, ShownCrosswalk, Span } from './road-line';
import {
	type Curve,
	curveOf,
	distanceAt,
	headingFrom,
	station,
	pointAt,
	STEPS
} from '../geometry/alignment';
import { crosswalkDepth, gapBetween, leastDepth, metWidths, sameCrossing } from './crosswalks';
import { type Arm, linkSetbacks, parting, setbacks, taperFor } from './setbacks';
import type { Control, JunctionCrossing, JunctionData } from './types';

// Trimming changes the interval, never the alignment or the lane identities.
function trim(road: Road, from: number, back: number): Road {
	const { curve } = road.path;
	return {
		...road,
		path: { curve, from, length: curve.length - from - back },
		offset: road.offset + (road.lean ?? 0) * from,
		key: road.key + '@' + from + ':' + back
	};
}

// A footpath node's joint (Joint in road-model/model.ts), read off the
// widest footpath ending there: centred where its end shows, as wide as it,
// in the surface of its widest lane. Footpaths are paved node to node and
// never trimmed (only car roads are arms of a node), so the joint is all
// that fills the notch between paths meeting at an angle, or rounds off a
// path's end.
function jointOf(id: string, segment: Segment, curve: Curve, end: End): Joint {
	const at = station(segment, curve, end === 'start' ? 0 : 1).point;
	const lanes = segment.lanes;
	const widest = lanes.reduce((a, b) => (b.width > a.width ? b : a));
	const width = segment.totalWidth;

	return { id, at, width, material: widest.material, roads: [] as string[] };
}

// A taper never eats the last of its road: at least this much is left beyond
// it before the road's far end (or the far node's own setback).
const ROAD_LEFT = 5;

// Read a continuation in the same direction on both sides of its node.
export function carriesOn(a: Segment, aEnd: End, b: Segment, bEnd: End) {
	const reverse = aEnd === bEnd;
	return (
		a.lanes.length === b.lanes.length &&
		a.lanes.every((lane, i) => {
			const other = b.lanes[reverse ? b.lanes.length - 1 - i : i];
			if (
				lane.role !== other.role ||
				lane.material !== other.material ||
				lane.width !== other.width
			)
				return false;
			if (lane.role !== 'vehicle') return true;
			if (!reverse || lane.direction === 'bidirectional') return lane.direction === other.direction;
			return other.direction !== 'bidirectional' && lane.direction !== other.direction;
		})
	);
}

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

// Keep the seam and any crossing over a sidewalk inside the junction.
function clearOf(groups: [Arm[], Arm[]], attached: NonNullable<JunctionData['sides']>) {
	const hosts = groups.flat().filter((a) => !attached[a.segment.id]);
	if (!groups.every((g) => g.some((a) => hosts.includes(a)))) return [0, 0];
	return groups.map((group) => {
		let reach = 0;
		for (const arm of group) {
			if (hosts.includes(arm)) continue;
			const { curve, end } = arm;
			const half = (arm.full.hi - arm.full.lo) / 2;
			// A shallow fork needs room to pave the seam even when lane centres line up.
			reach = Math.max(reach, 2 * half * dot(arm.out, group[0].out));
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
// the roads in `roadsById`. Roads attached at an edge are anchored where their
// drawn ends lie. A node of two sides (`groups`) carries them, so its
// connections here and its drawing later sort its roads the same way.
function junctionOf(
	nodeId: string,
	arms: Arm[],
	stored: JunctionData | undefined,
	roadsById: Map<string, Road>,
	groups?: [Arm[], Arm[]]
) {
	const ends = arms.map((a) => ({ road: a.segment.id, end: a.end }));
	const junction: Junction = {
		id: nodeId,
		ends,
		connections: [],
		priority: [],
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
			const { curve } = a;
			if (sides.includes(key)) junction.anchors[key] = a.end === 'start' ? curve.a : curve.b;
		}
	}
	return solveJunction(junction, roadsById, stored);
}

export interface Derived extends Drawn {
	place: Place;
	// Every road, merged away or not, with its sampled path.
	roadsById: Map<string, Road>;
	// Each node's junction, by node id.
	junctions: Map<string, Junction>;
	// Each node's crossings, defaults and hand-placed alike.
	crossings: Map<string, NodeCrossing[]>;
}

// How a crosswalk point `depth` deep, `at` metres along its built road
// (`geo`, spanning `span`), is drawn: square across the road's whole width
// there. Null on a road too short to have room for it (crossingRoom in
// road-model/approach.ts).
export function crosswalkShown(geo: Road, span: Span, at: number, depth: number) {
	if (span.length < 2 * crossingRoom(depth)) return null;
	const f = frameAt(geo.path, at);
	const across = crossSection(geo, at);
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

interface Approaches {
	roadsById: Map<string, Road>;
	spans: Map<string, Span>;
	junctions: Map<string, Junction>;
	junctionKeys: Map<string, string>;
	crossings: Map<string, NodeCrossing[]>;
}

// Where a crosswalk point is drawn along its road, as the road lays its band.
type Band = { node: string; road: string; at: number; depth: number; control?: Control };

// Whether two stages' inputs are the same, item by item.
const unchanged = (a: unknown[], b: unknown[]) =>
	a.length === b.length && a.every((x, i) => x === b[i]);

export class PlaceBuilder {
	private junctionCache = new Map<string, { key: string; junction: Junction }>();
	// One immutable section and one measured curve per road, shared by
	// previews, untrimmed junction approaches, street surfaces and paths.

	private sources = new WeakMap<Segment, Road>();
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
	// Each node of two sides' junction, read off its whole roads, with the
	// taper its connections' shifts need, the shortest it may be set to, and
	// how far it reaches along each side at least (clearOf). Kept while those
	// roads and the node's stored edits stay the same.
	private linkCache = new Map<
		string,
		{ key: string; junction: Junction; need: number; least: number; clear: number[] }
	>();
	// Each stage's last output, kept while what it read stays the same.
	private lastApproaches: { inputs: unknown[]; built: Approaches } | null = null;
	private lastFeet: {
		inputs: unknown[];
		roads: Road[];
		roadsById: Map<string, Road>;
		joints: Joint[];
	} | null = null;
	private lastCrossed: {
		inputs: unknown[];
		roads: Road[];
		roadsById: Map<string, Road>;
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
		roadsById: Map<string, Road>
	) {
		const key = arms.map((a) => roadsById.get(a.segment.id)!.key).join() + '|' + this.json(stored);
		const cached = this.linkCache.get(nodeId);
		if (cached?.key === key) return cached;

		const junction = junctionOf(nodeId, arms, stored, roadsById, groups);
		const link = {
			key,
			junction,
			...taperFor(junction, roadsById),
			clear: clearOf(groups, stored?.sides ?? {})
		};
		this.linkCache.set(nodeId, link);
		return link;
	}

	private crossingsAt(
		nodeId: string,
		junction: Junction,
		roadsById: Map<string, Road>,
		shortLink: (road: string) => boolean,
		junctionKey: string
	) {
		const key = `${junctionKey}|${junction.ends.map((e) => shortLink(e.road)).join()}`;
		const cached = this.crossingCache.get(nodeId);
		if (cached?.key === key) return cached;
		const list: NodeCrossing[] = defaultCrossings(
			junction,
			endsOf(junction, roadsById),
			shortLink
		).map((d) => ({ road: d.end.ref.road, end: d.end.ref.end, lanes: d.lanes, on: d.on }));
		return { key, list };
	}

	private lay(graph: Graph, segments: Segment[]) {
		const whole = new Map<string, Road>();
		const inputs: unknown[] = [];
		for (const segment of segments) {
			if (segment.startNodeId === segment.endNodeId) continue;
			const ends = segmentEnds(graph, segment);
			if (!ends) continue;
			const curve = curveOf(segment, ends.a, ends.b);
			const {
				lanes,
				offsetStart: offset,
				offsetEnd,
				id,
				alignmentId,
				startNodeId,
				endNodeId
			} = segment;
			const lean = (offsetEnd - offset) / (curve.length || 1);
			let road = this.sources.get(segment);
			if (
				!road ||
				road.path.curve !== curve ||
				road.lanes !== lanes ||
				road.offset !== offset ||
				road.lean !== lean ||
				road.alignmentId !== alignmentId
			) {
				road = {
					id,
					alignmentId,
					lanes,
					offset,
					lean,
					path: { curve, from: 0, length: curve.length },
					key: String(++this.version)
				};
				this.sources.set(segment, road);
			}
			whole.set(id, road);
			inputs.push(road, startNodeId, endNodeId);
		}
		return { whole, inputs };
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
		const built = this.approaches(graph, carRoads);
		const { shown, bands } = this.settle(graph, built);
		const crossed = this.crossed(built, bands);
		const paths = this.joinedPaths(graph, footpaths);
		const place: Place = {
			roads: [...crossed.roads, ...paths.roads],
			junctions: crossed.junctions,
			joints: paths.joints
		};
		const roadsById = new Map([...crossed.roadsById, ...paths.roadsById]);
		const { junctions, crossings, spans } = built;
		return { place, roadsById, junctions, crossings, spans, shown };
	}

	// The car roads, each trimmed back from its nodes, and the junctions
	// they meet at. Only car roads are arms of a node, so a footpath node is
	// no junction.
	private approaches(graph: Graph, segments: Segment[]): Approaches {
		const { whole, inputs } = this.lay(graph, segments);
		for (const s of segments)
			inputs.push(graph.nodes.get(s.startNodeId)?.junction, graph.nodes.get(s.endNodeId)?.junction);
		inputs.push(this.held);
		if (this.lastApproaches && unchanged(this.lastApproaches.inputs, inputs))
			return this.lastApproaches.built;
		work.stages++;
		// Setbacks per segment end.
		const trims = new Map<string, number>();
		const armsAt = new Map<string, Arm[]>();
		// Nodes where lanes find their way across from one side to the other:
		// two roads, or roads attached at an edge with the ones they join.
		const links = new Map<string, [Arm[], Arm[]]>();

		for (const node of graph.nodes.values()) {
			const arms: Arm[] = [];
			for (const id of node.connectedSegments) {
				const segment = graph.segments.get(id);
				const curve = whole.get(id)?.path.curve;
				if (!segment || !curve) continue;
				const end: End = segment.startNodeId === node.id ? 'start' : 'end';
				const { outer, kerb } = laneLayout(segment.lanes);
				const origin = end === 'start' ? segment.startOrigin : segment.endOrigin;
				const at = station(segment, curve, end === 'start' ? 0 : 1);
				const off = at.shift + (origin ? dot(origin, at.normal) : 0);
				const out = end === 'start' ? at.tangent : { x: -at.tangent.x, y: -at.tangent.y };
				arms.push({
					segment,
					curve,
					end,
					out,
					n: at.normal,
					full: { lo: outer.lo + off, hi: outer.hi + off },
					roadway: { lo: kerb.lo + off, hi: kerb.hi + off },
					half: outer.hi + Math.abs(off),
					walks: kerb.lo > outer.lo + 0.05 || kerb.hi < outer.hi - 0.05
				});
			}
			if (arms.length < 2) continue;
			armsAt.set(node.id, arms);
			const groups = linkGroups(arms, node.junction?.sides);
			if (groups) links.set(node.id, groups);
			else
				for (const [arm, trim] of setbacks(arms)) trims.set(`${arm.segment.id}:${arm.end}`, trim);
		}

		// How much of a road its node at `end` may take: half of it when the
		// far node is one where lanes find their way across (the two may meet
		// in its middle), otherwise up to the far node's setback, leaving
		// `left`.
		const roomOf = (arm: Arm, left = ROAD_LEFT) => {
			const other = arm.end === 'start' ? arm.segment.endNodeId : arm.segment.startNodeId;
			const farEnd = arm.end === 'start' ? 'end' : 'start';
			const length = arm.curve.length;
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
			const read = arms
				.map((a, i) => `${keys[i]}|${whole.get(a.segment.id)!.key}|${stops[i]}`)
				.join();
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
			const link = this.linkOf(nodeId, arms, groups, node.junction, whole);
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

		const roadsById = new Map<string, Road>();
		// Where each road starts along its segment, and how long it is.
		const spans = new Map<string, Span>();
		for (const segment of segments) {
			const source = whole.get(segment.id);
			if (!source) continue;
			const { curve } = source.path;
			let d0 = trims.get(`${segment.id}:start`) ?? 0;
			let d1 = trims.get(`${segment.id}:end`) ?? 0;
			// Never trim a road away: two close junctions share what length
			// there is.
			const between = links.has(segment.startNodeId) && links.has(segment.endNodeId);
			const room = between
				? Math.max(0, curve.length - TAPER.THROUGH_GAP)
				: Math.max(curve.length - ROAD_LEFT, curve.length / 2);
			if (d0 + d1 > room) {
				const k = room / (d0 + d1);
				d0 *= k;
				d1 *= k;
			}
			const road = trim(source, d0, d1);
			roadsById.set(segment.id, road);
			spans.set(segment.id, { d0, length: road.path.length, total: curve.length });
		}
		const junctions = new Map<string, Junction>();
		const junctionKeys = new Map<string, string>();
		for (const [nodeId, arms] of armsAt) {
			const stored = graph.nodes.get(nodeId)!.junction;
			const key = `${arms.map((a) => roadsById.get(a.segment.id)!.key).join()}|${this.json(stored)}`;
			junctionKeys.set(nodeId, key);
			// A node of two sides was read before the trims.
			let junction = linked.get(nodeId);
			if (!junction) {
				const cached = this.junctionCache.get(nodeId);
				junction =
					cached?.key === key ? cached.junction : junctionOf(nodeId, arms, stored, roadsById);
				this.junctionCache.set(nodeId, { key, junction });
			}
			junctions.set(nodeId, junction);
		}
		for (const id of [...this.junctionCache.keys()])
			if (!armsAt.has(id) || links.has(id)) this.junctionCache.delete(id);
		for (const id of [...this.linkCache.keys()]) if (!links.has(id)) this.linkCache.delete(id);
		// Crossings: each junction's defaults, as stored edits move or switch
		// them, and those added by hand, placed on their roads.
		const arms = new Map<string, number>();
		for (const list of armsAt.values())
			for (const a of list) arms.set(`${a.segment.id}:${a.end}`, list.length);
		const shortLink = (road: string) =>
			(arms.get(`${road}:start`) ?? 0) > 2 &&
			(arms.get(`${road}:end`) ?? 0) > 2 &&
			(whole.get(road)?.path.length ?? Infinity) < SHORT_LINK;
		const crossings = new Map<string, NodeCrossing[]>();
		const crossingCache: typeof this.crossingCache = new Map();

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
				? this.crossingsAt(nodeId, junction, roadsById, shortLink, junctionKeys.get(nodeId)!)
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
				const road = roadsById.get(c.road);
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
		for (const road of roadsById.values()) {
			if (road.crossings) road.key += '|' + JSON.stringify(road.crossings);
		}
		const built = { roadsById, spans, junctions, junctionKeys, crossings };
		this.lastApproaches = { inputs, built };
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
	private settle(graph: Graph, cars: Approaches) {
		const shown = new Map<string, ShownCrosswalk>();
		const bands: Band[] = [];
		// In the graph's order, as a reload reads it: the first of two
		// overlapping crosswalk bands on a road owns the ground they share.
		const anchored = [...graph.nodes.values()].filter((n) => n.crosswalk || n.joined);
		for (const node of anchored) {
			const c = node.crosswalk;

			const span = c && cars.spans.get(c.road);
			const shape = c && cars.roadsById.get(c.road);
			const segment = c && graph.segments.get(c.road);
			if (!c || !span || !shape || !segment) continue;
			const { curve } = shape.path;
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
	private crossed(cars: Approaches, bands: Band[]) {
		const inputs: unknown[] = [cars];
		for (const b of bands) inputs.push(b.node, b.road, b.at, b.depth, b.control);
		if (this.lastCrossed && unchanged(this.lastCrossed.inputs, inputs)) return this.lastCrossed;
		work.stages++;
		const roadsById = new Map(cars.roadsById);

		for (const { node, road: id, at, depth, control } of bands) {
			let road = roadsById.get(id)!;
			if (road === cars.roadsById.get(id)) {
				road = { ...road };
				roadsById.set(id, road);
			}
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
		// Untouched roads keep both their object and key when a crosswalk slides.
		for (const [id, road] of roadsById) {
			if (road !== cars.roadsById.get(id)) road.key += '|' + JSON.stringify(road.crossings);
		}
		const roads = [...roadsById.values()];

		// Junctions too close together draw as one (road-model/merge.ts). A drawn
		// junction's key holds its nodes' keys (the shapes of the roads they
		// end, the roads merged away between them included) and all it reads
		// of those roads' crossings (crossingsAtEnd in road-model/approach.ts).
		const { junctions, junctionKeys } = cars;

		const touching = new Map<string, { key: string; touching: boolean }>();
		const merged = effectiveJunctions(
			roads,
			[...junctions.values()],
			roadsById,
			(road, a, b, test) => {
				const key = `${junctionKeys.get(a.id)}|${junctionKeys.get(b.id)}`;
				let known = this.touching.get(road);
				if (known?.key !== key) known = { key, touching: test() };
				touching.set(road, known);
				return known.touching;
			}
		);
		this.touching = touching;
		const drawn = merged.junctions.map(
			(j): DrawnJunction => ({
				...j,
				key: [
					...j.members.map((id) => junctionKeys.get(id)),
					...j.members.flatMap((id) =>
						junctions.get(id)!.ends.map((e) => {
							const road = roadsById.get(e.road)!;
							const { path } = road;
							return crossingsAtEnd(road, path.length, e.end);
						})
					)
				].join('|')
			})
		);
		this.lastCrossed = {
			inputs,
			roads: roads.filter((r) => !merged.hidden.has(r.id)),
			roadsById,
			junctions: drawn
		};
		return this.lastCrossed;
	}

	// The footpaths, paved node to node and never trimmed, and each footpath
	// node's joint, off the widest footpath ending there.
	private joinedPaths(graph: Graph, segments: Segment[]) {
		const { whole: roadsById, inputs } = this.lay(graph, segments);
		if (this.lastFeet && unchanged(this.lastFeet.inputs, inputs)) return this.lastFeet;
		work.stages++;
		const roads = [...roadsById.values()];
		const nodes = new Set(segments.flatMap((s) => [s.startNodeId, s.endNodeId]));
		const joints: Joint[] = [];
		for (const id of nodes) {
			const node = graph.nodes.get(id);
			let joint: Joint | null = null;
			const ends: string[] = [];
			for (const sid of node?.connectedSegments ?? []) {
				const segment = graph.segments.get(sid);
				const curve = roadsById.get(sid)?.path.curve;
				if (!segment || !curve) continue;
				ends.push(sid);
				const end: End = segment.startNodeId === id ? 'start' : 'end';
				if (segment.totalWidth > (joint?.width ?? 0)) joint = jointOf(id, segment, curve, end);
			}
			if (joint) joints.push({ ...joint, roads: ends });
		}
		this.lastFeet = { inputs, roads, roadsById, joints };
		return this.lastFeet;
	}
}
