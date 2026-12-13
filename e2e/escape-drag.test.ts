import { expect, test, type Page } from '@playwright/test';
import { shownAt } from '../src/lib/core/road-line';
import { nodeOf, segmentOf } from '../unit/model';
import type { GraphData } from '../src/lib/core/types';
import { editorLook, liveGraph, openScene, screenAt, type Pt } from './app';

const ZOOM = 4;
const toScreen = screenAt(ZOOM);
const road = toScreen(-53.4, 12.41);

test.beforeEach(async ({ page }) => {
	await openScene(page, 'handles', `topdown&model&cam=0,0,${ZOOM}`);
});

async function dragAndEscape(page: Page, from: Pt, to: Pt, moved: (graph: GraphData) => unknown) {
	const before = await liveGraph(page);
	const undo = page.getByTitle('Undo (⌘Z)');
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await expect.poll(async () => moved(await liveGraph(page))).not.toEqual(moved(before));

	await page.keyboard.down('Escape');
	await page.keyboard.down('Escape');
	await page.keyboard.up('Escape');
	expect(await liveGraph(page)).toEqual(before);
	await expect(undo).toBeDisabled();

	await page.mouse.move(to.x + 30, to.y + 30, { steps: 4 });
	expect(await liveGraph(page)).toEqual(before);
	await page.mouse.up();
	expect(await liveGraph(page)).toEqual(before);
	await expect(undo).toBeDisabled();
}

const place = (id: string) => (graph: GraphData) => nodeOf(graph, id);

test('Escape puts a dragged road back and keeps it selected', async ({ page }) => {
	const panel = page.locator('aside');
	const away = { x: road.x + 40, y: road.y + 60 };
	for (let i = 0; i < 2; i++) {
		await dragAndEscape(page, road, away, place('a'));
		expect((await editorLook(page)).selection.map((s) => s.id)).toEqual(['curve']);
		await expect(panel).toBeVisible();
	}

	await page.keyboard.press('Escape');
	await expect(panel).toBeHidden();
});

test('Escape puts a dragged curve or offset handle back', async ({ page }) => {
	const graph = await liveGraph(page);
	const curve = { ...segmentOf(graph, 'curve'), offsetStart: 2, offsetEnd: 2 };
	const offset = shownAt(curve, nodeOf(graph, 'a'), nodeOf(graph, 'b'), 0.25);
	await page.mouse.click(road.x, road.y);
	await expect(page.locator('aside')).toBeVisible();

	const handle = toScreen(-65, -3);
	await dragAndEscape(
		page,
		handle,
		{ x: handle.x, y: handle.y + 60 },
		(g) => segmentOf(g, 'curve').controlY
	);
	await dragAndEscape(
		page,
		toScreen(offset.point.x, offset.point.y),
		toScreen(offset.point.x + offset.normal.x * 6, offset.point.y + offset.normal.y * 6),
		(g) => segmentOf(g, 'curve').offsetStart
	);
	expect((await editorLook(page)).selection.map((s) => s.id)).toEqual(['curve']);
});

test('Escape puts a dragged node or setback handle back', async ({ page }) => {
	const node = toScreen(25, 20);
	await page.mouse.click(node.x, node.y);
	await expect.poll(async () => (await editorLook(page)).guides.length).toBeGreaterThan(0);

	await dragAndEscape(page, node, { x: node.x + 20, y: node.y + 50 }, place('t'));
	await dragAndEscape(
		page,
		toScreen(35, 20),
		toScreen(42, 20),
		(g) => nodeOf(g, 't').junction?.setbacks?.wide
	);
});

test('Escape puts a slid or resized crosswalk back and keeps it selected', async ({ page }) => {
	const east = (g: GraphData) => nodeOf(g, 'j').junction?.crossings?.find((c) => c.road === 'je');
	const outlined = async () => (await editorLook(page)).crosswalks;
	const selected = [{ key: 'j|je|start|l0,l3', tone: 'selected' }];

	await dragAndEscape(page, toScreen(80.5, -32), toScreen(86.5, -32), (g) => east(g)?.at);
	await expect.poll(outlined).toEqual(selected);
	await dragAndEscape(page, toScreen(84, -30), toScreen(86, -30), (g) => east(g)?.depth);
	await expect.poll(outlined).toEqual(selected);
});
