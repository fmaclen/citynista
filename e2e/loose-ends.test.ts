import { expect, test, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { GraphData } from '../src/lib/core/types';
import { editorLook, openGraph, screenAt } from './app';

// An end that connects to nothing carries a dead-end badge (`loose` in
// core/anchors.ts) while a preset is armed, and none otherwise.

const at = screenAt(4);
const badged = async (page: Page) => (await editorLook(page)).loose.sort();

test('loose ends are badged while a preset is armed, until a path drawn on joins them', async ({
	page
}) => {
	const graph: GraphData = {
		nodes: [
			{ id: 'w', x: -60, y: 0 },
			{ id: 'e', x: 60, y: 0 },
			{ id: 'pj', x: 0, y: -4.5, joined: { road: 'street', t: 0.5, side: 'left' } },
			{ id: 'pf', x: 0, y: -30 }
		],
		segments: [
			{ id: 'street', startNodeId: 'w', endNodeId: 'e', lanes: createLanesFrom('street') },
			{ id: 'foot', startNodeId: 'pj', endNodeId: 'pf', lanes: createLanesFrom('path') }
		]
	};
	await openGraph(page, graph, 'topdown&model&cam=0,0,4');
	expect(await badged(page)).toEqual([]);
	await page.locator('nav').getByRole('button', { name: 'Path' }).click();
	await page.getByRole('button', { name: 'Straight', exact: true }).click();
	await expect.poll(() => badged(page)).toEqual(['e', 'pf', 'w']);
	const canvas = page.locator('canvas');
	for (const [x, y] of [
		[0, -30],
		[20, -2]
	])
		await canvas.click({ position: at(x, y), force: true });
	await expect.poll(() => badged(page)).toEqual(['e', 'w']);
	for (let i = 0; i < 2; i++) await page.locator('body').press('Escape');
	await expect.poll(() => badged(page)).toEqual([]);
	await page.locator('body').press('ControlOrMeta+z');
	await page.locator('nav').getByRole('button', { name: 'Path' }).click();
	await expect.poll(() => badged(page)).toEqual(['e', 'pf', 'w']);
});
