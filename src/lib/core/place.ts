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
	type Junction,
	type Place,
	type Pt,
	type Road
} from '../road-model/model';
import { work } from '../road-model/work';
import { laneLayout } from './lane-template';
import { segmentEnds } from './attach';
import { GRADE_EASE, nodeHeight } from './elevation';

import type { Graph, Segment } from './graph';
import {
	crossingPlace,
	crosswalkAt,
	crosswalkKey,
	joinedAt,
	sidewalkAlong,
	sidewalkOn,
	widestAt
} from './road-line';
import type { Drawn, ShownCrosswalk, Span } from './road-line';
import { curveOf, distanceAt, headingFrom, station, pointAt, STEPS } from '../geometry/alignment';
import { crosswalkDepth, gapBetween, leastDepth, metWidths, sameCrossing } from './crosswalks';
import { type Arm, linkSetbacks, parting, setbacks, taperFor } from './setbacks';
import type { Control, JunctionCrossing, JunctionData } from './types';

type Crossings = NonNullable<Road['crossings']>;

const trimmed = new WeakMap<Road, { from: number; back: number; road: Road }>();

// Trimming changes the interval, never the alignment or the lane identities.
// A road trimmed as it was last time is the same object, so whatever was
// worked out from it still holds.
function trim(source: Road, from: number, back: number): Road {
	const last = trimmed.get(source);
	if (last?.from === from && last.back === back) return last.road;
	const { curve } = source.path;
	const road = {
		...source,
		path: { curve, from, length: curve.length - from - back },
		offset: source.offset + (source.lean ?? 0) * from,
		key: source.key + '@' + from + ':' + back
	};
	trimmed.set(source, { from, back, road });
	return road;
}

// A taper never eats the last of its road: at least this much is left beyond
// it before the road's far end (or the far node's own setback).
const ROAD_LEFT = 5;
// How many junctions away an edit can alter anything: a setback there takes room
// from the next junction, whose taper takes some from the one after.
const ALTERED = 5;
// Working those out reads up to three junctions further.
const VIEW = ALTERED + 3;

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

// Classify a curved ramp by its heading once it clears the host.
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
			const over = (u: number) => {
				const p = pointAt(curve, end === 'start' ? u : 1 - u);
				const heading = headingFrom(curve, end, u);
				return hosts.some((host) => {
					const at = host.end === 'start' ? host.curve.a : host.curve.b;
					const off = { x: p.x - at.x, y: p.y - at.y };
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
			const distance = (u: number) => {
				const d = distanceAt(curve, end === 'start' ? u : 1 - u);
				return end === 'start' ? d : curve.length - d;
			};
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
	b.sort((x, y) => Number(attached(x)) - Number(attached(y)));
	return [a, b];
}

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
	const info = endsOf(junction, roadsById);
	return { junction: solveJunction(junction, info, stored), info };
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

export function crosswalkShown(geo: Road, span: Span, at: number, depth: number) {
	if (span.length < 2 * crossingRoom(depth)) return null;
	const f = frameAt(geo.path, at);
	const across = crossSection(geo, at);
	const left = offsetPoint(f.p, f.n, across[0].left);
	const right = offsetPoint(f.p, f.n, across[across.length - 1].right);
	const point = { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 };
	return { point, normal: f.n, left, right, depth, along: at };
}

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

type Held = { node: string; setbacks: Map<string, number> };
type Band = { node: string; road: string; at: number; depth: number; control?: Control };

const unchanged = (a: unknown[], b: unknown[]) =>
	a.length === b.length && a.every((x, i) => x === b[i]);

// The last result, with what was just worked out in place of these entries.
function patch<V>(last: Map<string, V>, now: Map<string, V>, ids: string[]) {
	const out = new Map(last);
	for (const id of ids) {
		const value = now.get(id);
		if (value === undefined) out.delete(id);
		else out.set(id, value);
	}
	return out;
}

export class Network {
	private junctionCache = new Map<
		string,
		{ key: string; junction: Junction; defaults: NodeCrossing[] }
	>();
	private sources = new WeakMap<Segment, Road>();
	private crossingCache = new Map<
		string,
		{
			key: string;
			list: NodeCrossing[];
			applied: { road: string; band: NonNullable<Road['crossings']>[number] }[];
		}
	>();
	private approachesByRoad = new WeakMap<Road, Partial<Record<End, string>>>();
	private measured = new Map<
		string,
		{
			inputs: unknown[];
			arms: Arm[];
			groups: [Arm[], Arm[]] | null;
			stops: number[];
			reach: number[];
		}
	>();
	private version = 0;
	private linkCache = new Map<
		string,
		{ key: string; junction: Junction; need: number; least: number; clear: number[] }
	>();
	private lastApproaches: {
		inputs: unknown[];
		held: Held | null;
		built: Approaches;
	} | null = null;
	private lastCrossed: {
		inputs: unknown[];
		network: Approaches;
		roads: Road[];
		roadsById: Map<string, Road>;
		junctions: DrawnJunction[];
		// The junction each node is drawn in, and the roads that lie inside one.
		drawnIn: Map<string, DrawnJunction>;
		hidden: Set<string>;
	} | null = null;
	limits = new Map<string, Map<string, { min: number; max: number }>>();
	private held: Held | null = null;

	hold(nodeId: string | null) {
		this.held = nodeId ? { node: nodeId, setbacks: new Map(this.used.get(nodeId)) } : null;
	}
	private used = new Map<string, Map<string, number>>();

	// Junction edits replace the object, so its identity is a valid cache key.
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

		const { junction, info } = junctionOf(nodeId, arms, stored, roadsById, groups);
		const link = {
			key,
			junction,
			...taperFor(junction, info),
			clear: clearOf(groups, stored?.sides ?? {})
		};
		this.linkCache.set(nodeId, link);
		return link;
	}

	private crossedRoads = new WeakMap<Road, { bands: Crossings; road: Road }>();

	// The same road and crossings as last time give back the same object.
	private withCrossings(road: Road, bands: Crossings) {
		let last = this.crossedRoads.get(road);
		if (!last || !unchanged(last.bands, bands)) {
			const key = [road.key, ...bands.map((band) => this.json(band))].join('|');
			last = { bands, road: { ...road, crossings: [...bands], key } };
			this.crossedRoads.set(road, last);
		}
		return last.road;
	}

	private crossingsAt(
		graph: Graph,
		nodeId: string,
		spans: Map<string, Span>,
		shortLink: (road: string) => boolean,
		junctionKey?: string
	) {
		const defaults = this.junctionCache.get(nodeId)?.defaults ?? [];
		const key = junctionKey
			? `${junctionKey}|${defaults.map((d) => shortLink(d.road)).join()}`
			: '';
		const cached = this.crossingCache.get(nodeId);
		if (key && cached?.key === key) return cached;
		const stored = graph.nodes.get(nodeId)?.junction?.crossings ?? [];
		const list: NodeCrossing[] = [
			...defaults.map((d) => {
				const s = stored.find(sameCrossing(d));
				return { ...d, ...s, on: s?.on ?? (d.on && !shortLink(d.road)) };
			}),
			...stored
				.filter((s) => !defaults.some(sameCrossing(s)))
				.map((s) => ({ ...s, on: s.on ?? true }))
		];
		const applied = [];
		for (const c of list) {
			const span = spans.get(c.road);
			const segment = graph.segments.get(c.road);
			if (!span || !segment || !c.lanes.every((id) => segment.lanes.some((l) => l.id === id)))
				continue;
			const least = leastDepth(metWidths(graph, segment, { lanes: c.lanes }));
			const depth = crosswalkDepth(least, c.depth, span.length);
			const room = crossingRoom(depth);
			if (span.length < 2 * room) continue;
			c.place = crossingPlace(c, span, room);
			if (c.on)
				applied.push({
					road: c.road,
					band: {
						node: nodeId,
						end: c.end,
						at: c.place,
						lanes: c.lanes,
						...(depth !== CROSSING_DEPTH && { depth })
					}
				});
		}
		return { key, list, applied };
	}

	private approachKey(road: Road, end: End) {
		let keys = this.approachesByRoad.get(road);
		if (!keys) this.approachesByRoad.set(road, (keys = {}));
		return (keys[end] ??= crossingsAtEnd(road, road.path.length, end));
	}

	private lay(graph: Graph, segments: Segment[]) {
		const whole = new Map<string, Road>();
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
			const start = nodeHeight(graph, graph.nodes.get(startNodeId)!);
			const end = nodeHeight(graph, graph.nodes.get(endNodeId)!);
			const elevated = start || end ? true : undefined;
			const sloped = start !== end ? true : undefined;
			let road = this.sources.get(segment);
			if (
				!road ||
				road.path.curve !== curve ||
				road.elevated !== elevated ||
				road.sloped !== sloped ||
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
					elevated,
					sloped,
					path: { curve, from: 0, length: curve.length },
					key: String(++this.version)
				};
				this.sources.set(segment, road);
			}
			whole.set(id, road);
		}
		return whole;
	}

	// How many junctions from the nearest edit each node around it lies. Nothing if
	// roads were added, removed or attached elsewhere.
	private around(graph: Graph, inputs: unknown[]) {
		const last = this.lastApproaches;
		if (last?.inputs.length !== inputs.length) return null;
		const changed = new Set<string>();
		const each = inputs.length / graph.segments.size;
		for (let i = 0; i < inputs.length; i++) {
			if (inputs[i] === last.inputs[i]) continue;
			// Each road's inputs start with its id and the nodes at its ends.
			const at = i - (i % each);
			if (i < at + 3) return null;
			changed.add(inputs[at + 1] as string).add(inputs[at + 2] as string);
		}
		if (this.held !== last.held)
			for (const held of [this.held, last.held]) if (held) changed.add(held.node);
		const depths = new Map<string, number>();
		let ring = [...changed];
		for (let depth = 0; depth <= VIEW; depth++) {
			const next: string[] = [];
			for (const id of ring) {
				if (depths.has(id)) continue;
				depths.set(id, depth);
				for (const road of graph.nodes.get(id)?.connectedSegments ?? []) {
					const { startNodeId, endNodeId } = graph.segments.get(road)!;
					next.push(startNodeId === id ? endNodeId : startNodeId);
				}
			}
			ring = next;
		}
		return depths;
	}

	update(graph: Graph): Derived {
		const segments = [...graph.segments.values()];
		let built = this.approaches(graph, segments);
		const { shown, bands, moved } = this.settle(graph, built);
		// Anchors depend on the trimmed host. Resolve their incident ends
		// against that same frame before exposing any geometry to the editor.
		if (moved) built = this.approaches(graph, segments);
		const { roads, roadsById, junctions: drawn } = this.crossed(graph, built, bands, shown);
		const { junctions, crossings, spans } = built;
		return { place: { roads, junctions: drawn }, roadsById, junctions, crossings, spans, shown };
	}

	private approaches(graph: Graph, all: Segment[]): Approaches {
		const whole = this.lay(graph, all);
		const inputs: unknown[] = [];
		for (const s of all) {
			inputs.push(s.id, s.startNodeId, s.endNodeId, whole.get(s.id), s.startOrigin, s.endOrigin);
			for (const id of [s.startNodeId, s.endNodeId]) {
				const node = graph.nodes.get(id);
				const join = node?.joined;
				const on = join && 'crosswalk' in join && graph.nodes.get(join.crosswalk)?.crosswalk;
				inputs.push(node?.connectedSegments, node?.junction, join, on);
			}
		}
		const depths = this.around(graph, inputs);
		const last = depths && this.lastApproaches!.built;
		if (last && !depths.size) return last;
		work.stages++;
		const within = (id: string, depth: number) => !depths || depths.get(id)! <= depth;
		const nodes = [...graph.nodes.values()].filter((n) => within(n.id, VIEW));
		const segments = all.filter((s) => within(s.startNodeId, VIEW) || within(s.endNodeId, VIEW));
		work.nodes += nodes.length;
		const trims = new Map<Segment, Record<End, number>>();
		for (const segment of segments) trims.set(segment, { start: 0, end: 0 });
		const links = new Map<string, [Arm[], Arm[]]>();

		const measured: typeof this.measured = new Map();
		for (const node of nodes) {
			if (node.connectedSegments.length < 2) continue;
			const inputs: unknown[] = [node.junction?.sides];
			for (const id of node.connectedSegments) {
				const segment = graph.segments.get(id)!;
				inputs.push(
					whole.get(id),
					segment.startNodeId,
					segment.endNodeId,
					segment.startOrigin,
					segment.endOrigin
				);
			}
			let entry = this.measured.get(node.id);
			if (!entry || !unchanged(inputs, entry.inputs)) {
				const arms: Arm[] = [];
				for (const id of node.connectedSegments) {
					const segment = graph.segments.get(id);
					const curve = whole.get(id)?.path.curve;
					if (!segment || !curve) continue;
					const end: End = segment.startNodeId === node.id ? 'start' : 'end';
					const { outer, kerb, primary } = laneLayout(segment.lanes);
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
						walks:
							primary === 'pedestrian' || kerb.lo > outer.lo + 0.05 || kerb.hi < outer.hi - 0.05
					});
				}
				if (arms.length < 2) continue;
				const groups = linkGroups(arms, node.junction?.sides);
				const automatic = groups ? null : setbacks(arms);
				const stops = automatic ? arms.map((a) => automatic.get(a)!) : [];
				entry = { inputs, arms, groups, stops, reach: groups ? [] : parting(arms, stops) };
			}
			measured.set(node.id, entry);
			const { arms, groups, stops } = entry;
			if (groups) links.set(node.id, groups);
			else arms.forEach((a, i) => (trims.get(a.segment)![a.end] = stops[i]));
		}
		if (!last) this.measured = measured;
		else for (const [id, entry] of measured) this.measured.set(id, entry);

		const roomOf = (arm: Arm, left = ROAD_LEFT) => {
			const other = arm.end === 'start' ? arm.segment.endNodeId : arm.segment.startNodeId;
			const farEnd = arm.end === 'start' ? 'end' : 'start';
			const length = arm.curve.length;
			return links.has(other) ? length / 2 : length - trims.get(arm.segment)![farEnd] - left;
		};
		// Compute all automatic limits before applying overrides, independent of node order.
		const left = Math.max(ROAD_LEFT, APPROACH_PAINT);
		const reaches: [Arm, number][] = [];
		for (const { arms, stops, reach } of measured.values()) {
			reach.forEach((d, i) => {
				const arm = arms[i];
				const room = Math.max(0, roomOf(arm, left));
				if (d > stops[i] && room > stops[i]) reaches.push([arm, Math.min(d, room)]);
			});
		}
		for (const [arm, d] of reaches) trims.get(arm.segment)![arm.end] = d;
		const allLimits: typeof this.limits = new Map();
		const hand: [Arm, number][] = [];
		for (const [nodeId, { arms }] of measured) {
			if (links.has(nodeId)) continue;
			const set = graph.nodes.get(nodeId)?.junction?.setbacks;
			const limits = new Map<string, { min: number; max: number }>();
			for (const arm of arms) {
				const min = trims.get(arm.segment)![arm.end];
				const max = Math.max(min, roomOf(arm, left));
				limits.set(arm.segment.id, { min, max });
				const value = set?.[arm.segment.id];
				if (value !== undefined) hand.push([arm, Math.min(max, Math.max(min, value))]);
			}
			allLimits.set(nodeId, limits);
		}
		for (const [arm, trim] of hand) trims.get(arm.segment)![arm.end] = trim;
		// Match lanes on the untrimmed axes so a taper cannot change its own input.
		const linked = new Map<string, Junction>();
		const allUsed: typeof this.used = new Map();
		for (const [nodeId, groups] of links) {
			const node = graph.nodes.get(nodeId)!;
			const { arms } = measured.get(nodeId)!;
			const link = this.linkOf(nodeId, arms, groups, node.junction, whole);
			linked.set(nodeId, link.junction);
			const lead = [groups[0][0], groups[1][0]];
			const rooms = groups.map((group) => Math.min(...group.map((arm) => roomOf(arm))));
			const shared = Math.min(...rooms);
			const limits = new Map<string, { min: number; max: number }>();
			const ease =
				arms.length === 2 && arms.some((a) => whole.get(a.segment.id)?.sloped) ? GRADE_EASE : 0;
			const reach = lead.map((arm, k) => {
				const id = arm.segment.id;
				const max = Math.max(0, rooms[k]);
				const min = Math.min(link.least / 2, max);
				limits.set(id, { min, max });
				const set = node.junction?.setbacks?.[id];
				const far = (value: number) => Math.min(max, Math.max(value, link.clear[k]));
				if (set !== undefined) return { value: far(Math.max(min, set)), room: rooms[k] };
				const held = this.held?.node === nodeId ? this.held.setbacks.get(id) : undefined;
				const rest =
					held ?? Math.max(ease, link.need - Math.min(Math.max(0, shared), link.need / 2));
				const value = far(rest);
				return { value, room: Math.max(shared, value) };
			});
			if (groups.every((g) => g.length === 1)) allLimits.set(nodeId, limits);
			const result = linkSetbacks(lead[0], lead[1], [reach[0].value, reach[1].value]);
			const used = new Map<string, number>();
			for (const [k, group] of groups.entries()) {
				// A road too short for its far junction's setback and a taper
				// leaves no room here, but its end never reaches past the node.
				const trim = Math.min(result[k], Math.max(TAPER.THROUGH_GAP, reach[k].room));
				used.set(lead[k].segment.id, trim);
				for (const arm of group) trims.get(arm.segment)![arm.end] = trim;
			}
			allUsed.set(nodeId, used);
		}

		const roadsById = new Map<string, Road>();
		const spans = new Map<string, Span>();
		for (const segment of segments) {
			const source = whole.get(segment.id);
			if (!source) continue;
			const { curve } = source.path;
			let { start: d0, end: d1 } = trims.get(segment)!;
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
		for (const [nodeId, { arms }] of measured) {
			const stored = graph.nodes.get(nodeId)!.junction;
			const key = `${arms.map((a) => roadsById.get(a.segment.id)!.key).join()}|${this.json(stored)}`;
			junctionKeys.set(nodeId, key);
			let junction = linked.get(nodeId);
			if (!junction) {
				let cached = this.junctionCache.get(nodeId);
				if (cached?.key !== key) {
					const { junction, info } = junctionOf(nodeId, arms, stored, roadsById);
					cached = { key, junction, defaults: defaultCrossings(junction, info) };
					this.junctionCache.set(nodeId, cached);
				}
				junction = cached.junction;
			}
			junctions.set(nodeId, junction);
		}
		if (!last) {
			for (const id of [...this.junctionCache.keys()])
				if (!measured.has(id) || links.has(id)) this.junctionCache.delete(id);
			for (const id of [...this.linkCache.keys()]) if (!links.has(id)) this.linkCache.delete(id);
			for (const id of [...this.crossingCache.keys()])
				if (!graph.nodes.has(id)) this.crossingCache.delete(id);
		}
		const shortLink = (road: string) => {
			const s = graph.segments.get(road)!;
			return (
				(whole.get(road)?.path.length ?? Infinity) < SHORT_LINK &&
				(measured.get(s.startNodeId)?.arms.length ?? 0) > 2 &&
				(measured.get(s.endNodeId)?.arms.length ?? 0) > 2
			);
		};
		const crossings = new Map<string, NodeCrossing[]>();

		const holders = [...junctions.keys()];
		for (const node of nodes) {
			if (
				node.junction?.crossings?.length &&
				node.connectedSegments.length &&
				!junctions.has(node.id)
			)
				holders.push(node.id);
		}
		const crossedBy = new Map<string, Crossings>();
		for (const nodeId of holders) {
			const entry = this.crossingsAt(graph, nodeId, spans, shortLink, junctionKeys.get(nodeId));
			this.crossingCache.set(nodeId, entry);
			crossings.set(nodeId, entry.list);
			for (const { road, band } of entry.applied) {
				const list = crossedBy.get(road);
				if (list) list.push(band);
				else crossedBy.set(road, [band]);
			}
		}
		for (const [id, bands] of crossedBy)
			roadsById.set(id, this.withCrossings(roadsById.get(id)!, bands));
		let built: Approaches = { roadsById, spans, junctions, junctionKeys, crossings };
		if (last) {
			const at = nodes.map((n) => n.id).filter((id) => within(id, ALTERED));
			const roads = segments
				.filter((s) => within(s.startNodeId, ALTERED) && within(s.endNodeId, ALTERED))
				.map((s) => s.id);
			built = {
				roadsById: patch(last.roadsById, roadsById, roads),
				spans: patch(last.spans, spans, roads),
				junctions: patch(last.junctions, junctions, at),
				junctionKeys: patch(last.junctionKeys, junctionKeys, at),
				crossings: patch(last.crossings, crossings, at)
			};
			this.limits = patch(this.limits, allLimits, at);
			this.used = patch(this.used, allUsed, at);
		} else [this.limits, this.used] = [allLimits, allUsed];
		this.lastApproaches = { inputs, held: this.held, built };
		return built;
	}

	private settle(graph: Graph, network: Approaches) {
		const shown = new Map<string, ShownCrosswalk>();
		const bands: Band[] = [];
		// In the graph's order, as a reload reads it: the first of two
		// overlapping crosswalk bands on a road owns the ground they share.
		const anchored = graph.anchors.hosts().length
			? [...graph.nodes.values()].filter((n) => n.crosswalk || n.joined)
			: [];
		for (const node of anchored) {
			const c = node.crosswalk;

			const span = c && network.spans.get(c.road);
			const shape = c && network.roadsById.get(c.road);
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
		const drawn = { shown, spans: network.spans };
		let moved = false;
		for (const node of anchored) {
			const at = node.crosswalk
				? crosswalkAt(graph, drawn, node)?.point
				: joinedAt(graph, drawn, node);
			if (at && (at.x !== node.x || at.y !== node.y)) {
				[node.x, node.y] = [at.x, at.y];
				moved ||= node.connectedSegments.length > 0;
			}
		}
		return { shown, bands, moved };
	}

	private crossed(
		graph: Graph,
		network: Approaches,
		bands: Band[],
		shown: Map<string, ShownCrosswalk>
	) {
		const inputs: unknown[] = [network];
		for (const b of bands) inputs.push(b.node, b.road, b.at, b.depth, b.control);
		if (this.lastCrossed && unchanged(this.lastCrossed.inputs, inputs)) return this.lastCrossed;
		work.stages++;
		const roadsById = new Map(network.roadsById);

		for (const { node, road: id, at, depth, control } of bands) {
			let road = roadsById.get(id)!;
			if (road === network.roadsById.get(id)) {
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
		for (const id of graph.anchors.hosts()) {
			for (const node of graph.anchors.on(id)) {
				const join = node.joined;
				if (!join) continue;
				const parent = 'road' in join ? join : graph.nodes.get(join.crosswalk)?.crosswalk;
				const host = parent && network.roadsById.get(parent.road);
				if (!host || !parent) continue;
				const lane = sidewalkOn(host.lanes, join.side)?.lane.id;
				const crossing = 'crosswalk' in join ? join.crosswalk : undefined;
				const at = crossing
					? crosswalkAt(graph, { shown, spans: network.spans }, graph.nodes.get(crossing))!.along
					: sidewalkAlong(
							network.spans.get(host.id)!,
							distanceAt(host.path.curve, parent.t),
							widestAt(graph, node)
						);
				const landing = { road: host.id, lane, at, side: join.side, crosswalk: crossing };
				for (const roadId of node.connectedSegments) {
					const road = roadsById.get(roadId);
					if (!road) continue;
					const end = graph.segments.get(roadId)!.startNodeId === node.id ? 'start' : 'end';
					roadsById.set(roadId, {
						...road,
						landings: { ...road.landings, [end]: landing },
						key: road.key + '|' + end + host.key + JSON.stringify(landing)
					});
				}
			}
		}
		for (const id of new Set(bands.map((b) => b.road))) {
			const road = roadsById.get(id)!;
			road.key += '|' + JSON.stringify(road.crossings);
		}
		const { junctions, junctionKeys } = network;
		const last = this.lastCrossed;
		const endsOfRoad = (id: string) => {
			const { startNodeId, endNodeId } = graph.segments.get(id)!;
			return [startNodeId, endNodeId];
		};
		// The nodes where anything that decides what is drawn as one has changed.
		const changed = new Set<string>();
		for (const id of last?.network.junctionKeys.keys() ?? [])
			if (!junctions.has(id)) changed.add(id);
		for (const [id, key] of junctionKeys)
			if (last?.network.junctionKeys.get(id) !== key) changed.add(id);
		for (const [id, road] of roadsById) {
			// Keep unchanged surfaces stable across edits, including their render keys.
			const previous = last?.roadsById.get(id);
			if (previous && previous.key === road.key) roadsById.set(id, previous);
			else for (const node of endsOfRoad(id)) changed.add(node);
		}

		// Look again at the junctions drawn there, and at those beside them.
		const drawnIn = last?.drawnIn ?? new Map<string, DrawnJunction>();
		const hidden = last?.hidden ?? new Set<string>();
		const again = new Set<string>();
		const add = (id: string) => {
			for (const member of drawnIn.get(id)?.members ?? [id]) again.add(member);
		};
		const roadsAt = (id: string) => graph.nodes.get(id)?.connectedSegments ?? [];
		changed.forEach(add);
		for (const id of [...again]) for (const road of roadsAt(id)) endsOfRoad(road).forEach(add);
		const near = new Map([...junctions].filter(([id]) => again.has(id)));
		const between = new Set([...near.keys()].flatMap(roadsAt));
		for (const id of hidden) if (!roadsById.has(id) || between.has(id)) hidden.delete(id);
		const merged = effectiveJunctions(graph.segments, near, roadsById, between);
		for (const id of merged.hidden) hidden.add(id);
		for (const id of again) drawnIn.delete(id);
		for (const j of merged.junctions) {
			const key = [
				...j.members.map((id) => junctionKeys.get(id)),
				...j.members.flatMap((id) =>
					junctions.get(id)!.ends.map((e) => this.approachKey(roadsById.get(e.road)!, e.end))
				)
			].join('|');
			const drawn = { ...j, key };
			for (const id of j.members) drawnIn.set(id, drawn);
		}
		this.lastCrossed = {
			inputs,
			network,
			roads: [...roadsById.values()].filter((r) => !hidden.has(r.id)),
			roadsById,
			junctions: [...junctions.keys()].flatMap((id) => {
				const j = drawnIn.get(id)!;
				return j.members[0] === id ? j : [];
			}),
			drawnIn,
			hidden
		};
		return this.lastCrossed;
	}
}
