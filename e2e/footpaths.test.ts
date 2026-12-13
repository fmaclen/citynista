import { expect, test, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { carries } from '../src/lib/core/lane-types';
import type { GraphData } from '../src/lib/core/types';
import { check } from '../src/lib/road-model/checks';
import { Drawing } from '../src/lib/road-model/drawing';
import { liveGraph, openEditor, openGraph, roadModel, screenAt, ghostGraph } from './app';

const toScreen = screenAt(3, { x: 40, y: 0 });

async function draw(page: Page, ...points: [number, number][]) {
	const canvas = page.locator('canvas');
	for (const [x, y] of points) await canvas.click({ position: toScreen(x, y), force: true });
	await page.locator('body').press('Escape');
}

test('footpaths meet three ways, at a sharp angle and on a sidewalk, paved without gaps', async ({
	page
}) => {
	await openEditor(page, 'topdown&model&cam=40,0,3');
	const nav = page.locator('nav');
	await nav.getByRole('button', { name: 'Street' }).click();
	await page.getByRole('button', { name: 'Straight', exact: true }).click();
	await draw(page, [-60, 0], [60, 0]);
	await nav.getByRole('button', { name: 'Path' }).click();
	await draw(page, [10, -40], [30, -40]);
	await draw(page, [50, -40], [30, -40]);
	await draw(page, [30, -65], [30, -40]);
	await draw(page, [-70, -60], [-50, -40]);
	await draw(page, [-75, -48], [-50, -40]);
	const canvas = page.locator('canvas');
	await canvas.click({ position: toScreen(50, 4.5), force: true });
	await page.mouse.move(toScreen(40, 30).x, toScreen(40, 30).y);
	await expect
		.poll(async () => {
			const g = await ghostGraph(page);
			return g?.nodes.some((n) => Math.hypot(n.x - 50, n.y - 4.5) < 0.2) ?? false;
		})
		.toBe(true);
	await draw(page, [40, 30]);
	await page.mouse.move(640, 700);

	const graph = await liveGraph(page);
	const at = (x: number, y: number) => graph.nodes.find((n) => Math.hypot(n.x - x, n.y - y) < 0.5)!;
	const roadsAt = (x: number, y: number) =>
		graph.segments.filter((s) => [s.startNodeId, s.endNodeId].includes(at(x, y).id)).length;
	expect(roadsAt(30, -40)).toBe(3);
	expect(roadsAt(-50, -40)).toBe(2);
	expect(roadsAt(50, 4.5)).toBe(1);

	const place = (await roadModel(page))!;
	const fork = place.junctions.find((j) => j.id === at(30, -40).id)!;
	expect(fork.connections).toHaveLength(3);
	expect(check(new Drawing(place))).toEqual([]);
	await page.screenshot({ path: 'test-results/footpaths-joints.png' });
});

const STREET_AND_PATHS = {
	nodes: [
		{ id: 'w', x: -60, y: 0 },
		{ id: 'x', x: 0, y: 0 },
		{ id: 'e', x: 60, y: 0 },
		{ id: 'c', x: 0, y: -40 },
		{ id: 'pw', x: -10, y: -40 },
		{ id: 'pe', x: 10, y: -40 },
		{ id: 'pn', x: 0, y: -50 }
	],
	segments: [
		{ id: 'sw', startNodeId: 'w', endNodeId: 'x', lanes: createLanesFrom('street') },
		{ id: 'se', startNodeId: 'x', endNodeId: 'e', lanes: createLanesFrom('street') },
		...['pw', 'pe', 'pn'].map((id) => ({
			id,
			startNodeId: 'c',
			endNodeId: id,
			lanes: createLanesFrom('path')
		}))
	]
};
const near = (graph: GraphData, x: number, y: number) =>
	graph.nodes.filter((n) => Math.hypot(n.x - x, n.y - y) < 0.5);
const roadsOf = (graph: GraphData, id: string) =>
	graph.segments.filter((s) => s.startNodeId === id || s.endNodeId === id);

test('a pasted footpath junction dropped on a street node stays one node', async ({ page }) => {
	const at = screenAt(3);
	await openGraph(page, STREET_AND_PATHS, 'topdown&model&cam=0,0,3');
	const canvas = page.locator('canvas');
	await canvas.click({ position: at(-5, -40) });
	for (const [x, y] of [
		[5, -40],
		[0, -45]
	])
		await canvas.click({ position: at(x, y), modifiers: ['Shift'] });
	await page.keyboard.press('ControlOrMeta+c');
	await page.keyboard.press('Escape');
	await page.keyboard.press('ControlOrMeta+v');
	const drop = at(0, -2.5);
	await page.mouse.move(drop.x, drop.y);
	await page.mouse.click(drop.x, drop.y);
	const graph = await liveGraph(page);
	const paths = near(graph, 0, 0).filter((n) =>
		roadsOf(graph, n.id).every((s) => !carries(s.lanes))
	);
	expect(paths).toHaveLength(1);
	expect(roadsOf(graph, paths[0].id)).toHaveLength(3);
	expect(
		roadsOf(graph, 'x')
			.map((s) => s.id)
			.sort()
	).toEqual(['se', 'sw']);
});

test('a footpath drawn onto another one’s edge meets its middle', async ({ page }) => {
	const at = screenAt(12);
	await openEditor(page, 'topdown&model&cam=0,0,12');
	const nav = page.locator('nav');
	await nav.getByRole('button', { name: 'Path' }).click();
	await page.getByRole('button', { name: 'Straight', exact: true }).click();
	const canvas = page.locator('canvas');
	for (const [x, y] of [
		[-15, 0],
		[15, 0]
	])
		await canvas.click({ position: at(x, y), force: true });
	await page.locator('body').press('Escape');
	for (const [x, y] of [
		[0, 10],
		[0, 0.8]
	])
		await canvas.click({ position: at(x, y), force: true });
	await page.locator('body').press('Escape');
	const graph = await liveGraph(page);
	expect(graph.nodes.filter((n) => n.junction)).toEqual([]);
	const middle = near(graph, 0, 0);
	expect(middle).toHaveLength(1);
	expect(roadsOf(graph, middle[0].id)).toHaveLength(3);
});

test('a draw whose brush changes kind starts over, leaving the map as it was', async ({ page }) => {
	await openEditor(page, 'topdown&model&cam=40,0,3');
	const nav = page.locator('nav');
	await nav.getByRole('button', { name: 'Street' }).click();
	await page.getByRole('button', { name: 'Straight', exact: true }).click();
	await draw(page, [-60, 0], [60, 0]);
	const canvas = page.locator('canvas');
	await canvas.click({ position: toScreen(0, 0), force: true });
	await nav.getByRole('button', { name: 'Path' }).click();
	await draw(page, [0, -20], [0, -40]);
	let graph = await liveGraph(page);
	expect(graph.segments.filter((s) => carries(s.lanes))).toHaveLength(1);
	expect(near(graph, 0, 0)).toEqual([]);
	await page.getByRole('button', { name: 'Curve', exact: true }).click();
	await canvas.click({ position: toScreen(0, -40), force: true });
	await nav.getByRole('button', { name: 'Street' }).click();
	await draw(page, [30, -60], [60, -60]);
	graph = await liveGraph(page);
	const street = graph.segments.filter((s) => carries(s.lanes)).at(-1)!;
	expect(street.controlX).toBeUndefined();
	expect(near(graph, 30, -60).map((n) => n.id)).toContain(street.startNodeId);
});

test('a path bend opens its connections in place and Escape returns to selection', async ({
	page
}) => {
	await openEditor(page, 'topdown&model&cam=40,0,3');
	await page.locator('nav').getByRole('button', { name: 'Path' }).click();
	await page.getByRole('button', { name: 'Straight', exact: true }).click();
	await draw(page, [0, 0], [30, 0], [30, 30]);
	await page.keyboard.press('Escape');
	const corner = toScreen(30, 0);
	await page.mouse.dblclick(corner.x, corner.y);
	await page.locator('canvas').click({ position: toScreen(15, 0) });
	await expect(page.locator('aside')).not.toBeVisible();
	await page.keyboard.press('Escape');
	await page.locator('canvas').click({ position: toScreen(15, 0) });
	await expect(page.locator('aside')).toBeVisible();
});

test('a footpath drawn onto a street joins its sidewalk, carrying a dead end’s sidewalks on', async ({
	page
}) => {
	const street = createLanesFrom('street');
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'n', x: -40, y: -30 },
				{ id: 'm', x: -40, y: 0 },
				{ id: 's', x: -40, y: 30 },
				{ id: 'd', x: 0, y: 0 },
				{ id: 'en', x: 20, y: -30 },
				{ id: 'es', x: 20, y: 30 }
			],
			segments: [
				{ id: 'north', startNodeId: 'n', endNodeId: 'm', lanes: street },
				{ id: 'south', startNodeId: 'm', endNodeId: 's', lanes: street },
				{ id: 'stub', startNodeId: 'm', endNodeId: 'd', lanes: street },
				{ id: 'east', startNodeId: 'en', endNodeId: 'es', lanes: street }
			]
		},
		'topdown&model&cam=40,0,5'
	);
	const view = screenAt(5, { x: 40, y: 0 });
	await page.locator('nav').getByRole('button', { name: 'Path' }).click();
	await page.getByRole('button', { name: 'Straight', exact: true }).click();
	const canvas = page.locator('canvas');
	for (let i = 0; i < 2; i++) await canvas.click({ position: view(-20, -1), force: true });
	await page.locator('body').press('Escape');
	for (const y of [-4.5, 4.5]) {
		await canvas.click({ position: view(1, y), force: true });
		const ghost = view(17, y);
		await page.mouse.move(ghost.x, ghost.y);
		await expect
			.poll(async () => {
				const g = await ghostGraph(page);
				return g?.nodes.some((n) => Math.hypot(n.x - 15.5, n.y - y) < 0.2) ?? false;
			})
			.toBe(true);
		await canvas.click({ position: ghost, force: true });
		await page.locator('body').press('Escape');
	}
	const graph = await liveGraph(page);
	const paths = graph.segments.filter((s) => !carries(s.lanes));
	expect(paths).toHaveLength(2);
	for (const [i, y] of [-4.5, 4.5].entries()) {
		const [a, b] = [paths[i].startNodeId, paths[i].endNodeId].map(
			(id) => graph.nodes.find((n) => n.id === id)!
		);
		expect(a.joined).toEqual({ road: 'stub', t: 1, side: y < 0 ? 'left' : 'right' });
		expect(b.joined).toMatchObject({ road: 'east', side: 'right' });
		expect(Math.hypot(a.x, a.y - y)).toBeLessThan(0.05);
		expect(Math.hypot(b.x - 15.5, b.y - y)).toBeLessThan(0.2);
	}
	await page.mouse.move(640, 700);
	await page.screenshot({ path: 'test-results/footpaths-sidewalks.png' });
});

test('drawing across a street seam makes one junction with a continuous striped path', async ({
	page
}, info) => {
	const lanes = createLanesFrom('street');
	await openGraph(
		page,
		{
			nodes: [
				{ id: 'w', x: -55, y: 0 },
				{ id: 'm', x: 0, y: 0 },
				{ id: 'e', x: 55, y: 0 }
			],
			segments: [
				{ id: 'west', startNodeId: 'w', endNodeId: 'm', lanes },
				{ id: 'east', startNodeId: 'm', endNodeId: 'e', lanes }
			]
		},
		'topdown&model&cam=0,0,6'
	);
	const at = screenAt(6);
	const canvas = page.locator('canvas');
	await page.locator('nav').getByRole('button', { name: 'Path' }).click();
	await canvas.click({ position: at(0, -20) });
	await canvas.click({ position: at(0, 20) });
	await page.keyboard.press('Escape');
	await page.mouse.move(80, 80);
	const scene = new Drawing((await roadModel(page))!);
	expect(check(scene)).toEqual([]);
	const center = scene.node('m')!;
	expect(center.ends).toHaveLength(4);
	expect(center.crossings.filter((c) => c.runs.some((r) => r.kind === 'zebra'))).toHaveLength(1);
	await page.screenshot({ path: info.outputPath('shared-crossing.png') });
});
