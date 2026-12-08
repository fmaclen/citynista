import { expect, test } from 'bun:test';
import { Scene } from 'three';
import type { LaneConnection } from '../src/lib/core/lane-connections';
import { ConnectionRenderer } from '../src/lib/rendering/connection-renderer';
import { screenSizedMap } from '../src/lib/rendering/handle-shapes';

// Picking a movement's line in the lane connector: the cursor is given as
// where it and the pixels beside it lie on the lines' level, so the nearest
// line is the nearest on screen whatever the camera's tilt.

type Pt = { x: number; y: number };

// A straight line on the ground.
const straight = (segmentId: string, fromPoint: Pt, toPoint: Pt): LaneConnection => {
	const length = Math.hypot(toPoint.x - fromPoint.x, toPoint.y - fromPoint.y);
	const dir = { x: (toPoint.x - fromPoint.x) / length, y: (toPoint.y - fromPoint.y) / length };
	return {
		connection: {
			from: { road: segmentId, end: 'end', lane: 'in' },
			to: { road: segmentId, end: 'start', lane: 'out' }
		},
		from: { segmentId, laneIndex: 0 },
		to: { segmentId, laneIndex: 1 },
		fromPoint,
		toPoint,
		fromDir: dir,
		toDir: dir
	};
};

test('the line nearest the cursor on screen is picked, not the nearest on the ground', () => {
	// One line along x through the origin, one along y at x = 3; the cursor
	// 4 m from the first and 3 m from the second.
	const alongX = straight('x', { x: -10, y: 0 }, { x: 10, y: 0 });
	const alongY = straight('y', { x: 3, y: -10 }, { x: 3, y: 10 });
	const renderer = new ConnectionRenderer(new Scene(), screenSizedMap());
	renderer.show([alongX, alongY], []);
	const at = { x: 0, y: 4 };
	const right = { x: 1, y: 4 };

	// Straight down a pixel is a metre each way: the second is nearer.
	expect(renderer.movementNear(at, right, { x: 0, y: 5 }, 12)).toBe(alongY);
	// Tilted, a pixel down the screen covers 2 m: the first is 2 pixels away.
	expect(renderer.movementNear(at, right, { x: 0, y: 6 }, 12)).toBe(alongX);
	// Neither is within a pixel.
	expect(renderer.movementNear(at, right, { x: 0, y: 6 }, 1)).toBeNull();
	// Over the sky there is no ground under the cursor, and no line.
	expect(renderer.movementNear(at, at, at, 12)).toBeNull();
});
