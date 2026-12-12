import type { Graph, Segment, Node } from './graph';
import type { Derived, NodeCrossing } from './place';
import type { JunctionCrossing } from './types';
import {
	crossingAt,
	crosswalkAt,
	crosswalkPlace,
	type Drawn,
	type Pt,
	roadAt,
	sidewalkOn,
	tAlong,
	widestAt
} from './road-line';
import { CROSSING_DEPTH, END_ROOM, SIGN_ROOM } from '../road-model/approach';
import { crosswalkCorners } from '../road-model/road';
import type { NodeDescription } from '../road-model/description';
import type { Drawing } from '../road-model/drawing';

export function addCrosswalk(graph: Graph, road: Segment, t: number) {
	const at = roadAt(graph, road, t);
	const node = graph.createNode(at?.point.x ?? 0, at?.point.y ?? 0);
	graph.anchors.set(node, { crosswalk: { road: road.id, t } });
	return node;
}

export function crosswalkNear(
	graph: Graph,
	drawn: Drawn | null,
	road: Segment,
	t: number,
	depth = CROSSING_DEPTH
) {
	const at = crosswalkPlace(graph, drawn, road, t, depth)?.along;
	if (at === undefined) return undefined;
	return graph.anchors.on(road.id).find((n) => {
		const o = n.crosswalk?.road === road.id && crosswalkAt(graph, drawn, n);
		return o && Math.abs(o.along - at) < gapBetween(o.depth, depth);
	});
}

// Which of a junction's crossings: across its road `road`, by that road's
// `end`, between sidewalks `lanes`.
type CrossingId = Pick<JunctionCrossing, 'road' | 'end' | 'lanes'>;

// What picking and outlining read of a crosswalk: `key`, telling it from
// every other, the node whose connector it opens (`node`), and `corners`
// round its stripes.
export interface PickedCrosswalk {
	key: string;
	node: string;
	corners: Pt[];
}

export interface DrawnCrosswalk extends PickedCrosswalk {
	crossing?: CrossingId;
	road: string;
	along: number;
	depth: number;
}

const drawnBy = new WeakMap<Derived, DrawnCrosswalk[]>();
// Each road's, by its sampled path (kept while its shape is) and kept while
// its key (core/place.ts) holds, so a drag frame works out only the roads
// it changed.
const drawnOn = new WeakMap<object, { key?: string; list: DrawnCrosswalk[] }>();

// Every crosswalk the build `derived` drew.
export function drawnCrosswalks(derived: Derived | null) {
	if (!derived) return [];
	const known = drawnBy.get(derived);
	if (known) return known;
	const list = derived.place.roads.flatMap((road) => {
		if (!road.crossings?.length) return [];
		const kept = drawnOn.get(road.path);
		if (kept && kept.key === road.key) return kept.list;
		const list = road.crossings.flatMap((c): DrawnCrosswalk[] => {
			const depth = c.depth ?? CROSSING_DEPTH;
			const crossing =
				c.whole || !c.end ? undefined : { road: road.id, end: c.end, lanes: c.lanes };
			const corners = crosswalkCorners(road, c.at, depth, crossing?.lanes);
			if (!c.node || !corners) return [];
			const key = crossing ? `${c.node}|${road.id}|${c.end}|${c.lanes.join()}` : c.node;
			return [{ key, node: c.node, crossing, road: road.id, along: c.at, depth, corners }];
		});
		drawnOn.set(road.path, { key: road.key, list });
		return list;
	});
	drawnBy.set(derived, list);
	return list;
}

// How narrow a crosswalk may be: as wide as the widest sidewalk or footpath
// it meets (`widths`, metWidths), or CROSSING_DEPTH where it meets none.
export const leastDepth = (widths: number[]) => Math.max(0, ...widths) || CROSSING_DEPTH;

export function crosswalkDepth(least: number, depth?: number, length = Infinity) {
	const asked = Math.max(least, depth ?? CROSSING_DEPTH);
	return Math.max(least, Math.min(asked, length - 2 * END_ROOM));
}

export function metWidths(
	graph: Graph,
	road: Segment,
	{ node, lanes }: { node?: string; lanes?: string[] } = {}
) {
	if (lanes)
		return road.lanes
			.filter((l) => l.role === 'pedestrian' && l.id && lanes.includes(l.id))
			.map((l) => l.width);
	return [
		...(['left', 'right'] as const).map((side) => sidewalkOn(road.lanes, side)?.lane.width ?? 0),
		...(node ? graph.anchors.on(node) : []).map((end) => widestAt(graph, end))
	];
}

export const gapBetween = (a: number, b: number) => (a + b) / 2 + SIGN_ROOM;

function reach(derived: Derived, cw: DrawnCrosswalk) {
	const room = (end: 'start' | 'end') => (cw.crossing?.end === end ? END_ROOM : SIGN_ROOM);
	const length = derived.spans.get(cw.road)?.length ?? 0;
	let [lo, hi] = [room('start'), length - room('end')];
	for (const o of drawnCrosswalks(derived)) {
		if (o.road !== cw.road || o.key === cw.key) continue;
		if (o.along > cw.along) hi = Math.min(hi, o.along - gapBetween(o.depth, 0));
		else lo = Math.max(lo, o.along + gapBetween(o.depth, 0));
	}
	// One drawn past a limit already (laid there, or on a road too short for
	// its room) stays where it is rather than being pushed back by a drag.
	return [Math.min(lo, cw.along - cw.depth / 2), Math.max(hi, cw.along + cw.depth / 2)];
}

// Where crosswalk `cw`, slid toward `s` metres along its road, stops.
export function slideTo(derived: Derived, cw: DrawnCrosswalk, s: number) {
	const [lo, hi] = reach(derived, cw);
	return Math.max(lo + cw.depth / 2, Math.min(hi - cw.depth / 2, s));
}

// How deep a width handle makes a crosswalk at most: a crossing, not a
// plaza. Square to its road at its middle, one much deeper would stray off
// a bend.
const MAX_DEPTH = 12;

export function sizeTo(
	derived: Derived,
	cw: DrawnCrosswalk,
	side: 1 | -1,
	s: number,
	least: number
) {
	const [lo, hi] = reach(derived, cw);
	const far = cw.along - (side * cw.depth) / 2;
	const edge = Math.max(lo, Math.min(hi, s));
	const depth = Math.min(
		Math.max(least, MAX_DEPTH, cw.depth),
		Math.max(least, side * (edge - far))
	);
	return { along: far + (side * depth) / 2, depth };
}

// Stores crosswalk `cw` as lying `along` metres along its road as built,
// `depth` deep when given: a crosswalk point's place on its road, a
// junction's crossing's distance from the junction.
export function placeCrosswalk(
	graph: Graph,
	derived: Derived,
	cw: DrawnCrosswalk,
	along: number,
	depth?: number
) {
	const node = graph.nodes.get(cw.node);
	const road = graph.segments.get(cw.road);
	const span = derived.spans.get(cw.road);
	if (!node || !road || !span) return;
	// Left where it is drawn, it stores nothing: a drag against a limit is no edit.
	const same = (a: number, b: number) => Math.abs(a - b) < 1e-6;
	if (same(along, cw.along) && (depth === undefined || same(depth, cw.depth))) return;
	const set = depth === undefined ? {} : { depth };
	if (cw.crossing)
		storeCrossing(node, cw.crossing, { at: crossingAt(cw.crossing.end, along, span), ...set });
	else if (node.crosswalk)
		graph.anchors.set(node, {
			crosswalk: { ...node.crosswalk, t: tAlong(graph, derived, road, along), ...set }
		});
}

// Takes crosswalk `cw` away: a crosswalk point goes, a junction's crossing
// is switched off.
export function removeCrosswalk(graph: Graph, cw: DrawnCrosswalk) {
	const node = graph.nodes.get(cw.node);
	if (cw.crossing) {
		if (node) storeCrossing(node, cw.crossing, { on: false });
	} else graph.deleteNode(cw.node);
}

const mouthsOf = new WeakMap<NodeDescription, PickedCrosswalk[]>();

export function mouthZebras(scene: Drawing | null) {
	return (scene?.place.junctions ?? []).flatMap((j) => {
		const d = scene!.node(j.id);
		if (!d?.crossings.length) return [];
		let list = mouthsOf.get(d);
		if (!list) {
			list = d.crossings.flatMap((c) =>
				c.body.flatMap((ring, i): PickedCrosswalk[] => {
					const edges = ring.map((p, k) => {
						const q = ring[(k + 1) % ring.length];
						return { x: q.x - p.x, y: q.y - p.y };
					});
					const edge = edges.reduce((a, b) =>
						Math.hypot(b.x, b.y) > Math.hypot(a.x, a.y) ? b : a
					);
					const l = Math.hypot(edge.x, edge.y);
					if (!l) return [];
					const [u, v] = [
						{ x: edge.x / l, y: edge.y / l },
						{ x: -edge.y / l, y: edge.x / l }
					];
					const [us, vs] = [u, v].map((a) => ring.map((p) => p.x * a.x + p.y * a.y));
					const [u0, u1] = [Math.min(...us), Math.max(...us)];
					const [v0, v1] = [Math.min(...vs), Math.max(...vs)];
					const at = (s: number, t: number) => ({ x: u.x * s + v.x * t, y: u.y * s + v.y * t });
					const corners = [at(u0, v1), at(u1, v1), at(u1, v0), at(u0, v0)];
					return [{ key: `${j.id}|${c.id}#${i}`, node: j.id, corners }];
				})
			);
			mouthsOf.set(d, list);
		}
		return list;
	});
}

export const sameCrossing = (c: CrossingId) => (x: CrossingId) =>
	x.road === c.road && x.end === c.end && x.lanes.every((l) => c.lanes.includes(l));

// Writes a junction crossing's stored edit on its node: a default one moved
// or switched, or one added by hand.
export function storeCrossing(node: Node, c: CrossingId, patch: Partial<JunctionCrossing>) {
	const stored = node.junction?.crossings ?? [];
	const same = sameCrossing(c);
	const next = stored.some(same)
		? stored.map((x) => (same(x) ? { ...x, ...patch } : x))
		: [...stored, { road: c.road, end: c.end, lanes: c.lanes, ...patch }];
	node.junction = { ...node.junction, crossings: next };
}

// Switches a junction's crossing off, or back on, keeping where it lies.
export function switchCrossing(node: Node, c: NodeCrossing) {
	storeCrossing(node, c, { on: !c.on });
}
