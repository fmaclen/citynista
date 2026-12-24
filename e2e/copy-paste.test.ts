import { expect, test, type Page } from '@playwright/test';
import type { GraphData, JunctionData, JunctionLaneRef, Lane } from '../src/lib/core/types';
import { ghostGraph, openGraph, liveGraph, toScreen } from './app';

const SEGMENT_0_JUNCTION: JunctionData = {
	removed: [
		{
			from: { road: 'segment-0', end: 'start', lane: 'l1' },
			to: { road: 'segment-0', end: 'start', lane: 'l2' }
		}
	]
};

const GRAPH_DATA: GraphData = {
	nodes: [
		{ id: 'node-0', x: -220, y: -60, junction: SEGMENT_0_JUNCTION },
		{ id: 'node-1', x: -80, y: -60 },
		{ id: 'node-2', x: -220, y: 80 },
		{ id: 'node-3', x: -80, y: 80 }
	],
	segments: [
		{
			id: 'segment-0',
			startNodeId: 'node-0',
			endNodeId: 'node-1',
			controlX: -150,
			controlY: -120,
			offsetStart: 1.5,
			offsetEnd: 1.5,
			lanes: [
				{ role: 'pedestrian', material: 'concrete', width: 2, direction: 'bidirectional' },
				{ role: 'vehicle', material: 'asphalt', width: 3, direction: 'backward' },
				{ role: 'vehicle', material: 'asphalt', width: 3, direction: 'forward' },
				{ role: 'pedestrian', material: 'concrete', width: 2, direction: 'bidirectional' }
			]
		},
		{
			id: 'segment-1',
			startNodeId: 'node-2',
			endNodeId: 'node-3',
			lanes: [
				{ role: 'pedestrian', material: 'concrete', width: 3, direction: 'bidirectional' },
				{ role: 'buffer', material: 'grass', width: 1, direction: 'bidirectional' },
				{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'backward' },
				{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'forward' },
				{ role: 'buffer', material: 'grass', width: 1, direction: 'bidirectional' },
				{ role: 'pedestrian', material: 'concrete', width: 3, direction: 'bidirectional' }
			]
		}
	]
};

const street = GRAPH_DATA.segments[0].lanes.map((lane, i) => ({ ...lane, id: 'l' + i }));

const PATH_LANES: Lane[] = [
	{ id: 'p', role: 'pedestrian', material: 'concrete', width: 2, direction: 'bidirectional' }
];

const at = (road: string, lane: string): JunctionLaneRef => ({ road, end: 'start', lane });

function junctionAt(id: string): JunctionData {
	const road = (arm: string) => 'segment-' + id + '-' + arm;
	return {
		added: [{ from: at(road('east'), 'l1'), to: at(road('north'), 'l2') }],
		removed: [
			{ from: at(road('north'), 'l1'), to: at(road('east'), 'l2') },
			{ from: at(road('south'), 'l1'), to: at(road('west'), 'l2') }
		],
		crossings: [{ road: road('east'), end: 'start', lanes: ['l0', 'l3'], on: false }],
		control: { [road('north') + ':start']: 'signal', [road('west') + ':start']: 'yield' },
		setbacks: { [road('east')]: 12 }
	};
}

const NODE_B_JUNCTION: JunctionData = {
	removed: [{ from: at('segment-b-west', 'l1'), to: at('segment-b-south', 'l2') }]
};

const NODE_CONNECTION_GRAPH_DATA: GraphData = {
	nodes: [
		{ id: 'node-a', x: -220, y: -30, junction: junctionAt('a') },
		{ id: 'node-a-north', x: -220, y: -110 },
		{ id: 'node-a-east', x: -140, y: -30 },
		{ id: 'node-a-south', x: -220, y: 50 },
		{ id: 'node-a-west', x: -300, y: -30 },
		{ id: 'node-b', x: 100, y: -30, junction: NODE_B_JUNCTION },
		{ id: 'node-b-north', x: 100, y: -110 },
		{ id: 'node-b-east', x: 180, y: -30 },
		{ id: 'node-b-south', x: 100, y: 50 },
		{ id: 'node-b-west', x: 20, y: -30 },
		{ id: 'node-c', x: -60, y: -30 },
		{ id: 'node-c-north', x: -60, y: -60 },
		{ id: 'node-c-east', x: -30, y: -30 },
		{ id: 'node-c-south', x: -60, y: 0 },
		{ id: 'node-c-west', x: -90, y: -30 }
	],
	segments: (['a', 'b', 'c'] as const).flatMap((n) =>
		(['north', 'east', 'south', 'west'] as const).map((arm) => ({
			id: `segment-${n}-${arm}`,
			startNodeId: `node-${n}`,
			endNodeId: `node-${n}-${arm}`,
			lanes: n === 'c' ? PATH_LANES : street
		}))
	)
};

async function selectSegment(page: Page, x: number, y: number) {
	await page.locator('canvas').click({ position: toScreen(x, y) });
	await expect(page.locator('aside')).toBeVisible();
}

async function selectNode(page: Page, x: number, y: number) {
	await page.locator('canvas').click({ position: toScreen(x, y) });
}

test.describe('segment copy/paste', () => {
	test('pastes copied segments as new graph elements when selection is empty', async ({ page }) => {
		await openGraph(page, GRAPH_DATA);
		await selectSegment(page, -150, -90);
		await page.keyboard.press('ControlOrMeta+c');
		await page.keyboard.press('Escape');
		await expect(page.locator('aside')).not.toBeVisible();

		await page.keyboard.press('ControlOrMeta+v');
		const drop = toScreen(150, 0);
		await page.mouse.move(drop.x, drop.y);
		await page.mouse.click(drop.x, drop.y);

		await expect
			.poll(async () => {
				const graph = await liveGraph(page);
				return graph.segments.length;
			})
			.toBe(GRAPH_DATA.segments.length + 1);

		const graph = await liveGraph(page);
		const clone = graph.segments.find(
			(segment) => !GRAPH_DATA.segments.some((s) => s.id === segment.id)
		);
		expect(clone).toBeDefined();
		expect(clone!.lanes).toEqual(street);
		expect(clone!.controlX!).toBeCloseTo(150, 0);
		expect(clone!.controlY!).toBeCloseTo(-60, 0);

		const clonedStart = graph.nodes.find((node) => node.id === clone!.startNodeId);
		const clonedEnd = graph.nodes.find((node) => node.id === clone!.endNodeId);
		expect(clonedStart!.x).toBeCloseTo(80, 0);
		expect(clonedStart!.y).toBeCloseTo(0, 0);
		expect(clonedEnd!.x).toBeCloseTo(220, 0);
		expect(clonedEnd!.y).toBeCloseTo(0, 0);
		expect([clone!.offsetStart, clone!.offsetEnd]).toEqual([1.5, 1.5]);
		expect(clonedStart!.junction).toEqual({
			removed: [
				{
					from: { road: clone!.id, end: 'start', lane: 'l1' },
					to: { road: clone!.id, end: 'start', lane: 'l2' }
				}
			]
		});
		expect(graph.nodes.find((node) => node.id === 'node-0')?.junction).toEqual(SEGMENT_0_JUNCTION);
	});

	const copyRoad = async (page: Page) => {
		await selectSegment(page, -150, -90);
		await page.keyboard.press('ControlOrMeta+c');
	};
	const pasteRoad = async (page: Page) => {
		await page.keyboard.press('ControlOrMeta+v');
		const drop = toScreen(150, 0);
		await expect
			.poll(async () => {
				await page.mouse.move(drop.x, drop.y);
				return (await ghostGraph(page))?.segments.length ?? 0;
			})
			.toBeGreaterThan(0);
		await page.mouse.click(drop.x, drop.y);
		await expect
			.poll(async () => (await liveGraph(page)).segments.length)
			.toBe(GRAPH_DATA.segments.length + 1);
		expect((await liveGraph(page)).pictures ?? []).toEqual([]);
	};

	test('a copied road is pasted, not the picture copied before it', async ({ page, context }) => {
		await context.grantPermissions(['clipboard-read', 'clipboard-write']);
		await openGraph(page, GRAPH_DATA);
		await page.evaluate(async () => {
			const canvas = document.createElement('canvas');
			const image = await new Promise<Blob>((done) => canvas.toBlob((blob) => done(blob!)));
			await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })]);
			// Some browsers refuse this on a key press.
			navigator.clipboard.writeText = () => Promise.reject(new Error('refused'));
		});
		await copyRoad(page);
		await pasteRoad(page);
	});

	test('a road is pasted while some text is selected', async ({ page }) => {
		await openGraph(page, GRAPH_DATA);
		await copyRoad(page);
		await page.getByText('m total').dblclick();
		expect(await page.evaluate(() => String(getSelection()))).not.toBe('');
		await pasteRoad(page);
	});

	test('a road is pasted once where the browser sends no paste, or a late one', async ({
		page
	}) => {
		await openGraph(page, GRAPH_DATA);
		await page.evaluate(() =>
			window.addEventListener('paste', (e) => e.isTrusted && e.stopImmediatePropagation(), true)
		);
		await copyRoad(page);
		await pasteRoad(page);
		await page.evaluate(() =>
			document.body.dispatchEvent(new ClipboardEvent('paste', { bubbles: true }))
		);
		await page.mouse.move(400, 500);
		await page.mouse.click(400, 500);
		expect((await liveGraph(page)).segments).toHaveLength(GRAPH_DATA.segments.length + 1);
	});

	test('cuts a selected segment and pastes it as a new graph element', async ({ page }) => {
		await openGraph(page, GRAPH_DATA);
		await selectSegment(page, -150, -90);
		await page.keyboard.press('ControlOrMeta+x');

		await expect(page.locator('aside')).not.toBeVisible();
		await expect
			.poll(async () => (await liveGraph(page)).segments.map((segment) => segment.id))
			.toEqual(['segment-1']);

		await page.keyboard.press('ControlOrMeta+v');
		const drop = toScreen(150, 0);
		await page.mouse.move(drop.x, drop.y);
		await page.mouse.click(drop.x, drop.y);

		await expect.poll(async () => (await liveGraph(page)).segments.length).toBe(2);

		const graph = await liveGraph(page);
		expect(graph.segments.some((segment) => segment.id === 'segment-0')).toBe(false);
		const clone = graph.segments.find((segment) => segment.id !== 'segment-1');
		expect(clone).toBeDefined();
		expect(clone!.lanes).toEqual(street);
	});

	test('pastes copied node connector config onto a matching junction', async ({ page }) => {
		await openGraph(page, NODE_CONNECTION_GRAPH_DATA);

		await selectNode(page, -220, -30);
		await page.keyboard.press('ControlOrMeta+c');
		// A path junction cannot take street controls.
		await selectNode(page, -60, -30);
		await page.keyboard.press('ControlOrMeta+v');
		await selectNode(page, 100, -30);
		await page.keyboard.press('ControlOrMeta+v');

		await expect
			.poll(async () => {
				const graph = await liveGraph(page);
				return graph.nodes.find((node) => node.id === 'node-b')?.junction ?? null;
			})
			.toEqual(junctionAt('b'));

		const graph = await liveGraph(page);
		expect(graph.nodes.find((node) => node.id === 'node-a')?.junction).toEqual(junctionAt('a'));
		expect(graph.nodes.find((node) => node.id === 'node-c')?.junction).toBeUndefined();
	});
});
