import { expect, test } from '@playwright/test';
import type { GraphData } from '../src/lib/core/types';
import { editorLook, openScene, liveGraph, screenAt } from './app';

// bend-and-road: a road north to the bend node (0, 0), another on south-east
// from it, and a loose west-east road at y = 80, x -60 to 60. Opened at 2×
// zoom, centred on the bend.
const toScreen = screenAt(2);

const roadsAt = (graph: GraphData, nodeId: string) =>
	graph.segments.filter((s) => s.startNodeId === nodeId || s.endNodeId === nodeId).length;

test.describe('Roads that cross where they show', () => {
	test.beforeEach(async ({ page }) => {
		await openScene(page, 'bend-and-road', 'topdown&model&cam=0,0,2');
	});

	test('a road dragged across another shows refused, and let go there goes back', async ({
		page
	}) => {
		const before = await liveGraph(page);
		const a = toScreen(30, 80);
		const b = toScreen(30, -30);
		await page.mouse.move(a.x, a.y);
		await page.mouse.down();
		await page.mouse.move(b.x, b.y, { steps: 8 });
		await expect.poll(async () => (await editorLook(page)).refused).toEqual(['loose']);
		await page.screenshot({ path: 'test-results/crossings-refused-move.png' });
		await page.mouse.up();

		expect(await liveGraph(page)).toEqual(before);
		expect((await editorLook(page)).refused).toEqual([]);
		await expect(page.getByTitle('Undo (⌘Z)')).toBeDisabled();
		// The press selected the road; the selection goes back to none.
		expect((await editorLook(page)).selection).toEqual([]);
	});

	test('a road held refused as the tool changes goes back', async ({ page }) => {
		const before = await liveGraph(page);
		const a = toScreen(30, 80);
		const b = toScreen(30, -30);
		await page.mouse.move(a.x, a.y);
		await page.mouse.down();
		await page.mouse.move(b.x, b.y, { steps: 8 });
		await expect.poll(async () => (await editorLook(page)).refused).toEqual(['loose']);
		// The first preset's key arms draw mode.
		await page.keyboard.press('1');
		await page.mouse.up();

		expect(await liveGraph(page)).toEqual(before);
		await expect(page.getByTitle('Undo (⌘Z)')).toBeDisabled();
	});

	test('a road drawn straight through a node joins it', async ({ page }) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await canvas.click({ position: toScreen(-80, 0), force: true });
		const position = toScreen(80, 0);
		await canvas.hover({ position, force: true });
		const preview = await page.evaluate(() =>
			(window as unknown as { __ghostGraph: () => GraphData }).__ghostGraph()
		);
		expect(roadsAt(preview, 'bend')).toBe(4);
		expect(roadsAt(await liveGraph(page), 'bend')).toBe(2);
		await canvas.click({ position, force: true });
		await page.keyboard.press('Escape');
		await page.keyboard.press('Escape');

		const graph = await liveGraph(page);
		expect(roadsAt(graph, 'bend')).toBe(4);
		await page.screenshot({ path: 'test-results/crossings-draw-through-node.png' });
	});
});
