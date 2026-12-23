import {
	APPROACH_PAINT,
	CROSSING_DEPTH,
	crossingRoom,
	crossingsAtEnd
} from '../road-model/approach';

import type { Onward } from '../road-model/connect';
import { defaultCrossings, solveJunction, SHORT_LINK } from '../road-model/defaults';
import { endsOf } from '../road-model/ends';
import { crossSection, dot, frameAt, offsetPoint, TAPER } from '../road-model/geometry';
import { effectiveJunctions, type Stretch } from '../road-model/merge';
import {
	type DrawnJunction,
	type End,
	endKey,
	type Junction,
	laneKey,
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
import { type Arm, linkSetbacks, partedAt, reaches, taperFor } from './setbacks';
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
// Roads parting at both ends of a short one may leave it only this much.
const LEAST_LEFT = 1;
// A road between two junctions no longer than this crosses a median.
const MEDIAN = 40;
// A shorter piece of road goes into the junction beside it. One with a sign at
// its end needs room for the crossing and the line it stops at.
const PIECE = 0.5;
// How many junctions away an edit can alter anything. A setback there takes room
// from the next junction, whose taper takes some from the one after. The turn
// lanes of one more can lead there, and its crossings lie on roads to a fifth.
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

// A node where one road only carries on, with nothing of its own to draw.
function plainAt(node: { junction?: JunctionData }, [a, b]: Arm[]) {
	const same = a.end !== b.end;
	return (
		!node.junction &&
		dot(a.out, b.out) < -0.9 &&
		carriesOn(a.segment, a.end, b.segment, b.end) &&
		Math.abs(a.full.lo - (same ? b.full.lo : -b.full.hi)) < 1e-3
	);
}

const opposite = (end: End): End => (end === 'start' ? 'end' : 'start');
const farNode = ({ segment, end }: Arm) =>
	end === 'start' ? segment.endNodeId : segment.startNodeId;

// The road an arm follows, past every node where it only carries on.
interface Run {
	arms: Arm[];
	to: string;
	length: number;
}

const runOf = (arms: Arm[]): Run => ({
	arms,
	to: farNode(arms[arms.length - 1]),
	length: arms.reduce((sum, a) => sum + a.curve.length, 0)
});

type Reach = ReturnType<typeof reaches>[number];
type Ask = Pick<Reach, 'stop' | 'clear'>;

// Two junctions share what length there is between them. Each gives up the room
// that rounds its corners first, and what keeps its roads clear last.
function share(length: number, near: Ask, far: Ask) {
	const asked = near.stop + far.stop;
	const room = Math.max(length - ROAD_LEFT, length / 2);
	if (asked <= room) return [near.stop, far.stop];
	const needed = near.clear + far.clear;
	const k = Math.max(0, Math.min(1, (length - LEAST_LEFT) / (needed || 1)));
	const give = Math.max(room, needed * k);
	const t = asked > needed * k ? (give - needed * k) / (asked - needed * k) : 1;
	return [near, far].map(({ stop, clear }) => clear * k + (stop - clear * k) * t);
}

// Note the headings each lane of a run can take at the junction it leads to,
// by the lane where the run starts.
function leadOn(onward: Onward, { arms }: Run, there: Junction, exits: Arm[]) {
	const [first, last] = [arms[0], arms[arms.length - 1]];
	const { lanes } = first.segment;
	const end = opposite(last.end);
	for (const { from, to } of there.connections) {
		if (from.road !== last.segment.id || from.end !== end) continue;
		const out = exits.find((a) => a.segment.id === to.road && a.end === to.end)?.out;
		const i = last.segment.lanes.findIndex((l) => l.id === from.lane);
		const lane = lanes[first.end === last.end ? i : lanes.length - 1 - i];
		if (!out || !lane) continue;
		const key = laneKey({ road: first.segment.id, end: first.end, lane: lane.id });
		onward.set(key, [...(onward.get(key) ?? []), out]);
	}
}

// Lay two junctions' reaches along the road between them. A node within either,
// or too near it to leave a piece of road between, goes into that junction.
// Returns the roads still drawn, from the first to before the second.
function cover(
	{ arms, length }: Run,
	[near, far]: number[],
	trims: Map<Segment, Record<End, number>>,
	least: number[]
): [number, number] {
	const count = arms.length;
	if (count === 1) {
		const trim = trims.get(arms[0].segment)!;
		trim[arms[0].end] = near;
		trim[opposite(arms[0].end)] = far;
		return [0, 1];
	}
	const at = [0];
	for (const a of arms) at.push(at[at.length - 1] + a.curve.length);
	const middle = (near + length - far) / 2;
	let [first, past] = [0, count];
	for (let i = 1; i < count && at[i] <= middle; i++) {
		const { segment, end } = arms[i - 1];
		if (at[i] - trims.get(segment)![opposite(end)] - near >= least[0]) break;
		[first, near] = [i, Math.max(near, at[i])];
	}
	for (let i = count - 1; i > first && at[i] > middle; i--) {
		const { segment, end } = arms[i];
		if (length - at[i] - trims.get(segment)![end] - far >= least[1]) break;
		[past, far] = [i, Math.max(far, length - at[i])];
	}
	arms.forEach((a, i) => {
		const trim = trims.get(a.segment)!;
		if (i < first) [trim[a.end], trim[opposite(a.end)]] = [a.curve.length, 0];
		if (i >= past) [trim[a.end], trim[opposite(a.end)]] = [0, a.curve.length];
		if (i === first) trim[a.end] = near - at[i];
		if (i === past - 1) trim[opposite(a.end)] = far - (length - at[past]);
	});
	return [first, past];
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
	const parted = groups.map((group) => partedAt(group.filter((a) => !hosts.includes(a))));
	if (!groups.every((g) => g.some((a) => hosts.includes(a)))) return parted;
	return groups.map((group, k) => {
		let reach = parted[k];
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
	// A road that crosses the one the others attach to does not carry it on.
	if (mains.length === 2 && dot(mains[0].out, mains[1].out) > -0.8) return null;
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
	groups?: [Arm[], Arm[]] | null,
	onward?: Onward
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
	return { junction: solveJunction(junction, info, stored, onward), info };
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

// A junction's own crossings as edited, then those placed by hand.
const crossingList = (
	defaults: (JunctionCrossing & { on: boolean })[],
	stored: JunctionCrossing[] = []
): NodeCrossing[] => [
	...defaults.map((d) => {
		const s = stored.find(sameCrossing(d));
		return { ...d, ...s, on: s?.on ?? d.on };
	}),
	...stored.filter((s) => !defaults.some(sameCrossing(s))).map((s) => ({ ...s, on: s.on ?? true }))
];

interface Approaches {
	roadsById: Map<string, Road>;
	spans: Map<string, Span>;
	junctions: Map<string, Junction>;
	junctionKeys: Map<string, string>;
	crossings: Map<string, NodeCrossing[]>;
	// The stretch each road is part of.
	stretches: Map<string, Stretch>;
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
	// Each junction read on its own, before looking across a median.
	private soloCache: typeof this.junctionCache = new Map();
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
			plain: boolean;
			runs: Run[];
			reach: Reach[];
			painted?: { crossed: Set<string>; signed: Set<string> };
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
		const list = crossingList(
			defaults.map((d) => ({ ...d, on: d.on && !shortLink(d.road) })),
			stored
		);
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
					const far = startNodeId === id ? endNodeId : startNodeId;
					(this.measured.get(far)?.plain ? ring : next).push(far);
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
			inputs.push(s.id, s.startNodeId, s.endNodeId, whole.get(s.id));
			inputs.push(s.startOrigin, s.endOrigin, graph.anchors.has(s.id));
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
			const inputs: unknown[] = [node.junction];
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
							primary === 'pedestrian' || kerb.lo > outer.lo + 0.05 || kerb.hi < outer.hi - 0.05,
						sloped: !!whole.get(id)?.sloped
					});
				}
				if (arms.length < 2) continue;
				const groups = linkGroups(arms, node.junction?.sides);
				const plain = arms.length === 2 && plainAt(node, arms);
				entry = { inputs, arms, groups, plain, runs: [], reach: [] };
			}
			measured.set(node.id, entry);
			if (entry.groups) links.set(node.id, entry.groups);
		}
		if (!last) this.measured = measured;
		else for (const [id, entry] of measured) this.measured.set(id, entry);

		// The roads on which a junction shows a crossing or a sign.
		const painted = (id: string) => {
			const entry = this.measured.get(id);
			if (!entry || entry.groups) return;
			if (!entry.painted) {
				const stored = graph.nodes.get(id)!.junction;
				const { junction, info } = junctionOf(id, entry.arms, stored, whole);
				const list = crossingList(defaultCrossings(junction, info), stored?.crossings);
				const signed = info.filter((e) => (junction.control[e.key] ?? 'none') !== 'none');
				entry.painted = {
					crossed: new Set(list.flatMap((c) => (c.on ? c.road : []))),
					signed: new Set(signed.map((e) => e.ref.road))
				};
			}
			return entry.painted;
		};
		const plain = new Map<string, Arm[]>();
		const junctionEntries = [];
		for (const [id, { groups, arms, plain: carries }] of measured) {
			if (!groups) junctionEntries.push(measured.get(id)!);
			else if (
				carries &&
				!arms.some(
					(a) => graph.anchors.has(a.segment.id) || painted(farNode(a))?.crossed.has(a.segment.id)
				)
			)
				plain.set(id, arms);
		}
		const holds = ({ arms, to }: Run) => {
			for (let i = 1; i < arms.length; i++)
				if (!plain.get(farNode(arms[i - 1]))?.includes(arms[i])) return false;
			return !plain.has(to);
		};
		for (const entry of junctionEntries) {
			if (!entry.runs.length || !entry.runs.every(holds)) {
				entry.runs = entry.arms.map((arm) => {
					const run = [arm];
					for (let next = plain.get(farNode(arm)); next; ) {
						const on = next.find((a) => a.segment !== run[run.length - 1].segment)!;
						run.push(on);
						next = plain.get(farNode(on));
					}
					return runOf(run);
				});
				entry.reach = reaches(entry.runs.map((run) => run.arms));
			}
			entry.arms.forEach((a, i) => (trims.get(a.segment)![a.end] = entry.reach[i].least));
		}

		const roomOf = ({ arms, to, length }: Run, left = ROAD_LEFT) => {
			if (links.has(to)) return length / 2;
			const last = arms[arms.length - 1];
			return length - trims.get(last.segment)![opposite(last.end)] - left;
		};
		// Compute all automatic limits before applying overrides, independent of node order.
		const left = Math.max(ROAD_LEFT, APPROACH_PAINT);
		// Two roads can lie along each other all the way: neither goes under.
		const needOf = ({ length }: Run, { clear }: Reach) =>
			Math.min(clear, Math.max(length - left, length / 2));
		const grown: [Arm, number][] = [];
		for (const { arms, runs, reach } of junctionEntries)
			reach.forEach((own, i) => {
				if (own.stop <= own.least) return;
				const room = Math.max(own.least, roomOf(runs[i], left), needOf(runs[i], own));
				grown.push([arms[i], Math.min(own.stop, room)]);
			});
		for (const [arm, stop] of grown) trims.get(arm.segment)![arm.end] = stop;
		const allLimits: typeof this.limits = new Map();
		const hand: [Arm, number][] = [];
		for (const [nodeId, { arms, runs }] of measured) {
			if (links.has(nodeId)) continue;
			const set = graph.nodes.get(nodeId)?.junction?.setbacks;
			const limits = new Map<string, { min: number; max: number }>();
			for (const [i, arm] of arms.entries()) {
				const min = trims.get(arm.segment)![arm.end];
				const max = Math.max(min, roomOf(runs[i], left));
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
			const rooms = groups.map((group) => Math.min(...group.map((arm) => roomOf(runOf([arm])))));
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

		const stretches = new Map<string, Stretch>();
		for (const { runs, reach } of junctionEntries)
			for (const [i, run] of runs.entries()) {
				if (stretches.has(run.arms[0].segment.id)) continue;
				const last = run.arms[run.arms.length - 1];
				const other = links.has(run.to) ? undefined : measured.get(run.to);
				const back = other?.arms.findIndex((a) => a.segment === last.segment && a.end !== last.end);
				const theirs = other?.reach[back!];
				const ask = (arm: Arm, end: End, own?: Reach) => {
					const stop = trims.get(arm.segment)![end];
					return { stop, clear: own ? Math.min(stop, needOf(run, own)) : 0 };
				};
				const near = ask(run.arms[0], run.arms[0].end, reach[i]);
				const ends = share(run.length, near, ask(last, opposite(last.end), theirs));
				const nodes = [
					farNode({ ...run.arms[0], end: opposite(run.arms[0].end) }),
					...run.arms.map(farNode)
				];
				const least = [run.arms[0], last].map((arm, k) =>
					run.arms.length > 1 && painted(nodes[k && nodes.length - 1])?.signed.has(arm.segment.id)
						? APPROACH_PAINT
						: PIECE
				);
				const stretch = {
					roads: run.arms.map((a) => a.segment.id),
					nodes,
					drawn: cover(run, ends, trims, least),
					left: run.length - ends[0] - ends[1]
				};
				for (const id of stretch.roads) stretches.set(id, stretch);
			}
		const roadsById = new Map<string, Road>();
		const spans = new Map<string, Span>();
		for (const segment of segments) {
			const source = whole.get(segment.id);
			if (!source) continue;
			const { curve } = source.path;
			let { start: d0, end: d1 } = trims.get(segment)!;
			const { startNodeId: a, endNodeId: b } = segment;
			if (!stretches.has(segment.id)) {
				// Never trim a road away: two close junctions share what length
				// there is.
				const room =
					links.has(a) && links.has(b)
						? Math.max(0, curve.length - TAPER.THROUGH_GAP)
						: Math.max(curve.length - ROAD_LEFT, curve.length / 2);
				if (d0 + d1 > room) {
					const k = room / (d0 + d1);
					d0 *= k;
					d1 *= k;
				}
				stretches.set(segment.id, {
					roads: [segment.id],
					nodes: [a, b],
					drawn: [0, 1],
					left: curve.length - d0 - d1
				});
			}
			const road = trim(source, d0, d1);
			roadsById.set(segment.id, road);
			spans.set(segment.id, { d0, length: road.path.length, total: curve.length });
		}
		const junctions = new Map<string, Junction>();
		const junctionKeys = new Map<string, string>();
		const solve = (cache: typeof this.junctionCache, id: string, key: string, onward?: Onward) => {
			let cached = cache.get(id);
			if (cached?.key !== key) {
				const stored = graph.nodes.get(id)!.junction;
				const { arms } = measured.get(id)!;
				const { junction, info } = junctionOf(id, arms, stored, roadsById, null, onward);
				cached = { key, junction, defaults: defaultCrossings(junction, info) };
				cache.set(id, cached);
			}
			return cached.junction;
		};
		for (const [nodeId, { arms }] of measured) {
			const stored = graph.nodes.get(nodeId)!.junction;
			const key = `${arms.map((a) => roadsById.get(a.segment.id)!.key).join()}|${this.json(stored)}`;
			junctionKeys.set(nodeId, key);
			junctions.set(nodeId, linked.get(nodeId) ?? solve(this.soloCache, nodeId, key));
		}
		// Across a median the lanes a turn should take depend on where they lead
		// beyond it, which the far junction decides without looking back.
		const solo = new Map(junctions);
		for (const [nodeId, { groups, runs }] of measured) {
			if (groups) continue;
			const across = runs.filter(
				({ length, to }) => length < MEDIAN && !links.has(to) && solo.has(to)
			);
			if (!across.length) {
				this.junctionCache.set(nodeId, this.soloCache.get(nodeId)!);
				continue;
			}
			const onward: Onward = new Map();
			for (const run of across) leadOn(onward, run, solo.get(run.to)!, measured.get(run.to)!.arms);
			const key = [nodeId, ...across.map((run) => run.to)]
				.map((id) => this.soloCache.get(id)!.key)
				.join('>');
			junctions.set(nodeId, solve(this.junctionCache, nodeId, key, onward));
			junctionKeys.set(nodeId, key);
		}
		if (!last) {
			for (const cache of [this.soloCache, this.junctionCache])
				for (const id of [...cache.keys()])
					if (!measured.has(id) || links.has(id)) cache.delete(id);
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
		let built: Approaches = { roadsById, spans, junctions, junctionKeys, crossings, stretches };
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
				crossings: patch(last.crossings, crossings, at),
				stretches: patch(last.stretches, stretches, roads)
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
		const { junctions, junctionKeys, stretches } = network;
		const last = this.lastCrossed;
		// The nodes where anything that decides what is drawn as one has changed.
		const changed = new Set<string>();
		for (const id of last?.network.junctionKeys.keys() ?? [])
			if (!junctions.has(id)) changed.add(id);
		for (const [id, key] of junctionKeys)
			if (last?.network.junctionKeys.get(id) !== key) changed.add(id);
		for (const [id, road] of roadsById) {
			const [now, then] = [stretches.get(id)!, last?.network.stretches.get(id)];
			// Keep unchanged surfaces stable across edits, including their render keys.
			const previous = last?.roadsById.get(id);
			const kept = previous && previous.key === road.key;
			if (kept) roadsById.set(id, previous);
			if (!kept || (now !== then && JSON.stringify(now) !== JSON.stringify(then)))
				for (const node of now.nodes) changed.add(node);
		}

		// Look again at the junctions drawn there, and at those beside them.
		const drawnIn = last?.drawnIn ?? new Map<string, DrawnJunction>();
		const hidden = last?.hidden ?? new Set<string>();
		const again = new Set<string>();
		const add = (id: string) => {
			for (const member of drawnIn.get(id)?.members ?? [id]) again.add(member);
		};
		const stretchesAt = (id: string) =>
			(graph.nodes.get(id)?.connectedSegments ?? []).flatMap((road) => stretches.get(road) ?? []);
		changed.forEach(add);
		for (const id of [...again]) for (const { nodes } of stretchesAt(id)) nodes.forEach(add);
		const near = new Map([...junctions].filter(([id]) => again.has(id)));
		const between = new Set([...near.keys()].flatMap(stretchesAt));
		const merged = effectiveJunctions(between, near, roadsById);
		// A stretch can lead on to a junction left as it was, with the roads inside that.
		for (const { roads, nodes } of between)
			for (const [i, id] of roads.entries())
				if (near.has(nodes[i]) && near.has(nodes[i + 1])) hidden.delete(id);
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
