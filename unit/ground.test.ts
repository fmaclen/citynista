import { expect, test } from 'bun:test';
import { Raycaster, Scene, Vector3 } from 'three';
import { Ground } from '../src/lib/rendering/ground';

const box = (x: number, y: number, side: number) => [
	{ x, y },
	{ x: x + side, y },
	{ x: x + side, y: y + side },
	{ x, y: y + side }
];

function depthAt(scene: Scene, x: number, y: number) {
	scene.updateMatrixWorld();
	const ray = new Raycaster(new Vector3(x, 50, y), new Vector3(0, -1, 0));
	return ray.intersectObjects(scene.children)[0]?.point.y;
}

function heights(water: { x: number; y: number }[][][]) {
	const scene = new Scene();
	const ground = new Ground(scene, 1000);
	ground.update(water);
	return { ground, scene, at: (x: number, y: number) => depthAt(scene, x, y) };
}

test('lakes, islands and a bay at the edge of the world cut the ground where they lie', () => {
	const lakes = Array.from({ length: 30 }, (_, i) => [box(-400 + i * 25, -300, 12)]);
	const bay = [box(400, -500, 400)];
	const { ground, at } = heights([...lakes, [box(0, 0, 100), box(40, 40, 20)], bay]);
	expect(at(-450, 0)).toBeCloseTo(0);
	for (const [[{ x, y }]] of lakes) {
		expect(at(x + 6, y + 6)).toBeLessThan(-0.5);
		expect(at(x + 18, y + 6)).toBeCloseTo(0);
	}
	expect(at(10, 10)).toBeLessThan(-0.5);
	expect(at(50, 50)).toBeCloseTo(0);
	expect(at(450, -450)).toBeLessThan(-0.5);
	expect([ground.wet({ x: 10, y: 10 }), ground.wet({ x: 50, y: 50 })]).toEqual([true, false]);
	expect(ground.wet({ x: -450, y: 0 })).toBe(false);
});

test('taking the water away leaves the whole slab dry', () => {
	const { ground, scene, at } = heights([[box(0, 0, 100)]]);
	expect(at(10, 10)).toBeLessThan(-0.5);
	ground.update(undefined);
	expect(depthAt(scene, 10, 10)).toBeCloseTo(0);
	expect(ground.wet({ x: 10, y: 10 })).toBe(false);
});
