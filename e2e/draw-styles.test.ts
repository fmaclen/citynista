import { pathEnds, type RoadPath } from '../src/lib/geometry/alignment';
import { expect, test, type Page } from '@playwright/test';
import {
	expectSelectMode,
	openEditor,
	openScene,
	roadModel,
	liveGraph,
	screenAt,
	toScreen
} from './app';
import { nodeOf } from '../unit/model';

test.describe('Draw styles', () => {
	test.beforeEach(async ({ page }) => {
		await openEditor(page);
	});

	test('Straight chains straight roads; Curve bends on from the road it continues', async ({
		page
	}) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Curve', exact: true }).click();
		await page.getByRole('button', { name: 'Straight', exact: true }).click();

		await canvas.click({ position: { x: 250, y: 250 }, force: true });
		await canvas.click({ position: { x: 450, y: 250 }, force: true });
		await canvas.hover({ position: { x: 600, y: 100 }, force: true });
		await page.keyboard.press('f');
		await canvas.click({ position: { x: 600, y: 100 }, force: true });
		await page.keyboard.press('Escape');

		await page.getByRole('button', { name: 'Curve', exact: true }).click();
		await canvas.click({ position: { x: 250, y: 550 }, force: true });
		await canvas.click({ position: { x: 450, y: 550 }, force: true });
		await canvas.click({ position: { x: 600, y: 400 }, force: true });
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		expect(data.segments.length).toBe(4);
		const y = (id: string) => nodeOf(data, id).y;
		const above = data.segments.filter((s) => y(s.startNodeId) < 0);
		const below = data.segments.filter((s) => y(s.startNodeId) > 0);
		expect(above.length).toBe(2);
		for (const s of above) expect(s.controlX).toBeUndefined();
		const bends = below.filter((s) => s.controlX !== undefined);
		expect(bends).toHaveLength(1);
		expect(Math.abs(bends[0].controlY! - y(bends[0].startNodeId))).toBeLessThan(0.5);
	});

	test('F flips the automatic curve to the other side of its chord', async ({ page }) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Curve', exact: true }).click();

		await canvas.click({ position: { x: 250, y: 400 }, force: true });
		await canvas.click({ position: { x: 450, y: 400 }, force: true });
		await canvas.hover({ position: { x: 600, y: 250 }, force: true });
		await page.keyboard.press('f');
		await canvas.click({ position: { x: 600, y: 250 }, force: true });
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		const curved = data.segments.find((s) => s.controlX !== undefined)!;
		expect(curved).toBeDefined();
		const a = nodeOf(data, curved.startNodeId);
		const b = nodeOf(data, curved.endNodeId);
		const side = (x: number, y: number) => (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
		const tangentPoint = side(a.x + 10, a.y);
		expect(Math.sign(side(curved.controlX!, curved.controlY!))).toBe(-Math.sign(tangentPoint));
		expect(Math.abs(curved.controlY! - a.y)).toBeGreaterThan(1);
	});

	test('shift snaps the pending segment to 22.5 degree increments', async ({ page }) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();

		await canvas.click({ position: { x: 300, y: 400 }, force: true });
		await page.keyboard.down('Shift');
		await canvas.click({ position: { x: 540, y: 318 }, force: true });
		await page.keyboard.up('Shift');
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		expect(data.segments.length).toBe(1);
		const a = nodeOf(data, data.segments[0].startNodeId);
		const b = nodeOf(data, data.segments[0].endNodeId);
		const angle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
		expect(Math.abs(angle - -22.5)).toBeLessThan(0.5);
	});

	test('shift-dragging a two-segment node smooths its tangent', async ({ page }) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();

		await canvas.click({ position: { x: 300, y: 400 }, force: true });
		await canvas.click({ position: { x: 500, y: 400 }, force: true });
		await canvas.click({ position: { x: 500, y: 250 }, force: true });
		await page.keyboard.press('Escape');
		await page.keyboard.press('Escape');
		await expectSelectMode(page);

		await canvas.click({ position: { x: 500, y: 400 }, force: true });
		await page.keyboard.down('Shift');
		await page.mouse.move(500, 400);
		await page.mouse.down();
		await page.mouse.move(520, 390, { steps: 4 });
		await page.mouse.up();
		await page.keyboard.up('Shift');

		const data = await liveGraph(page);
		expect(data.segments.length).toBe(2);
		expect(data.segments.every((s) => s.controlX !== undefined)).toBe(true);
	});
});

test.describe('Shift-drag collinear snapping', () => {
	test.beforeEach(async ({ page }) => {
		await openEditor(page);
	});

	test('a middle node snaps onto the line between far endpoints', async ({ page }) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await canvas.click({ position: { x: 300, y: 300 }, force: true });
		await canvas.click({ position: { x: 450, y: 330 }, force: true });
		await canvas.click({ position: { x: 600, y: 300 }, force: true });
		await page.keyboard.press('Escape');
		await page.keyboard.press('Escape');
		await expectSelectMode(page);

		await canvas.click({ position: { x: 450, y: 330 }, force: true });
		await page.keyboard.down('Shift');
		await page.mouse.move(450, 330);
		await page.mouse.down();
		await page.mouse.move(450, 305, { steps: 5 });
		await page.mouse.up();
		await page.keyboard.up('Shift');

		const data = await liveGraph(page);
		const ys = data.nodes.map((n) => n.y);
		expect(Math.abs(ys[1] - ys[0])).toBeLessThan(0.01);
		expect(Math.abs(ys[2] - ys[0])).toBeLessThan(0.01);
	});

	test('an end node snaps onto the continuation of the adjacent road', async ({ page }) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await canvas.click({ position: { x: 250, y: 300 }, force: true });
		await canvas.click({ position: { x: 450, y: 300 }, force: true });
		await canvas.click({ position: { x: 620, y: 360 }, force: true });
		await page.keyboard.press('Escape');
		await page.keyboard.press('Escape');
		await expectSelectMode(page);

		await canvas.click({ position: { x: 620, y: 360 }, force: true });
		await page.keyboard.down('Shift');
		await page.mouse.move(620, 360);
		await page.mouse.down();
		await page.mouse.move(640, 308, { steps: 5 });
		await page.mouse.up();
		await page.keyboard.up('Shift');

		const data = await liveGraph(page);
		const ys = data.nodes.map((n) => n.y);
		expect(Math.abs(ys[2] - ys[0])).toBeLessThan(0.01);
		expect(Math.abs(ys[2] - ys[1])).toBeLessThan(0.01);
	});
});

test.describe('Attach points', () => {
	const open = async (page: Page, zoom: number) => {
		await openEditor(page, `topdown&model&cam=0,0,${zoom}`);
		return screenAt(zoom);
	};

	const drawStreet = async (page: Page, at: (x: number, z: number) => { x: number; y: number }) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await canvas.click({ position: at(-40, 0), force: true });
		await canvas.click({ position: at(40, 0), force: true });
		await page.keyboard.press('Escape');
	};

	const branchFromEdge = async (
		page: Page,
		at: (x: number, z: number) => { x: number; y: number },
		screenshot?: string
	) => {
		const canvas = page.locator('canvas');
		await canvas.hover({ position: at(0, -3), force: true });
		if (screenshot) await page.screenshot({ path: screenshot });
		await canvas.click({ position: at(0, -3), force: true });
		await canvas.click({ position: at(0, -30), force: true });
		await page.keyboard.press('Escape');
	};

	test('a road leaving a street square to it joins at its middle, wherever across it the click was', async ({
		page
	}, testInfo) => {
		const at = await open(page, 4);
		await drawStreet(page, at);
		await branchFromEdge(page, at, testInfo.outputPath('square-middle.png'));

		const data = await liveGraph(page);
		expect(data.segments).toHaveLength(3);
		const cut = data.nodes.find((n) => Math.hypot(n.x, n.y) < 0.5)!;
		expect(cut.junction?.sides ?? {}).toEqual({});
	});

	const carryOn = async (
		page: Page,
		at: (x: number, z: number) => { x: number; y: number },
		off = 1.75
	) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'One-way lane' }).click();
		await canvas.click({ position: at(-39.5, -off), force: true });
		await canvas.click({ position: at(-70, -5), force: true });
		await page.keyboard.press('Escape');
		const data = await liveGraph(page);
		const end = data.nodes.find((n) => Math.hypot(n.x + 40, n.y) < 0.5)!;
		return { data, end };
	};

	test('zoomed out until its lanes are too close to tell apart, a road end attaches at its middle', async ({
		page
	}) => {
		// The street's lanes are 3.5 m wide, about 5 px here, under the 8 px a
		// lane needs.
		const at = await open(page, 1);
		await drawStreet(page, at);
		const { end } = await carryOn(page, at);
		expect(end.junction?.sides ?? {}).toEqual({});
	});

	test("a road's end reaches its node across its whole width", async ({ page }) => {
		// Half a metre from the street's west end and 3.2 m off its line:
		// outside the end node's 20 px ring (2.3 m here), on its north lane.
		// (The west end, clear of the lane panel.)
		const at = await open(page, 6);
		await drawStreet(page, at);
		const { data, end } = await carryOn(page, at, 3.2);
		expect(data.segments).toHaveLength(2);
		expect(data.segments.filter((s) => [s.startNodeId, s.endNodeId].includes(end.id))).toHaveLength(
			2
		);
		expect(Object.keys(end.junction?.sides ?? {})).toHaveLength(1);
	});

	test('Cmd-click on a road starts a free road without cutting it', async ({ page }) => {
		const at = await open(page, 4);
		await drawStreet(page, at);
		const canvas = page.locator('canvas');
		await canvas.click({ position: at(0, -1), force: true, modifiers: ['ControlOrMeta'] });
		await canvas.click({ position: at(0, -30), force: true });
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		expect(data.segments).toHaveLength(2);
		const start = data.nodes.find((n) => Math.abs(n.x) < 0.5 && Math.abs(n.y + 1) < 0.5);
		expect(start).toBeDefined();
	});
});

test.describe('Draw preview', () => {
	type Model = {
		roads: { id: string; path: RoadPath }[];
		junctions: { id: string; connections: unknown[] }[];
	};
	const ghostModel = (page: Page) =>
		page.evaluate(() =>
			(window as unknown as { __ghostModel: () => Model | undefined }).__ghostModel()
		);

	test('drawing a wider road onto a road end previews the joint the click builds', async ({
		page
	}, testInfo) => {
		await openScene(page, 'road-joints', 'topdown&model');
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await canvas.click({ position: toScreen(-60, 100), force: true });
		const cursor = toScreen(-20, 140);
		await canvas.hover({ position: cursor, force: true });

		await expect.poll(async () => (await ghostModel(page))?.junctions.length).toBe(1);
		const ghost = (await ghostModel(page))!;
		await page.screenshot({ path: testInfo.outputPath('preview.png') });

		await canvas.click({ position: cursor, force: true });
		await page.keyboard.press('Escape');
		await page.screenshot({ path: testInfo.outputPath('built.png') });
		const built = (await roadModel(page))!;

		const near = (p: { x: number; y: number }, q: { x: number; y: number }) =>
			Math.hypot(p.x - q.x, p.y - q.y) < 0.05;
		const scene = new Set(['seam-one', 'seam-two', 'widen-wide', 'widen-narrow', 'lone']);
		const added = (m: Model) => m.roads.find((r) => !scene.has(r.id));
		const ends = (r: Model['roads'][number] | undefined) => pathEnds(r!.path);
		for (const pick of [added, (m: Model) => m.roads.find((r) => r.id === 'lone')]) {
			const [g0, g1] = ends(pick(ghost));
			const [b0, b1] = ends(pick(built));
			expect(near(g0, b0) && near(g1, b1)).toBe(true);
		}
		const joint = (m: Model) => m.junctions.find((j) => j.id === 'lone-b');
		expect(joint(ghost)?.connections.length).toBe(joint(built)?.connections.length);
		expect(joint(built)?.connections.length).toBeGreaterThan(0);
	});
});

test('a road or ring under way keeps its start when the draw style changes', async ({ page }) => {
	await openEditor(page);
	const canvas = page.locator('canvas');
	const click = (x: number, y: number) => canvas.click({ position: { x, y }, force: true });
	const style = (name: string) => page.getByRole('button', { name, exact: true }).click();
	const start = toScreen(-30, 10);

	await page.getByRole('button', { name: 'One-way lane' }).click();
	await style('Circle');
	await click(start.x, start.y);
	await style('Straight');
	await click(toScreen(60, 10).x, toScreen(60, 10).y);
	await page.keyboard.press('Escape');
	const road = await liveGraph(page);
	expect(road.segments).toHaveLength(1);
	const from = road.nodes.find((n) => n.id === road.segments[0].startNodeId)!;
	// A pixel is most of a metre here.
	expect(Math.hypot(from.x + 30, from.y - 10)).toBeLessThan(1);

	await click(toScreen(0, -80).x, toScreen(0, -80).y);
	await style('Circle');
	await click(toScreen(40, -80).x, toScreen(40, -80).y);
	const { nodes } = await liveGraph(page);
	const ring = nodes.filter((n) => !road.nodes.some(({ id }) => id === n.id));
	expect(ring).toHaveLength(8);
	for (const n of ring) expect(Math.abs(Math.hypot(n.x, n.y + 80) - 40)).toBeLessThan(1.5);
});
