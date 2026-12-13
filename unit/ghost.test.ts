import { expect, test } from 'bun:test';
import { Box3, Scene } from 'three';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { Lane } from '../src/lib/core/types';
import { ghostCursor } from '../src/lib/modes/ghost';

test('the cursor carries a circle as wide as the armed preset', () => {
	const scene = new Scene();
	const editor = {
		sceneManager: { scene, screenSized: new Map() },
		activeBrush: null as { lanes: Lane[] } | null
	};
	const cursor = ghostCursor(editor as never);
	const disc = scene.getObjectByName('cursor-width')!;
	const placed = (lanes: Lane[] | null) => {
		editor.activeBrush = lanes && { lanes };
		cursor.place({ x: 3, y: 4 }, false);
		disc.updateMatrixWorld();
		const { min, max } = new Box3().setFromObject(disc);
		return {
			visible: disc.visible,
			centre: { x: (min.x + max.x) / 2, y: (min.z + max.z) / 2 },
			radius: [(max.x - min.x) / 2, (max.z - min.z) / 2]
		};
	};

	const narrow = placed(createLanesFrom('lane'));
	expect(narrow.visible).toBe(true);
	expect(narrow.centre.x).toBeCloseTo(3, 6);
	expect(narrow.centre.y).toBeCloseTo(4, 6);
	for (const r of narrow.radius) expect(r).toBeCloseTo(3.5 / 2, 6);

	const ground = scene.children.map((mesh) => mesh.position.y);
	cursor.place({ x: 3, y: 4 }, false, 6);
	expect(scene.children.map((mesh) => mesh.position.y)).toEqual(ground);
	expect(editor).toMatchObject({ elevationCursor: { x: 3, y: 4, height: 6 } });

	for (const r of placed(createLanesFrom('highway')).radius) expect(r).toBeCloseTo(24 / 2, 6);

	expect(placed(null).visible).toBe(false);
});
