import { expect, test } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { openGraph } from './app';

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
