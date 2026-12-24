import { expect, test } from 'bun:test';
import {
	cornersOf,
	coversPoint,
	heightOf,
	pullCorner,
	resize,
	turn
} from '../src/lib/core/pictures';
import type { PictureData } from '../src/lib/core/types';

const picture = (angle = 0): PictureData => ({
	id: 'picture-0',
	image: 'image:0',
	x: 100,
	y: 50,
	width: 40,
	aspect: 2,
	opacity: 1,
	angle
});

test('a picture turns clockwise about its middle, and is only where it shows', () => {
	const p = picture(90);
	// Its own top left is now at the top right.
	expect(cornersOf(p)[0].x).toBeCloseTo(110);
	expect(cornersOf(p)[0].y).toBeCloseTo(30);
	expect(coversPoint(p, { x: 100, y: 68 })).toBe(true);
	expect(coversPoint(p, { x: 118, y: 50 })).toBe(false);
});

test.each([0, 30, -135])('pulling a corner leaves the one across where it was, at %i°', (angle) => {
	for (const corner of [0, 1, 2, 3]) {
		const p = picture(angle);
		const [from, across] = [cornersOf(p)[corner], cornersOf(p)[(corner + 2) % 4]];
		const to = { x: across.x + 1.5 * (from.x - across.x), y: across.y + 1.5 * (from.y - across.y) };
		pullCorner(p, corner, to);
		expect(p.width).toBeCloseTo(60);
		expect(heightOf(p)).toBeCloseTo(30);
		const [now, still] = [cornersOf(p)[corner], cornersOf(p)[(corner + 2) % 4]];
		for (const [a, b] of [
			[now, to],
			[still, across]
		])
			expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(1e-9);
	}
});

test('a corner pulled past the one across leaves a small picture, not one inside out', () => {
	const p = picture();
	pullCorner(p, 2, { x: 0, y: 0 });
	expect(p.width).toBeCloseTo(1);
	resize(p, -5, p);
	expect(p.width).toBeCloseTo(1);
});

test('angles stay within half a turn and snap to the step', () => {
	const turned = (degrees: number, step?: number) => {
		const p = picture();
		turn(p, degrees, step);
		return p.angle;
	};
	expect([190, -190, 180, -180, 360, 725].map((a) => turned(a))).toEqual([
		-170, 170, 180, 180, 0, 5
	]);
	expect(turned(12.3456)).toBe(12.3);
	expect(turned(38, 15)).toBe(45);
});
