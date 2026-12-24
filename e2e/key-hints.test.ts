import { expect, test, type Page } from '@playwright/test';
import { editorLook, liveGraph, openEditor, openScene, screenAt } from './app';
import { shownAt } from '../src/lib/core/road-line';
import { nodeOf, segmentOf } from '../unit/model';

// A key hint shows only while its key would change what is under way, each
// as its keys and what they do.
const hints = (page: Page) => async () =>
	(await editorLook(page)).hints.map((h) => `${h.keys.join('/')}: ${h.label}`);

const CAMERA = ['Alt-drag/Space-drag: Move the camera'];
const HEIGHT = 'PgUp/PgDn: Raise or lower';
const ADD = ['Shift-click: Add to the selection', HEIGHT];

test('drawing shows a key only while a road is under way', async ({ page }, testInfo) => {
	await openEditor(page);
	const canvas = page.locator('canvas');
	const shown = hints(page);
	const hover = (x: number, y: number) => canvas.hover({ position: { x, y }, force: true });
	const click = (x: number, y: number) => canvas.click({ position: { x, y }, force: true });

	await page.getByRole('button', { name: 'Street' }).click();
	await page.getByRole('button', { name: 'Curve', exact: true }).click();
	await hover(250, 400);
	await expect.poll(shown).toEqual([]);

	await click(250, 400);
	await hover(450, 400);
	await expect.poll(shown).toEqual(['Shift: Snap the direction', HEIGHT, 'Tab: Change draw style']);

	await click(450, 400);
	await hover(600, 250);
	await expect.poll(shown).toEqual(['F: Flip the curve', HEIGHT, 'Esc: End the road']);
	await page.screenshot({ path: testInfo.outputPath('curving.png') });

	await page.getByRole('button', { name: 'Straight', exact: true }).click();
	await expect.poll(shown).toEqual(['Shift: Snap the direction', HEIGHT, 'Esc: End the road']);
	await hover(350, 400);
	await expect.poll(shown).toEqual([': Roads overlap', 'Mod: No snapping', 'Esc: End the road']);

	await page.keyboard.press('Escape');
	await expect.poll(shown).toEqual([]);

	await click(250, 400);
	await click(250, 400);
	await hover(250, 300);
	await expect.poll(shown).toEqual(['Shift: Snap the direction', HEIGHT, 'Tab: Change draw style']);
});

test('the keys for height show until they have been used once', async ({ page }) => {
	const toScreen = screenAt(4);
	await openScene(page, 'handles', 'topdown&model&cam=0,0,4');
	const shown = hints(page);
	const road = toScreen(-53.4, 12.41);
	await page.mouse.click(road.x, road.y);
	await expect.poll(shown).toEqual(ADD);
	await page.keyboard.press('PageUp');
	await expect.poll(shown).toEqual(ADD.slice(0, 1));
	await page.reload();
	await expect(page.getByTestId('city-name')).toBeVisible();
	await expect.poll(shown).toEqual(CAMERA);
	await page.mouse.click(road.x, road.y);
	await expect.poll(shown).toEqual(ADD.slice(0, 1));
});

test('a ring under way shows F only where turning it round shows', async ({ page }) => {
	await openEditor(page);
	const canvas = page.locator('canvas');
	const shown = hints(page);
	const ring = async () => {
		await canvas.click({ position: { x: 400, y: 360 }, force: true });
		await canvas.hover({ position: { x: 500, y: 360 }, force: true });
	};

	await page.getByRole('button', { name: 'Street' }).click();
	await page.getByRole('button', { name: 'Circle', exact: true }).click();
	await ring();
	await expect.poll(shown).toEqual([]);
	await page.keyboard.press('Escape');

	await page.getByRole('button', { name: 'One-way lane' }).click();
	await canvas.hover({ position: { x: 400, y: 360 }, force: true });
	await expect.poll(shown).toEqual([]);
	await ring();
	await expect.poll(shown).toEqual(['F: Flip direction']);
});

test('selecting shows how to select more, and a drag what Shift does to it', async ({
	page
}, testInfo) => {
	const toScreen = screenAt(4);
	await openScene(page, 'handles', 'topdown&model&cam=0,0,4');
	const shown = hints(page);
	const held = async (at: { x: number; y: number }, by = 0) => {
		await page.mouse.move(at.x, at.y);
		await page.mouse.down();
		if (by) await page.mouse.move(at.x, at.y + by, { steps: 2 });
		const list = await shown();
		if (by) await page.mouse.move(at.x, at.y, { steps: 2 });
		await page.mouse.up();
		return list;
	};

	const graph = await liveGraph(page);
	const curve = { ...segmentOf(graph, 'curve'), offsetStart: 2, offsetEnd: 2 };
	const offset = shownAt(curve, nodeOf(graph, 'a'), nodeOf(graph, 'b'), 0.25).point;
	const road = toScreen(-53.4, 12.41);
	await expect.poll(shown).toEqual(CAMERA);
	await page.mouse.click(road.x, road.y);
	await expect(page.locator('aside')).toBeVisible();
	await expect.poll(shown).toEqual(ADD);
	await page.screenshot({ path: testInfo.outputPath('selected.png') });
	expect(await held(toScreen(-65, -3), 20)).toEqual(['Shift: Snap the curve']);
	expect(await held(toScreen(offset.x, offset.y))).toEqual(['Shift: Snap to lanes and edges']);
	expect(await held(road, 20)).toEqual([]);

	const node = toScreen(25, 20);
	expect(await held(node)).toEqual(ADD);
	expect(await held(node, 20)).toEqual(['Shift: Snap into line']);
	expect(await held(toScreen(35, 20))).toEqual(['Shift: Set back every road']);

	await page.keyboard.press('Escape');
	await expect.poll(shown).toEqual(CAMERA);

	await page.mouse.click(road.x, road.y);
	await expect(page.locator('aside')).toBeVisible();
	const handle = toScreen(-65, -3);
	await page.mouse.move(handle.x, handle.y);
	await page.mouse.down();
	await page.mouse.move(handle.x, handle.y + 20, { steps: 2 });
	await expect.poll(shown).toEqual(['Shift: Snap the curve']);
	await page.keyboard.press('Delete');
	await expect.poll(shown).toEqual([]);
	await page.mouse.up();
	await expect.poll(shown).toEqual(CAMERA);
});

test('a dead end with nothing to line up with shows no Shift', async ({ page }) => {
	const toScreen = screenAt(2.5);
	await openScene(page, 'two-way-end', 'topdown&model&cam=0,0,2.5');
	const b = toScreen(60, 0);
	await page.mouse.move(b.x, b.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y + 40, { steps: 2 });
	await expect.poll(async () => nodeOf(await liveGraph(page), 'b').y).toBeGreaterThan(5);
	expect(await hints(page)()).toEqual([]);
	await page.mouse.up();
});

test('a road between junctions offers lane snapping on the offset handle', async ({ page }) => {
	const toScreen = screenAt(2);
	await openScene(page, 'offset', 'topdown&model&cam=0,0,2');
	const road = toScreen(0, -4);
	await page.mouse.click(road.x, road.y);
	await expect(page.locator('aside')).toBeVisible();
	const handle = toScreen(0, -25);
	await page.mouse.move(handle.x, handle.y);
	await page.mouse.down();
	expect(await hints(page)()).toEqual(['Shift: Snap to lanes and edges']);
	await page.mouse.up();
});
