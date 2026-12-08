import { expect, test, type Page } from '@playwright/test';
import { editorLook, openEditor, openScene, screenAt, type Pt } from './app';

// The numbers on the map while a road is drawn or reshaped: its length on
// its middle, the angle in the corner where it meets another road, a ring's
// radius on the ring. At this zoom 5 m is 18 px, so the points below land
// on whole pixels and the numbers come out round.
const ZOOM = 2.5;
const at = screenAt(ZOOM);
const QUERY = `topdown&model&cam=0,0,${ZOOM}`;

const readout = async (page: Page) => (await editorLook(page)).readout;
const numbers = async (page: Page) => (await readout(page)).map((m) => `${m.kind} ${m.value}`);
const labels = (page: Page) => page.getByTestId('readout');
const move = (page: Page, p: Pt) => page.mouse.move(p.x, p.y);
const click = (page: Page, p: Pt) => page.mouse.click(p.x, p.y);

test.describe('Readout', () => {
	// Scene two-way-end: a Street from a (0, 0) east to b (60, 0).
	test('a road being drawn reads its length and the angle it leaves at', async ({
		page
	}, testInfo) => {
		await openScene(page, 'two-way-end', QUERY);
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Straight', exact: true }).click();
		expect(await readout(page)).toEqual([]);
		await expect(labels(page)).toHaveCount(0);

		// Carried on from a on a 3-4-5 slant, 127° round from the street.
		await click(page, at(0, 0));
		await move(page, at(-30, 40));
		await expect.poll(() => numbers(page)).toEqual(['length 50', 'angle 127']);
		await expect(labels(page)).toHaveText(['50.0 m', '127°']);
		// The length on the road's middle; the angle in the corner between the
		// two roads, south of a.
		const [length, angle] = await readout(page);
		expect(length.x).toBeCloseTo(-15, 1);
		expect(length.y).toBeCloseTo(20, 1);
		expect(angle.y).toBeGreaterThan(0);

		// Shift snaps the direction to 22.5° steps, and the angle reads the snap.
		await page.keyboard.down('Shift');
		await expect.poll(() => numbers(page)).toEqual(['length 50', 'angle 135']);
		await page.screenshot({ path: testInfo.outputPath('drawing-snapped.png') });
		await page.keyboard.up('Shift');

		await page.keyboard.press('Escape');
		expect(await readout(page)).toEqual([]);
	});

	test('a road ending on a through road reads the sharper corner', async ({ page }, testInfo) => {
		await openScene(page, 'two-way-end', QUERY);
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Straight', exact: true }).click();

		// From open ground to the north-west down onto the street's middle,
		// 10 m along it: 53° to its west half, 127° to its east.
		await click(page, at(-20, -40));
		await move(page, at(10, 0));
		await expect.poll(() => numbers(page)).toEqual(['length 50', 'angle 53']);
		const angle = (await readout(page))[1];
		expect(angle.x).toBeLessThan(10);
		expect(angle.y).toBeLessThan(0);
		await page.screenshot({ path: testInfo.outputPath('drawing-landing.png') });

		// Laid, there is nothing pending to read.
		await click(page, at(10, 0));
		await expect.poll(() => readout(page)).toEqual([]);
	});

	test('a one-way road leaves its middle to the arrow', async ({ page }, testInfo) => {
		await openEditor(page, QUERY);
		await page.getByRole('button', { name: 'One-way lane' }).click();
		await click(page, at(-50, 0));
		await move(page, at(50, 0));
		await expect.poll(() => numbers(page)).toEqual(['length 100']);
		// Traffic runs east from the arrow at the middle: the length is west of it.
		expect((await readout(page))[0].x).toBeLessThan(0);
		await page.screenshot({ path: testInfo.outputPath('one-way.png') });

		// A road too short to hold both keeps its length on it, at the end it
		// starts from.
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

	// Scene crossroads: four 40 m arms from c (0, 0), arm0 east to e0.
	test('a node dragged reads the roads at it', async ({ page }, testInfo) => {
		await openScene(page, 'crossroads', QUERY);
		await move(page, at(40, 0));
		await page.mouse.down();
		expect(await readout(page)).toEqual([]);

		// e0 swung 30 m south: arm0 is 50 m, 53° from the south arm at c.
		await page.mouse.move(at(40, 30).x, at(40, 30).y, { steps: 4 });
		await expect.poll(() => numbers(page)).toEqual(['length 50', 'angle 53']);
		await page.screenshot({ path: testInfo.outputPath('node-dragged.png') });

		await page.mouse.up();
		expect(await readout(page)).toEqual([]);

		// Escape mid-drag lets go of the node, and its numbers go with it.
		await page.mouse.down();
		await page.mouse.move(at(40, 20).x, at(40, 20).y, { steps: 4 });
		await expect.poll(() => numbers(page)).toEqual(['length 44.7', 'angle 63']);
		await page.keyboard.press('Escape');
		expect(await readout(page)).toEqual([]);
		await page.mouse.up();
	});

	// Scene handles: a curve from a (-90, 20) to b (-40, 20), its control
	// point at (-65, -5), shown 2 m right of its line.
	test('a curve handle dragged reads the road along its curve', async ({ page }, testInfo) => {
		await openScene(page, 'handles', QUERY);
		await click(page, at(-53.4, 12.41));
		await expect(page.locator('aside')).toBeVisible();

		// The handle pulled 10 m toward the chord: a shallower, shorter curve,
		// 52.9 m as drawn and 50.7 m where it shows, round the inside.
		const handle = at(-65, -3);
		await move(page, handle);
		await page.mouse.down();
		await page.mouse.move(handle.x, handle.y + 36, { steps: 4 });
		await expect.poll(() => numbers(page)).toEqual(['length 50.7']);
		await page.screenshot({ path: testInfo.outputPath('handle-dragged.png') });

		await page.mouse.up();
		expect(await readout(page)).toEqual([]);
	});

	// Scene attached-ramp: a ramp from r (-60, -150) ended on a freeway's edge
	// at m (0, 0), so it shows from (-13.75, 0) and not from m.
	test('a road drawn on from one attached at an edge reads the angle it is laid at', async ({
		page
	}) => {
		const view = screenAt(ZOOM, { x: -60, y: -150 });
		await openScene(page, 'attached-ramp', `topdown&model&cam=-60,-150,${ZOOM}`);
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Straight', exact: true }).click();
		// West from r: 107° round from the ramp as it shows, where 112° is the
		// angle to m itself.
		await click(page, view(-60, -150));
		await move(page, view(-120, -150));
		await expect.poll(() => numbers(page)).toEqual(['length 60', 'angle 107']);
	});
});
