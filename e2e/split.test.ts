import { expect, test, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { openGraph, liveGraph, screenAt, toScreen } from './app';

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

const enterSplitMode = (page: Page) =>
	page.getByTitle('Split (click a road to cut it at that point)').click();

test.describe('Split tool', () => {
	test.beforeEach(async ({ page }) => {
		await openGraph(page, GRAPH_DATA);
	});

	test('clicking a road cuts it into two segments at that point', async ({ page }) => {
		await enterSplitMode(page);
		await page.locator('canvas').click({ position: toScreen(20, 0) });

		await expect.poll(async () => (await liveGraph(page)).nodes.length).toBe(3);

		const graph = await liveGraph(page);
		expect(graph.segments.length).toBe(2);

		const newNode = graph.nodes.find((node) => node.id !== 'node-0' && node.id !== 'node-1')!;
		expect(Math.abs(newNode.x - 20)).toBeLessThan(8);
		expect(Math.abs(newNode.y)).toBeLessThan(8);

		// Both halves keep the original four-lane cross-section.
		for (const segment of graph.segments) {
			expect(segment.lanes.length).toBe(4);
		}
	});

	test('Escape exits split mode back to select', async ({ page }) => {
		await enterSplitMode(page);
		await page.keyboard.press('Escape');

		// Back in select mode a click selects the road (opening the lane panel)
		// instead of cutting it.
		await page.locator('canvas').click({ position: toScreen(20, 0) });
		await expect(page.locator('aside')).toBeVisible();
		expect((await liveGraph(page)).segments.length).toBe(1);
	});
});

test('a long road can be cut near its visible end when the rings are clear', async ({ page }) => {
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'node-0', x: 0, y: 0 },
				{ id: 'node-1', x: 2000, y: 0 }
			],
			segments: [{ ...GRAPH_DATA.segments[0], offsetStart: 16, offsetEnd: 16 }]
		},
		'topdown&model&cam=0,16,4'
	);
	await enterSplitMode(page);
	const at = screenAt(4, { x: 0, y: 16 });
	const canvas = page.locator('canvas');
	await canvas.click({ position: at(0, 16) });
	expect((await liveGraph(page)).segments).toHaveLength(1);
	await canvas.click({ position: at(25, 16) });
	const data = await liveGraph(page);
	expect(data.segments).toHaveLength(2);
	expect(data.nodes.find((n) => n.id === 'node-2')!.x).toBeCloseTo(25, 4);
});
