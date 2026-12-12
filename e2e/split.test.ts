import { expect, test, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { openGraph, openScene, liveGraph, screenAt, toScreen } from './app';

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

test('a split preserves the lanes and can be joined back after leaving the tool', async ({
	page
}) => {
	await openGraph(page, GRAPH_DATA);
	const canvas = page.locator('canvas');
	const before = await liveGraph(page);
	await enterSplitMode(page);
	await canvas.click({ position: toScreen(20, 0) });
	const split = await liveGraph(page);
	expect(split.segments).toHaveLength(2);
	expect(split.nodes).toHaveLength(3);
	const cut = split.nodes.find((n) => !before.nodes.some((old) => old.id === n.id))!;
	expect(Math.hypot(cut.x - 20, cut.y)).toBeLessThan(1);
	for (const half of split.segments) expect(half.lanes).toEqual(before.segments[0].lanes);
	await page.keyboard.press('Escape');
	await canvas.click({ position: toScreen(-30, 0) });
	await expect(page.locator('aside')).toBeVisible();
	await canvas.click({ position: toScreen(cut.x, cut.y) });
	await page.getByTitle(/^Join —/).click();
	const joined = await liveGraph(page);
	expect(joined.nodes).toEqual(before.nodes);
	expect(joined.segments).toMatchObject([
		{ startNodeId: 'node-0', endNodeId: 'node-1', lanes: before.segments[0].lanes }
	]);
});

test('a junction with branches cannot be dissolved', async ({ page }) => {
	await openScene(page, 'connectors-demo');
	await page.locator('canvas').click({ position: toScreen(0, 0) });
	await expect(page.getByTitle(/^Join —/)).toHaveCount(0);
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
