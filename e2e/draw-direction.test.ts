import { expect, test, type Page } from '@playwright/test';
import type { GraphData } from '../src/lib/core/types';
import type { Place } from '../src/lib/road-model/model';
import { openScene, liveGraph, screenAt, type Pt } from './app';

// Scene two-way-end: a Street from a (0, 0) east to b (60, 0). At a, its
// north edge (z < 0) carries the lane running out of the road (backward,
// b to a), its south edge the lane running in (forward, a to b).
const ZOOM = 4;
const at = screenAt(ZOOM);
const NORTH = at(-0.5, -3);
const SOUTH = at(-0.5, 3);

interface Look {
	arrow: { at: Pt; dir: Pt } | null;
	blocked: boolean;
}

const open = async (page: Page, preset = 'One-way lane') => {
	await openScene(page, 'two-way-end', `topdown&model&cam=0,0,${ZOOM}`);
	await page.getByRole('button', { name: preset }).click();
	await page.getByRole('button', { name: 'Curve', exact: true }).click();
};

const hover = (page: Page, p: Pt) => page.locator('canvas').hover({ position: p, force: true });
const click = (page: Page, p: Pt) => page.locator('canvas').click({ position: p, force: true });

const ghostGraph = (page: Page) =>
	page.evaluate(() => (window as unknown as { __ghostGraph: () => GraphData }).__ghostGraph());
const ghostLook = (page: Page) =>
	page.evaluate(() => (window as unknown as { __ghostLook: () => Look }).__ghostLook());

// Where the new road's end at a is drawn, moved to the edge it is attached
// at, in the ghost's road model or the map's.
const endAtA = (page: Page, model: '__ghostModel' | '__roadModel') =>
	page.evaluate((m) => {
		const place = (window as unknown as Record<string, () => Place>)[m]();
		return Object.values(place.junctions.find((j) => j.id === 'a')!.anchors!)[0];
	}, model);

const added = (data: GraphData) => data.segments.filter((s) => s.id !== 'street');
const directions = (data: GraphData) => added(data)[0].lanes.map((l) => l.direction);

test.describe('Drawing at a road edge', () => {
	test('the edge clicked to start is the edge the road gets, however it curves', async ({
		page
	}, testInfo) => {
		await open(page);
		await click(page, NORTH);
		// The north edge: the road's end sits north of a's line, whichever way
		// the far end goes within 30° of the street's direction, flipped (F)
		// or not.
		const north = async () => expect((await endAtA(page, '__ghostModel')).y).toBeLessThan(-1);
		await hover(page, at(-30, -10));
		await north();
		await hover(page, at(-30, 12));
		await north();
		// Flipped, the curve bends the other way to a far end south of a.
		await page.keyboard.press('f');
		await north();
		await page.screenshot({ path: testInfo.outputPath('edge-kept-flipped.png') });
		// Turned further it crosses the street's end: a plain node, no edge.
		await hover(page, at(-5, 25));
		const a = (await ghostGraph(page)).nodes.find((n) => n.id === 'a')!;
		expect(a.junction?.sides ?? {}).toEqual({});
		await hover(page, at(-30, 12));
		await click(page, at(-30, 12));

		expect((await endAtA(page, '__roadModel')).y).toBeLessThan(-1);
	});

	test('a one-way road started at an edge runs with the lane it starts on', async ({
		page
	}, testInfo) => {
		// North: the lane runs out of the street, so the new road runs away.
		await open(page);
		await click(page, NORTH);
		await click(page, at(-30, -10));
		let data = await liveGraph(page);
		expect(added(data)[0].startNodeId).toBe('a');
		expect(directions(data)).toEqual(['forward']);

		// South: the lane runs into the street, so the new road runs toward it.
		await open(page);
		await click(page, SOUTH);
		await click(page, at(-30, 10));
		await page.keyboard.press('Escape');
		await page.screenshot({ path: testInfo.outputPath('runs-with-lane.png') });
		data = await liveGraph(page);
		expect(added(data)[0].startNodeId).toBe('a');
		expect(directions(data)).toEqual(['backward']);

		// The slot is untouched: on open ground the road runs as drawn.
		await click(page, at(-30, 40));
		await click(page, at(-60, 40));
		data = await liveGraph(page);
		const free = added(data).find((s) => !['a', 'b'].includes(s.startNodeId))!;
		expect(free.lanes.map((l) => l.direction)).toEqual(['forward']);
	});

	test("a one-way road started at a one-way road's end carries its traffic on", async ({
		page
	}, testInfo) => {
		await open(page);
		// A one-way road on open ground, running west from p to q.
		await click(page, at(-40, 20));
		await click(page, at(-60, 20));
		await page.keyboard.press('Escape');
		const first = added(await liveGraph(page))[0];

		// From p, where its traffic leaves, a new road feeds it: its traffic
		// runs toward p, though drawn away from it.
		await click(page, at(-40, 20));
		await click(page, at(-40, 40));
		await page.keyboard.press('Escape');
		// From q, where its traffic arrives, a new road carries it away.
		await click(page, at(-60, 20));
		await click(page, at(-60, 40));
		await page.keyboard.press('Escape');
		await page.screenshot({ path: testInfo.outputPath('carries-on.png') });

		const data = await liveGraph(page);
		const from = (nodeId: string) =>
			added(data).find((s) => s.id !== first.id && s.startNodeId === nodeId)!;
		expect(from(first.startNodeId).lanes.map((l) => l.direction)).toEqual(['backward']);
		expect(from(first.endNodeId).lanes.map((l) => l.direction)).toEqual(['forward']);
	});

	test('the preview shows which way a one-way road runs', async ({ page }, testInfo) => {
		await open(page);
		await click(page, SOUTH);
		await hover(page, at(-30, 10));
		// Started on the lane running in: traffic heads east, toward a.
		const look = await ghostLook(page);
		expect(look.arrow).not.toBeNull();
		expect(look.arrow!.dir.x).toBeGreaterThan(0.5);
		await page.screenshot({ path: testInfo.outputPath('direction-arrow.png') });
		await page.keyboard.press('Escape');

		await click(page, NORTH);
		await hover(page, at(-30, -10));
		expect((await ghostLook(page)).arrow!.dir.x).toBeLessThan(-0.5);

		// A two-way road shows none.
		await page.keyboard.press('Escape');
		await page.getByRole('button', { name: 'Street' }).click();
		await click(page, at(-30, 30));
		await hover(page, at(-60, 30));
		await expect.poll(async () => (await ghostGraph(page))?.segments.length).toBe(1);
		expect((await ghostLook(page)).arrow).toBeNull();
	});

	test('a road finished on a lane runs the way that lane asks, however it was drawn', async ({
		page
	}, testInfo) => {
		await open(page);
		// Drawn toward the north edge, whose lane runs out of the street: the
		// lane hands its traffic on, so the road runs away from a, west.
		await click(page, at(-40, -2));
		await hover(page, NORTH);
		expect((await ghostLook(page)).blocked).toBe(false);
		expect((await ghostLook(page)).arrow!.dir.x).toBeLessThan(-0.5);
		await page.screenshot({ path: testInfo.outputPath('finished-on-lane.png') });
		await click(page, NORTH);
		await page.keyboard.press('Escape');
		let [road] = added(await liveGraph(page));
		expect(road.endNodeId).toBe('a');
		expect(road.lanes.map((l) => l.direction)).toEqual(['backward']);

		// Drawn toward the south edge, whose lane runs in: the road feeds it.
		await click(page, at(-40, 6));
		await click(page, SOUTH);
		await page.keyboard.press('Escape');
		road = added(await liveGraph(page))[1];
		expect(road.endNodeId).toBe('a');
		expect(road.lanes.map((l) => l.direction)).toEqual(['forward']);
	});

	test('a chain drawn toward a lane is turned to run with it', async ({ page }, testInfo) => {
		await open(page);
		// Two roads drawn east toward a's north edge, whose lane runs out of
		// the street: the first runs as drawn until the second joins the lane,
		// and then both run west, away from a.
		await click(page, at(-60, -25));
		await click(page, at(-30, -12));
		expect(directions(await liveGraph(page))).toEqual(['forward']);
		await hover(page, NORTH);
		expect((await ghostLook(page)).blocked).toBe(false);
		expect((await ghostLook(page)).arrow!.dir.x).toBeLessThan(-0.5);
		await click(page, NORTH);
		await page.keyboard.press('Escape');
		await page.screenshot({ path: testInfo.outputPath('chain-turned.png') });

		const roads = added(await liveGraph(page));
		expect(roads.map((r) => r.lanes.map((l) => l.direction))).toEqual([['backward'], ['backward']]);
	});

	test('a chain laid across a street is turned whole, the pieces the street cut it into too', async ({
		page
	}) => {
		// A street running north to south, west of a, and across it the first
		// road of a chain drawn east toward a's north edge.
		await open(page, 'Street');
		await click(page, at(-45, -50));
		await click(page, at(-45, 5));
		await page.keyboard.press('Escape');
		await page.getByRole('button', { name: 'One-way lane' }).click();
		await click(page, at(-60, -25));
		await click(page, at(-30, -12));
		await click(page, NORTH);
		await page.keyboard.press('Escape');

		const lanes = added(await liveGraph(page)).filter((s) => s.lanes.length === 1);
		expect(lanes.map((r) => r.lanes[0].direction)).toEqual(['backward', 'backward', 'backward']);
	});

	test('a second click on the node a chain stands on changes nothing', async ({ page }) => {
		await open(page);
		await click(page, at(-60, -25));
		await click(page, at(-30, -12));
		await click(page, at(-30, -12));
		await click(page, at(-30, -40));
		await page.keyboard.press('Escape');

		const roads = added(await liveGraph(page));
		expect(roads.map((r) => r.lanes.map((l) => l.direction))).toEqual([['forward'], ['forward']]);
	});

	test('a chain brought back onto its own first road against its traffic turns red', async ({
		page
	}) => {
		// East, round a corner and back west onto the first road, 11° off it:
		// the chain's own lane never turns the chain, so the road would merge
		// against its traffic.
		await open(page);
		await page.getByRole('button', { name: 'Straight', exact: true }).click();
		await click(page, at(-90, -45));
		await click(page, at(-30, -45));
		await click(page, at(-22, -36));
		await hover(page, at(-70, -45));
		expect((await ghostLook(page)).blocked).toBe(true);
		await click(page, at(-70, -45));

		const roads = added(await liveGraph(page));
		expect(roads.map((r) => r.lanes.map((l) => l.direction))).toEqual([['forward'], ['forward']]);
	});

	test('a road whose two ends ask for opposite ways turns red and is not laid', async ({
		page
	}, testInfo) => {
		await open(page);
		// A one-way road on open ground, running west from p to q.
		await click(page, at(-40, 20));
		await click(page, at(-60, 20));
		await page.keyboard.press('Escape');

		// Started on the north edge, whose lane hands its traffic on, a road
		// runs away from a. At q the other road's traffic arrives, so q asks
		// it to run away from q too.
		await click(page, NORTH);
		await hover(page, at(-60, 20));
		expect((await ghostLook(page)).blocked).toBe(true);
		await page.screenshot({ path: testInfo.outputPath('opposite-asks.png') });
		await click(page, at(-60, 20));
		expect(added(await liveGraph(page))).toHaveLength(1);
		// At p that road's traffic leaves: p takes it.
		await hover(page, at(-40, 20));
		expect((await ghostLook(page)).blocked).toBe(false);
	});
});
