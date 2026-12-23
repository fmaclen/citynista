import { expect, test } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { liveGraph, openGraph } from './app';

const STREET = {
	nodes: [
		{ id: 'node-0', x: -90, y: 0 },
		{ id: 'node-1', x: 90, y: 0 }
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

test('houses line a street, and the button takes them and the trees away until it is pressed again', async ({
	page
}) => {
	await openGraph(page, STREET, 'cam=0,0,3,30,50');
	const canvas = page.locator('canvas');
	const button = page.getByTitle('Show houses and trees');
	await expect(button).toHaveAttribute('aria-pressed', 'false');
	const bare = await canvas.screenshot();
	await button.click();
	await expect(button).toHaveAttribute('aria-pressed', 'true');
	await expect.poll(async () => (await canvas.screenshot()).equals(bare)).toBe(false);
	await page.reload();
	await expect(button).toHaveAttribute('aria-pressed', 'true');
	await button.click();
	await expect(button).toHaveAttribute('aria-pressed', 'false');
});

test('streets laid while the houses are hidden have theirs when they come back', async ({
	page
}) => {
	await openGraph(page, STREET, 'cam=0,0,2,0,40&stats&model');
	// What the last frame drew.
	const drawn = () =>
		page.evaluate(() =>
			(window as unknown as { __renderTriangles: () => number }).__renderTriangles()
		);
	const button = page.getByTitle('Show houses and trees');
	const bare = await drawn();
	const patient = { timeout: 20_000 };
	const rest = () => expect(page.getByText('Idle', { exact: true })).toBeVisible(patient);
	await button.click();
	await expect.poll(drawn, patient).toBeGreaterThan(2 * bare);
	await rest();
	const lined = await drawn();
	await button.click();
	await expect.poll(drawn, patient).toBeLessThan(lined / 2);

	await page.getByRole('button', { name: 'Street' }).click();
	await page.mouse.click(300, 200);
	await page.mouse.click(700, 200);
	await expect.poll(async () => (await liveGraph(page)).segments.length).toBe(2);
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await button.click();
	// Two streets lined, not one.
	await expect.poll(drawn, patient).toBeGreaterThan(1.3 * lined);
});
