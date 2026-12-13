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
