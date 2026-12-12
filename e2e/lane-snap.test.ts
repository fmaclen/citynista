import { expect, test, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { shownAt } from '../src/lib/core/road-line';
import type { GraphData } from '../src/lib/core/types';
import { nodeOf } from '../unit/model';
import { editorLook, liveGraph, openGraph, roadModel, screenAt, type Pt } from './app';

// A new road running with the road it meets takes a place on its lanes
// (modes/lane-places.ts); one arriving across it joins at its middle. The
// angle between the two decides which.

// Four one-way lanes from a (0, 0) east to b (100, 0), 3.5 m each: h0 to h3
// from north to south, their middles at z = -5.25, -1.75, 1.75 and 5.25.
const HOST: GraphData = {
	nodes: [
		{ id: 'a', x: 0, y: 0 },
		{ id: 'b', x: 100, y: 0 }
	],
	segments: [
		{
			id: 'host',
			startNodeId: 'a',
			endNodeId: 'b',
			lanes: [0, 1, 2, 3].map((i) => ({ ...createLanesFrom('lane')[0], id: `h${i}` }))
		}
	]
};

const ZOOM = 4;
const at = screenAt(ZOOM, { x: 30, y: 0 });

const open = async (page: Page, graph = HOST, preset = 'One-way lane', zoom = ZOOM) => {
	await openGraph(page, graph, `topdown&model&cam=30,0,${zoom}`);
	await page.getByRole('button', { name: preset }).click();
	await page.getByRole('button', { name: 'Curve', exact: true }).click();
};
const hover = (page: Page, p: Pt) => page.locator('canvas').hover({ position: p, force: true });
const click = (page: Page, p: Pt) => page.locator('canvas').click({ position: p, force: true });

// The lanes lit as the ones the road in hand would join.
const joined = async (page: Page) => (await editorLook(page)).joined;
// The way the arrows on the pending road point: the way its traffic will run.
const runs = (page: Page) =>
	page.evaluate(
		() =>
			(window as unknown as { __ghostLook: () => { arrow: { dir: Pt } | null } }).__ghostLook()
				.arrow?.dir
	);

// Where the one road attached at an edge of `nodeId` has its end drawn.
const attachedEnd = async (page: Page, nodeId: string) => {
	const place = await roadModel(page);
	return Object.values(place!.junctions.find((j) => j.id === nodeId)!.anchors!)[0];
};

const added = (data: GraphData) => data.segments.filter((s) => s.id !== 'host');
const sidesAt = (data: GraphData, id: string) => nodeOf(data, id).junction?.sides ?? {};

test.describe('Drawing onto the lanes of a road', () => {
	test("at a road's end the lane under the cursor is lit, and a middle lane is kept as the new road's shift", async ({
		page
	}, testInfo) => {
		await open(page);
		await hover(page, at(-0.5, 5.25));
		expect(await joined(page)).toEqual([{ id: 'host', lanes: ['h3'] }]);
		await hover(page, at(-0.5, -1.75));
		expect(await joined(page)).toEqual([{ id: 'host', lanes: ['h1'] }]);

		await click(page, at(-0.5, -1.75));
		await hover(page, at(-40, -4));
		await page.screenshot({ path: testInfo.outputPath('middle-lane.png') });
		await click(page, at(-40, -4));
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		const [road] = added(data);
		// Neither edge: no side is recorded, and its end shows on h1's middle.
		expect(sidesAt(data, 'a')).toEqual({});
		const shifted = { ...road, offsetStart: road.offsetStart ?? 0, offsetEnd: road.offsetEnd ?? 0 };
		const end = shownAt(shifted, nodeOf(data, 'a'), nodeOf(data, road.endNodeId), 0).point;
		expect(road.startNodeId).toBe('a');
		expect(end.x).toBeCloseTo(0, 1);
		expect(end.y).toBeCloseTo(-1.75, 1);
	});

	test('a road drawn onto a lane from either end is the same road, its traffic run by the lane', async ({
		page
	}, testInfo) => {
		// The host's lanes run east, out of a: h1 takes the new road's traffic,
		// so it runs east into a whichever end is drawn first.
		const directions = (data: GraphData) => added(data)[0].lanes.map((l) => l.direction);
		await open(page);
		await click(page, at(-0.5, -1.75));
		await hover(page, at(-40, -4));
		expect((await runs(page))!.x).toBeGreaterThan(0.5);
		await click(page, at(-40, -4));
		await page.keyboard.press('Escape');
		const away = await liveGraph(page);
		expect(added(away)[0].startNodeId).toBe('a');
		expect(directions(away)).toEqual(['backward']);

		await open(page);
		await click(page, at(-40, -4));
		await hover(page, at(-0.5, -1.75));
		expect(await joined(page)).toEqual([{ id: 'host', lanes: ['h1'] }]);
		expect((await runs(page))!.x).toBeGreaterThan(0.5);
		await page.screenshot({ path: testInfo.outputPath('finished-on-lane.png') });
		await click(page, at(-0.5, -1.75));
		await page.keyboard.press('Escape');
		const toward = await liveGraph(page);
		const [road] = added(toward);
		expect(road.endNodeId).toBe('a');
		expect(directions(toward)).toEqual(['forward']);
		// It ends on h1's middle, as the one started there starts on it.
		const shifted = { ...road, offsetStart: road.offsetStart ?? 0, offsetEnd: road.offsetEnd ?? 0 };
		const end = shownAt(shifted, nodeOf(toward, road.startNodeId), nodeOf(toward, 'a'), 1).point;
		expect(end.y).toBeCloseTo(-1.75, 1);
	});

	test("a lane at the edge of a road's end is recorded as the attached side", async ({ page }) => {
		await open(page);
		await click(page, at(-0.5, -5.25));
		await click(page, at(-40, -9));
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		const [road] = added(data);
		expect(Object.keys(sidesAt(data, 'a'))).toEqual([road.id]);
		expect(road.offsetStart ?? 0).toBe(0);
		expect((await attachedEnd(page, 'a')).y).toBeCloseTo(-5.25, 6);
	});

	test('the 30° is read from the lane joined, at each end, not from the middle of its road', async ({
		page
	}) => {
		// From h0's middle, 5.25 m north of a, to a point 26° off the road
		// from there (37° from a itself): it runs with the road.
		await open(page);
		await click(page, at(-0.5, -5.25));
		await click(page, at(-20, -15));
		await page.keyboard.press('Escape');
		const one = await liveGraph(page);
		expect(Object.keys(sidesAt(one, 'a'))).toEqual([added(one)[0].id]);

		// A second road like the host, ending 20 m west and 10 m south of a:
		// between the two north lanes the line is 27° off the roads, though 37°
		// from the host's lane to the other road's middle.
		const far = { ...HOST.segments[0], id: 'far', startNodeId: 'c', endNodeId: 'd' };
		const two: GraphData = {
			nodes: [...HOST.nodes, { id: 'c', x: -60, y: 10 }, { id: 'd', x: -20, y: 10 }],
			segments: [
				...HOST.segments,
				{ ...far, lanes: far.lanes.map((l, i) => ({ ...l, id: `f${i}` })) }
			]
		};
		await open(page, two);
		await page.getByRole('button', { name: 'Straight', exact: true }).click();
		await click(page, at(-20.5, 4.75));
		await hover(page, at(-0.5, -5.25));
		expect(await joined(page)).toEqual([
			{ id: 'host', lanes: ['h0'] },
			{ id: 'far', lanes: ['f0'] }
		]);
		await click(page, at(-0.5, -5.25));
		await page.keyboard.press('Escape');
		const both = await liveGraph(page);
		const [link] = both.segments.filter((s) => s.lanes.length === 1);
		expect(Object.keys(sidesAt(both, 'a'))).toEqual([link.id]);
		expect(Object.keys(sidesAt(both, 'd'))).toEqual([link.id]);
	});

	test("turned more than 30° from the road, a road started on a lane of its end joins at the node's middle", async ({
		page
	}) => {
		await open(page);
		await click(page, at(-0.5, -5.25));
		await hover(page, at(-20, -40));
		expect(await joined(page)).toEqual([]);
		await click(page, at(-20, -40));
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		expect(sidesAt(data, 'a')).toEqual({});
		expect(added(data)[0].offsetStart ?? 0).toBe(0);
	});

	test('a road arriving alongside another attaches at the edge it comes in from, wherever across it the cursor is', async ({
		page
	}, testInfo) => {
		await open(page);
		await click(page, at(20, -14));
		// The cursor on the south half of the road; the new road comes from
		// the north, 19° off the road's direction.
		await hover(page, at(60, 4));
		expect(await joined(page)).toEqual([{ id: 'host', lanes: ['h0'] }]);
		await page.screenshot({ path: testInfo.outputPath('alongside.png') });
		await click(page, at(60, 4));
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		const ramp = data.segments.find((s) => s.lanes.length === 1)!;
		// The road is cut there, as before, and the ramp sits just outside its
		// north edge: 7 m of roadway and half its own 3.5 m.
		expect(data.segments).toHaveLength(3);
		expect(Object.keys(sidesAt(data, ramp.endNodeId))).toEqual([ramp.id]);
		expect((await attachedEnd(page, ramp.endNodeId)).y).toBeCloseTo(-8.75, 6);
	});

	test('a ramp beside a road merges into its lane whichever end is drawn first, the lane it feeds lit', async ({
		page
	}) => {
		// The host runs east: a ramp from the north-west feeds h0 east of
		// where they meet. Drawn toward the road it runs as drawn.
		const ramp = (data: GraphData) => data.segments.find((s) => s.lanes.length === 1)!;
		await open(page);
		await click(page, at(20, -14));
		await hover(page, at(60, -5));
		expect((await runs(page))!.x).toBeGreaterThan(0.5);
		await click(page, at(60, -5));
		await page.keyboard.press('Escape');
		const toward = await liveGraph(page);
		expect(ramp(toward).lanes.map((l) => l.direction)).toEqual(['forward']);
		expect(Object.keys(sidesAt(toward, ramp(toward).endNodeId))).toEqual([ramp(toward).id]);

		// Drawn away from the road, from a click that cuts it, it is turned
		// round, and the half lit is the one east of the cut.
		await open(page);
		await click(page, at(60, -5));
		await hover(page, at(20, -14));
		const cut = (await liveGraph(page)).nodes.find((n) => !['a', 'b'].includes(n.id))!;
		const [lit] = await joined(page);
		expect(lit.lanes).toEqual(['h0']);
		expect((await liveGraph(page)).segments.find((s) => s.id === lit.id)!.startNodeId).toBe(cut.id);
		expect((await runs(page))!.x).toBeGreaterThan(0.5);
		await click(page, at(20, -14));
		await page.keyboard.press('Escape');
		const away = await liveGraph(page);
		expect(ramp(away).startNodeId).toBe(cut.id);
		expect(ramp(away).lanes.map((l) => l.direction)).toEqual(['backward']);
		expect(Object.keys(sidesAt(away, cut.id))).toEqual([ramp(away).id]);
	});

	test('where two roads meet at a bend, a third in line with one of them joins at the middle', async ({
		page
	}) => {
		// A street west from n (0, 0) and one north from it: neither carries
		// on through n, so a road from the east has no edge to run beside.
		const lanes = createLanesFrom('street').map((l, i) => ({ ...l, id: `s${i}` }));
		const bend: GraphData = {
			nodes: [
				{ id: 'w', x: -40, y: 0 },
				{ id: 'n', x: 0, y: 0 },
				{ id: 'top', x: 0, y: -40 }
			],
			segments: [
				{ id: 'west', startNodeId: 'w', endNodeId: 'n', lanes },
				{ id: 'north', startNodeId: 'n', endNodeId: 'top', lanes }
			]
		};
		await open(page, bend, 'Street');
		await click(page, at(50, 0));
		await hover(page, at(0, 0));
		expect(await joined(page)).toEqual([]);
		await click(page, at(0, 0));
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		expect(data.segments).toHaveLength(3);
		expect(sidesAt(data, 'n')).toEqual({});
	});

	test('the edge a road comes in from is read where the road shows, not on its line', async ({
		page
	}) => {
		// The host shifted 20 m south of its line: its roadway shows from
		// z = 13 to 27. A road from between the line and the roadway comes in
		// from the north, 19° off it.
		const shifted: GraphData = {
			...HOST,
			segments: [{ ...HOST.segments[0], offsetStart: 20, offsetEnd: 20 }]
		};
		await open(page, shifted);
		await click(page, at(20, 6));
		await hover(page, at(60, 24));
		expect(await joined(page)).toEqual([{ id: 'host', lanes: ['h0'] }]);
		await click(page, at(60, 24));
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		const ramp = data.segments.find((s) => s.lanes.length === 1)!;
		expect(Object.keys(sidesAt(data, ramp.endNodeId))).toEqual([ramp.id]);
		expect((await attachedEnd(page, ramp.endNodeId)).y).toBeCloseTo(11.25, 6);
	});

	test('a road arriving across another joins at its middle, though the click is on its edge lane', async ({
		page
	}) => {
		await open(page);
		// From the south, clear of the lane panel.
		await click(page, at(60, 30));
		await hover(page, at(60, 5.25));
		expect(await joined(page)).toEqual([]);
		await click(page, at(60, 5.25));
		await page.keyboard.press('Escape');

		const data = await liveGraph(page);
		const road = data.segments.find((s) => s.lanes.length === 1)!;
		expect(data.segments).toHaveLength(3);
		expect(sidesAt(data, road.endNodeId)).toEqual({});
	});

	test('a road joining lanes at both its ends lights both, and Escape puts them out', async ({
		page
	}, testInfo) => {
		// A second road like the host, from c (-80, 0) east to d (-45, 0): its
		// lanes run into d, the host's out of a.
		const far = { ...HOST.segments[0], id: 'far', startNodeId: 'c', endNodeId: 'd' };
		const two: GraphData = {
			nodes: [...HOST.nodes, { id: 'c', x: -80, y: 0 }, { id: 'd', x: -45, y: 0 }],
			segments: [
				...HOST.segments,
				{ ...far, lanes: far.lanes.map((l, i) => ({ ...l, id: `f${i}` })) }
			]
		};
		await open(page, two);
		await click(page, at(-45.5, -1.75));
		await hover(page, at(-30, -3));
		expect(await joined(page)).toEqual([{ id: 'far', lanes: ['f1'] }]);
		await page.keyboard.press('Escape');
		expect(await joined(page)).toEqual([]);

		await click(page, at(-45.5, -1.75));
		await hover(page, at(-0.5, -1.75));
		expect(await joined(page)).toEqual([
			{ id: 'host', lanes: ['h1'] },
			{ id: 'far', lanes: ['f1'] }
		]);
		await click(page, at(-0.5, -1.75));
		await page.keyboard.press('Escape');

		// From f1 to h1, each end kept as the road's shift, running east.
		await page.screenshot({ path: testInfo.outputPath('lane-to-lane.png') });
		const data = await liveGraph(page);
		const [road] = data.segments.filter((s) => s.lanes.length === 1);
		expect([road.startNodeId, road.endNodeId]).toEqual(['d', 'a']);
		expect(road.lanes.map((l) => l.direction)).toEqual(['forward']);
		expect(road.offsetStart).toBeCloseTo(-1.75, 6);
		expect(road.offsetEnd).toBeCloseTo(-1.75, 6);

		// From f1 to the host's edge lane h0: that end moves to the edge, which
		// turns the road, and its start still shows on f1's middle.
		await open(page, two);
		await page.getByRole('button', { name: 'Straight', exact: true }).click();
		await click(page, at(-45.5, -1.75));
		await click(page, at(-0.5, -5.25));
		await page.keyboard.press('Escape');
		const turned = await liveGraph(page);
		const [link] = turned.segments.filter((s) => s.lanes.length === 1);
		expect(Object.keys(sidesAt(turned, 'a'))).toEqual([link.id]);
		await page.screenshot({ path: testInfo.outputPath('lane-to-edge-lane.png') });
		// Its end at a sits on h0's middle, as an edge lane's does.
		const end = { x: 0, y: -5.25 };
		const laid = { ...link, offsetStart: link.offsetStart ?? 0, offsetEnd: 0 };
		const start = shownAt(laid, nodeOf(turned, 'd'), end, 0).point;
		expect(start.y).toBeCloseTo(-1.75, 3);
	});

	test('zoomed out until the road is too narrow on screen, a road arriving alongside joins at its middle', async ({
		page
	}) => {
		const to = screenAt(1, { x: 30, y: 0 });
		const sides = async (host: GraphData) => {
			await open(page, host, 'One-way lane', 1);
			await click(page, to(20, -20));
			await click(page, to(60, 2));
			await page.keyboard.press('Escape');
			const data = await liveGraph(page);
			const ramp = data.segments.find((s) => s.lanes.length === 1)!;
			expect(data.segments).toHaveLength(3);
			return Object.keys(sidesAt(data, ramp.endNodeId));
		};
		// Two lanes, 7 m of roadway: about 10 px here, under the 16 px it takes.
		const narrow: GraphData = {
			...HOST,
			segments: [{ ...HOST.segments[0], lanes: HOST.segments[0].lanes.slice(0, 2) }]
		};
		expect(await sides(narrow)).toEqual([]);
		// Four lanes, about 20 px: its edge still attaches, though its lanes
		// are too narrow to pick at its end.
		expect(await sides(HOST)).toHaveLength(1);
	});

	test('zoomed out, a lone place that fits attaches at the middle too', async ({ page }) => {
		// Three lanes, the north one running west: a Street carried on from a
		// fits its north pair only, 1.75 m off the middle.
		const ways = ['backward', 'forward', 'forward'] as const;
		const three: GraphData = {
			...HOST,
			segments: [
				{
					...HOST.segments[0],
					lanes: ways.map((direction, i) => ({ ...HOST.segments[0].lanes[i], direction }))
				}
			]
		};
		const carriedOn = async (zoom: number) => {
			const to = screenAt(zoom, { x: 30, y: 0 });
			await open(page, three, 'Street', zoom);
			await click(page, to(-0.5, -1.75));
			await click(page, to(-40, -3));
			await page.keyboard.press('Escape');
			return Object.keys(sidesAt(await liveGraph(page), 'a'));
		};
		expect(await carriedOn(ZOOM)).toHaveLength(1);
		// Its lanes about 5 px wide here, under the 8 px it takes.
		expect(await carriedOn(1)).toEqual([]);
	});
});

test('a plain connection anchors to the visible end or cut of a shifted road in either drawing direction', async ({
	page
}, info) => {
	const shifted = { ...HOST, segments: [{ ...HOST.segments[0], offsetStart: 20, offsetEnd: 20 }] };
	for (const x of [0, 50]) {
		for (const backward of [false, true]) {
			await open(page, shifted, 'Street');
			await page.getByRole('button', { name: 'Straight', exact: true }).click();
			const [a, b] = [at(x, 20), at(x, -30)];
			await click(page, backward ? b : a);
			await hover(page, backward ? a : b);
			const preview = await page.evaluate(() =>
				(window as unknown as { __ghostGraph: () => GraphData }).__ghostGraph()
			);
			const branch = (data: GraphData) =>
				data.segments.find((s) => s.lanes.some((l) => l.role === 'pedestrian'))!;
			const visible = branch(preview);
			const origin = backward ? visible.endOrigin : visible.startOrigin;
			expect(origin?.x).toBeCloseTo(0, 6);
			expect(origin?.y).toBeCloseTo(20, 6);
			if (!backward && !x) await page.screenshot({ path: info.outputPath('visible-end.png') });
			await click(page, backward ? a : b);
			expect(branch(await liveGraph(page))).toEqual(visible);
		}
	}
});
