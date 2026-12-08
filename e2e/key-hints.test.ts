import { expect, test, type Page } from '@playwright/test';
import { editorLook, liveGraph, openEditor, openScene, screenAt } from './app';
import { shownAt } from '../src/lib/core/road-line';
import { nodeOf, segmentOf } from '../unit/model';

// A key hint shows only while its key would change what is under way, each
// as its keys and what they do.
const hints = (page: Page) => async () =>
	(await editorLook(page)).hints.map((h) => `${h.keys.join('/')}: ${h.label}`);

const CAMERA = ['Alt-drag/Space-drag: Move the camera'];
const ADD = ['Shift-click: Add to the selection'];

test('how to move the camera shows until the camera is first dragged', async ({ page }) => {
	await openEditor(page);
	const shown = hints(page);
	await expect.poll(shown).toEqual(CAMERA);
	await expect(page.getByLabel('Keys')).toContainText('Move the camera');

	// A press that goes nowhere has not moved it.
	await page.keyboard.down('Space');
	await page.mouse.move(400, 300);
	await page.mouse.down();
	await page.mouse.up();
	expect(await shown()).toEqual(CAMERA);

	await page.mouse.down();
	await page.mouse.move(500, 300);
	await page.mouse.up();
	await page.keyboard.up('Space');
	await expect.poll(shown).toEqual([]);
	await expect(page.getByLabel('Keys')).toHaveCount(0);

	// Spent for this browser, a reload included.
	await openEditor(page);
	expect(await shown()).toEqual([]);
});

test('drawing shows a key only while a road is under way', async ({ page }, testInfo) => {
	await openEditor(page);
	const canvas = page.locator('canvas');
	const shown = hints(page);
	const hover = (x: number, y: number) => canvas.hover({ position: { x, y }, force: true });
	const click = (x: number, y: number) => canvas.click({ position: { x, y }, force: true });

	// A preset armed lists nothing.
	await page.getByRole('button', { name: 'Street' }).click();
	await page.getByRole('button', { name: 'Curve', exact: true }).click();
	await hover(250, 400);
	await expect.poll(shown).toEqual([]);

	// The first piece, straight over open ground.
	await click(250, 400);
	await hover(450, 400);
	await expect.poll(shown).toEqual(['Shift: Snap the direction', 'Tab: Change draw style']);

	// The next curves on from it; from here Esc ends the road.
	await click(450, 400);
	await hover(600, 250);
	await expect.poll(shown).toEqual(['F: Flip the curve', 'Esc: End the road']);
	await page.screenshot({ path: testInfo.outputPath('curving.png') });

	// Laid straight instead, F has nothing to flip; with its end caught on
	// the first road, ⌘/Ctrl frees it.
	await page.getByRole('button', { name: 'Straight', exact: true }).click();
	await expect.poll(shown).toEqual(['Shift: Snap the direction', 'Esc: End the road']);
	await hover(350, 400);
	await expect.poll(shown).toEqual(['Mod: No snapping', 'Esc: End the road']);

	await page.keyboard.press('Escape');
	await expect.poll(shown).toEqual([]);

	// A start clicked twice lays nothing: what follows is still a first piece.
	await click(250, 400);
	await click(250, 400);
	await hover(250, 300);
	await expect.poll(shown).toEqual(['Shift: Snap the direction', 'Tab: Change draw style']);
});

test('a ring under way shows F only where turning it round shows', async ({ page }) => {
	await openEditor(page);
	const canvas = page.locator('canvas');
	const shown = hints(page);
	const ring = async () => {
		await canvas.click({ position: { x: 400, y: 360 }, force: true });
		await canvas.hover({ position: { x: 500, y: 360 }, force: true });
	};

	// A street reads the same from either side; a one-way lane does not.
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

// The handles scene, at 4× zoom: a curved road a–b offset 2 m right of its
// line, and node t between a narrow street and an avenue, each stopped 10 m
// short of it.
test('selecting shows how to select more, and a drag what Shift does to it', async ({
	page
}, testInfo) => {
	const toScreen = screenAt(4);
	await openScene(page, 'handles', 'topdown&model&cam=0,0,4');
	const shown = hints(page);
	// What shows with `at` pressed and, when `by` is given, dragged that far.
	const held = async (at: { x: number; y: number }, by = 0) => {
		await page.mouse.move(at.x, at.y);
		await page.mouse.down();
		if (by) await page.mouse.move(at.x, at.y + by, { steps: 2 });
		const list = await shown();
		if (by) await page.mouse.move(at.x, at.y, { steps: 2 });
		await page.mouse.up();
		return list;
	};

	// The curved road selected: its curve's handle, then its offset handle
	// and the road itself, which Shift does nothing to: no road meets this
	// one for its offset to line up with.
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
	expect(await held(toScreen(offset.x, offset.y))).toEqual([]);
	expect(await held(road, 20)).toEqual([]);

	// Node t: pressed it still offers more selecting, dragged what Shift
	// does; then its setback handle on the avenue.
	const node = toScreen(25, 20);
	expect(await held(node)).toEqual(ADD);
	expect(await held(node, 20)).toEqual(['Shift: Snap into line']);
	expect(await held(toScreen(35, 20))).toEqual(['Shift: Set back every road']);

	await page.keyboard.press('Escape');
	await expect.poll(shown).toEqual(CAMERA);

	// The road deleted from under its held curve handle leaves Shift nothing.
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
});

// Scene two-way-end: one Street from a (0, 0) east to b (60, 0), no other
// road at either end for Shift to line it up with.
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

// Scene offset, at 2× zoom: `mid` runs between T junctions j1 (0, -40) and
// j2 (0, 20), where its ends stay and Shift can centre them.
test('an offset handle held shows Shift where the road has an end to line up', async ({ page }) => {
	const toScreen = screenAt(2);
	await openScene(page, 'offset', 'topdown&model&cam=0,0,2');
	const road = toScreen(0, -4);
	await page.mouse.click(road.x, road.y);
	await expect(page.locator('aside')).toBeVisible();
	const handle = toScreen(0, -25);
	await page.mouse.move(handle.x, handle.y);
	await page.mouse.down();
	expect(await hints(page)()).toEqual(['Shift: Snap into line']);
	await page.mouse.up();
});
