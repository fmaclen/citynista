import { expect, test, type Page } from '@playwright/test';
import { expectSelectMode, liveGraph, openScene, screenAt } from './app';

const MAX_ZOOM = 10;

const open = async (page: Page, zoom: number, cx: number) => {
	await openScene(page, 'tight-junction', `topdown&model&cam=${cx},0,${zoom}`);
	return screenAt(zoom, { x: cx, y: 0 });
};

const lanePanel = (page: Page) => page.locator('aside');

test.describe('Tight junction', () => {
	test('a split near an end lands and zooming uncovers a short road', async ({ page }) => {
		const toScreen = await open(page, 1, 0);

		await page.keyboard.press('Escape');
		await page.getByTitle('Split (click a road to cut it at that point)').click();
		const cut = toScreen(-48, 60);
		await page.mouse.move(cut.x, cut.y);
		await page.mouse.click(cut.x, cut.y);
		await expect.poll(async () => (await liveGraph(page)).segments.length).toBe(5);

		await page.keyboard.press('Escape');
		await expectSelectMode(page);
		const gap = { x: 664, y: 360 };
		await page.mouse.click(gap.x, gap.y);
		await expect(lanePanel(page)).not.toBeVisible();
		await page.keyboard.press('Escape');
		await page.mouse.move(640, 360);
		for (let i = 0; i < 25; i++) await page.mouse.wheel(0, -100);
		await expect(async () => {
			await page.mouse.click(gap.x, gap.y);
			await expect(lanePanel(page)).toBeVisible({ timeout: 500 });
		}).toPass();
	});

	test('a 5 m road can be selected and dragged between its junctions', async ({
		page
	}, testInfo) => {
		const toScreen = await open(page, MAX_ZOOM, 2.5);

		const mid = toScreen(2.5, 0);
		await page.mouse.move(mid.x, mid.y);
		await page.screenshot({ path: testInfo.outputPath('hover.png') });
		await page.mouse.click(mid.x, mid.y);
		await expect(lanePanel(page)).toBeVisible();
		await page.screenshot({ path: testInfo.outputPath('selected.png') });

		const grab = toScreen(2.5, 4);
		await page.mouse.move(grab.x, grab.y);
		await page.mouse.down();
		await page.mouse.move(grab.x, grab.y + 15, { steps: 3 });
		await page.mouse.move(grab.x, grab.y + 30, { steps: 3 });
		await page.mouse.up();
		const { nodes } = await liveGraph(page);
		const y = (id: string) => nodes.find((n) => n.id === id)!.y;
		expect([y('a'), y('d')]).toEqual([0, 0]);
		expect(y('b')).toBeGreaterThan(0);
		expect(y('c')).toBeCloseTo(y('b'));
	});
});
