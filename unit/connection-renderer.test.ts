import { expect, test } from 'bun:test';
import { Scene } from 'three';
import type { LaneConnection } from '../src/lib/core/lane-connections';
import { ConnectionRenderer } from '../src/lib/rendering/connection-renderer';
import type { Pt } from '../src/lib/road-model/model';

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
	const alongX = straight('x', { x: -10, y: 0 }, { x: 10, y: 0 });
	const alongY = straight('y', { x: 3, y: -10 }, { x: 3, y: 10 });
	const renderer = new ConnectionRenderer(new Scene(), new Map());
	renderer.show([alongX, alongY], []);
	const at = { x: 0, y: 4 };
	const right = { x: 1, y: 4 };

	expect(renderer.movementNear(at, right, { x: 0, y: 5 }, 12)).toBe(alongY);
	expect(renderer.movementNear(at, right, { x: 0, y: 6 }, 12)).toBe(alongX);
	expect(renderer.movementNear(at, right, { x: 0, y: 6 }, 1)).toBeNull();
	// Over the sky there is no ground under the cursor, and no line.
	expect(renderer.movementNear(at, at, at, 12)).toBeNull();
});
