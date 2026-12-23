import { expect, test } from 'bun:test';
import { InstancedMesh, Matrix4, PerspectiveCamera, Scene, Vector3 } from 'three';
import type { Graph } from '../src/lib/core/graph';
import { nearest } from '../src/lib/geometry/alignment';
import { RoadRenderer } from '../src/lib/rendering/road-renderer';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { TreeRenderer, type Land } from '../src/lib/rendering/trees';
import { liveShape, neighbourhood } from './model';

const dry: Land = { wet: () => false, wooded: () => false, built: () => false, houses: [] };

const drawings = new Map<Graph, RoadRenderer>();
const town = liveShape(neighbourhood());

function plant(graph: Graph, land?: Land) {
	const three = new Scene();
	const trees = new TreeRenderer(three);
	let roads = drawings.get(graph)!;
	if (!roads) drawings.set(graph, (roads = new RoadRenderer(new Scene())));
	const update = () => {
		roads.update(graph);
		trees.update(roads.scene!);
	};
	const meshes = () => three.children.filter((o) => o instanceof InstancedMesh);
	const spots = () =>
		meshes().flatMap((mesh) =>
			Array.from({ length: mesh.count }, (_, i) => {
				const matrix = new Matrix4();
				mesh.getMatrixAt(i, matrix);
				const { x, z } = new Vector3().setFromMatrixPosition(matrix);
				return { x, y: z };
			})
		);
	if (land) trees.settle(land);
	update();
	return { roads, trees, meshes, spots, update };
}

test('trees keep off every street but the grass they were planted in', () => {
	const { roads, spots } = plant(town);
	const all = [...roads.scene!.roadsById.values()];
	expect(spots().length).toBeGreaterThan(500);
	const paved = spots().filter((p) =>
		all.some((road) => {
			const hit = nearest(road.path.curve, p.x, p.y);
			const wide = road.lanes.reduce((sum, lane) => sum + lane.width, 0) / 2;
			if (hit.distance >= wide) return false;
			return !road.lanes.some((lane) => lane.role === 'buffer' && lane.material === 'grass');
		})
	);
	expect(paved).toEqual([]);
});

test('a city always grows the same trees, and an edit replants only the ground around it', () => {
	const graph = liveShape(neighbourhood());
	const planted = plant(graph);
	const key = (p: { x: number; y: number }) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`;
	const sorted = (list: { x: number; y: number }[]) => list.map(key).sort();
	expect(sorted(plant(town).spots())).toEqual(sorted(planted.spots()));

	const before = new Set(planted.meshes());
	planted.update();
	expect(planted.meshes().every((mesh) => before.has(mesh))).toBe(true);
	graph.nodes.get('node-28')!.x += 5;
	planted.update();
	const kept = planted.meshes().filter((mesh) => before.has(mesh)).length;
	expect(kept).toBeGreaterThan(before.size / 2);
	expect(kept).toBeLessThan(before.size);
	expect(sorted(planted.spots())).toEqual(sorted(plant(graph).spots()));
});

test('nothing grows in the water', () => {
	const land = { ...dry, wet: ({ x }: { x: number }) => x < 0 };
	expect(
		plant(town, land)
			.spots()
			.every((p) => p.x >= 0)
	).toBe(true);
});

test('a street with sidewalks gets one kind of tree, evenly spaced down both sides', () => {
	const graph = liveShape({
		nodes: [
			{ id: 'a', x: 20, y: 60 },
			{ id: 'b', x: 180, y: 60 }
		],
		segments: [{ id: 'ab', startNodeId: 'a', endNodeId: 'b', lanes: createLanesFrom('street') }]
	});
	// Houses all round keep the groves away.
	const land = { ...dry, houses: [{ x0: 900, y0: 900, x1: 910, y1: 910 }] };
	const { meshes, spots } = plant(graph, land);
	expect(meshes()).toHaveLength(1);
	const sides = [-1, 1].map((side) =>
		spots()
			.filter((p) => Math.sign(p.y - 60) === side)
			.map((p) => p.x)
			.sort((a, b) => a - b)
	);
	for (const row of sides) {
		expect(row.length).toBeGreaterThan(6);
		for (let i = 1; i < row.length; i++) {
			const steps = (row[i] - row[i - 1]) / 13;
			expect(steps).toBeCloseTo(Math.round(steps), 3);
		}
	}
	expect(new Set(spots().map((p) => Math.abs(p.y - 60).toFixed(3))).size).toBe(1);
});

test('woods fill where the map has them, and yards get trees that miss the houses', () => {
	const wooded = ({ x, y }: { x: number; y: number }) => x > 0 && x < 150 && y > -260 && y < -160;
	const inside = (land: Land) => plant(town, land).spots().filter(wooded).length;
	expect(inside({ ...dry, wooded })).toBeGreaterThan(2 * inside(dry));

	const houses = Array.from({ length: 12 }, (_, i) => ({
		x0: 20 + 24 * (i % 6),
		y0: -240 + 40 * Math.floor(i / 6),
		x1: 32 + 24 * (i % 6),
		y1: -228 + 40 * Math.floor(i / 6)
	}));
	const built = (p: { x: number; y: number }, m: number) =>
		houses.some((b) => p.x > b.x0 - m && p.x < b.x1 + m && p.y > b.y0 - m && p.y < b.y1 + m);
	const spots = plant(town, { ...dry, houses, built }).spots();
	expect(spots.filter((p) => built(p, 1))).toEqual([]);
	expect(spots.filter((p) => built(p, 8)).length).toBeGreaterThan(houses.length);
});

test('far woods are drawn simpler and thinner, and come back whole up close', () => {
	const { trees, meshes } = plant(town);
	const camera = new PerspectiveCamera(45, 16 / 9, 1, 50_000);
	const cost = (height: number) => {
		camera.position.set(0, height, 0);
		trees.detail(camera, 720);
		return meshes().reduce(
			(sum, m) => sum + (m.count * m.geometry.getAttribute('position').count) / 3,
			0
		);
	};
	const whole = meshes().reduce((sum, m) => sum + m.count, 0);
	const [close, wide, map] = [cost(60), cost(600), cost(5000)];
	expect(wide).toBeLessThan(whole * 40);
	expect(map).toBeLessThan(wide / 2);
	expect(cost(60)).toBe(close);
	expect(close).toBeGreaterThan(wide);
});
