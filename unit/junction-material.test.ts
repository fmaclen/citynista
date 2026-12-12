import { expect, test } from 'bun:test';
import type { GraphData } from '../src/lib/core/types';
import { buildModel, nodeOf, readScene, segmentOf } from './model';

const ground = (graph: GraphData, node: string, role: 'paving' | 'lane') => [
	...new Set(
		buildModel(graph)
			.scene.node(node)!
			.surfaces.filter((s) => s.role === role)
			.map((s) => s.material)
	)
];
const paving = (graph: GraphData, node: string) => ground(graph, node, 'paving');

test('a junction takes the material with the most car-lane width', () => {
	const graph = readScene('junction-materials');
	expect(paving(graph, 'tee')).toEqual(['asphalt']);
	expect(paving(graph, 'mix')).toEqual(['concrete']);
	expect(paving(graph, 'tie')).toEqual(['asphalt']);
	expect(paving(graph, 'dirt')).toEqual(['dirt']);
	expect(ground(graph, 'bend', 'lane')).toEqual(['concrete']);
});

test('moving a road end keeps the junction material; changing an arm to concrete repaves it', () => {
	const graph = readScene('junction-materials');
	nodeOf(graph, 'mix-e').y = -70;
	expect(paving(graph, 'mix')).toEqual(['concrete']);

	for (const lane of segmentOf(graph, 'tee-west').lanes) lane.material = 'concrete';
	expect(paving(graph, 'tee')).toEqual(['concrete']);
});
