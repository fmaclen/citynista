import { expect, test } from 'bun:test';
import * as THREE from 'three';
import type { Graph } from '../src/lib/core/graph';
import { Network } from '../src/lib/core/place';
import { RoadRenderer } from '../src/lib/rendering/road-renderer';
import { Unfolding } from '../src/lib/rendering/unfolding';
import { takeWork } from '../src/lib/road-model/work';
import { buildModel, example, neighbourhood, liveShape, pieces, readScene } from './model';

const nudge = (graph: Graph, id: string) => {
	const node = graph.nodes.get(id)!;
	return () => (node.x += 0.5);
};
const CASES: Record<string, (graph: Graph) => () => void> = {
	'busiest junction (node-118)': (graph) => nudge(graph, 'node-118'),
	'loose footpath node (node-28)': (graph) => nudge(graph, 'node-28'),
	'crosswalk slid (node-29)': (graph) => {
		const node = graph.nodes.get('node-29')!;
		const road = graph.segments.get(node.crosswalk!.road)!;
		const [a, b] = [graph.nodes.get(road.startNodeId)!, graph.nodes.get(road.endNodeId)!];
		const step = 0.5 / Math.hypot(b.x - a.x, b.y - a.y);
		return () =>
			graph.anchors.set(node, { crosswalk: { ...node.crosswalk!, t: node.crosswalk!.t + step } });
	}
};

test.each(Object.entries(CASES))('moving %s leaves distant meshes alone', (_, moveAt) => {
	const graph = liveShape(neighbourhood());
	const renderer = new RoadRenderer(new THREE.Scene());
	const move = moveAt(graph);
	renderer.update(graph);
	move();
	renderer.update(graph);
	takeWork();
	move();
	renderer.update(graph);
	const { roads, junctions } = takeWork();
	expect(roads).toBeGreaterThan(0);
	expect(roads).toBeLessThanOrEqual(7);
	expect(junctions).toBeLessThanOrEqual(7);
});

test('a move in a large town looks only at the streets around it', () => {
	const graph = liveShape(example('palmetto-bay'));
	const network = new Network();
	network.update(graph);
	takeWork();
	graph.nodes.get('node-11')!.x += 0.5;
	network.update(graph);
	const { nodes } = takeWork();
	expect(nodes).toBeGreaterThan(0);
	expect(nodes).toBeLessThan(graph.nodes.size / 10);
});

test('undoing one move redraws only that move, and leaves the city as a fresh load would', () => {
	const graph = liveShape(neighbourhood());
	const renderer = new RoadRenderer(new THREE.Scene());
	renderer.update(graph);
	const before = JSON.stringify(graph.toJSON());
	graph.nodes.get('node-118')!.x += 5;
	const gone = [...graph.segments.keys()].at(-1)!;
	graph.deleteSegment(gone);
	renderer.update(graph);
	takeWork();
	graph.fromJSON(JSON.parse(before));
	renderer.update(graph);
	const { roads, junctions } = takeWork();
	expect(roads).toBeGreaterThan(0);
	// Of 339 roads: those that meet the moved junction, and those beside the deleted one.
	expect(roads).toBeLessThanOrEqual(20);
	expect(junctions).toBeLessThanOrEqual(20);

	expect(JSON.stringify(graph.toJSON())).toBe(before);
	const fresh = liveShape(neighbourhood());
	const links = (g: Graph) => [...g.nodes.values()].map((n) => [n.id, ...n.connectedSegments]);
	expect(links(graph)).toEqual(links(fresh));
	expect(graph.anchors.hosts().sort()).toEqual(fresh.anchors.hosts().sort());
	expect(pieces(renderer.scene!)).toEqual(pieces(buildModel(fresh).scene));
});

test('a preview keeps both junction cuts on its road and skips unrelated geometry', () => {
	const renderer = new RoadRenderer(new THREE.Scene());
	const graph = liveShape(readScene('offset'));
	renderer.update(graph, { roads: new Set(['mid']), nodes: new Set(['j1']) });
	const preview = renderer.scene!.road('mid')!;
	expect(renderer.scene!.road('free')).toBeUndefined();
	expect(preview).toEqual(buildModel(graph).scene.road('mid')!);
});

test('a city drawn from the view outwards starts there and ends up as one drawn at once', () => {
	const graph = liveShape(neighbourhood());
	const renderer = new RoadRenderer(new THREE.Scene());
	const unfolding = new Unfolding(graph);
	const view = { x: 200, y: -300 };
	expect(unfolding.next(view)).toBe(true);
	const far = (id: string) => {
		const road = graph.segments.get(id)!;
		const [a, b] = [graph.nodes.get(road.startNodeId)!, graph.nodes.get(road.endNodeId)!];
		return Math.hypot((a.x + b.x) / 2 - view.x, (a.y + b.y) / 2 - view.y);
	};
	const later = [...graph.segments.keys()].filter((id) => !unfolding.roads.has(id));
	expect(Math.max(...[...unfolding.roads].map(far))).toBeLessThanOrEqual(
		Math.min(...later.map(far))
	);
	renderer.update(graph, unfolding);
	takeWork();
	expect(unfolding.next(view)).toBe(false);
	expect(unfolding.roads.size).toBe(graph.segments.size);
	renderer.update(graph);
	// The last step draws only what the first had not.
	expect(takeWork().roads).toBeLessThan(later.length + 10);
	expect(pieces(renderer.scene!)).toEqual(pieces(buildModel(graph).scene));
});
