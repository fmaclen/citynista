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
import { segmentEnds } from './attach';
import { crossingPlace } from './place';
import { closestOnRoad, crosswalkAt, crosswalkKey, roadAt, roadLine } from './road-line';
import { curveOf, distanceAt } from './segment-curve';
import { CROSSING_DEPTH, crossingRoom } from '../road-model/approach';

export function addCrosswalk(graph: Graph, road: Segment, t: number) {
	const at = roadAt(graph, road, t);
	const node = graph.createNode(at?.point.x ?? 0, at?.point.y ?? 0);
	node.crosswalk = { road: road.id, t };
	return node;
}

// The crosswalk on `road` a new one `t` along it, `depth` deep, would be
// drawn on, if any. A crosswalk is drawn at the nearest place its built road
// has room for its depth (crossingRoom in road-model/approach.ts), so near a
// junction every place asked for at one depth is drawn at the same spot, a
// deeper crosswalk further from the road's end. Two crosswalks
// are too close when their bands would overlap: their drawn centres, along
// the road, less than half the one depth plus half the other apart, the
// extent road-model/road.ts gives a band. One not yet built is read where
// it would be drawn at the standard depth, moved to the nearest room just
// as the new place is, so both sides are drawn places.
export function crosswalkNear(graph: Graph, road: Segment, t: number, depth = CROSSING_DEPTH) {
	const ends = segmentEnds(graph, road);
	if (!ends) return undefined;
	const curve = curveOf(road, ends.a, ends.b);
	const span = graph.spans?.get(road.id) ?? { d0: 0, length: curve.length, total: curve.length };
	const place = (t: number, depth: number) =>
		crossingPlace({ end: 'start', at: distanceAt(curve, t) }, span, crossingRoom(depth));
	const at = place(t, depth);
	return [...graph.nodes.values()].find((n) => {
		const c = n.crosswalk;
		if (c?.road !== road.id) return false;
		const drawn = graph.shown?.get(crosswalkKey(c));
		const other = drawn?.depth ?? CROSSING_DEPTH;
		return Math.abs((drawn?.along ?? place(c.t, other)) - at) < (other + depth) / 2;
	});
}

// A footpath just laid in draw mode (`pathId`) across car roads. Wherever
// it crosses a car road's line a crosswalk point is added, or the one
// already there (crosswalkNear) is used. The footpath is cut to its pieces
// outside the road: each piece ends on a footpath node joined to the
// crosswalk's end on its side, and a path end lying within the whole width
// of the road crossed next to it leaves no piece on that side, so a path
// drawn from one sidewalk to the other leaves just the crosswalk. Nothing
// else of the road changes. Returns the pieces laid.
export function crossStreets(graph: Graph, pathId: string) {
	const path = graph.segments.get(pathId);
	if (!path || carries(path.lanes)) return [pathId];
	const line = roadLine(graph, path);
	// The crosswalks it makes are as deep as it is wide (core/place.ts).
	const depth = Math.max(CROSSING_DEPTH, path.totalWidth);
	const hits: { tPath: number; crosswalk: string; before: 'left' | 'right'; within: boolean[] }[] =
		[];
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
					crosswalkNear(graph, road, tRoad, depth) ?? addCrosswalk(graph, road, tRoad);
				const at = crosswalkAt(graph, crosswalk)!;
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
		const halves = splitSegment(graph, rest, local, cut.id);
		if (!halves) break;
		for (const [piece, side] of [
			[halves.left, hit.before],
			[halves.right, hit.before === 'left' ? 'right' : 'left']
		] as const) {
			const end = graph.createNode(0, 0);
			end.joined = { crosswalk: hit.crosswalk, side };
			const at = crosswalkAt(graph, graph.nodes.get(hit.crosswalk)!)![side];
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
