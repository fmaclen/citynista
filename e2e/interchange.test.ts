import { expect, test } from '@playwright/test';
import { editorLook, openEditor, screenAt } from './app';

test('both sides of the Neighbourhood crossover can be picked above the freeway', async ({
	page
}, info) => {
	await openEditor(page, 'example=neighbourhood&model&cam=620,-420,2.5', 'Neighbourhood');
	const view = screenAt(2.5, { x: 620, y: -420 });
	await page.screenshot({ path: info.outputPath('diverging-diamond.png') });
	for (const [y, deck] of [
		[-425, 'segment-456'],
		[-415, 'segment-469']
	] as const) {
		const at = view(620, y);
		await page.mouse.click(at.x, at.y);
		await expect(page.getByTestId('elevation')).toHaveText('5 m');
		expect((await editorLook(page)).selection.map((s) => s.id)).toEqual([deck]);
		await page.keyboard.press('Escape');
	}
});
