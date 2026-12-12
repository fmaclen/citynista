import { expect, test, type Page } from '@playwright/test';
import { editorLook, liveGraph, openGraph, screenAt } from './app';
import type { Lane } from '../src/lib/core/types';
import { shownAt } from '../src/lib/core/road-line';

const at = screenAt(10);
const lanes = (...widths: number[]): Lane[] =>
	widths.map((width, i) => ({
		width,
		role: 'vehicle',
		material: 'asphalt',
		direction: i ? 'forward' : 'backward'
	}));

async function open(page: Page, section: Lane[]) {
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'w', x: -38, y: 0 },
				{ id: 'e', x: 4, y: 0 }
			],
			segments: [{ id: 'road', startNodeId: 'w', endNodeId: 'e', lanes: section }]
		},
		'topdown&model&cam=0,0,10'
	);
	await page.locator('canvas').click({ position: at(-10, 0) });
	await expect(page.locator('aside')).toBeVisible();
}

async function grab(page: Page, y = 0) {
	const handle = at(-27.5, y);
	await page.mouse.move(handle.x, handle.y);
	await page.mouse.down();
}
async function move(page: Page, y: number) {
	const to = at(-27.5, y);
	await page.mouse.move(to.x, to.y, { steps: 3 });
}
const positions = async (page: Page) => (await liveGraph(page)).nodes.map((n) => n.y);
const edges = async (page: Page) =>
	(await editorLook(page)).offsetGuides.slice(0, 2).map((line) => line.map((p) => p.y));

test('two new lanes grow evenly until the offset is snapped to either original edge', async ({
	page
}, info) => {
	await open(page, lanes(3.5, 3.5));
	const panel = page.locator('aside');
	const add = panel.getByRole('button', { name: 'Add lane' });
	await add.click();
	await add.click();
	await expect(panel.getByText('14m total')).toBeVisible();
	const widened = await liveGraph(page);
	expect(widened.nodes.map((n) => n.y)).toEqual([0, 0]);
	expect(widened.segments[0].offsetStart ?? 0).toBe(0);
	expect(widened.segments[0].offsetEnd ?? 0).toBe(0);
	await grab(page);
	const original = [
		[-3.5, -3.5],
		[3.5, 3.5]
	];
	expect(await edges(page)).toEqual(original);
	await move(page, 3.15);
	const free = await positions(page);
	expect(free[0]).toBeCloseTo(3.15, 0);
	expect(free[0]).not.toBe(3.5);
	await page.keyboard.down('Shift');
	expect(await positions(page)).toEqual([3.5, 3.5]);
	await expect(page.getByTestId('readout')).toHaveText('3.5 m');
	expect(await edges(page)).toEqual(original);
	await page.screenshot({ path: info.outputPath('shift-edge.png'), animations: 'disabled' });
	await page.keyboard.up('Shift');
	expect(await positions(page)).toEqual(free);
	await page.keyboard.down('Shift');
	await move(page, -3.25);
	expect(await positions(page)).toEqual([-3.5, -3.5]);
	await page.mouse.up();
	await page.keyboard.up('Shift');
	expect(await edges(page)).toEqual([]);
	await expect(page.getByTestId('readout')).toHaveCount(0);
	await grab(page, -3.5);
	await page.keyboard.down('Shift');
	await move(page, 0.15);
	expect(await positions(page)).toEqual([0, 0]);
	await page.keyboard.press('Escape');
	await page.mouse.up();
	await page.keyboard.up('Shift');
	expect(await positions(page)).toEqual([-3.5, -3.5]);
	expect(await edges(page)).toEqual([]);
	await page.keyboard.press('ControlOrMeta+z');
	expect(await liveGraph(page)).toEqual(widened);
});

test('irregular widths snap to the old footprint, lane centers and actual boundaries', async ({
	page
}) => {
	await open(page, lanes(3, 4));
	const first = page.locator('aside').getByRole('spinbutton').first();
	await first.fill('5.5');
	await first.press('Tab');
	await grab(page);
	await page.keyboard.down('Shift');
	// The 9.5 m road starts at -4.75. Its first lane center is -2, the divider is at +0.75.
	for (const [cursor, expected] of [
		[-1.9, -2],
		[0.66, 0.75],
		[1.36, 1.25],
		[2.6, 2.75],
		[-1.22, -1.25]
	]) {
		await move(page, cursor);
		expect(await positions(page)).toEqual([expected, expected]);
	}
	await page.keyboard.press('Escape');
	await page.mouse.up();
	expect(await edges(page)).toEqual([]);
	await grab(page);
	expect(await edges(page)).toEqual([
		[-3.5, -3.5],
		[3.5, 3.5]
	]);
	await move(page, 1.36);
	await page.mouse.up();
	await page.keyboard.up('Shift');
	expect(await positions(page)).toEqual([1.25, 1.25]);
	await page.keyboard.press('Escape');
	await page.locator('canvas').click({ position: at(-10, 1.25) });
	await grab(page, 1.25);
	expect(await edges(page)).toEqual([
		[-3.5, -3.5],
		[6, 6]
	]);
	await page.mouse.up();
});

test('paste uses the destination center and its former edges, even when the source is shifted', async ({
	page
}) => {
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'a', x: -38, y: -16 },
				{ id: 'b', x: 4, y: -16 },
				{ id: 'w', x: -38, y: 0 },
				{ id: 'e', x: 4, y: 0 }
			],
			segments: [
				{
					id: 'source',
					startNodeId: 'a',
					endNodeId: 'b',
					lanes: lanes(3, 4, 4),
					offsetStart: 2,
					offsetEnd: 2
				},
				{ id: 'target', startNodeId: 'w', endNodeId: 'e', lanes: lanes(3, 3) }
			]
		},
		'topdown&model&cam=0,0,10'
	);
	const canvas = page.locator('canvas');
	await canvas.click({ position: at(-10, -14) });
	await page.keyboard.press('ControlOrMeta+c');
	await canvas.click({ position: at(-10, 0) });
	await page.keyboard.press('ControlOrMeta+v');
	const pasted = (await liveGraph(page)).segments[1];
	expect(pasted.lanes.map((l) => l.width)).toEqual([3, 4, 4]);
	expect([pasted.offsetStart ?? 0, pasted.offsetEnd ?? 0]).toEqual([0, 0]);
	await grab(page);
	expect(await edges(page)).toEqual([
		[-3, -3],
		[3, 3]
	]);
	await page.keyboard.down('Shift');
	await move(page, 2.38);
	await page.mouse.up();
	await page.keyboard.up('Shift');
	expect((await liveGraph(page)).nodes.map((n) => n.y)).toEqual([-16, -16, 2.5, 2.5]);
});

test('local edge and connecting lane remain separately reachable at high zoom', async ({
	page
}) => {
	const back = lanes(3.5, 1, 3.5);
	back[1] = { role: 'buffer', material: 'concrete', width: 1, direction: 'bidirectional' };
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'w', x: -45, y: 0 },
				{ id: 'n', x: -20, y: 0 },
				{ id: 'e', x: 4, y: 0 }
			],
			segments: [
				{ id: 'in', startNodeId: 'n', endNodeId: 'w', lanes: back },
				{ id: 'out', startNodeId: 'n', endNodeId: 'e', lanes: lanes(3.5) }
			]
		},
		'topdown&model&cam=0,0,10'
	);
	await page.locator('canvas').click({ position: at(-4, 0) });
	const handle = at(-14, 0);
	await page.mouse.move(handle.x, handle.y);
	await page.mouse.down();
	await page.keyboard.down('Shift');
	for (const [cursor, result] of [
		[1.75, 1.75],
		[2.1, 2.25],
		[-2.14, -2.25]
	]) {
		await page.mouse.move(handle.x, at(0, cursor).y);
		expect((await liveGraph(page)).nodes[2].y).toBeCloseTo(result, 5);
	}
	await page.mouse.up();
	await page.keyboard.up('Shift');
});

test('a resized bend snaps along the entire original edge and refuses an inverted inside edge', async ({
	page
}, info) => {
	const nodes = [
		{ id: 'w', x: -38, y: 0 },
		{ id: 'e', x: 4, y: 0 }
	];
	const road = {
		id: 'arc',
		startNodeId: 'w',
		endNodeId: 'e',
		controlX: -17,
		controlY: -20,
		lanes: lanes(3.5),
		offsetStart: 0,
		offsetEnd: 0
	};
	await openGraph(page, { nodes, segments: [road] }, 'topdown&model&cam=0,0,10');
	const original = (t: number) => shownAt(road, nodes[0], nodes[1], t);
	const hit = original(0.7).point;
	await page.locator('canvas').click({ position: at(hit.x, hit.y) });
	await page.locator('aside').getByRole('button', { name: 'Add lane' }).click();
	const { point, normal } = original(0.25);
	const along = (d: number) => at(point.x + normal.x * d, point.y + normal.y * d);
	await page.mouse.move(along(0).x, along(0).y);
	await page.mouse.down();
	await page.keyboard.down('Shift');
	await page.mouse.move(along(1.6).x, along(1.6).y, { steps: 4 });
	await expect(page.getByTestId('readout')).toHaveText('1.75 m');
	const preview = await liveGraph(page);
	await page.screenshot({ path: info.outputPath('curve-edge.png'), animations: 'disabled' });
	await page.mouse.up();
	await page.keyboard.up('Shift');
	expect(await liveGraph(page)).toEqual(preview);
	const next = preview.segments[0];
	for (let i = 0; i <= 24; i++) {
		const t = i / 24;
		const a = original(t);
		const b = shownAt(
			{ ...next, offsetStart: next.offsetStart ?? 0, offsetEnd: next.offsetEnd ?? 0 },
			preview.nodes[0],
			preview.nodes[1],
			t
		);
		for (const axis of ['x', 'y'] as const) {
			expect(b.point[axis] - 3.5 * b.normal[axis]).toBeCloseTo(
				a.point[axis] - 1.75 * a.normal[axis],
				6
			);
		}
	}
	await page.mouse.move(along(1.75).x, along(1.75).y);
	await page.mouse.down();
	await page.mouse.move(along(21).x, along(21).y, { steps: 4 });
	await expect.poll(async () => (await editorLook(page)).refused).toEqual(['arc']);
	await page.mouse.up();
	expect(await liveGraph(page)).toEqual(preview);
	expect((await editorLook(page)).offsetGuides).toEqual([]);
});
