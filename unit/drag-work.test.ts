import { expect, test } from 'bun:test';
import * as THREE from 'three';
import type { Graph } from '../src/lib/core/graph';
import { RoadRenderer } from '../src/lib/rendering/road-renderer';
import { takeWork } from '../src/lib/road-model/work';
import { buildModel, neighbourhood, liveShape, readScene } from './model';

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

test('a preview keeps both junction cuts on its road and skips unrelated geometry', () => {
	const renderer = new RoadRenderer(new THREE.Scene());
	const graph = liveShape(readScene('offset'));
	renderer.update(graph, { roads: new Set(['mid']), nodes: new Set(['j1']) });
	const preview = renderer.scene!.road('mid')!;
	expect(renderer.scene!.road('free')).toBeUndefined();
	expect(preview).toEqual(buildModel(graph).scene.road('mid')!);
});
