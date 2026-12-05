import { describe, expect, test } from 'bun:test';
import { watchCrossings } from '../src/lib/core/crossings';
import { PlaceBuilder } from '../src/lib/core/place';
import { segmentEnds } from '../src/lib/core/attach';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { readFileSync } from 'node:fs';
import { liveShape, readScene } from './model';

// What a move is refused for (watchCrossings in core/crossings.ts). In
// bend-and-road a road runs north to the bend node (0, 0) and on south-east,
// and a loose road runs from w (-60, 80) to e (60, 80).
const neighbourhood = () =>
	liveShape(JSON.parse(readFileSync('static/examples/neighbourhood.json', 'utf8')).graph);

const moving = (scene: string, roads: string[]) => {
	const graph = liveShape(readScene(scene));
	const check = watchCrossings(graph, roads);
	const to = (id: string, x: number, y: number) => {
		Object.assign(graph.nodes.get(id)!, { x, y });
		return [...check()];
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
		const check = watchCrossings(graph, ['street', 'link']);
		for (const id of ['a', 'b']) graph.nodes.get(id)!.y -= 18;
		expect([...check()]).toEqual(['street']);
	});

	test('is never a crossing the roads had when the move began', () => {
		const { graph } = moving('bend-and-road', []);
		Object.assign(graph.nodes.get('e')!, { x: 30, y: -30 });
		const check = watchCrossings(graph, ['loose']);
		Object.assign(graph.nodes.get('e')!, { x: 35, y: -30 });
		expect([...check()]).toEqual([]);
	});

	test('is a footpath its street carries across another', () => {
		// In the neighbourhood example, a street dragged 45 m north takes the
		// footpath ends joined to its sides along, and their paths cross
		// others; the build places those ends where the street now shows.
		const graph = neighbourhood();
		const builder = new PlaceBuilder();
		builder.build(graph);
		const street = graph.segments.get('segment-431')!;
		const ends = [street.startNodeId, street.endNodeId].map((id) => graph.nodes.get(id)!);
		const check = watchCrossings(
			graph,
			ends.flatMap((n) => n.connectedSegments)
		);
		for (const node of ends) node.y -= 45;
		builder.build(graph);
		expect([...check()].sort()).toEqual(['segment-393', 'segment-395']);
	});

	test('is a road attached at the edge of one reshaped, crossing it', () => {
		// In the neighbourhood example, the ramp segment-118 leaves
		// segment-116's left edge at node-71; bending segment-116 past it
		// swings the ramp's end round with that edge, across it.
		const graph = neighbourhood();
		const road = graph.segments.get('segment-116')!;
		const check = watchCrossings(graph, [road.id]);
		const ends = segmentEnds(graph, road)!;
		road.setControlPoint((ends.a.x + ends.b.x) / 2 - 40, (ends.a.y + ends.b.y) / 2 + 10);
		expect([...check()].sort()).toEqual(['segment-116', 'segment-118']);
	});

	test('is never a car road over a footpath', () => {
		// A street laid north to south across the footpath running east from
		// (0, 0) to (40, 0).
		const { to } = moving('footpaths', ['leave-street']);
		to('leavew', 20, 20);
		expect(to('leave', 20, -20)).toEqual([]);
	});

	test('is never a road end laid on another road', () => {
		// The loose road's end on the north road's line, as on master, where
		// it joins nothing.
		const { to } = moving('bend-and-road', ['loose']);
		expect(to('e', 0, -30)).toEqual([]);
	});
});
