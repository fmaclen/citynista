import { expect, test, type Page } from '@playwright/test';
import { editorLook, openEditor, openScene, screenAt, type Pt } from './app';

const ZOOM = 2.5;
const at = screenAt(ZOOM);
const QUERY = `topdown&model&cam=0,0,${ZOOM}`;

const readout = async (page: Page) => (await editorLook(page)).readout;
const numbers = async (page: Page) => (await readout(page)).map((m) => `${m.kind} ${m.value}`);
const labels = (page: Page) => page.getByTestId('readout');
const move = (page: Page, p: Pt) => page.mouse.move(p.x, p.y);
const click = (page: Page, p: Pt) => page.mouse.click(p.x, p.y);

test.describe('Readout', () => {
	test('drawn lengths and angles follow snapping at both ends', async ({ page }, testInfo) => {
		await openScene(page, 'two-way-end', QUERY);
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Straight', exact: true }).click();
		expect(await readout(page)).toEqual([]);
		await expect(labels(page)).toHaveCount(0);

		await click(page, at(0, 0));
		await move(page, at(-30, 40));
		await expect.poll(() => numbers(page)).toEqual(['length 50', 'angle 127']);
		await expect(labels(page)).toHaveText(['50.0 m', '127°']);
		const [length, angle] = await readout(page);
		expect(length.x).toBeCloseTo(-15, 1);
		expect(length.y).toBeCloseTo(20, 1);
		expect(angle.y).toBeGreaterThan(0);

		await page.keyboard.down('Shift');
		await expect.poll(() => numbers(page)).toEqual(['length 50', 'angle 135']);
		await page.screenshot({ path: testInfo.outputPath('drawing-snapped.png') });
		await page.keyboard.up('Shift');

		await page.keyboard.press('Escape');
		expect(await readout(page)).toEqual([]);

		await click(page, at(-20, -40));
		await move(page, at(10, 0));
		await expect.poll(() => numbers(page)).toEqual(['length 50', 'angle 53']);
		const landing = (await readout(page))[1];
		expect(landing.x).toBeLessThan(10);
		expect(landing.y).toBeLessThan(0);
		await page.screenshot({ path: testInfo.outputPath('drawing-landing.png') });

		await click(page, at(10, 0));
		await expect.poll(() => readout(page)).toEqual([]);
	});

	test('a one-way road leaves its middle to the arrow', async ({ page }, testInfo) => {
		await openEditor(page, QUERY);
		await page.getByRole('button', { name: 'One-way lane' }).click();
		await click(page, at(-50, 0));
		await move(page, at(50, 0));
		await expect.poll(() => numbers(page)).toEqual(['length 100']);
		expect((await readout(page))[0].x).toBeLessThan(0);
		await page.screenshot({ path: testInfo.outputPath('one-way.png') });

		await move(page, at(-40, 0));
		await expect.poll(() => numbers(page)).toEqual(['length 10']);
		expect((await readout(page))[0].x).toBeCloseTo(-50, 1);
		await page.screenshot({ path: testInfo.outputPath('one-way-short.png') });
	});

	test('a ring reads its radius on the ring, across from the cursor', async ({
		page
	}, testInfo) => {
		await openEditor(page, QUERY);
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Circle', exact: true }).click();
		await click(page, at(0, 0));
		await move(page, at(30, 40));
		await expect.poll(() => readout(page)).toHaveLength(1);
		const [radius] = await readout(page);
		expect(radius).toMatchObject({ kind: 'radius', value: 50 });
		expect(radius.x).toBeCloseTo(-30, 1);
		expect(radius.y).toBeCloseTo(-40, 1);
		await expect(labels(page)).toHaveText(['50.0 m radius']);
		await page.screenshot({ path: testInfo.outputPath('ring.png') });

		await page.keyboard.press('Escape');
		expect(await readout(page)).toEqual([]);
	});

	test('a node dragged reads the roads at it', async ({ page }, testInfo) => {
		await openScene(page, 'crossroads', QUERY);
		await move(page, at(40, 0));
		await page.mouse.down();
		expect(await readout(page)).toEqual([]);

		await page.mouse.move(at(40, 30).x, at(40, 30).y, { steps: 4 });
		await expect.poll(() => numbers(page)).toEqual(['length 50', 'angle 53']);
		await page.screenshot({ path: testInfo.outputPath('node-dragged.png') });

		await page.mouse.up();
		expect(await readout(page)).toEqual([]);

		await page.mouse.down();
		await page.mouse.move(at(40, 20).x, at(40, 20).y, { steps: 4 });
		await expect.poll(() => numbers(page)).toEqual(['length 44.7', 'angle 63']);
		await page.keyboard.press('Escape');
		expect(await readout(page)).toEqual([]);
		await page.mouse.up();
	});

	test('a curve handle dragged reads the road along its curve', async ({ page }, testInfo) => {
		await openScene(page, 'handles', QUERY);
		await click(page, at(-53.4, 12.41));
		await expect(page.locator('aside')).toBeVisible();

		const handle = at(-65, -3);
		const lit = async () => (await editorLook(page)).handle;
		expect(await lit()).toBeNull();
		await move(page, handle);
		await expect.poll(lit).toEqual({ ref: { kind: 'curve', segmentId: 'curve' }, state: 'hover' });
		await page.mouse.down();
		await expect.poll(async () => (await lit())?.state).toBe('active');
		await page.mouse.move(handle.x, handle.y + 36, { steps: 4 });
		await expect.poll(() => numbers(page)).toEqual(['length 50.7']);
		await page.screenshot({ path: testInfo.outputPath('handle-dragged.png') });
		await page.mouse.up();
		await expect.poll(async () => (await lit())?.state).toBe('hover');
		await move(page, at(0, 0));
		await expect.poll(lit).toBeNull();
		expect(await readout(page)).toEqual([]);
	});

	test('a road drawn on from one attached at an edge reads the angle it is laid at', async ({
		page
	}) => {
		const view = screenAt(ZOOM, { x: -60, y: -150 });
		await openScene(page, 'attached-ramp', `topdown&model&cam=-60,-150,${ZOOM}`);
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Straight', exact: true }).click();
		await click(page, view(-60, -150));
		await move(page, view(-120, -150));
		await expect.poll(() => numbers(page)).toEqual(['length 60', 'angle 107']);
	});
});
