import { expect, test, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { editorLook, openGraph, liveGraph, roadModel, toScreen } from './app';

const GRAPH_DATA = {
	nodes: [
		{ id: 'node-0', x: -200, y: 0 },
		{ id: 'node-1', x: 0, y: 0 },
		{ id: 'node-2', x: 200, y: 0 }
	],
	segments: [
		{
			id: 'segment-0',
			startNodeId: 'node-0',
			endNodeId: 'node-1',
			lanes: createLanesFrom('street')
		},
		{
			id: 'segment-1',
			startNodeId: 'node-1',
			endNodeId: 'node-2',
			lanes: createLanesFrom('avenue')
		}
	]
};

const seedGraph = (page: Page) => openGraph(page, GRAPH_DATA);
const liveSegments = async (page: Page) => (await liveGraph(page)).segments;

async function selectSegment(page: Page) {
	const point = toScreen(-50, 0);
	await page.locator('canvas').click({ position: point });
	await expect(page.locator('aside')).toBeVisible();
}

test.describe('Lane Editor', () => {
	test('panel opens on selection and edits widths', async ({ page }) => {
		await seedGraph(page);
		await selectSegment(page);

		const panel = page.locator('aside');

		const widthInputs = panel.locator('input[type="number"]');
		await expect(widthInputs).toHaveCount(4);

		// Typing keys in panel inputs must not trigger canvas shortcuts.
		await widthInputs.first().press('Backspace');
		await widthInputs.first().press('Escape');
		await expect(panel).toBeVisible();

		await widthInputs.first().fill('5');
		await widthInputs.first().press('Tab');
		await expect(panel.getByText('14m total')).toBeVisible();

		const [street] = await liveSegments(page);
		expect(street.lanes[0]).toEqual({ ...GRAPH_DATA.segments[0].lanes[0], id: 'l0', width: 5 });

		await page.locator('aside').getByTitle('Close').click();
		await expect(page.locator('aside')).not.toBeVisible();

		await selectSegment(page);
		await page.locator('canvas').click({ position: { x: 200, y: 600 } });
		await expect(page.locator('aside')).not.toBeVisible();
	});

	test('dragging a row opens a slot where it will land; the drop commits', async ({ page }) => {
		await seedGraph(page);
		await selectSegment(page);

		const panel = page.locator('aside');
		const rows = panel.getByRole('listitem');
		const slot = panel.locator('[data-drop-slot]');
		await expect(rows).toHaveCount(4);
		await page.mouse.move(200, 600);
		await panel.screenshot({ path: 'test-results/lane-panel-rest.png' });

		const grip = await panel.getByTitle('Drag to reorder').first().boundingBox();
		const target = await rows.nth(2).boundingBox();
		if (!grip || !target) throw new Error('no rows');
		await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
		await page.mouse.down();
		await page.mouse.move(grip.x + grip.width / 2, target.y + target.height / 2, { steps: 6 });

		await expect(slot).toHaveCount(1);
		await expect(rows.nth(2)).toHaveAttribute('data-drop-slot', '');
		await page.mouse.move(grip.x + grip.width / 2, target.y - 6);
		await expect(rows.nth(2)).toHaveAttribute('data-drop-slot', '');
		await page.screenshot({
			path: 'test-results/lane-panel-drag.png',
			clip: { x: 760, y: 0, width: 520, height: 320 }
		});

		await page.mouse.up();
		await expect(slot).toHaveCount(0);
		const segments = await liveSegments(page);
		const edited = segments.find((s) => s.id === 'segment-0')!;
		expect(edited.lanes.map((l) => l.id)).toEqual(['l1', 'l2', 'l0', 'l3']);
	});

	test('Escape or a drop off the list puts a dragged lane back', async ({ page }) => {
		await seedGraph(page);
		await selectSegment(page);

		const panel = page.locator('aside');
		const rows = panel.getByRole('listitem');
		const slot = panel.locator('[data-drop-slot]');
		const handle = panel.getByTitle('Drag to reorder').first();
		const grip = await handle.boundingBox();
		const target = await rows.nth(3).boundingBox();
		if (!grip || !target) throw new Error('no rows');
		const pickUp = async () => {
			await expect.poll(async () => (await handle.boundingBox())?.y).toBe(grip.y);
			await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
			await page.mouse.down();
			await page.mouse.move(grip.x + grip.width / 2, target.y + target.height / 2, { steps: 6 });
			await expect(rows.nth(3)).toHaveAttribute('data-drop-slot', '');
		};

		await pickUp();
		await page.keyboard.press('Escape');
		await expect(slot).toHaveCount(0);
		await expect(panel).toBeVisible();
		await page.mouse.up();

		await pickUp();
		await page.mouse.move(400, 600, { steps: 4 });
		await expect(rows.nth(0)).toHaveAttribute('data-drop-slot', '');
		await page.mouse.up();
		await expect(slot).toHaveCount(0);
		await expect(panel).toBeVisible();

		const segments = await liveSegments(page);
		const edited = segments.find((s) => s.id === 'segment-0')!;
		expect(edited.lanes.map((l) => l.id)).toEqual(['l0', 'l1', 'l2', 'l3']);
	});

	test('shift+click multi-selects segments and edits them together', async ({ page }) => {
		await seedGraph(page);

		const canvas = page.locator('canvas');
		const panel = page.locator('aside');

		await canvas.click({ position: toScreen(-100, 0) });
		await expect(panel).toBeVisible();
		await page.keyboard.press('ControlOrMeta+c');
		await canvas.click({ position: toScreen(100, 0), modifiers: ['Shift'] });

		await expect(panel.getByText('different lanes')).toBeVisible();
		await expect(panel.locator('input[type="number"]')).toHaveCount(0);

		await page.keyboard.press('ControlOrMeta+v');
		const widthInputs = panel.locator('input[type="number"]');
		await expect(widthInputs).toHaveCount(4);

		await widthInputs.first().fill('6');
		await widthInputs.first().press('Tab');

		const segments = await liveSegments(page);
		expect(segments).toHaveLength(2);
		for (const segment of segments) {
			expect(segment.lanes).toHaveLength(4);
			expect(segment.lanes[0]).toEqual({
				id: 'l0',
				role: 'pedestrian',
				material: 'concrete',
				width: 6,
				direction: 'bidirectional'
			});
		}

		await canvas.click({ position: toScreen(50, 0), modifiers: ['Shift'] });
		await widthInputs.first().fill('8');
		await widthInputs.first().press('Tab');
		const widths = (await liveSegments(page)).map((s) => s.lanes[0].width);
		expect(widths.sort()).toEqual([6, 8]);
	});

	test('adds lanes; pasted lanes are owned copies', async ({ page }) => {
		await seedGraph(page);
		await selectSegment(page);

		const panel = page.locator('aside');
		const widthInputs = panel.locator('input[type="number"]');

		await panel.getByRole('button', { name: 'Add lane' }).click();
		await expect(widthInputs).toHaveCount(5);

		await selectSegment(page);
		const street = (await liveSegments(page)).find((s) => s.id === 'segment-0')!.lanes;
		await page.keyboard.press('ControlOrMeta+c');
		await page.locator('canvas').click({ position: toScreen(80, 0) });
		await expect(widthInputs).toHaveCount(9);
		await page.keyboard.press('ControlOrMeta+v');
		await expect(widthInputs).toHaveCount(5);
		const pasted = await liveSegments(page);
		expect(pasted.find((s) => s.id === 'segment-1')!.lanes).toEqual(street);
		expect(pasted.find((s) => s.id === 'segment-0')!.lanes).toEqual(street);

		// Editing one must not touch the other: lanes are owned copies, never
		// shared.
		await selectSegment(page);
		await widthInputs.first().fill('7');
		await widthInputs.first().press('Tab');

		const segments = await liveSegments(page);
		const edited = segments.find((s) => s.id === 'segment-0')!;
		expect(edited.lanes).toHaveLength(5);
		expect(edited.lanes[0].width).toBe(7);
		const other = segments.find((s) => s.id === 'segment-1')!;
		expect(other.lanes).toEqual(street);
	});

	test('a + between rows inserts a car lane there', async ({ page }) => {
		await seedGraph(page);
		await selectSegment(page);
		const panel = page.locator('aside');

		const gaps = panel.getByTitle('Insert a lane here');
		await expect(gaps).toHaveCount(4);
		await gaps.nth(2).hover();
		await gaps.nth(2).click();
		await expect(panel.locator('input[type="number"]')).toHaveCount(5);
		await expect(gaps).toHaveCount(5);
		await gaps.nth(3).hover();
		await page.screenshot({ path: 'test-results/lane-panel-five-lanes.png' });

		const segments = await liveSegments(page);
		const edited = segments.find((s) => s.id === 'segment-0')!;
		expect(edited.lanes.map((l) => l.id)).toEqual(['l0', 'l1', 'l4', 'l2', 'l3']);
		expect(edited.lanes[2]).toEqual({
			id: 'l4',
			role: 'vehicle',
			material: 'asphalt',
			width: 3.5,
			direction: 'forward'
		});
	});

	test('copying a row puts an identical lane just below it', async ({ page }) => {
		await seedGraph(page);
		await selectSegment(page);
		const panel = page.locator('aside');

		await panel.getByTitle('Copy lane').nth(1).click();
		await expect(panel.locator('input[type="number"]')).toHaveCount(5);
		await expect(page.locator('body')).toBeFocused();

		const segments = await liveSegments(page);
		const edited = segments.find((s) => s.id === 'segment-0')!;
		expect(edited.lanes.map((l) => l.id)).toEqual(['l0', 'l1', 'l4', 'l2', 'l3']);
		const { id: originalId, ...original } = edited.lanes[1];
		const { id: copyId, ...copy } = edited.lanes[2];
		expect(copy).toEqual(original);
		expect(original.direction).toBe('backward');
		expect(copyId).not.toBe(originalId);
	});

	test('an edit across selected roads keeps every lane id; new lanes get their own', async ({
		page
	}) => {
		await seedGraph(page);
		const canvas = page.locator('canvas');
		const panel = page.locator('aside');

		await canvas.click({ position: toScreen(-100, 0) });
		await page.keyboard.press('ControlOrMeta+c');
		await canvas.click({ position: toScreen(100, 0), modifiers: ['Shift'] });
		await page.keyboard.press('ControlOrMeta+v');
		await expect(panel.locator('input[type="number"]')).toHaveCount(4);
		const before = await liveSegments(page);
		await panel.getByTitle('Insert a lane here').nth(3).click();
		await expect(panel.locator('input[type="number"]')).toHaveCount(5);

		const after = await liveSegments(page);
		for (const segment of after) {
			const old = before.find((s) => s.id === segment.id)!;
			const ids = segment.lanes.map((l) => l.id);
			const kept = ids.filter((id) => id !== ids[3]);
			expect(kept).toEqual(old.lanes.map((l) => l.id));
			expect(new Set(ids).size).toBe(5);
		}
	});

	test('hovering a row lights that lane on the selected road', async ({ page }) => {
		await seedGraph(page);
		await selectSegment(page);
		const rows = page.locator('aside').getByRole('listitem');
		const lit = async () => (await editorLook(page)).lane;
		expect(await lit()).toBeNull();

		await rows.nth(1).hover();
		await expect.poll(lit).toBe(1);
		await page.screenshot({ path: 'test-results/lane-hover-left.png' });
		await rows.nth(2).hover();
		await expect.poll(lit).toBe(2);
		await page.screenshot({ path: 'test-results/lane-hover-right.png' });
		await page.locator('aside').screenshot({ path: 'test-results/lane-panel-hover.png' });

		await page.mouse.move(200, 600);
		await expect.poll(lit).toBeNull();
	});

	test('panel buttons hand keyboard focus back to the map', async ({ page }) => {
		await seedGraph(page);
		await selectSegment(page);

		const panel = page.locator('aside');
		const widthInputs = panel.locator('input[type="number"]');

		await panel.getByRole('button', { name: 'Add lane' }).click();
		await expect(widthInputs).toHaveCount(5);
		await page.keyboard.press('Escape');
		await expect(panel).not.toBeVisible();

		await selectSegment(page);
		await panel.getByTitle('Remove lane').first().click();
		await expect(widthInputs).toHaveCount(4);
		await page.keyboard.press('Escape');
		await expect(panel).not.toBeVisible();

		await selectSegment(page);
		await panel.getByTitle('Direction of travel', { exact: false }).first().click();
		await expect(page.locator('body')).toBeFocused();

		await panel.getByText('Concrete').first().click();
		await page.getByRole('option', { name: 'Grass' }).click();
		await expect(panel.getByText('Grass')).toBeVisible();
		await expect(page.locator('body')).toBeFocused();

		await widthInputs.first().fill('5');
		await widthInputs.first().press('Enter');
		await expect(widthInputs.first()).toBeFocused();
	});

	test('a vehicle lane set to concrete is concrete in the graph and the road model', async ({
		page
	}) => {
		await seedGraph(page);
		const panel = page.locator('aside');
		const surfaces = async () =>
			(await roadModel(page))?.roads
				.find((r) => r.id === 'segment-0')
				?.lanes.map((l) => l.material);
		await expect.poll(surfaces).toEqual(['concrete', 'asphalt', 'asphalt', 'concrete']);

		await selectSegment(page);
		for (const row of [1, 2]) {
			await panel.getByRole('listitem').nth(row).getByText('Asphalt').click();
			await expect(page.getByRole('option')).toHaveText(['Asphalt', 'Concrete', 'Grass', 'Dirt']);
			await page.getByRole('option', { name: 'Concrete' }).click();
		}
		const materials = async () =>
			(await liveSegments(page)).find((s) => s.id === 'segment-0')!.lanes.map((l) => l.material);
		await expect.poll(materials).toEqual(Array(4).fill('concrete'));
		await expect.poll(surfaces).toEqual(Array(4).fill('concrete'));
	});
});

test('the lane window moves and resizes independently of the map and keeps both bars in reach', async ({
	page
}, info) => {
	await seedGraph(page);
	await selectSegment(page);
	const panel = page.locator('aside');
	const title = panel.getByRole('heading', { name: 'Lane editor' });
	const footer = panel.locator('footer');
	const add = footer.getByRole('button', { name: 'Add lane' });
	const start = (await panel.boundingBox())!;
	const graph = await liveGraph(page);
	await page.mouse.move(100, 100);
	await panel.screenshot({
		path: info.outputPath('window.png'),
		animations: 'disabled'
	});
	const drag = async (handle: typeof title, dx: number, dy: number) => {
		const box = (await handle.boundingBox())!;
		const x = box.x + box.width / 2,
			y = box.y + box.height / 2;
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x + dx, y + dy, { steps: 6 });
		await page.mouse.up();
	};
	await drag(title, -425, 106);
	const moved = (await panel.boundingBox())!;
	expect(moved.x).toBeCloseTo(start.x - 425, 0);
	expect(moved.y).toBeCloseTo(start.y + 106, 0);
	await drag(panel.locator('[data-resize=se]'), 40, -85);
	const small = (await panel.boundingBox())!;
	expect(small.width).toBeCloseTo(start.width + 40, 0);
	expect(small.height).toBeCloseTo(start.height - 85, 0);
	expect(await liveGraph(page)).toEqual(graph);
	const bar = await footer.boundingBox();
	await add.click();
	await expect(panel.getByRole('listitem')).toHaveCount(5);
	await expect(panel.getByRole('listitem').last()).toBeInViewport({ ratio: 0.99 });
	await expect(panel.getByRole('listitem').first()).not.toBeInViewport();
	expect(await footer.boundingBox()).toEqual(bar);
	await expect(title).toBeVisible();
	await page.mouse.move(80, 60);
	await page.screenshot({ path: info.outputPath('window-resized.png'), animations: 'disabled' });
	await panel.getByTitle('Close').click();
	await selectSegment(page);
	expect(await panel.boundingBox()).toEqual(small);
	await title.dblclick();
	const reset = (await panel.boundingBox())!;
	expect(reset.x).toBe(start.x);
	expect(reset.y).toBe(start.y);
	expect(reset.width).toBe(start.width);
	expect(reset.height).toBeGreaterThan(start.height);
	expect((await liveGraph(page)).nodes).toEqual(graph.nodes);
});
