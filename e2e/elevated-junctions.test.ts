import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { GraphData } from '../src/lib/core/types';
import { ghostGraph, liveGraph, openGraph, screenAt } from './app';

const bridge: GraphData = {
	nodes: [
		{ id: 'west', x: -110, y: 0, height: 5 },
		{ id: 'east', x: 110, y: 0, height: 5 },
		{ id: 'north', x: 0, y: -110 },
		{ id: 'south', x: 0, y: 110 }
	],
	segments: [
		{ id: 'deck', startNodeId: 'west', endNodeId: 'east', lanes: createLanesFrom('street') },
		{ id: 'highway', startNodeId: 'north', endNodeId: 'south', lanes: createLanesFrom('highway') }
	]
};

test('an off-ramp and an on-ramp share the bridge junction above a highway', async ({
	page
}, info) => {
	await openGraph(page, bridge, 'topdown&model&cam=0,0,2');
	await page.keyboard.press('1');
	await page.mouse.move(640, 360);
	await expect(page.getByTestId('elevation')).toHaveText('5 m');
	await page.mouse.click(640, 360);
	await page.mouse.move(785, 530);
	await expect(page.getByTestId('elevation')).toHaveText('5 m');
	for (let i = 0; i < 5; i++) await page.keyboard.press('PageDown');
	await page.mouse.click(785, 530);
	await page.keyboard.press('Escape');
	await page.mouse.click(495, 190);
	await page.mouse.move(640, 360);
	await expect(page.getByTestId('elevation')).toHaveText('5 m');
	await page.mouse.click(640, 360);
	await page.keyboard.press('Escape');
	const graph = await liveGraph(page);
	const junction = graph.nodes.find((n) => n.height === 5 && Math.abs(n.x) < 1)!;
	const arms = graph.segments.filter(
		(s) => s.startNodeId === junction.id || s.endNodeId === junction.id
	);
	expect(arms).toHaveLength(4);
	expect(graph.segments.find((s) => s.id === 'highway')).toMatchObject({
		startNodeId: 'north',
		endNodeId: 'south'
	});
	expect(graph.nodes.filter((n) => !n.height)).toHaveLength(4);
	await page.screenshot({ path: info.outputPath('raised-junction.png') });
});

test('a street ending on a tilted ramp snaps to its actual height', async ({ page }) => {
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'west', x: -110, y: 0 },
				{ id: 'east', x: 110, y: 0, height: 9 }
			],
			segments: [bridge.segments[0]]
		},
		'model',
		'Ramp',
		{ zoom: 3, targetX: 0, targetZ: 0, azimuth: 0, polar: 1.1 }
	);
	await page.keyboard.press('1');
	await page.mouse.click(640, 525);
	// Here the ramp midpoint projects 17 px above its ground-plane position.
	await page.mouse.move(640, 343);
	await expect(page.getByTestId('elevation')).toHaveText('4.5 m');
	const preview = await ghostGraph(page);
	await page.mouse.click(640, 343);
	const graph = await liveGraph(page);
	expect(graph.nodes.find((n) => Math.abs(n.x) < 1 && Math.abs(n.y) < 1)?.height).toBeCloseTo(
		4.5,
		1
	);
	expect(graph.segments).toEqual(preview.segments);
	expect(graph.segments).toHaveLength(3);
});

test('explicit ground level draws under the visible deck', async ({ page }) => {
	await openGraph(page, bridge, 'topdown&model&cam=0,0,2');
	await page.keyboard.press('1');
	await page.mouse.click(520, 525);
	await page.mouse.move(640, 360);
	await expect(page.getByTestId('elevation')).toHaveText('5 m');
	for (let i = 0; i < 5; i++) await page.keyboard.press('PageDown');
	await expect(page.getByTestId('elevation')).toHaveText('0 m');
	await page.mouse.click(640, 360);
	const graph = await liveGraph(page);
	expect(graph.segments.find((s) => s.id === 'deck')).toMatchObject({
		startNodeId: 'west',
		endNodeId: 'east'
	});
	expect(graph.nodes.filter((n) => n.height === 5)).toHaveLength(2);
	expect(graph.segments).toHaveLength(4);
});

test('a chosen level can still snap directly to the matching deck in a tilted view', async ({
	page
}) => {
	await openGraph(page, bridge, 'model', 'Bridge', {
		zoom: 9,
		targetX: 0,
		targetZ: 0,
		azimuth: 0,
		polar: 1.05
	});
	await page.mouse.move(460, 490);
	await page.keyboard.press('1');
	for (let i = 0; i < 5; i++) await page.keyboard.press('PageUp');
	// The bridge centre is 58 px above its ground footprint.
	await page.mouse.click(640, 302);
	const graph = await liveGraph(page);
	expect(graph.segments.some((s) => s.id === 'deck')).toBe(false);
	expect(graph.nodes.find((n) => n.height === 5 && Math.abs(n.x) < 1)?.y).toBeCloseTo(0, 3);
});

test('raising a Lane workshop street carries the driveway up with it', async ({ page }, info) => {
	const workshop = JSON.parse(readFileSync('static/examples/lane-workshop.json', 'utf8'));
	await openGraph(page, workshop.graph, 'model', 'Lane workshop', {
		zoom: 8,
		targetX: -100,
		targetZ: 16,
		azimuth: 2.6,
		polar: 1.04
	});
	await page.mouse.click(940, 292);
	for (let i = 0; i < 4; i++) await page.keyboard.press('PageUp');
	await page.keyboard.press('Escape');
	await page.mouse.move(40, 50);
	await page.screenshot({ path: info.outputPath('raised-driveway.png') });
	expect(
		(await liveGraph(page)).nodes
			.filter((n) => n.height === 4)
			.map((n) => n.id)
			.sort()
	).toEqual(['drive', 'west']);
});

test('a return onto a raised street needs room for the inside of the bend', async ({
	page
}, info) => {
	const lanes = createLanesFrom('street');
	const view = screenAt(3, { x: 15, y: 0 });
	for (const [bend, x, y, blocked] of [
		[10, 30, 12, true],
		[15, 45, 30, false]
	] as const) {
		await openGraph(
			page,
			{
				nodes: [
					{ id: 'a', x: -40, y: 0, height: 2 },
					{ id: 'b', x: bend, y: 0, height: 2 },
					{ id: 'c', x, y, height: 2 }
				],
				segments: [
					{ id: 'straight', startNodeId: 'a', endNodeId: 'b', lanes },
					{ id: 'bend', startNodeId: 'b', endNodeId: 'c', controlX: x, controlY: 0, lanes }
				]
			},
			'topdown&model&cam=15,0,3'
		);
		const before = await liveGraph(page);
		await page.keyboard.press('1');
		const from = view(x, y),
			to = view(0, 0);
		await page.mouse.click(from.x, from.y);
		await page.mouse.move(to.x, to.y);
		const warning = page.getByText('Not enough room for the turn');
		if (blocked) await expect(warning).toBeVisible();
		else await expect(warning).toHaveCount(0);
		await page.screenshot({ path: info.outputPath(blocked ? 'tight.png' : 'return.png') });
		await page.mouse.click(to.x, to.y);
		if (blocked) expect(await liveGraph(page)).toEqual(before);
		else expect((await liveGraph(page)).segments).toHaveLength(4);
	}
});

test('a raised curve can be dragged by its handle over empty ground in a tilted view', async ({
	page
}) => {
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'west', x: -50, y: 0, height: 10 },
				{ id: 'east', x: 50, y: 0, height: 10 }
			],
			segments: [{ ...bridge.segments[0], controlX: 0, controlY: -40 }]
		},
		'model',
		'Bend',
		{ zoom: 3, targetX: 0, targetZ: 0, azimuth: 0, polar: 1.1 }
	);
	// Projected road midpoint, then its control another 20 m behind the bend.
	await page.mouse.click(640, 287);
	await page.mouse.move(640, 259);
	await page.mouse.down();
	await page.mouse.move(640, 246, { steps: 4 });
	await page.mouse.up();
	expect((await liveGraph(page)).segments[0].controlY).toBeCloseTo(-50, 0);
});

test('lowering a parallel deck checks the full road width', async ({ page }) => {
	await openGraph(page, {
		nodes: [
			{ id: 'west', x: -50, y: 3, height: 5 },
			{ id: 'east', x: 50, y: 3, height: 5 },
			{ id: 'north', x: -110, y: 0 },
			{ id: 'south', x: 110, y: 0 }
		],
		segments: bridge.segments
	});
	const before = await liveGraph(page);
	await page.mouse.click(640, 364);
	await expect(page.getByTestId('elevation')).toHaveText('5 m');
	await page.keyboard.press('PageDown');
	await expect(page.getByText('Leave 5 m between roads')).toBeVisible();
	expect(await liveGraph(page)).toEqual(before);
	await page.keyboard.press('PageUp');
	await expect(page.getByTestId('elevation')).toHaveText('6 m');
});

for (const join of [true, false]) {
	test(
		join
			? 'joining across a crest cannot flatten a bridge onto a street'
			: 'removing the flat continuation cannot lower a ramp into a street',
		async ({ page }) => {
			const lanes = createLanesFrom('street');
			const x = join ? 0 : -56;
			await openGraph(page, {
				nodes: [
					{ id: 'west', x: -100, y: 0 },
					{ id: 'mid', x: 0, y: 0, height: 10 },
					{ id: 'east', x: 100, y: 0, height: join ? 0 : 10 },
					{ id: 'north', x, y: -80 },
					{ id: 'south', x, y: 80 }
				],
				segments: [
					{ id: 'ramp', startNodeId: 'west', endNodeId: 'mid', lanes },
					{ id: 'next', startNodeId: 'mid', endNodeId: 'east', lanes },
					{ id: 'under', startNodeId: 'north', endNodeId: 'south', lanes }
				]
			});
			const before = await liveGraph(page);
			await page.mouse.click(join ? 640 : 712, 360);
			if (join) await page.getByTitle(/^Join —/).click();
			else await page.keyboard.press('Delete');
			await expect(page.getByText('Leave 5 m between roads')).toBeVisible();
			expect(await liveGraph(page)).toEqual(before);
		}
	);
}

test('a path cannot snap onto the foot of a ramp if the new landing costs clearance', async ({
	page
}) => {
	const lanes = createLanesFrom('path');
	await openGraph(page, {
		nodes: [
			{ id: 'a', x: -100, y: 0 },
			{ id: 'end', x: -20, y: 0 },
			{ id: 'foot', x: 0, y: 0 },
			{ id: 'top', x: 100, y: 0, height: 10 },
			{ id: 'north', x: 52, y: -80 },
			{ id: 'south', x: 52, y: 80 }
		],
		segments: [
			{ id: 'path', startNodeId: 'a', endNodeId: 'end', lanes },
			{ id: 'ramp', startNodeId: 'foot', endNodeId: 'top', lanes },
			{ ...bridge.segments[1], lanes: createLanesFrom('street') }
		]
	});
	const before = await liveGraph(page);
	await page.mouse.move(611, 360);
	await page.mouse.down();
	await page.mouse.move(640, 360, { steps: 5 });
	await page.mouse.up();
	await expect(page.getByText('Leave 5 m between roads')).toBeVisible();
	expect(await liveGraph(page)).toEqual(before);
});

test('widening a junction cannot push a ramp down onto a street', async ({ page }) => {
	const lanes = createLanesFrom('street');
	await openGraph(page, {
		nodes: [
			{ id: 'west', x: -100, y: 0 },
			{ id: 'foot', x: 0, y: 0 },
			{ id: 'branch', x: 0, y: 80 },
			{ id: 'top', x: 100, y: 0, height: 10 },
			{ id: 'north', x: 57, y: -80 },
			{ id: 'south', x: 57, y: 80 }
		],
		segments: [
			{ id: 'street', startNodeId: 'west', endNodeId: 'foot', lanes },
			{ id: 'branch-road', startNodeId: 'foot', endNodeId: 'branch', lanes },
			{ id: 'ramp', startNodeId: 'foot', endNodeId: 'top', lanes },
			{ id: 'under', startNodeId: 'north', endNodeId: 'south', lanes }
		]
	});
	const before = await liveGraph(page);
	await page.mouse.click(568, 360);
	const input = page.locator('aside input[type="number"]').first();
	await input.fill('12');
	await input.press('Tab');
	await expect(page.getByRole('alert')).toHaveText('Leave 5 m between roads');
	expect(await liveGraph(page)).toEqual(before);
});

test('widening a low deck cannot overlap the edge of a parallel street', async ({ page }) => {
	const lanes = createLanesFrom('street');
	await openGraph(page, {
		nodes: [
			{ id: 'west', x: -50, y: 12, height: 3 },
			{ id: 'east', x: 50, y: 12, height: 3 },
			{ id: 'north', x: -50, y: 0 },
			{ id: 'south', x: 50, y: 0 }
		],
		segments: bridge.segments.map((s) => ({ ...s, lanes }))
	});
	const before = await liveGraph(page);
	await page.locator('canvas').click({ position: screenAt(1)(0, 12) });
	const input = page.locator('aside input[type="number"]').first();
	await input.fill('8');
	await input.press('Tab');
	await expect(page.getByRole('alert')).toHaveText('Leave 5 m between roads');
	expect(await liveGraph(page)).toEqual(before);
});

test('placing a zebra above another picks and deletes only the one on the bridge', async ({
	page
}) => {
	await openGraph(page, {
		nodes: [...bridge.nodes, { id: 'lower', x: 0, y: 0, crosswalk: { road: 'highway', t: 0.5 } }],
		segments: bridge.segments.map((s) => ({ ...s, lanes: createLanesFrom('street') }))
	});
	await page
		.locator('nav')
		.getByTitle(/^Crosswalk/)
		.click();
	await page.mouse.click(640, 360);
	const crossings = async () =>
		(await liveGraph(page)).nodes.flatMap((n) => n.crosswalk?.road ?? []);
	expect(await crossings()).toEqual(['highway', 'deck']);
	await page.keyboard.press('Escape');
	await page.mouse.click(640, 360);
	await page.keyboard.press('Delete');
	expect(await crossings()).toEqual(['highway']);
	expect((await liveGraph(page)).segments).toHaveLength(2);
});

test('a refused first cut on a ramp explains why drawing cannot start', async ({ page }) => {
	const lanes = createLanesFrom('street');
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'foot', x: -50, y: 0 },
				{ id: 'top', x: 50, y: 0, height: 10 },
				{ id: 'end', x: 110, y: 0, height: 10 },
				{ id: 'north', x: -7, y: -50, height: 10 },
				{ id: 'south', x: -7, y: 50, height: 10 }
			],
			segments: [
				{ id: 'ramp', startNodeId: 'foot', endNodeId: 'top', lanes },
				{ id: 'next', startNodeId: 'top', endNodeId: 'end', lanes },
				{ id: 'bridge', startNodeId: 'north', endNodeId: 'south', lanes }
			]
		},
		'topdown&model&cam=0,0,4'
	);
	const before = await liveGraph(page);
	await page.keyboard.press('1');
	await page.locator('canvas').click({ position: screenAt(4)(40, 0) });
	await expect(page.getByText('Leave 5 m between roads')).toBeVisible();
	expect(await liveGraph(page)).toEqual(before);
	await page.mouse.move(340, 180);
	await expect(page.getByText('Leave 5 m between roads')).toHaveCount(0);
});
