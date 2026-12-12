import { describe, expect, test } from 'bun:test';
import { watchCrossings } from '../src/lib/core/crossings';
import { Network } from '../src/lib/core/place';
import { segmentEnds } from '../src/lib/core/attach';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { readFileSync } from 'node:fs';
import { liveShape, readScene } from './model';
import { setControlPoint, type Graph } from '../src/lib/core/graph';
import type { Lane } from '../src/lib/core/types';

// What a move is refused for (watchCrossings in core/crossings.ts). In
// bend-and-road a road runs north to the bend node (0, 0) and on south-east,
// and a loose road runs from w (-60, 80) to e (60, 80).
const neighbourhood = () =>
	liveShape(JSON.parse(readFileSync('static/examples/neighbourhood.json', 'utf8')).graph);

// The check a move of `roads` begins, run on the graph built as it now is,
// as each drag frame runs it.
const watching = (graph: Graph, roads: string[]) => {
	const builder = new Network();
	let build = builder.update(graph);
	const check = watchCrossings(graph, roads, () => build);
	return (joining?: string[]) => {
		build = builder.update(graph);
		return [...check(joining)].sort();
	};
};

const moving = (scene: string, roads: string[]) => {
	const graph = liveShape(readScene(scene));
	const check = watching(graph, roads);
	const to = (id: string, x: number, y: number) => {
		Object.assign(graph.nodes.get(id)!, { x, y });
		return check();
	};
	return { graph, to };
};

describe('a refused move', () => {
	test('is a road laid across another of its kind', () => {
		const { to } = moving('bend-and-road', ['loose']);
		expect(to('e', 30, -30)).toEqual(['loose']);
		expect(to('e', 60, 60)).toEqual([]);
	});

	test('is not excused by a road that stays put passing the moved one’s end', () => {
		// A street ends 5 m short of a road, close enough that the road
		// passes over its end, and a link joins its far end to the road's.
		// Dragged bodily 18 m on, the street crosses the road.
		const lanes = createLanesFrom('street');
		const graph = liveShape({
			nodes: [
				{ id: 'w', x: -50, y: 0 },
				{ id: 'e', x: 50, y: 0 },
				{ id: 'a', x: 0, y: 60 },
				{ id: 'b', x: 0, y: 5 }
			],
			segments: [
				{ id: 'road', startNodeId: 'w', endNodeId: 'e', lanes },
				{ id: 'street', startNodeId: 'a', endNodeId: 'b', lanes },
				{ id: 'link', startNodeId: 'a', endNodeId: 'e', lanes }
			]
		});
		// The roads at the street's nodes, as a drag of its body names them.
		const check = watching(graph, ['street', 'link']);
		for (const id of ['a', 'b']) graph.nodes.get(id)!.y -= 18;
		expect(check()).toEqual(['street']);
	});

	test('is never a crossing or an overlap the roads had when the move began', () => {
		const { graph } = moving('bend-and-road', []);
		Object.assign(graph.nodes.get('e')!, { x: 30, y: -30 });
		const check = watching(graph, ['loose']);
		Object.assign(graph.nodes.get('e')!, { x: 35, y: -30 });
		expect(check()).toEqual([]);
		// segment-47 of the neighbourhood example lying 5 m into its
		// neighbour as the move begins, taken on 3 m further.
		const city = neighbourhood();
		const ends = ['node-18', 'node-21'].map((id) => city.nodes.get(id)!);
		for (const node of ends) node.y = -175;
		const along = watching(
			city,
			ends.flatMap((n) => n.connectedSegments)
		);
		for (const node of ends) node.y = -178;
		expect(along()).toEqual([]);
	});

	test('is a footpath its street carries across another', () => {
		// In the neighbourhood example, a street dragged 45 m north takes the
		// footpath ends joined to its sides along, and their paths cross
		// others; the build places those ends where the street now shows.
		const graph = neighbourhood();
		const street = graph.segments.get('segment-431')!;
		const ends = [street.startNodeId, street.endNodeId].map((id) => graph.nodes.get(id)!);
		const check = watching(
			graph,
			ends.flatMap((n) => n.connectedSegments)
		);
		for (const node of ends) node.y -= 45;
		expect(check()).toEqual(['segment-393', 'segment-395']);
	});

	test('is a road attached at the edge of one reshaped, crossing it', () => {
		// In the neighbourhood example, the ramp segment-118 leaves
		// segment-116's left edge at node-71; bending segment-116 past it
		// swings the ramp's end round with that edge, across it.
		const graph = neighbourhood();
		const road = graph.segments.get('segment-116')!;
		const check = watching(graph, [road.id]);
		const ends = segmentEnds(graph, road)!;
		setControlPoint(road, (ends.a.x + ends.b.x) / 2 - 40, (ends.a.y + ends.b.y) / 2 + 10);
		expect(check()).toEqual(['segment-116', 'segment-118']);
	});

	test('is never a car road over a footpath', () => {
		// A street laid north to south across the footpath running east from
		// (0, 0) to (40, 0).
		const { to } = moving('footpaths', ['leave-street']);
		to('leavew', 20, 20);
		expect(to('leave', 20, -20)).toEqual([]);
	});

	test('is a road end laid on another road', () => {
		// The loose road's end on the north road's line, where it would lie
		// joined to nothing.
		const { to } = moving('bend-and-road', ['loose']);
		expect(to('e', 0, -30)).toEqual(['loose']);
	});

	test('is a road laid along another of its kind', () => {
		// In the neighbourhood example, the street segment-47 from node-18
		// to node-21 runs 90 m south of its neighbour, both 11 m wide. Its
		// body dragged north lies over the neighbour's once closer than that.
		const graph = neighbourhood();
		const ends = ['node-18', 'node-21'].map((id) => graph.nodes.get(id)!);
		const check = watching(
			graph,
			ends.flatMap((n) => n.connectedSegments)
		);
		const north = (y: number) => {
			for (const node of ends) node.y = y;
			return check();
		};
		expect(north(-168)).toEqual([]);
		expect(north(-170)).toEqual(['segment-47']);
	});

	test('is a road laid exactly over another, however narrow', () => {
		// Two like roads 40 m apart, each with its control point at its
		// middle, the second dropped exactly on the first; and two 0.5 m
		// paths, the second 0.1 m off the first.
		const pair = (lanes: Lane[], cy?: number) =>
			liveShape({
				nodes: [
					{ id: 'a', x: 0, y: 0 },
					{ id: 'b', x: 100, y: 0 },
					{ id: 'c', x: 0, y: 40 },
					{ id: 'd', x: 100, y: 40 }
				],
				segments: [
					{ id: 'one', startNodeId: 'a', endNodeId: 'b', lanes, controlX: 50, controlY: cy },
					{
						id: 'two',
						startNodeId: 'c',
						endNodeId: 'd',
						lanes,
						controlX: 50,
						controlY: cy === undefined ? undefined : cy + 40
					}
				]
			});
		const drop = (graph: Graph, y: number) => {
			const check = watching(graph, ['two']);
			for (const id of ['c', 'd']) graph.nodes.get(id)!.y = y;
			const road = graph.segments.get('two')!;
			if (road.hasControlPoint) setControlPoint(road, 50, y);
			return check();
		};
		expect(drop(pair(createLanesFrom('street'), 0), 0)).toEqual(['two']);
		const thin = createLanesFrom('path').map((l) => ({ ...l, width: 0.5 }));
		expect(drop(pair(thin), 0.1)).toEqual(['two']);
	});

	test('is never a junction’s legs closing up', () => {
		// In the neighbourhood example, the legs segment-205 and
		// segment-208 leave node-118 for the avenue south of it. Their
		// avenue end slid along to 4 m from the other's, the two lie over
		// each other all the way: the junction reaches along both.
		const graph = neighbourhood();
		const end = graph.nodes.get('node-120')!;
		const check = watching(graph, end.connectedSegments);
		end.x -= 86;
		expect(check()).toEqual([]);
	});

	test('is never a footpath end held on another’s, to be made one with it', () => {
		// A 2 m path runs east from a to b, a 6 m one north from d. b
		// dragged onto d laps the wide path there until let go makes the two
		// nodes one.
		const graph = liveShape({
			nodes: [
				{ id: 'a', x: 0, y: 0 },
				{ id: 'b', x: 30, y: 0 },
				{ id: 'd', x: 40, y: 0 },
				{ id: 'e', x: 40, y: -40 }
			],
			segments: [
				{ id: 'narrow', startNodeId: 'a', endNodeId: 'b', lanes: createLanesFrom('path') },
				{
					id: 'wide',
					startNodeId: 'd',
					endNodeId: 'e',
					lanes: createLanesFrom('path').map((l) => ({ ...l, width: 6 }))
				}
			]
		});
		const check = watching(graph, ['narrow']);
		graph.nodes.get('b')!.x = 40;
		expect(check(['b', 'd'])).toEqual([]);
		expect(check()).toEqual(['narrow']);
	});

	test('is never two footpaths meeting where they share a node', () => {
		// In the neighbourhood example, the footpath segment-268 runs
		// straight on into segment-269 at node-161. Its far end, joined to
		// the street at node-98, swings with that node; the two paths lap
		// there at their joint.
		const graph = neighbourhood();
		const node = graph.nodes.get('node-98')!;
		const check = watching(graph, node.connectedSegments);
		node.x += 5;
		expect(check()).toEqual([]);
	});
});

test('a curve handle can recover from a folded preview without moving other lanes', () => {
	const graph = liveShape({
		nodes: [
			{ id: 'w', x: -10, y: 0 },
			{ id: 'e', x: 10, y: 0 }
		],
		segments: [{ id: 'arc', startNodeId: 'w', endNodeId: 'e', lanes: createLanesFrom('street') }]
	});
	const check = watching(graph, ['arc']);
	const arc = graph.segments.get('arc')!;
	setControlPoint(arc, 0, 30);
	expect(check()).toEqual(['arc']);
	setControlPoint(arc, 0, 10);
	expect(check()).toEqual([]);
});
