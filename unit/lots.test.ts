import { expect, test } from 'bun:test';
import { Scene } from 'three';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { Building, GraphData } from '../src/lib/core/types';
import { nearest } from '../src/lib/geometry/alignment';
import { BuildingRenderer } from '../src/lib/rendering/buildings';
import { housesAlong, streets } from '../src/lib/rendering/lots';
import { RoadRenderer } from '../src/lib/rendering/road-renderer';
import { area, intersect, toPath } from '../src/lib/road-model/clip';
import { liveShape, neighbourhood } from './model';

const draw = (data: GraphData) => {
	const roads = new RoadRenderer(new Scene());
	roads.update(liveShape(data));
	return roads.scene!;
};
const street = (lanes: 'street' | 'avenue', y = 0, id = 's'): GraphData => ({
	nodes: [
		{ id: `${id}a`, x: 0, y },
		{ id: `${id}b`, x: 200, y }
	],
	segments: [{ id, startNodeId: `${id}a`, endNodeId: `${id}b`, lanes: createLanesFrom(lanes) }]
});
const planOf = ([, , ...at]: Building) =>
	Array.from({ length: at.length / 2 }, (_, i) => ({ x: at[2 * i], y: at[2 * i + 1] }));

test('a residential street gets a house to a lot down both sides', () => {
	const houses = housesAlong(draw(street('street'))).map(planOf);
	expect(houses).toHaveLength(16);
	expect(houses.filter((plan) => plan.every((p) => p.y > 0))).toHaveLength(8);
	for (const plan of houses) {
		expect(Math.abs(area(toPath(plan)))).toBeGreaterThan(120);
		// A front yard, and a back wall within the lot.
		const depths = plan.map((p) => Math.abs(p.y) - 5.5);
		expect(Math.min(...depths)).toBeGreaterThan(6);
		expect(Math.max(...depths)).toBeLessThan(30);
	}
});

test('avenues get none, and streets too close together share the ground between them', () => {
	expect(housesAlong(draw(street('avenue')))).toEqual([]);
	const [a, b] = [street('street', 0, 'a'), street('street', 44, 'b')];
	const pair = housesAlong(
		draw({ nodes: [...a.nodes, ...b.nodes], segments: [...a.segments, ...b.segments] })
	).map(planOf);
	// One row between them, not two.
	const between = pair.filter((plan) => plan.every((p) => p.y > 0 && p.y < 44));
	expect(between.length).toBeGreaterThan(4);
	expect(between.length).toBeLessThanOrEqual(8);
});

test('a drive runs from each house to its street, and nothing is planted on it', () => {
	const drawing = draw(street('street'));
	const buildings = new BuildingRenderer(new Scene());
	const houses = housesAlong(drawing);
	buildings.update(houses, streets(drawing));
	const curb = streets(drawing)({ x: 100, y: 20 })!;
	expect([curb.x, curb.y]).toEqual([100, 5.5]);
	const paved = houses.filter((house) => {
		const plan = planOf(house);
		const side = Math.sign(plan[0].y);
		const xs = plan.map((p) => p.x);
		// Halfway across the front yard, somewhere along the house.
		return Array.from({ length: 40 }, (_, i) => Math.min(...xs) + (i / 40) * 17).some((x) =>
			buildings.covers({ x, y: side * 8.5 }, 0.1)
		);
	});
	expect(paved).toHaveLength(houses.length);
});

test('no house in the neighbourhood stands on a street or on another house', () => {
	const drawing = draw(neighbourhood());
	const houses = housesAlong(drawing).map(planOf);
	expect(houses.length).toBeGreaterThan(200);
	const roads = [...drawing.roadsById.values()].map((road) => ({
		road,
		wide: road.lanes.reduce((sum, lane) => sum + lane.width, 0) / 2
	}));
	const paved = houses
		.flat()
		.filter((p) =>
			roads.some(({ road, wide }) => nearest(road.path.curve, p.x, p.y).distance <= wide)
		);
	expect(paved).toEqual([]);
	const plans = houses.map((plan) => ({ path: toPath(plan), at: plan[0] }));
	for (const [i, one] of plans.entries())
		for (const two of plans.slice(i + 1)) {
			if (Math.hypot(one.at.x - two.at.x, one.at.y - two.at.y) > 40) continue;
			expect(intersect([one.path], [two.path])).toEqual([]);
		}
});
