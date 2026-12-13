import { test, expect, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { GraphData } from '../src/lib/core/types';
import { liveGraph, openEditor, openGraph, screenAt, ghostGraph } from './app';

const arc = (preset = 'lane', half = 40, bow = 40): GraphData => ({
	nodes: [
		{ id: 'a', x: -half, y: 0 },
		{ id: 'b', x: half, y: 0 }
	],
	segments: [
		{
			id: 'host',
			startNodeId: 'a',
			endNodeId: 'b',
			controlX: 0,
			controlY: bow,
			lanes: createLanesFrom(preset)
		}
	]
});
const at = screenAt(5);
const arm = async (page: Page, data = arc()) => {
	await openGraph(page, data, 'topdown&model&cam=0,0,5');
	await page.getByRole('button', { name: 'One-way lane' }).click();
};
test('tracing adds a lane alongside an arc, F changes sides, and Undo restores it', async ({
	page
}, info) => {
	await arm(page);
	const canvas = page.locator('canvas');
	const before = await liveGraph(page);
	await canvas.click({ position: at(-40, 0) });
	await canvas.hover({ position: at(40, 0) });
	await expect(page.getByText('Flip side', { exact: true })).toBeVisible();
	expect((await ghostGraph(page)).segments[0].offsetStart).toBe(1.75);
	await page.keyboard.press('f');
	const preview = await ghostGraph(page);
	expect(preview.segments[0].offsetStart).toBe(-1.75);
	await page.screenshot({ path: info.outputPath('parallel-preview.png') });
	await canvas.click({ position: at(40, 0) });
	const after = await liveGraph(page);
	expect(after).toEqual(preview);
	expect(after.segments[0].lanes[1]).toEqual(before.segments[0].lanes[0]);
	await page.mouse.move(60, 60);
	await page.screenshot({ path: info.outputPath('parallel-added.png') });
	await page.keyboard.press('ControlOrMeta+z');
	expect(await liveGraph(page)).toEqual(before);
});

test('Shift makes an independent reverse lane and releasing it restores the merged preview', async ({
	page
}) => {
	await arm(page);
	const canvas = page.locator('canvas');
	await canvas.click({ position: at(40, 0) });
	await canvas.hover({ position: at(-40, 0) });
	await page.keyboard.down('Shift');
	const preview = await ghostGraph(page);
	expect(preview.segments).toHaveLength(2);
	await page.keyboard.up('Shift');
	expect((await ghostGraph(page)).segments).toHaveLength(1);
	await canvas.click({ position: at(-40, 0), modifiers: ['Shift'] });
	const after = await liveGraph(page);
	expect(after.nodes).toHaveLength(4);
	expect(after.segments[1]).toMatchObject({
		offsetStart: -3.5,
		offsetEnd: -3.5,
		controlY: 40,
		lanes: [{ direction: 'backward' }]
	});
});

test('a lane that folds inside a hairpin is refused and can be flipped to the outside', async ({
	page
}, info) => {
	await arm(page, arc('lane', 10, 30));
	const before = await liveGraph(page);
	const canvas = page.locator('canvas');
	await canvas.click({ position: at(-10, 0) });
	await canvas.hover({ position: at(10, 0) });
	await page.keyboard.press('f');
	await expect(page.getByText('Inside edge folds over')).toBeVisible();
	await page.screenshot({ path: info.outputPath('fold.png') });
	await canvas.click({ position: at(10, 0) });
	expect(await liveGraph(page)).toEqual(before);
	await page.keyboard.press('f');
	await canvas.click({ position: at(10, 0) });
	expect((await liveGraph(page)).segments[0].lanes).toHaveLength(2);
});

test('the road widens about its center and marking edits undo separately', async ({
	page
}, info) => {
	await openGraph(page, arc('street'), 'topdown&model&cam=0,0,5');
	await page.locator('canvas').click({ position: at(-20, 15) });
	const panel = page.locator('aside');
	const row = panel.getByRole('listitem').nth(1);
	const width = panel.locator('input[type=number]').nth(2);
	await width.fill('5.5');
	await width.press('Tab');
	const widened = await liveGraph(page);
	expect(widened.segments[0].lanes[2].width).toBe(5.5);
	expect(widened.segments[0].offsetStart ?? 0).toBe(0);
	expect(widened.segments[0].offsetEnd ?? 0).toBe(0);
	const line = row.getByTitle('Change marking');
	await expect(line).toHaveAttribute('data-paint', 'double');
	await line.click();
	await expect(page.getByRole('option', { name: 'Dashed', exact: true })).toBeVisible();
	await page.screenshot({ path: info.outputPath('paint-choices.png'), animations: 'disabled' });
	await page.getByRole('option', { name: 'Dashed', exact: true }).click();
	await expect(line).toHaveAttribute('data-paint', 'dashed');
	expect((await liveGraph(page)).segments[0].lanes[2].leftPaint).toBe('dashed');
	await expect(page.getByRole('listbox')).toHaveCount(0);
	await page.mouse.move(100, 100);
	await page.screenshot({ path: info.outputPath('lane-paint.png') });
	await page.keyboard.press('ControlOrMeta+z');
	expect(await liveGraph(page)).toEqual(widened);
});

test('restoring an avenue marking and widening its median keeps the road centered', async ({
	page
}, info) => {
	await openGraph(page, arc('avenue'), 'topdown&model&cam=0,0,5');
	await page.locator('canvas').click({ position: at(-20, 15) });
	const panel = page.locator('aside');
	const edge = panel.getByRole('listitem').nth(1).getByTitle('Change marking');
	await edge.click();
	await page.getByRole('option', { name: 'None', exact: true }).click();
	await expect(edge).toHaveAttribute('data-paint', 'none');
	await expect(edge).toBeEmpty();
	await page.mouse.move(100, 100);
	await panel.screenshot({ path: info.outputPath('unmarked.png'), animations: 'disabled' });
	await edge.click();
	await expect(page.getByRole('option', { name: 'None', exact: true })).toHaveAttribute(
		'aria-selected',
		'true'
	);
	await page.screenshot({ path: info.outputPath('unmarked-menu.png'), animations: 'disabled' });
	await page.getByRole('option', { name: 'Auto', exact: true }).click();
	await expect(edge.locator('svg')).toBeVisible();
	const median = panel.getByRole('listitem').nth(4).getByRole('spinbutton');
	await panel.getByRole('button', { name: 'Add lane' }).click();
	await median.fill('9');
	await median.press('Tab');
	await expect(panel.getByText('34.5m total')).toBeVisible();
	const [avenue] = (await liveGraph(page)).segments;
	expect([avenue.offsetStart ?? 0, avenue.offsetEnd ?? 0]).toEqual([0, 0]);
});

test('the workshop opens ready to trace the isolated curve', async ({ page }, info) => {
	await openEditor(page, 'example=lane-workshop&model', 'Lane workshop');
	const at = screenAt(2.28);
	const canvas = page.locator('canvas');
	await page.screenshot({ path: info.outputPath('workshop.png') });
	await page.getByRole('button', { name: 'One-way lane' }).click();
	await canvas.click({ position: at(-115, -20) });
	await canvas.hover({ position: at(-15, -20) });
	await expect(page.getByText('Flip side', { exact: true })).toBeVisible();
	await page.screenshot({ path: info.outputPath('workshop-trace.png') });
	await canvas.click({ position: at(-15, -20) });
	expect((await liveGraph(page)).segments.find((s) => s.id === 'arc')!.lanes).toHaveLength(2);
});

test('pasting a footpath across a street creates a crossing and joins both ends', async ({
	page
}) => {
	const data: GraphData = {
		nodes: [
			{ id: 'n', x: -60, y: -30 },
			{ id: 's', x: -60, y: 30 },
			{ id: 'w', x: 0, y: 0 },
			{ id: 'e', x: 80, y: 0 }
		],
		segments: [
			{ id: 'foot', startNodeId: 'n', endNodeId: 's', lanes: createLanesFrom('path') },
			{ id: 'street', startNodeId: 'w', endNodeId: 'e', lanes: createLanesFrom('street') }
		]
	};
	await openGraph(page, data, 'topdown&model&cam=0,0,4');
	const pos = screenAt(4);
	const canvas = page.locator('canvas');
	await canvas.click({ position: pos(-60, 10) });
	await page.keyboard.press('ControlOrMeta+c');
	await page.keyboard.press('Escape');
	await page.keyboard.press('ControlOrMeta+v');
	await canvas.hover({ position: pos(40, 0) });
	const preview = await ghostGraph(page);
	expect((await liveGraph(page)).nodes.some((n) => n.crosswalk)).toBe(false);
	await canvas.click({ position: pos(40, 0) });
	const after = await liveGraph(page);
	const bands = after.nodes.filter((n) => n.crosswalk);
	expect(bands).toHaveLength(1);
	expect(preview.nodes.filter((n) => n.crosswalk || n.joined)).toEqual(
		after.nodes.filter((n) => n.crosswalk || n.joined)
	);
	expect(bands[0].crosswalk?.road).toBe('street');
	expect(
		after.nodes
			.flatMap((n) =>
				n.joined && 'crosswalk' in n.joined && n.joined.crosswalk === bands[0].id
					? [n.joined.side]
					: []
			)
			.sort()
	).toEqual(['left', 'right']);
});

test('a street drawn across an existing path commits the crossing it previews', async ({
	page
}, info) => {
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'a', x: 0, y: -40 },
				{ id: 'b', x: 0, y: 40 }
			],
			segments: [{ id: 'path', startNodeId: 'a', endNodeId: 'b', lanes: createLanesFrom('path') }]
		},
		'topdown&model&cam=0,0,5'
	);
	const before = await liveGraph(page);
	await page.getByRole('button', { name: 'Street', exact: true }).click();
	const canvas = page.locator('canvas');
	await canvas.click({ position: at(-60, 0) });
	await canvas.hover({ position: at(60, 0) });
	const preview = await ghostGraph(page);
	await canvas.click({ position: at(60, 0) });
	const after = await liveGraph(page);
	expect(after).toEqual(preview);
	expect(after.segments).toHaveLength(3);
	expect(after.nodes.filter((n) => n.crosswalk)).toHaveLength(1);
	expect(after.nodes.flatMap((n) => n.joined?.side ?? []).sort()).toEqual(['left', 'right']);
	await page.keyboard.press('Escape');
	await page.screenshot({ path: info.outputPath('street-over-path.png') });
	await page.keyboard.press('ControlOrMeta+z');
	expect(await liveGraph(page)).toEqual(before);
});

test('a refused width leaves the curve and its input intact', async ({ page }, info) => {
	await openGraph(page, arc('lane', 10, 30), 'topdown&model&cam=0,0,5');
	const before = await liveGraph(page);
	await page.locator('canvas').click({ position: at(0, 15) });
	const width = page.locator('aside').getByRole('spinbutton').first();
	await width.fill('9');
	await width.press('Tab');
	await expect(page.getByRole('alert')).toContainText('Inside edge folds over');
	await expect(width).toHaveValue(String(before.segments[0].lanes[0].width));
	expect(await liveGraph(page)).toEqual(before);
	await page.screenshot({ path: info.outputPath('refused-width.png') });
	await width.fill('4');
	await width.press('Tab');
	await expect(page.getByRole('alert')).toHaveCount(0);
	expect((await liveGraph(page)).segments[0].lanes[0].width).toBe(4);
});

test('tracing beside a low bridge checks the added lane and can flip to the clear side', async ({
	page
}) => {
	const lanes = createLanesFrom('street');
	await arm(page, {
		nodes: [
			{ id: 'a', x: -40, y: 0, height: 3 },
			{ id: 'b', x: 40, y: 0, height: 3 },
			{ id: 'c', x: -40, y: 12 },
			{ id: 'd', x: 40, y: 12 }
		],
		segments: [
			{ id: 'host', startNodeId: 'a', endNodeId: 'b', lanes },
			{ id: 'lower', startNodeId: 'c', endNodeId: 'd', lanes }
		]
	});
	const canvas = page.locator('canvas');
	const before = await liveGraph(page);
	await canvas.click({ position: at(-40, 0) });
	await canvas.hover({ position: at(40, 0) });
	await expect(page.getByText('Leave 5 m between roads')).toBeVisible();
	await canvas.click({ position: at(40, 0) });
	expect(await liveGraph(page)).toEqual(before);
	await page.keyboard.press('f');
	await canvas.click({ position: at(40, 0) });
	expect((await liveGraph(page)).segments[0].lanes).toHaveLength(lanes.length + 1);
});
