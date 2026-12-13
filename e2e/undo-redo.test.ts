import { expect, test, type Page } from '@playwright/test';
import { expectSelectMode, openEditor, liveGraph } from './app';

async function drawStreet(page: Page) {
	await page.getByRole('button', { name: 'Street' }).click();
	for (const x of [200, 400, 600]) await page.locator('canvas').click({ position: { x, y: 300 } });
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
}

test.beforeEach(async ({ page }) => {
	await openEditor(page);
});

test('undo and redo step through drawn segments', async ({ page }) => {
	const undo = page.getByTitle('Undo (⌘Z)');
	const redo = page.getByTitle('Redo (⇧⌘Z)');
	await expect(undo).toBeDisabled();
	await expect(redo).toBeDisabled();
	await drawStreet(page);
	const drawn = await liveGraph(page);
	expect(drawn.segments).toHaveLength(2);
	await undo.click();
	await expect(redo).toBeEnabled();
	expect((await liveGraph(page)).segments).toHaveLength(1);
	await page.keyboard.press('ControlOrMeta+z');
	expect((await liveGraph(page)).segments).toHaveLength(0);
	await page.keyboard.press('ControlOrMeta+Shift+z');
	await redo.click();
	expect(await liveGraph(page)).toEqual(drawn);
});

test('a node drag is one undo step', async ({ page }) => {
	const canvas = page.locator('canvas');
	await page.getByRole('button', { name: 'Street' }).click();
	await canvas.click({ position: { x: 300, y: 300 }, force: true });
	await canvas.click({ position: { x: 500, y: 300 }, force: true });
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await expectSelectMode(page);

	const before = await liveGraph(page);

	await canvas.click({ position: { x: 500, y: 300 }, force: true });
	await page.mouse.move(500, 300);
	await page.mouse.down();
	await page.mouse.move(560, 340, { steps: 6 });
	await page.mouse.up();

	const moved = await liveGraph(page);
	expect(moved).not.toEqual(before);

	await page.keyboard.press('ControlOrMeta+z');
	expect(await liveGraph(page)).toEqual(before);
});

test('click demolishes a segment, marquee demolishes an area, undo restores', async ({ page }) => {
	const canvas = page.locator('canvas');
	await drawStreet(page);
	const before = await liveGraph(page);
	await page.getByTitle('Bulldoze (click or drag to demolish)').click();

	await canvas.click({ position: { x: 300, y: 300 }, force: true });
	expect((await liveGraph(page)).segments.length).toBe(1);

	await page.mouse.move(150, 200);
	await page.mouse.down();
	await page.mouse.move(700, 420, { steps: 4 });
	await page.mouse.up();
	expect((await liveGraph(page)).segments.length).toBe(0);
	expect((await liveGraph(page)).nodes.length).toBe(0);

	await page.keyboard.press('ControlOrMeta+z');
	await page.keyboard.press('ControlOrMeta+z');
	expect(await liveGraph(page)).toEqual(before);

	// Escape leaves bulldoze mode even right after clicking the toolbar
	// button (which must not keep focus).
	await page.keyboard.press('Escape');
	await expectSelectMode(page);
});
