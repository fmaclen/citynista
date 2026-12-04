// Crosswalk points: a crosswalk is a node lying on one car road without
// cutting it, there because the user put it there. It holds no segment, so
// it belongs to neither network's nodes, and records its road and how far
// along it sits (NodeData's `crosswalk`), following every edit of the road;
// nothing about the road's lanes, tapers or junctions changes for it. It is drawn square across
// the whole road there, or at the nearest place the road has room for it
// (core/place.ts, road-model/road.ts), and that drawn place is where every
// editing path finds it (crosswalkAt in road-line.ts, and the node's own
// coordinates, which the build keeps there). A footpath end joined to it
// (`joined`) lies on its end on one side, wherever the road goes, the build
// storing it there too.

import type { Graph } from './graph.svelte';
import type { Segment } from './segment.svelte';
import { intersectLineSegments, splitSegment } from './crossings';
import { carries } from './lane-types';
import type { Node } from './node.svelte';
import type { Derived, NodeCrossing } from './place';
import type { JunctionCrossing } from './types';
import {
	closestOnRoad,
	crossingAt,
	crosswalkAt,
	crosswalkPlace,
	type Drawn,
	type Pt,
	roadAt,
	roadLine,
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
	node.crosswalk = { road: road.id, t };
	return node;
}

// The crosswalk on `road` a new one `t` along it, `depth` deep, would be drawn
// on, if any, as `drawn` built it. A crosswalk is drawn at the nearest place
// its built road has room for its depth (crosswalkPlace in road-line.ts), so
// near a junction every place asked for at one depth is drawn at the same spot,
// a deeper crosswalk further from the road's end. Two crosswalks are too close
// when their drawn centres, along the road, are nearer than gapBetween. Each
// one there is read where it is drawn (crosswalkAt in road-line.ts), so both
// sides are drawn places.
export function crosswalkNear(
	graph: Graph,
	drawn: Drawn | null,
	road: Segment,
	t: number,
	depth = CROSSING_DEPTH
) {
	const at = crosswalkPlace(graph, drawn, road, t, depth)?.along;
	if (at === undefined) return undefined;
	return [...graph.nodes.values()].find((n) => {
		const o = n.crosswalk?.road === road.id && crosswalkAt(graph, drawn, n);
		return o && Math.abs(o.along - at) < gapBetween(o.depth, depth);
	});
}

// A footpath just laid in draw mode (`pathId`) across car roads. Wherever
// it crosses a car road's line a crosswalk point is added, or the one
// already there (crosswalkNear) is used. The footpath is cut to its pieces
// outside the road: each piece ends on a footpath node joined to the
// crosswalk's end on its side, and a path end lying within the whole width
// of the road crossed next to it leaves no piece on that side, so a path
// drawn from one sidewalk to the other leaves just the crosswalk. Nothing
// else of the road changes. Crosswalks already there are read as `drawn`
// built them.
// Returns the pieces laid.
export function crossStreets(graph: Graph, drawn: Drawn | null, pathId: string) {
	const path = graph.segments.get(pathId);
	if (!path || carries(path.lanes)) return [pathId];
	const line = roadLine(graph, path);
	const hits: { tPath: number; crosswalk: string; before: 'left' | 'right'; within: boolean[] }[] =
		[];
	// The crosswalks it makes are drawn at least as deep as it is wide.
	const depthOver = (road: Segment) =>
		crosswalkDepth(leastDepth([...metWidths(graph, road), path.totalWidth]));
	for (const road of graph.segments.values()) {
		if (!carries(road.lanes)) continue;
		const other = roadLine(graph, road);
		if (!other.length) continue;
		const within = [line[0], line[line.length - 1]].map(
			(p) => closestOnRoad(graph, road, p.x, p.y).distance < road.totalWidth / 2
		);
		for (let i = 1; i < line.length; i++)
			for (let j = 1; j < other.length; j++) {
				const hit = intersectLineSegments(line[i - 1], line[i], other[j - 1], other[j]);
				if (!hit) continue;
				const tRoad = other[j - 1].t + (other[j].t - other[j - 1].t) * hit.v;
				const tPath = line[i - 1].t + (line[i].t - line[i - 1].t) * hit.u;
				const crosswalk =
					crosswalkNear(graph, drawn, road, tRoad, depthOver(road)) ??
					addCrosswalk(graph, road, tRoad);
				const at = crosswalkAt(graph, drawn, crosswalk)!;
				const ahead = roadAt(graph, path, tPath)!.tangent;
				// The piece before the crossing lies back along the path.
				const before = at.normal.x * ahead.x + at.normal.y * ahead.y < 0 ? 'right' : 'left';
				if (!hits.some((h) => h.crosswalk === crosswalk.id))
					hits.push({ tPath, crosswalk: crosswalk.id, before, within });
			}
	}
	if (!hits.length) return [pathId];
	hits.sort((a, b) => a.tPath - b.tPath);
	// Cut at each crossing in turn, the piece beyond it ending and the next
	// starting on nodes joined to the crosswalk's two ends.
	const pieces: Segment[] = [];
	let rest = path;
	let done = 0;
	for (const hit of hits) {
		const local = (hit.tPath - done) / (1 - done);
		const cut = graph.createNode(0, 0);
		const halves = splitSegment(graph, drawn, rest, local, cut.id);
		if (!halves) break;
		for (const [piece, side] of [
			[halves.left, hit.before],
			[halves.right, hit.before === 'left' ? 'right' : 'left']
		] as const) {
			const end = graph.createNode(0, 0);
			end.joined = { crosswalk: hit.crosswalk, side };
			const at = crosswalkAt(graph, drawn, graph.nodes.get(hit.crosswalk)!)![side];
			[end.x, end.y] = [at.x, at.y];
			graph.reattach(piece.id, cut.id, end.id);
		}
		graph.deleteNode(cut.id);
		pieces.push(halves.left);
		rest = halves.right;
		done = hit.tPath;
	}
	pieces.push(rest);
	const drop = [hits[0].within[0] && pieces[0], hits[hits.length - 1].within[1] && rest];
	for (const piece of drop) {
		if (!piece) continue;
		graph.deleteSegment(piece.id);
		for (const id of [piece.startNodeId, piece.endNodeId])
			if (graph.nodes.get(id)?.connectedSegments.length === 0) graph.deleteNode(id);
	}
	return pieces.filter((piece) => !drop.includes(piece)).map((piece) => piece.id);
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

// A crosswalk as drawn, either kind alike, which is all selecting,
// outlining, sliding, sizing and deleting one read: a crosswalk point
// (`node`, its node) or a junction's crossing (`node`, the junction's;
// `crossing`, which). It lies across car road `road`, its middle `along`
// metres along the road as built, `depth` deep, and `corners` go round its
// stripes from curb to curb, square to the road at its middle.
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
		const geo = derived.geos.get(road.id);
		if (!geo || !road.crossings?.length) return [];
		const kept = drawnOn.get(geo.path);
		if (kept && kept.key === road.key) return kept.list;
		const list = road.crossings.flatMap((c): DrawnCrosswalk[] => {
			const depth = c.depth ?? CROSSING_DEPTH;
			const crossing =
				c.whole || !c.end ? undefined : { road: road.id, end: c.end, lanes: c.lanes };
			const corners = crosswalkCorners(geo.road, geo.path, c.at, depth, crossing?.lanes);
			if (!c.node || !corners) return [];
			const key = crossing ? `${c.node}|${road.id}|${c.end}|${c.lanes.join()}` : c.node;
			return [{ key, node: c.node, crossing, road: road.id, along: c.at, depth, corners }];
		});
		drawnOn.set(geo.path, { key: road.key, list });
		return list;
	});
	drawnBy.set(derived, list);
	return list;
}

// How narrow a crosswalk may be: as wide as the widest sidewalk or footpath
// it meets (`widths`, metWidths), or CROSSING_DEPTH where it meets none.
export const leastDepth = (widths: number[]) => Math.max(0, ...widths) || CROSSING_DEPTH;

// How deep a crosswalk at least `least` deep is drawn: as deep as set
// (`depth`), or unset CROSSING_DEPTH, but never under `least`, and on a
// road `length` long no deeper than the road has room for (END_ROOM in
// road-model/approach.ts at either end).
export function crosswalkDepth(least: number, depth?: number, length = Infinity) {
	const asked = Math.max(least, depth ?? CROSSING_DEPTH);
	return Math.max(least, Math.min(asked, length - 2 * END_ROOM));
}

// The widths of the sidewalks and footpaths a crosswalk across `road`
// meets: a junction's crossing, the two sidewalks it runs between
// (`lanes`); a crosswalk point, the road's outermost sidewalks (sidewalkOn
// in road-line.ts) and the footpaths joined to its ends (`node`, its node).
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

// How far apart the middles of two crosswalks `a` and `b` deep stay at
// least: half of each and a sign's room between them (SIGN_ROOM), so the
// stop line or give-way teeth one keeps behind it never lie on the other.
// With `b` 0, how near another's band comes to the middle of one `a` deep.
export const gapBetween = (a: number, b: number) => (a + b) / 2 + SIGN_ROOM;

// How far along its road crosswalk `cw`'s edges may reach: a sign's room
// short of either end of the road, but for the end of a junction's own
// crossing, which comes as near its junction as any crossing does
// (END_ROOM), the sign there standing behind it; and the gap short of every
// other crosswalk drawn on the road (gapBetween).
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

// Crosswalk `cw` with its edge on `side` (1 ahead along its road, -1
// behind) drawn toward `s` metres along it, the other edge staying put: its
// middle and depth, never narrower than `least`, nor deeper than MAX_DEPTH
// (or than it already is), nor past its reach.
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
		node.crosswalk = { ...node.crosswalk, t: tAlong(graph, derived, road, along), ...set };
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

// Each junction's mouth zebras, as `scene` draws them: where its corner
// sidewalk crosses the mouth of a road with no sidewalk of its own, or a
// sidewalk carried across a node is cut by lanes (crossingOver in
// road-model/corners.ts). Each lies where its sidewalk does, so it is picked
// and outlined as any crosswalk is but never slid, sized or deleted: each
// piece of its stripes (one either side of a median) a rectangle square to
// that piece's longest edge. Kept while its junction's description is.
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
