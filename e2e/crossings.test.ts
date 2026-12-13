import { expect, test, type Page } from '@playwright/test';
import type { GraphData } from '../src/lib/core/types';
import { editorLook, openScene, liveGraph, screenAt, ghostGraph } from './app';

const toScreen = screenAt(2);

const roadsAt = (graph: GraphData, nodeId: string) =>
	graph.segments.filter((s) => s.startNodeId === nodeId || s.endNodeId === nodeId).length;

async function dragNorthRoad(page: Page) {
	const before = await liveGraph(page);
	const a = toScreen(0, -30);
	const b = toScreen(-20, -30);
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y);
	const moved = await liveGraph(page);
	expect(moved.nodes).not.toEqual(before.nodes);
	return { before, moved };
}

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
		expect((await editorLook(page)).selection).toEqual([]);
	});

	test('a valid move held as the tool changes is its own undo step', async ({ page }) => {
		const { before, moved } = await dragNorthRoad(page);
		await page.keyboard.press('1');
		await page.mouse.up();
		await page.keyboard.press('Escape');

		const next = toScreen(-40, -30);
		await page.mouse.down();
		await page.mouse.move(next.x, next.y);
		expect(await liveGraph(page)).not.toEqual(moved);
		await page.keyboard.press('Escape');
		await page.mouse.up();
		expect(await liveGraph(page)).toEqual(moved);
		await page.keyboard.press('ControlOrMeta+z');
		expect(await liveGraph(page)).toEqual(before);
	});

	test('a road held refused as the tool changes goes back', async ({ page }) => {
		const before = await liveGraph(page);
		const a = toScreen(30, 80);
		const b = toScreen(30, -30);
		await page.mouse.move(a.x, a.y);
		await page.mouse.down();
		await page.mouse.move(b.x, b.y, { steps: 8 });
		await expect.poll(async () => (await editorLook(page)).refused).toEqual(['loose']);
		await page.keyboard.press('1');
		await page.mouse.up();

		expect(await liveGraph(page)).toEqual(before);
		await expect(page.getByTitle('Undo (⌘Z)')).toBeDisabled();
	});

	test('Delete during a move leaves the shared node where it started', async ({ page }) => {
		const { before } = await dragNorthRoad(page);
		await page.keyboard.press('Delete');
		await page.mouse.up();
		const after = await liveGraph(page);
		expect(after.nodes).toEqual(before.nodes.filter((n) => n.id !== 'n'));
		expect(after.segments).toEqual(before.segments.filter((s) => s.id !== 'north'));
		await page.keyboard.press('ControlOrMeta+z');
		expect(await liveGraph(page)).toEqual(before);
	});

	test('releasing a refused move after Delete keeps the deleted road deselected', async ({
		page
	}) => {
		const a = toScreen(0, -20);
		const b = toScreen(-20, 80);
		await page.mouse.click(a.x, a.y);
		await page.mouse.down();
		await page.mouse.move(b.x, b.y);
		await expect.poll(async () => (await editorLook(page)).refused).toContain('southeast');
		await page.keyboard.press('Delete');
		await page.mouse.up();
		expect((await liveGraph(page)).segments.map((s) => s.id)).toEqual(['southeast', 'loose']);
		await expect(page.locator('aside')).toBeHidden();
	});

	test('a road drawn straight through a node joins it', async ({ page }) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await canvas.click({ position: toScreen(-80, 0), force: true });
		const position = toScreen(80, 0);
		await canvas.hover({ position, force: true });
		const preview = await ghostGraph(page);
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
