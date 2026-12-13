import { expect, test } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { editorLook, openGraph, liveGraph, toScreen } from './app';

const GRAPH_DATA = {
	nodes: [
		{ id: 'node-0', x: -200, y: 0 },
		{ id: 'node-1', x: 0, y: 0 },
		{ id: 'node-2', x: 200, y: 0 }
	],
	segments: [
		{
			id: 'segment-0',
			startNodeId: 'node-0',
			endNodeId: 'node-1',
			lanes: createLanesFrom('street')
		},
		{
			id: 'segment-1',
			startNodeId: 'node-1',
			endNodeId: 'node-2',
			lanes: createLanesFrom('avenue')
		}
	]
};

test.describe('Marquee Selection', () => {
	test('Escape restores the previous selection and stops the marquee', async ({ page }) => {
		await openGraph(page, GRAPH_DATA);
		const first = toScreen(-100, 0);
		await page.mouse.click(first.x, first.y);
		const selected = async () => (await editorLook(page)).selection.map((s) => s.id);
		expect(await selected()).toEqual(['segment-0']);

		const start = toScreen(-30, -60);
		const end = toScreen(220, 60);
		for (const additive of [false, true]) {
			if (additive) await page.keyboard.down('Shift');
			await page.mouse.move(start.x, start.y);
			await page.mouse.down();
			await page.mouse.move(end.x, end.y);
			await page.keyboard.press('Escape');
			expect(await selected()).toEqual(['segment-0']);
			await page.mouse.move(end.x + 20, end.y + 20);
			await page.mouse.up();
			if (additive) await page.keyboard.up('Shift');
			expect(await selected()).toEqual(['segment-0']);
		}
	});

	test('dragging a rectangle selects the contained nodes and segments', async ({ page }) => {
		await openGraph(page, GRAPH_DATA);

		const start = toScreen(-250, -60);
		const end = toScreen(50, 60);
		await page.mouse.move(start.x, start.y);
		await page.mouse.down();
		await page.mouse.move(end.x, end.y);
		await page.mouse.up();

		const panel = page.locator('aside');
		await expect(panel).toBeVisible();
		await expect(panel.locator('input[type="number"]')).toHaveCount(4);

		await page.locator('body').press('Escape');
		await expect(panel).not.toBeVisible();

		const allStart = toScreen(-250, -60);
		const allEnd = toScreen(250, 60);
		await page.mouse.move(allStart.x, allStart.y);
		await page.mouse.down();
		await page.mouse.move(allEnd.x, allEnd.y);
		await page.mouse.up();

		await expect(panel.getByText('different lanes')).toBeVisible();

		await page.locator('body').press('Delete');
		const saved = await liveGraph(page);
		expect(saved.nodes).toHaveLength(0);
		expect(saved.segments).toHaveLength(0);
	});
});
