import { expect, spyOn, test } from 'bun:test';
import {
	Box3,
	type BufferGeometry,
	Mesh,
	MeshBasicMaterial,
	Raycaster,
	Scene,
	Vector3
} from 'three';
import { Graph } from '../src/lib/core/graph';
import { bounds } from '../src/lib/geometry/bounds';
import type { Building } from '../src/lib/core/types';
import { BuildingRenderer, fitPlan } from '../src/lib/rendering/buildings';
import type { Pt } from '../src/lib/road-model/model';
import { editorDrawing, neighbourhood } from './model';

const EAVES = 3;
const ring = (...at: number[]): Pt[] =>
	Array.from({ length: at.length / 2 }, (_, i) => ({ x: at[2 * i], y: at[2 * i + 1] }));
const turned = (pts: Pt[], degrees: number, dx = 0, dy = 0) => {
	const [c, s] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
	return pts.map(({ x, y }) => ({ x: x * c - y * s + dx, y: x * s + y * c + dy }));
};
const building = (pts: Pt[], kind = 0, tall = EAVES): Building => [
	kind,
	tall,
	...pts.flatMap(({ x, y }) => [x, y])
];

const BOX = ring(0, 0, 20, 0, 20, 10, 0, 10);
const L = ring(0, 0, 20, 0, 20, 8, 8, 8, 8, 24, 0, 24);
const T = ring(0, 0, 24, 0, 24, 8, 16, 8, 16, 20, 8, 20, 8, 8, 0, 8);
const WEDGE = ring(0, 0, 24, 0, 6, 20);

function built(...buildings: Building[]) {
	const scene = new Scene();
	const renderer = new BuildingRenderer(scene);
	renderer.update(buildings);
	const meshes = () => scene.children[0].children as Mesh[];
	// The height of whatever stands at a spot, seen from above.
	const heightAt = (x: number, y: number) => {
		const ray = new Raycaster(new Vector3(x, 100, y), new Vector3(0, -1, 0));
		const hits = meshes()
			.filter((mesh) => mesh.castShadow)
			.flatMap((mesh) => ray.intersectObject(new Mesh(mesh.geometry, new MeshBasicMaterial())));
		return Math.max(0, ...hits.map((hit) => hit.point.y));
	};
	return { scene, renderer, meshes, heightAt };
}

test('a plan is read as the largest rectangles that fill it, whichever way it faces', () => {
	for (const degrees of [0, 23, 45, 71, 160])
		for (const [plan, rects, walls] of [
			[BOX, 1, 4],
			[L, 2, 6],
			[T, 2, 8]
		] as const) {
			const fitted = fitPlan(turned(plan, degrees, 900, -400))!;
			expect([fitted.rects.length, fitted.edges.length]).toEqual([rects, walls]);
			// The walls follow the plan and nothing else.
			const [a, b] = [
				bounds(fitted.edges.map((e) => e.a)),
				bounds(turned(plan, degrees, 900, -400))
			];
			for (const k of ['x0', 'y0', 'x1', 'y1'] as const) expect(a[k]).toBeCloseTo(b[k], 1);
		}
});

test('a jog too small to roof is smoothed away, and a slanted plan is refused', () => {
	expect(fitPlan(ring(0, 0, 20, 0, 20, 10, 9, 10, 9, 10.6, 0, 10.6))!.rects.length).toBe(1);
	expect(fitPlan(WEDGE)).toBeNull();
});

test('hip roofs rise from the eaves to the ridge and meet in a valley', () => {
	const { heightAt } = built(building(L));
	const [corner, ridge, foot] = [heightAt(-0.4, -0.4), heightAt(4, 12), heightAt(1, 12)];
	expect(corner).toBeGreaterThan(EAVES - 0.01);
	expect(ridge).toBeGreaterThan(foot + 0.9);
	expect(foot).toBeGreaterThan(corner);
	// The same distance from the inner corner along either wing is the same height.
	expect(heightAt(6, 14)).toBeCloseTo(heightAt(14, 6), 2);
	expect(heightAt(9.5, 9.5)).toBe(0);
});

test('a house that fits no rectangles and a larger building get flat roofs with a parapet', () => {
	for (const one of [building(WEDGE), building(turned(BOX, 30), 1, 9)]) {
		const { heightAt } = built(one);
		const middle = bounds(ring(...one.slice(2)));
		const [x, y] = [(one[2] + one[4] + one[6]) / 3, (one[3] + one[5] + one[7]) / 3];
		expect(heightAt(x, y)).toBeCloseTo(one[1], 3);
		const edge = { x: (one[2] + one[4]) / 2, y: (one[3] + one[5]) / 2 };
		const inward = Math.hypot(x - edge.x, y - edge.y);
		const lip = heightAt(
			edge.x + ((x - edge.x) * 0.1) / inward,
			edge.y + ((y - edge.y) * 0.1) / inward
		);
		expect(lip).toBeGreaterThan(one[1] + 0.3);
		expect(heightAt(middle.x0 - 1, middle.y0 - 1)).toBe(0);
	}
});

test('every face is wound to the side its normal points, so none is culled away', () => {
	const plans = [BOX, L, T, WEDGE].flatMap((plan, i) => [
		building(turned(plan, 17 * i, 60 * i)),
		building(turned([...plan].reverse(), 40 * i, 60 * i, 80), 1, 12)
	]);
	for (const { geometry } of built(...plans).meshes()) {
		const [at, normal] = [geometry.getAttribute('position'), geometry.getAttribute('normal')];
		const index = [...geometry.index!.array];
		expect(index.length).toBeGreaterThan(0);
		for (let i = 0; i < index.length; i += 3) {
			const [a, b, c] = index.slice(i, i + 3).map((k) => new Vector3().fromBufferAttribute(at, k));
			const face = b.clone().sub(a).cross(c.clone().sub(a));
			const way = new Vector3().fromBufferAttribute(normal, index[i]);
			// The contact shadow has no normal. It lies on the ground, face up.
			expect(face.dot(way.lengthSq() ? way : new Vector3(0, 1, 0))).toBeGreaterThan(0);
		}
	}
});

test('covers answers for the plan itself, not the box around it', () => {
	const { renderer } = built(building(turned(L, 30, 500, 500)));
	const at = (x: number, y: number) => turned([{ x, y }], 30, 500, 500)[0];
	expect(renderer.covers(at(4, 20), 0)).toBe(true);
	expect(renderer.covers(at(14, 16), 3)).toBe(false);
	expect(renderer.covers(at(10, 16), 3)).toBe(true);
	expect(renderer.covers(at(10, 16), 1)).toBe(false);
	expect(renderer.covers(at(200, 16), 3)).toBe(false);
});

test('a road takes away the houses it runs through until it moves off them', () => {
	const graph = new Graph();
	const { lanes } = neighbourhood().segments[0];
	const [a, b, c] = [graph.createNode(-200, 0), graph.createNode(200, 0), graph.createNode(0, 200)];
	graph.createSegment(a.id, b.id, lanes);
	const other = graph.createSegment(a.id, c.id, lanes);
	const draw = editorDrawing();
	// One in the way of the first road, one beside it, one under the second.
	const homes = [turned(BOX, 0, 50, -5), turned(BOX, 0, 50, 60), turned(BOX, 0, -110, 95)];
	const { renderer, heightAt, meshes } = built(...homes.map((home) => building(home)));
	const standing = () => homes.map((home) => heightAt(home[0].x + 10, home[0].y + 5) > 0);
	const before = meshes().map(({ geometry }) => [...geometry.index!.array]);
	renderer.makeWay(draw(graph));
	expect(standing()).toEqual([false, true, false]);
	expect(renderer.covers({ x: 60, y: 0 }, 1)).toBe(false);

	b.y = 200;
	renderer.makeWay(draw(graph));
	expect(standing()[0]).toBe(true);
	expect(renderer.covers({ x: 60, y: 0 }, 1)).toBe(true);

	b.y = -200;
	graph.deleteSegment(other!.id);
	renderer.makeWay(draw(graph));
	expect(standing()).toEqual([true, true, true]);
	expect(meshes().map(({ geometry }) => [...geometry.index!.array])).toEqual(before);
});

test('the same list builds nothing, and a new city replaces the old one', () => {
	const scene = new Scene();
	const renderer = new BuildingRenderer(scene);
	const list = [building(BOX)];
	renderer.update(list);
	const [mesh] = scene.children[0].children;
	renderer.update(list);
	expect(scene.children[0].children[0]).toBe(mesh);
	renderer.update([building(turned(BOX, 0, 900))]);
	expect(renderer.covers({ x: 5, y: 5 }, 1)).toBe(false);
	expect(renderer.covers({ x: 905, y: 5 }, 1)).toBe(true);
	renderer.destroy();
	expect(scene.children).toEqual([]);
});

test('the drive can be seen from above, and starts at the wall that faces the street', () => {
	const scene = new Scene();
	const renderer = new BuildingRenderer(scene);
	renderer.update([building(BOX)], ({ x }) => ({ x, y: 30 }));
	const seen = Array.from({ length: 20 }, (_, i) => i).filter((x) => {
		const ray = new Raycaster(new Vector3(x + 0.5, 100, 20), new Vector3(0, -1, 0));
		return renderer.group.children.some(
			(mesh) =>
				ray.intersectObject(new Mesh((mesh as Mesh).geometry, new MeshBasicMaterial())).length > 0
		);
	});
	expect(seen.length).toBe(5);
	expect(renderer.covers({ x: seen[2] + 0.5, y: 29 }, 0)).toBe(true);
	expect(renderer.covers({ x: seen[2] + 0.5, y: -5 }, 0)).toBe(false);

	// One the map already gives a way in has no need of another.
	renderer.update([building(BOX, 2)], ({ x }) => ({ x, y: 30 }));
	expect(seen.some((x) => renderer.covers({ x: x + 0.5, y: 20 }, 0))).toBe(false);
	expect(renderer.covers({ x: 10, y: 5 }, 0)).toBe(true);
});

test('of two drives that would cross only one is laid, and none through a building', () => {
	const renderer = new BuildingRenderer(new Scene());
	// How many metres of drive there are along a line across the front.
	const drives =
		(y: number, street: (p: { x: number }) => { x: number; y: number }) =>
		(...rings: (typeof BOX)[]) => {
			renderer.update(
				rings.map((ring) => building(ring)),
				street
			);
			const spots = Array.from({ length: 120 }, (_, i) => i / 2 - 10);
			return spots.filter((x) => renderer.covers({ x, y }, 0)).length / 2;
		};
	const ahead = drives(29, ({ x }) => ({ x, y: 30 }));
	expect(ahead(BOX, turned(BOX, 0, 24))).toBeCloseTo(10, 0);
	// The house behind would have to go through the one in front.
	expect(ahead(turned(BOX, 0, -2, -14), BOX)).toBeCloseTo(5, 0);
	const together = drives(12, () => ({ x: 22, y: 45 }));
	expect(together(BOX)).toBeCloseTo(5, 0);
	expect(together(BOX, turned(BOX, 0, 24))).toBeCloseTo(5, 0);
	renderer.destroy();
});

test('buildings that stand wall to wall share their colours, and others have their own', () => {
	const colours = (...rings: (typeof BOX)[]) => {
		const { meshes } = built(...rings.map((ring) => building(ring)));
		const { array, itemSize } = meshes()[0].geometry.getAttribute('color');
		const each = Array.from({ length: array.length / itemSize }, (_, i) =>
			array.slice(i * itemSize, (i + 1) * itemSize).join()
		);
		return new Set(each).size;
	};
	expect(colours(BOX, turned(BOX, 0, 20))).toBe(colours(BOX));
	expect(colours(BOX, turned(BOX, 0, 22))).toBeGreaterThan(colours(BOX));
});

test('shrubs stand under the front windows, clear of the garage and the door', () => {
	const renderer = new BuildingRenderer(new Scene());
	const beds = (long: number) =>
		Array.from({ length: 12 }, (_, i) => {
			const at = 100 * i;
			renderer.update([building(ring(at, 0, at + long, 0, at + long, 10, at, 10))], ({ x }) => ({
				x,
				y: 30
			}));
			return renderer.beds.map(({ x, y }) => ({ x: x - at, y }));
		});
	const found = beds(20).filter((bed) => bed.length);
	expect(found.length).toBeGreaterThan(5);
	for (const bed of found) {
		expect(bed.every(({ x, y }) => y > 10 && y < 11 && x > 0 && x < 20)).toBe(true);
		// The garage and the door take one end of the wall or the other.
		const [least, most] = [Math.min(...bed.map((p) => p.x)), Math.max(...bed.map((p) => p.x))];
		expect(Math.max(least, 20 - most)).toBeGreaterThan(9);
	}
	// A short front is all garage.
	expect(beds(10).flat()).toEqual([]);
	renderer.destroy();
});

test('a town goes up nearest the view first, without the houses its roads already run through', () => {
	// Every look at the clock finds the frame used up.
	let now = 0;
	const clock = spyOn(performance, 'now').mockImplementation(() => (now += 1000));
	const renderer = new BuildingRenderer(new Scene());
	const meshes = () => renderer.group.children as Mesh<BufferGeometry>[];
	const drawn = () =>
		meshes().map(({ geometry }) => geometry.index!.array.some((corner) => corner > 0));
	const view = { x: 1000, y: 0 };
	renderer.update(
		[0, 500, 1000].map((x) => building(turned(BOX, 0, x, -5))),
		undefined,
		view
	);
	const middle = () => new Box3().setFromObject(meshes().at(-1)!).getCenter(new Vector3()).x;
	expect(meshes()).toHaveLength(2);
	expect(middle()).toBeCloseTo(1010, 0);

	const graph = new Graph();
	const { lanes } = neighbourhood().segments[0];
	graph.createSegment(graph.createNode(400, 0).id, graph.createNode(600, 0).id, lanes);
	renderer.makeWay(editorDrawing()(graph));
	expect(renderer.raise(view)).toBe(true);
	expect(middle()).toBeCloseTo(510, 0);
	expect(drawn()).toEqual([true, true, false, false]);
	expect(renderer.raise(view)).toBe(false);
	expect(drawn()).toEqual([true, true, false, false, true, true]);
	clock.mockRestore();
	renderer.destroy();
});
