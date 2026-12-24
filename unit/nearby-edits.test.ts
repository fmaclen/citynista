import { expect, test } from 'bun:test';
import { setControlPoint, type Graph } from '../src/lib/core/graph';
import { Network } from '../src/lib/core/place';
import type { Control } from '../src/lib/core/types';
import { editorDrawing, largeTown, liveShape, neighbourhood, pieces } from './model';

// Everything a build gives, without the keys, which only mean something within
// the network that made them.
function result(network: Network, graph: Graph, draw?: ReturnType<typeof editorDrawing>) {
	const { place, roadsById, junctions, crossings, spans, shown } = network.update(graph);
	const bare = <T extends object>(list: Iterable<T>) =>
		Array.from(list, (x) => ({ ...x, key: undefined }));
	return {
		roads: bare(roadsById.values()),
		drawn: place.roads.map((road) => road.id),
		merged: bare(place.junctions),
		junctions: [...junctions],
		crossings,
		spans: [...spans],
		shown: [...shown],
		limits: network.limits,
		pieces: draw && pieces(draw(graph))
	};
}

// The same numbers on every run.
const drawFrom = (seed: number) => {
	let state = seed;
	return (below: number) => (state = (state * 48271) % 2147483647) * (below / 2147483647);
};

const EDITS: ((graph: Graph, random: (below: number) => number) => void)[] = [
	...[0.5, 0.5, 8, 60].map((far) => (graph: Graph, random: (below: number) => number) => {
		const node = [...graph.nodes.values()][Math.floor(random(graph.nodes.size))];
		const roads = node.connectedSegments.map((id) => graph.segments.get(id)!);
		const group = random(3) < 1 ? roads.flatMap((r) => [r.startNodeId, r.endNodeId]) : [node.id];
		const [x, y] = [random(far) - far / 2, random(far) - far / 2];
		for (const id of new Set(group)) {
			graph.nodes.get(id)!.x += x;
			graph.nodes.get(id)!.y += y;
		}
	}),
	(graph, random) => {
		const road = [...graph.segments.values()][Math.floor(random(graph.segments.size))];
		const [a, b] = [graph.nodes.get(road.startNodeId)!, graph.nodes.get(road.endNodeId)!];
		setControlPoint(road, (a.x + b.x) / 2 + random(30) - 15, (a.y + b.y) / 2 + random(30) - 15);
		road.offsetStart = random(6) - 3;
	},
	(graph, random) => {
		const road = [...graph.segments.values()][Math.floor(random(graph.segments.size))];
		graph.editSections([road], (lanes) => (lanes[0] = { ...lanes[0], width: 2 + random(3) }));
	},
	(graph, random) => {
		const met = [...graph.nodes.values()].filter((n) => n.connectedSegments.length > 2);
		const node = met[Math.floor(random(met.length))];
		const [road] = node.connectedSegments;
		const end = graph.segments.get(road)!.startNodeId === node.id ? 'start' : 'end';
		const control = (['stop', 'yield', 'signal', 'none'] as Control[])[Math.floor(random(4))];
		node.junction = {
			...node.junction,
			setbacks: { [road]: random(30) },
			control: { [`${road}:${end}`]: control }
		};
	},
	(graph, random) => {
		const node = [...graph.nodes.values()][Math.floor(random(graph.nodes.size))];
		node.height = random(2) < 1 ? 0 : random(8);
	}
];

test.each([1, 2])('edits one after another leave the city as built afresh (%i)', (seed) => {
	const graph = liveShape(neighbourhood());
	const network = new Network();
	const draw = editorDrawing(network);
	draw(graph);
	const random = drawFrom(seed);
	const before = JSON.stringify(graph.toJSON());
	for (let i = 1; i <= 24; i++) {
		if (i === 17) graph.fromJSON(JSON.parse(before));
		else EDITS[Math.floor(random(EDITS.length))](graph, random);
		draw(graph);
		if (i % 8) continue;
		const fresh = new Network();
		expect(result(network, graph, draw)).toEqual(result(fresh, graph, editorDrawing(fresh)));
	}
});

test('moves in a large town join and part its junctions as a build afresh would', () => {
	const graph = liveShape(largeTown());
	const network = new Network();
	network.update(graph);
	const random = drawFrom(4);
	for (let i = 0; i < 40; i++) {
		EDITS[Math.floor(random(4))](graph, random);
		network.update(graph);
	}
	expect(result(network, graph)).toEqual(result(new Network(), graph));
});

test('a road taken off a junction and put back is met in its new order', () => {
	const graph = liveShape(neighbourhood());
	const network = new Network();
	const draw = editorDrawing(network);
	draw(graph);
	const [road] = graph.nodes.get('node-118')!.connectedSegments;
	graph.reattach(road, 'node-118', 'node-28');
	graph.reattach(road, 'node-28', 'node-118');
	const fresh = new Network();
	expect(result(network, graph, draw)).toEqual(result(fresh, graph, editorDrawing(fresh)));
});
