import { describe, expect, test } from 'bun:test';
import { watchCrossings } from '../src/lib/core/crossings';
import { Network } from '../src/lib/core/place';
import { segmentEnds } from '../src/lib/core/attach';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { neighbourhood, liveShape, readScene } from './model';
import { setControlPoint, type Graph } from '../src/lib/core/graph';
import type { Lane } from '../src/lib/core/types';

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
		const city = liveShape(neighbourhood());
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
		const graph = liveShape(neighbourhood());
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
		const graph = liveShape(neighbourhood());
		const road = graph.segments.get('segment-116')!;
		const check = watching(graph, [road.id]);
		const ends = segmentEnds(graph, road)!;
		setControlPoint(road, (ends.a.x + ends.b.x) / 2 - 40, (ends.a.y + ends.b.y) / 2 + 10);
		expect(check()).toEqual(['segment-116', 'segment-118']);
	});

	test('is never a car road over a footpath', () => {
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
		const graph = liveShape(neighbourhood());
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

	test('catches an overlap at a bend between two sampled points', () => {
		// The bend reaches y = 0 halfway between samples at y = 0.5.
		const lanes = createLanesFrom('path').map((lane) => ({ ...lane, width: 2 }));
		const graph = liveShape({
			nodes: [
				{ id: 'a', x: -2080, y: 2112.5 },
				{ id: 'b', x: 2016, y: 1984.5 },
				{ id: 'c', x: -20, y: -31.33 },
				{ id: 'd', x: 0, y: -11.33 }
			],
			segments: [
				{ id: 'bend', startNodeId: 'a', endNodeId: 'b', lanes, controlX: -32, controlY: -2047.5 },
				{ id: 'loose', startNodeId: 'c', endNodeId: 'd', lanes }
			]
		});
		const check = watching(graph, ['loose']);
		for (const id of ['c', 'd']) graph.nodes.get(id)!.y += 10;
		expect(check()).toEqual(['loose']);
	});

	test('is a road laid exactly over another, however narrow', () => {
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
		const graph = liveShape(neighbourhood());
		const end = graph.nodes.get('node-120')!;
		const check = watching(graph, end.connectedSegments);
		end.x -= 86;
		expect(check()).toEqual([]);
	});

	test('is never a footpath end held on another’s, to be made one with it', () => {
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
		const graph = liveShape(neighbourhood());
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
