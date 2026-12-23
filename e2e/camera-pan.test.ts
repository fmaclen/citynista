import { expect, test } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { openGraph, editorLook } from './app';

const GRAPH_DATA = {
	nodes: [
		{ id: 'node-0', x: -100, y: 0 },
		{ id: 'node-1', x: 100, y: 0 }
	],
	segments: [
		{
			id: 'segment-0',
			startNodeId: 'node-0',
			endNodeId: 'node-1',
			lanes: createLanesFrom('street')
		}
	]
};

test('the FPS counter counts only actual redraws over elapsed time', async ({ page }) => {
	await page.clock.install({ time: 0 });
	await page.clock.pauseAt(60_000);
	await openGraph(page, GRAPH_DATA, 'topdown');
	await page.clock.runFor(1100);
	await expect(page.getByText('Idle', { exact: true })).toBeVisible();
	await page.getByTitle('Show lane connections').dispatchEvent('click');
	await page.clock.runFor(500);
	await expect(page.getByText('2 FPS', { exact: true })).toBeVisible();
});

test('an idle map stops drawing and repaints when connections are toggled', async ({ page }) => {
	await openGraph(page, GRAPH_DATA, 'topdown&stats');
	const frame = () =>
		page.evaluate(async () => {
			await new Promise(requestAnimationFrame);
			return (window as unknown as { __renderFrame: () => number }).__renderFrame();
		});
	await frame();
	const idle = await frame();
	expect(idle).toBeGreaterThan(0);
	expect(await frame()).toBe(idle);
	await page.getByTitle('Show lane connections').dispatchEvent('click');
	expect(await frame()).toBeGreaterThan(idle);
});

for (const query of ['topdown', 'cam=0,0,2', 'cam=0,0,2,30,50']) {
	test(`the keys fly the camera from a link with ?${query}, and the city keeps its own view`, async ({
		page
	}) => {
		await openGraph(page, GRAPH_DATA, `${query}&stats`);
		// An idle map draws nothing, so new frames mean the camera is moving.
		const frames = () =>
			page.evaluate(() => (window as unknown as { __renderFrame: () => number }).__renderFrame());
		await expect(page.getByText('Idle', { exact: true })).toBeVisible();
		const still = await frames();
		await page.keyboard.down('KeyD');
		await expect.poll(frames).toBeGreaterThan(still + 2);
		await page.keyboard.up('KeyD');
		// Once the map has come to rest, any view worth saving has been. It coasts a
		// while where drawing is slow.
		await expect(page.getByText('Idle', { exact: true })).toBeVisible({ timeout: 20_000 });
		const saved = await page.evaluate(() => localStorage.getItem('citynista:cam:test'));
		expect(saved).toBeNull();
	});
}

test.describe('Camera Pan', () => {
	test('space+drag pans the camera without selecting', async ({ page }) => {
		await openGraph(page, GRAPH_DATA);
		const hints = page.getByLabel('Keys');
		await expect(hints).toContainText('Move the camera');

		await page.keyboard.down('Space');
		await expect(page.locator('canvas')).toHaveCSS('cursor', 'grab');
		await page.mouse.move(400, 300);
		await page.mouse.down();
		await page.mouse.up();
		await expect(hints).toContainText('Move the camera');
		await page.mouse.down();
		await page.mouse.move(800, 300);
		await page.mouse.up();
		await page.keyboard.up('Space');
		await expect(page.locator('canvas')).toHaveCSS('cursor', 'default');
		await expect(hints).toHaveCount(0);
		expect((await editorLook(page)).selection).toEqual([]);

		// The segment used to be under the canvas center; it isn't anymore, and
		// the panning drag itself must not have selected anything.
		await page.locator('canvas').click({ position: { x: 640, y: 360 } });
		await expect(page.locator('aside')).not.toBeVisible();

		await page.locator('canvas').click({ position: { x: 1040, y: 360 } });
		await expect(page.locator('aside')).toBeVisible();
		await page.reload();
		await expect(page.getByTestId('city-name')).toHaveText('test');
		expect((await editorLook(page)).hints).toEqual([]);
	});
});
