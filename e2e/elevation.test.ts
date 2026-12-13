import { expect, test } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import {
	openGraph,
	editorLook,
	ghostGraph,
	liveGraph,
	openEditor,
	saveCity,
	screenAt
} from './app';

test('draw a ramp, span a street, and return to grade without a junction', async ({
	page
}, info) => {
	await openEditor(page, 'topdown&model&cam=0,0,2');
	const view = screenAt(2);
	const point = async (x: number, y: number, click = false) => {
		const at = view(x, y);
		await page.mouse.move(at.x, at.y);
		if (click) await page.mouse.click(at.x, at.y);
	};
	await page.keyboard.press('1');
	await point(0, -80, true);
	await point(0, 60, true);
	await page.keyboard.press('Escape');
	await point(-135, 0, true);
	await point(-36, 0);
	for (let i = 0; i < 5; i++) await page.keyboard.press('PageUp');
	await expect(page.getByTestId('elevation')).toHaveText('5 m');
	await expect(page.getByRole('group', { name: 'Elevation' })).toHaveCount(0);
	await expect(page.getByTestId('readout').first()).toHaveText('99.0 m · +5.1%');
	await page.screenshot({ path: info.outputPath('ramp-preview.png') });
	await point(-36, 0, true);
	await point(36, 0);
	await page.keyboard.press('PageDown');
	await expect(page.getByText('Leave 5 m between roads')).toBeVisible();
	await point(36, 0, true);
	expect((await liveGraph(page)).segments).toHaveLength(2);
	await page.keyboard.press('PageUp');
	expect((await ghostGraph(page)).nodes.filter((n) => n.height === 5)).toHaveLength(2);
	await point(36, 0, true);
	await point(135, 0);
	for (let i = 0; i < 5; i++) await page.keyboard.press('PageDown');
	await point(135, 0, true);
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	const graph = await liveGraph(page);
	expect(graph.segments).toHaveLength(4);
	expect(graph.nodes.map((n) => n.height ?? 0)).toEqual([0, 0, 0, 5, 5, 0]);
	await saveCity(page);
	await page.reload();
	await expect(page.getByTestId('city-name')).toBeVisible();
	expect(await liveGraph(page)).toEqual(graph);
	await point(0, 0, true);
	await expect(page.getByTestId('elevation')).toHaveText('5 m');
	await page.keyboard.press('PageDown');
	await expect(page.getByText('Leave 5 m between roads')).toBeVisible();
	expect(await liveGraph(page)).toEqual(graph);
	await page.keyboard.press('PageUp');
	expect((await liveGraph(page)).nodes.filter((n) => n.height === 6)).toHaveLength(2);
	await page.keyboard.press('ControlOrMeta+z');
	expect(await liveGraph(page)).toEqual(graph);
	await page.screenshot({ path: info.outputPath('overpass-plan.png') });
	await point(-36, 0, true);
	expect((await editorLook(page)).nodes.filter((n) => n.tone === 'selected')).toHaveLength(1);
	await page.keyboard.press('PageUp');
	expect((await liveGraph(page)).nodes.map((n) => n.height ?? 0)).toEqual([0, 0, 0, 6, 5, 0]);
});

test('the overpass example is editable from the tilted camera', async ({ page }, info) => {
	await openEditor(page, 'example=overpass&model', 'Overpass');
	await page.screenshot({ path: info.outputPath('overpass.png') });
	await page.mouse.click(640, 318);
	await expect(page.getByTestId('elevation')).toHaveText('10 m');
	expect((await editorLook(page)).selection.map((s) => s.id)).toEqual(['bridge']);
	await page.keyboard.press('PageUp');
	await expect(page.getByTestId('elevation')).toHaveText('11 m');
	await page.screenshot({ path: info.outputPath('overpass-selected.png') });
});

test('an elevated ring can span a street without cutting it', async ({ page }) => {
	await openEditor(page, 'topdown&model');
	await page.keyboard.press('1');
	await page.mouse.click(640, 170);
	await page.mouse.click(640, 520);
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: 'Circle', exact: true }).click();
	await page.mouse.click(640, 360);
	await page.mouse.move(750, 360);
	for (let i = 0; i < 4; i++) await page.keyboard.press('PageUp');
	await expect(page.getByText('Leave 5 m between roads')).toBeVisible();
	const footprint = (await ghostGraph(page)).nodes
		.filter((n) => n.height === 4)
		.map(({ x, y }) => [x, y]);
	await page.mouse.click(750, 360);
	expect((await liveGraph(page)).segments).toHaveLength(1);
	await page.keyboard.press('PageUp');
	await page.mouse.click(750, 360);
	const graph = await liveGraph(page);
	const ring = graph.nodes.filter((n) => n.height === 5);
	expect(ring).toHaveLength(8);
	expect(ring.map(({ x, y }) => [x, y])).toEqual(footprint);
	expect(graph.segments).toHaveLength(9);
});

test('Page Up shows height at the cursor before drawing and the first click starts aloft', async ({
	page
}, info) => {
	await openGraph(page, { nodes: [], segments: [] }, 'model', 'Elevation', {
		zoom: 9,
		targetX: 0,
		targetZ: 0,
		azimuth: 0,
		polar: 1.05
	});
	await page.mouse.move(465, 325);
	await page.keyboard.press('1');
	const height = page.getByTestId('elevation');
	const guide = () =>
		page.locator('svg line[stroke-dasharray]').evaluate((line) => ({
			baseX: Number(line.getAttribute('x1')),
			baseY: Number(line.getAttribute('y1')),
			tipY: Number(line.getAttribute('y2'))
		}));
	await page.keyboard.press('PageUp');
	await expect(height).toHaveText('1 m');
	const low = await guide();
	await page.screenshot({ path: info.outputPath('start-1m.png') });
	for (let i = 1; i < 8; i++) await page.keyboard.press('PageUp');
	await expect(height).toHaveText('8 m');
	const high = await guide();
	for (const point of [low, high]) {
		expect(point.baseX).toBeCloseTo(465, 1);
		expect(point.baseY).toBeCloseTo(325, 1);
	}
	expect(high.tipY).toBeLessThan(low.tipY - 50);
	await page.screenshot({ path: info.outputPath('start-aloft.png') });
	await page.mouse.click(465, 325);
	await page.mouse.move(726, 325);
	expect((await ghostGraph(page)).nodes.map((n) => n.height)).toEqual([8, 8]);
	await page.mouse.click(726, 325);
	await page.keyboard.press('Escape');
	await page.mouse.move(460, 440);
	await expect(height).toHaveCount(0);
});

test('the ramp levels out through an adjustable taper as the sidewalks end', async ({
	page
}, info) => {
	const lanes = createLanesFrom('street');
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'a', x: -96, y: 0 },
				{ id: 'crest', x: 0, y: 0, height: 10 },
				{ id: 'b', x: 85, y: 48, height: 10 }
			],
			segments: [
				{ id: 'ramp', startNodeId: 'a', endNodeId: 'crest', lanes },
				{
					id: 'deck',
					startNodeId: 'crest',
					endNodeId: 'b',
					lanes: lanes.filter((l) => l.role === 'vehicle'),
					controlX: 58,
					controlY: 0
				}
			]
		},
		'model',
		'Crest',
		{ zoom: 7, targetX: 0, targetZ: 0, azimuth: -0.17, polar: 1.1 }
	);
	await page.screenshot({ path: info.outputPath('crest.png') });
	// Project the node and the ramp-side handle in the tilted view.
	const cameraDistance = 250 / Math.tan(Math.PI / 8) / 7;
	const at = (x: number, h: number) => {
		const z = x * Math.sin(-0.17);
		const scale =
			360 / Math.tan(Math.PI / 8) / (cameraDistance - Math.sin(1.1) * z - Math.cos(1.1) * h);
		return {
			x: 640 + scale * x * Math.cos(-0.17),
			y: 360 + scale * (z * Math.cos(1.1) - h * Math.sin(1.1))
		};
	};
	const node = at(0, 10);
	await page.mouse.click(node.x, node.y);
	await expect(page.getByTestId('elevation')).toHaveText('10 m');
	await page.screenshot({ path: info.outputPath('crest-handles.png') });
	const from = at(-14, 9.6),
		to = at(-33, 8);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 7 });
	await page.mouse.up();
	const crest = (await liveGraph(page)).nodes.find((n) => n.id === 'crest');
	expect(crest?.junction?.setbacks?.ramp).toBeGreaterThan(28);
	expect(crest?.height).toBe(10);
	await page.screenshot({ path: info.outputPath('crest-long.png') });
});

test('lengthening a taper cannot lower a ramp into a crossing', async ({ page }) => {
	const lanes = createLanesFrom('street');
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'west', x: -100, y: 0 },
				{ id: 'foot', x: 0, y: 0 },
				{ id: 'east', x: 100, y: 0, height: 8 },
				{ id: 'north', x: 69, y: -60 },
				{ id: 'south', x: 69, y: 60 }
			],
			segments: [
				{ id: 'flat', startNodeId: 'west', endNodeId: 'foot', lanes },
				{ id: 'ramp', startNodeId: 'foot', endNodeId: 'east', lanes },
				{ id: 'under', startNodeId: 'north', endNodeId: 'south', lanes }
			]
		},
		'topdown&model&cam=0,0,3'
	);
	const before = await liveGraph(page);
	const at = screenAt(3);
	await page.mouse.click(640, 360);
	await page.mouse.move(at(14, 0).x, 360);
	await page.mouse.down();
	await page.mouse.move(at(38, 0).x, 360, { steps: 5 });
	await page.mouse.up();
	await expect(page.getByText('Leave 5 m between roads')).toBeVisible();
	expect(await liveGraph(page)).toEqual(before);
});

test('a low ring needs clearance where its outer edge overlaps a street', async ({ page }) => {
	await openGraph(page, {
		nodes: [
			{ id: 'a', x: -100, y: 53 },
			{ id: 'b', x: 100, y: 53 }
		],
		segments: [{ id: 'under', startNodeId: 'a', endNodeId: 'b', lanes: createLanesFrom('street') }]
	});
	await page.keyboard.press('1');
	await page.getByRole('button', { name: 'Circle', exact: true }).click();
	await page.mouse.click(640, 360);
	await page.mouse.move(712, 360);
	for (let i = 0; i < 3; i++) await page.keyboard.press('PageUp');
	await page.mouse.click(712, 360);
	await expect(page.getByText('Leave 5 m between roads')).toBeVisible();
	expect((await liveGraph(page)).segments).toHaveLength(1);
	await page.keyboard.press('PageUp');
	await page.keyboard.press('PageUp');
	await page.mouse.click(712, 360);
	expect((await liveGraph(page)).segments).toHaveLength(9);
});

test('choosing a height from the toolbar waits for a canvas position', async ({ page }) => {
	await openEditor(page, 'topdown&model');
	await page.mouse.move(420, 320);
	await page.getByRole('button', { name: 'Street', exact: true }).click();
	await page.keyboard.press('PageUp');
	await page.keyboard.press('PageUp');
	const marker = page.getByTestId('elevation');
	await expect(marker).toHaveCount(0);
	await page.mouse.move(680, 320);
	await expect(marker).toHaveText('2 m');
});
