import { expect, test } from 'bun:test';
import { InstancedMesh, Matrix4, PerspectiveCamera, Scene, Vector3 } from 'three';
import type { Graph } from '../src/lib/core/graph';
import { Region } from '../src/lib/rendering/land';
import { RoadRenderer } from '../src/lib/rendering/road-renderer';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { TreeRenderer, type Land } from '../src/lib/rendering/trees';
import { liveShape, neighbourhood } from './model';

const dry: Land = {
	bare: () => false,
	wooded: () => false,
	woods: [],
	built: () => false,
	houses: [],
	beds: []
};

const drawings = new Map<Graph, RoadRenderer>();
const town = liveShape(neighbourhood());

function plant(graph: Graph, land?: Land) {
	const trees = new TreeRenderer(new Scene());
	let roads = drawings.get(graph)!;
	if (!roads) drawings.set(graph, (roads = new RoadRenderer(new Scene())));
	const update = () => {
		roads.update(graph);
		trees.update(roads.scene!);
	};
	const meshes = () => trees.group.children.filter((o) => o instanceof InstancedMesh);
	const spotsOf = (mesh: InstancedMesh) =>
		Array.from({ length: mesh.count }, (_, i) => {
			const matrix = new Matrix4();
			mesh.getMatrixAt(i, matrix);
			const { x, z } = new Vector3().setFromMatrixPosition(matrix);
			return { x, y: z };
		});
	const spots = () => meshes().flatMap(spotsOf);
	if (land) trees.settle(land);
	update();
	return { roads, trees, meshes, spots, spotsOf, update };
}

test('trees keep off every street but the grass they were planted in', () => {
	const { roads, spots } = plant(town);
	const streets = [...roads.scene!.roadsById.values()]
		.filter((road) => !road.lanes.some((l) => l.role === 'buffer' && l.material === 'grass'))
		.flatMap(({ id }) => {
			const edges = roads.scene!.road(id)?.edges;
			return edges?.length ? [new Region([[...edges[0], ...edges.at(-1)!.toReversed()]])] : [];
		});
	expect(spots().length).toBeGreaterThan(500);
	const paved = spots().filter((p) => streets.some((street) => street.has(p)));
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

test('nothing grows in the water or through paving', () => {
	const land = { ...dry, bare: ({ x }: { x: number }) => x < 0 };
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
	const { meshes, spotsOf } = plant(graph, land);
	// The trees, then the lamps between them.
	expect(meshes()).toHaveLength(2);
	const [trees, lamps] = meshes().map(spotsOf);
	expect(lamps.length).toBeGreaterThan(2);
	expect(new Set(lamps.map((p) => Math.sign(p.y - 60))).size).toBe(2);
	const sides = [-1, 1].map((side) =>
		trees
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
	expect(new Set(trees.map((p) => Math.abs(p.y - 60).toFixed(3))).size).toBe(1);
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

test('woods far from any street are planted too', () => {
	const box = { x0: 3000, y0: 3000, x1: 3300, y1: 3200 };
	const wooded = ({ x, y }: { x: number; y: number }) =>
		x > box.x0 && x < box.x1 && y > box.y0 && y < box.y1;
	const far = plant(town, { ...dry, wooded, woods: [box] })
		.spots()
		.filter((p) => p.x > 2500);
	expect(far.length).toBeGreaterThan(500);
	expect(far.every(wooded)).toBe(true);
});

test('far woods are drawn simpler and thinner, and come back whole up close', () => {
	const { trees, meshes } = plant(town);
	const camera = new PerspectiveCamera(45, 16 / 9, 1, 50_000);
	const cost = (height: number) => {
		camera.position.set(0, height, 0);
		trees.detail(camera, 720);
		return meshes().reduce(
			(sum, m) =>
				sum + ((m.visible ? 1 : 0) * (m.count * m.geometry.getAttribute('position').count)) / 3,
			0
		);
	};
	const whole = meshes().reduce((sum, m) => sum + m.count, 0);
	const [close, wide, map] = [cost(60), cost(600), cost(3000)];
	expect(cost(12_000)).toBe(0);
	expect(wide).toBeLessThan(whole * 40);
	expect(map).toBeLessThan(wide / 2);
	expect(cost(60)).toBe(close);
	expect(close).toBeGreaterThan(wide);
});

test('a shrub grows against a wall, and goes when the house does', () => {
	const bed = { x: 60, y: 90 };
	const beds = (stands: boolean) => {
		const built = (p: { x: number; y: number }, margin: number) =>
			stands && Math.hypot(p.x - bed.x, p.y - bed.y) < 2 && margin > 1;
		const { spots } = plant(town, { ...dry, beds: [bed], built });
		return spots().filter((p) => Math.hypot(p.x - bed.x, p.y - bed.y) < 0.01).length;
	};
	expect([beds(true), beds(false)]).toEqual([1, 0]);
});
