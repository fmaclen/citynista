import { expect, test, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { openGraph, liveGraph, toScreen, screenAt, ghostGraph } from './app';

const GRAPH_DATA = {
	nodes: [
		{ id: 'node-0', x: -100, y: 0 },
		{ id: 'node-1', x: 0, y: 0 }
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

async function copySegment(page: Page) {
	await page.locator('canvas').click({ position: toScreen(-50, 0) });
	await expect(page.locator('aside')).toBeVisible();
	await page.keyboard.press('ControlOrMeta+c');
	await page.keyboard.press('Escape');
	await expect(page.locator('aside')).not.toBeVisible();
}

test.describe('Paste placement', () => {
	test.beforeEach(async ({ page }) => {
		await openGraph(page, GRAPH_DATA);
	});

	test('an endpoint dropped on an existing node attaches instead of duplicating', async ({
		page
	}) => {
		await copySegment(page);

		await page.keyboard.press('ControlOrMeta+v');
		const drop = toScreen(50, 0);
		await page.mouse.move(drop.x, drop.y);
		await page.mouse.click(drop.x, drop.y);

		await expect.poll(async () => (await liveGraph(page)).nodes.length).toBe(3);

		const graph = await liveGraph(page);
		expect(graph.segments.length).toBe(2);
		const clone = graph.segments.find((segment) => segment.id !== 'segment-0')!;
		expect([clone.startNodeId, clone.endNodeId]).toContain('node-1');
	});

	test('pasting onto the just-copied segment makes a floating copy', async ({ page }) => {
		await page.locator('canvas').click({ position: toScreen(-50, 0) });
		await expect(page.locator('aside')).toBeVisible();
		await page.keyboard.press('ControlOrMeta+c');

		await page.keyboard.press('ControlOrMeta+v');
		const drop = toScreen(0, 80);
		await page.mouse.move(drop.x, drop.y);
		await page.mouse.click(drop.x, drop.y);

		await expect.poll(async () => (await liveGraph(page)).segments.length).toBe(2);
	});

	test('Escape cancels placement without creating anything', async ({ page }) => {
		await copySegment(page);

		await page.keyboard.press('ControlOrMeta+v');
		const hover = toScreen(50, 60);
		await page.mouse.move(hover.x, hover.y);
		await page.keyboard.press('Escape');

		// A click where the copy would have gone places nothing.
		await page.mouse.click(hover.x, hover.y);
		const graph = await liveGraph(page);
		expect(graph.segments.length).toBe(1);
		expect(graph.nodes.length).toBe(2);
	});
});

test('a pasted road previews and joins the shifted ring without moving off its visible line', async ({
	page
}, info) => {
	await openGraph(
		page,
		{
			nodes: [...GRAPH_DATA.nodes, { id: 'w', x: -100, y: -40 }, { id: 'e', x: 0, y: -40 }],
			segments: [
				{ ...GRAPH_DATA.segments[0], offsetStart: 24, offsetEnd: 24 },
				{ id: 'source', startNodeId: 'w', endNodeId: 'e', lanes: createLanesFrom('street') }
			]
		},
		'topdown&model&cam=0,0,3'
	);
	const canvas = page.locator('canvas'),
		at = screenAt(3);
	await canvas.click({ position: at(-50, -40) });
	await page.keyboard.press('ControlOrMeta+c');
	await page.keyboard.press('Escape');
	await page.keyboard.press('ControlOrMeta+v');
	const position = at(50, 24);
	await canvas.hover({ position });
	const preview = await ghostGraph(page);
	const clone = preview.segments.find((s) => s.startNodeId === 'node-1');
	expect(clone?.startOrigin).toEqual({ x: 0, y: 24 });
	expect(preview.segments.some((s) => s.id === 'source')).toBe(false);
	await page.screenshot({ path: info.outputPath('paste-shifted-ring.png') });
	await canvas.click({ position });
	const after = await liveGraph(page);
	expect(after.segments.find((s) => s.id === clone!.id)).toEqual(clone);
	expect(after.nodes).toHaveLength(5);
});
