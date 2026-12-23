import { expect, test } from '@playwright/test';
import type { GraphData, SegmentData } from '../src/lib/core/types';
import { openGraph, openEditor, openScene, liveGraph, screenAt, toScreen, ghostGraph } from './app';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { nodeOf } from '../unit/model';

const signedArea = (data: GraphData, segments: SegmentData[]) =>
	segments.reduce((sum, s) => {
		const a = nodeOf(data, s.startNodeId);
		const b = nodeOf(data, s.endNodeId);
		return sum + a.x * b.y - b.x * a.y;
	}, 0);

test.describe('Circle tool', () => {
	test.beforeEach(async ({ page }) => {
		await openEditor(page);
	});

	test('the style strip shows while a preset is armed; Tab cycles it', async ({
		page
	}, testInfo) => {
		const strip = page.getByRole('navigation', { name: 'Draw style' });
		const style = (name: string) => strip.getByRole('button', { name, exact: true });
		await expect(strip).toHaveCount(0);

		await page.getByRole('button', { name: 'Street' }).click();
		await expect(strip).toBeVisible();
		await expect(style('Straight')).toHaveAttribute('aria-pressed', 'true');
		await page.screenshot({ path: testInfo.outputPath('style-strip.png') });

		await page.keyboard.press('Tab');
		await expect(style('Curve')).toHaveAttribute('aria-pressed', 'true');
		await expect(style('Straight')).toHaveAttribute('aria-pressed', 'false');
		await page.keyboard.press('Tab');
		await expect(style('Circle')).toHaveAttribute('aria-pressed', 'true');
		await page.keyboard.press('Tab');
		await expect(style('Straight')).toHaveAttribute('aria-pressed', 'true');
		expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);

		await style('Circle').click();
		await expect(style('Circle')).toHaveAttribute('aria-pressed', 'true');
		await page.getByRole('button', { name: 'One-way lane' }).click();
		await expect(style('Circle')).toHaveAttribute('aria-pressed', 'true');

		await page.keyboard.press('Escape');
		await expect(strip).toHaveCount(0);
		await page.keyboard.press('Tab');
		await expect(strip).toHaveCount(0);
	});

	test('Tab leaves Circle for Straight with a ring begun under the pointer', async ({ page }) => {
		const strip = page.getByRole('navigation', { name: 'Draw style' });
		const style = (name: string) => strip.getByRole('button', { name, exact: true });
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await style('Circle').click();
		await canvas.click({ position: { x: 640, y: 360 }, force: true });
		await canvas.hover({ position: { x: 740, y: 360 }, force: true });

		await page.keyboard.press('Tab');
		await expect(style('Straight')).toHaveAttribute('aria-pressed', 'true');
		await page.keyboard.press('Tab');
		await expect(style('Curve')).toHaveAttribute('aria-pressed', 'true');
		expect((await liveGraph(page)).segments).toHaveLength(0);
	});

	test('the style last used arms the next preset, after a reload too', async ({ page }) => {
		const strip = page.getByRole('navigation', { name: 'Draw style' });
		const style = (name: string) => strip.getByRole('button', { name, exact: true });
		const reopen = async () => {
			await page.reload();
			await expect(page.getByTestId('city-name')).toHaveText('untitled');
			await page.getByRole('button', { name: 'Street' }).click();
		};

		await page.getByRole('button', { name: 'Street' }).click();
		await style('Curve').click();
		await reopen();
		await expect(style('Curve')).toHaveAttribute('aria-pressed', 'true');

		await page.keyboard.press('Tab');
		await expect(style('Circle')).toHaveAttribute('aria-pressed', 'true');
		await reopen();
		await expect(style('Circle')).toHaveAttribute('aria-pressed', 'true');
	});

	test('an empty slot leaves Circle remembered; a continued road draws Straight', async ({
		page
	}) => {
		const nav = page.locator('nav');
		const strip = page.getByRole('navigation', { name: 'Draw style' });
		const style = (name: string) => strip.getByRole('button', { name, exact: true });
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await canvas.click({ position: { x: 300, y: 400 }, force: true });
		await canvas.click({ position: { x: 500, y: 400 }, force: true });
		await page.keyboard.press('Escape');
		await style('Circle').click();
		await page.keyboard.press('Escape');

		await nav.getByRole('button', { name: 'Empty slot 6' }).click();
		await expect(strip).toHaveCount(0);
		await page.keyboard.press('Escape');
		await page.getByRole('button', { name: 'Street' }).click();
		await expect(style('Circle')).toHaveAttribute('aria-pressed', 'true');
		await page.keyboard.press('Escape');

		await page.mouse.dblclick(500, 400);
		await expect(style('Straight')).toHaveAttribute('aria-pressed', 'true');
	});

	test('lays the armed preset as a closed ring of 8 segments', async ({ page }) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Circle', exact: true }).click();

		await canvas.click({ position: { x: 640, y: 360 }, force: true });
		await canvas.click({ position: toScreen(100, 0), force: true });

		const data = await liveGraph(page);
		expect(data.segments.length).toBe(8);
		expect(data.nodes.length).toBe(8);
		for (const node of data.nodes) {
			expect(Math.abs(Math.hypot(node.x, node.y) - 100)).toBeLessThan(0.5);
		}
		const from = new Map(data.segments.map((s) => [s.startNodeId, s]));
		let at = data.segments[0];
		for (let i = 0; i < 7; i++) {
			at = from.get(at.endNodeId)!;
			expect(at).toBeDefined();
		}
		expect(at.endNodeId).toBe(data.segments[0].startNodeId);
	});

	test('with the grid on, the centre and the radius snap to it', async ({ page }) => {
		await page.evaluate(() => localStorage.setItem('citynista:grid', '1'));
		await openEditor(page);
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Circle', exact: true }).click();

		await canvas.click({ position: toScreen(3, -4), force: true });
		await canvas.click({ position: toScreen(63, 0), force: true });

		const data = await liveGraph(page);
		expect(data.nodes.length).toBeGreaterThan(0);
		for (const node of data.nodes) {
			expect(Math.abs(Math.hypot(node.x, node.y) - 60)).toBeLessThan(0.5);
		}
	});

	test('a one-way ring runs counter-clockwise on screen, F reverses it', async ({
		page
	}, testInfo) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'One-way lane' }).click();
		await page.getByRole('button', { name: 'Circle', exact: true }).click();
		await expect(page.getByRole('button', { name: 'One-way lane' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);

		await canvas.click({ position: toScreen(-150, 0), force: true });
		await canvas.hover({ position: toScreen(-90, 0), force: true });
		await page.screenshot({ path: testInfo.outputPath('ghost-arrow.png') });
		await canvas.click({ position: toScreen(-90, 0), force: true });

		await canvas.click({ position: toScreen(150, 0), force: true });
		await canvas.hover({ position: toScreen(210, 0), force: true });
		await page.keyboard.press('f');
		await page.screenshot({ path: testInfo.outputPath('ghost-arrow-flipped.png') });
		await canvas.click({ position: toScreen(210, 0), force: true });

		const data = await liveGraph(page);
		expect(data.segments.length).toBe(16);
		const left = data.segments.filter((s) => nodeOf(data, s.startNodeId).x < 0);
		const right = data.segments.filter((s) => nodeOf(data, s.startNodeId).x > 0);
		expect(signedArea(data, left)).toBeLessThan(0);
		expect(signedArea(data, right)).toBeGreaterThan(0);
		for (const s of data.segments) {
			expect(s.lanes.map((l) => l.direction)).toEqual(['forward']);
		}
	});

	test('a ring drawn across a road splits it into a junction each side', async ({ page }) => {
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await canvas.click({ position: { x: 400, y: 360 }, force: true });
		await canvas.click({ position: { x: 880, y: 360 }, force: true });
		await page.keyboard.press('Escape');

		// Dragged out along the road itself, where a ring node would sit on it.
		await page.getByRole('button', { name: 'Circle', exact: true }).click();
		await canvas.click({ position: { x: 640, y: 360 }, force: true });
		await canvas.click({ position: toScreen(100, 0), force: true });

		const data = await liveGraph(page);
		expect(data.segments.length).toBe(11);
		const degree = (id: string) =>
			data.segments.filter((s) => s.startNodeId === id || s.endNodeId === id).length;
		const junctions = data.nodes.filter((n) => degree(n.id) === 4);
		expect(junctions.length).toBe(2);
		for (const j of junctions) {
			expect(Math.abs(Math.abs(j.x) - 100)).toBeLessThan(1);
			expect(Math.abs(j.y)).toBeLessThan(1);
		}
	});
});

test.describe('Circle at a junction', () => {
	test('a 12 m ring over a crossroads cuts all four arms', async ({ page }) => {
		const at = screenAt(8);
		await openScene(page, 'crossroads', 'topdown&model&cam=0,0,8');
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Circle', exact: true }).click();

		await canvas.click({ position: { x: 640, y: 360 }, force: true });
		await canvas.click({ position: at(12, 0), force: true });

		const data = await liveGraph(page);
		const degree = (id: string) =>
			data.segments.filter((s) => s.startNodeId === id || s.endNodeId === id).length;
		const cuts = data.nodes.filter((n) => n.id !== 'c' && degree(n.id) === 4);
		expect(cuts.length).toBe(4);
		for (const n of cuts) expect(Math.abs(Math.hypot(n.x, n.y) - 12)).toBeLessThan(0.05);
		expect(degree('c')).toBe(4);
		expect(data.segments.length).toBe(16);
	});

	test('a ring over roads at uneven angles cuts each, where the ghost showed', async ({ page }) => {
		const at = screenAt(4);
		await openScene(page, 'uneven-three', 'topdown&model&cam=0,0,4');
		const canvas = page.locator('canvas');
		await page.getByRole('button', { name: 'Street' }).click();
		await page.getByRole('button', { name: 'Circle', exact: true }).click();

		const cursor = at(20 * Math.cos(Math.PI / 3.6), 20 * Math.sin(Math.PI / 3.6));
		await canvas.click({ position: { x: 640, y: 360 }, force: true });
		await canvas.hover({ position: cursor, force: true });
		const ghost = await ghostGraph(page);
		await canvas.click({ position: cursor, force: true });

		const data = await liveGraph(page);
		const degree = (id: string) =>
			data.segments.filter((s) => s.startNodeId === id || s.endNodeId === id).length;
		const cuts = data.nodes.filter((n) => n.id !== 'c' && degree(n.id) === 4);
		expect(cuts.length).toBe(3);
		for (const degrees of [0, 100, 200]) {
			const a = (degrees * Math.PI) / 180;
			expect(
				cuts.some((n) => Math.hypot(n.x - 20 * Math.cos(a), n.y - 20 * Math.sin(a)) < 0.05)
			).toBe(true);
		}
		expect(data.segments.length).toBe(16);
		expect(ghost.nodes.filter((n) => Math.abs(Math.hypot(n.x, n.y) - 20) < 0.05)).toHaveLength(10);
		expect(ghost.segments).toEqual(data.segments);
		for (const g of ghost.nodes) {
			expect(data.nodes.some((n) => Math.hypot(n.x - g.x, n.y - g.y) < 0.01)).toBe(true);
		}
	});
});

for (const preset of ['Street', 'Path']) {
	test(`a ${preset} circle previews both crossings of a shifted street`, async ({ page }, info) => {
		await openGraph(
			page,
			{
				nodes: [
					{ id: 'a', x: -120, y: -16 },
					{ id: 'b', x: 120, y: -16 }
				],
				segments: [
					{
						id: 'host',
						startNodeId: 'a',
						endNodeId: 'b',
						offsetStart: 16,
						offsetEnd: 16,
						lanes: createLanesFrom('street')
					}
				]
			},
			'topdown&model&cam=0,0,4'
		);
		const canvas = page.locator('canvas'),
			at = screenAt(4);
		await page.locator('nav').getByRole('button', { name: preset, exact: true }).click();
		await page.getByRole('button', { name: 'Circle', exact: true }).click();
		await canvas.click({ position: at(0, 0), force: true });
		const position = at(50, 0);
		await canvas.hover({ position, force: true });
		const preview = await ghostGraph(page);
		expect((await liveGraph(page)).segments).toHaveLength(1);
		await page.screenshot({ path: info.outputPath('circle-preview.png') });
		await canvas.click({ position, force: true });
		const data = await liveGraph(page);
		expect(data).toEqual(preview);
		const degree = (id: string) =>
			data.segments.filter((s) => s.startNodeId === id || s.endNodeId === id).length;
		const cuts = data.nodes.filter((n) => (preset === 'Street' ? degree(n.id) === 4 : n.crosswalk));
		expect(cuts).toHaveLength(2);
		for (const n of cuts) {
			expect(Math.abs(n.x)).toBeCloseTo(50, 4);
			expect(n.y).toBeCloseTo(0, 4);
			if (preset === 'Path') {
				const ends = data.nodes.filter(
					(p) => p.joined && 'crosswalk' in p.joined && p.joined.crosswalk === n.id
				);
				expect(ends.map((p) => p.joined!.side).sort()).toEqual(['left', 'right']);
				for (const end of ends) expect(degree(end.id)).toBe(1);
			}
		}
		await page.screenshot({ path: info.outputPath('circle-result.png') });
	});
}

test('an entry and an exit drawn onto a tight ring land where they are aimed, not at its nearest joint', async ({
	page
}, testInfo) => {
	const zoom = 3.6;
	await openEditor(page, `topdown&model&cam=0,0,${zoom}`);
	const at = screenAt(zoom);
	const press = async (x: number, y: number) => {
		const p = at(x, y);
		await page.mouse.move(p.x, p.y, { steps: 4 });
		await page.mouse.click(p.x, p.y);
	};
	const style = (name: string) => page.getByRole('button', { name, exact: true }).click();
	await page.getByRole('button', { name: 'One-way lane' }).click();
	await style('Circle');
	await press(0, 0);
	await press(12.5, 0);
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: 'Street' }).click();
	await style('Straight');
	await press(80, 0);
	await press(34, 0);
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: 'One-way lane' }).click();
	await style('Curve');
	for (const y of [-6, 6]) {
		await press(34, 0);
		await press(11, y);
		await page.keyboard.press('Escape');
	}
	await page.screenshot({ path: testInfo.outputPath('entry-and-exit.png') });

	// Eight joints of the ring, the street's two ends, and a junction each.
	const data = await liveGraph(page);
	expect(data.nodes).toHaveLength(12);
	const met = data.nodes.filter(
		(n) =>
			data.segments.filter((s) => s.startNodeId === n.id || s.endNodeId === n.id).length === 3 &&
			Math.hypot(n.x, n.y) < 15
	);
	expect(met).toHaveLength(2);
	for (const n of met) expect(Math.hypot(n.x - 11, Math.abs(n.y) - 6)).toBeLessThan(0.6);
});

test('aimed right at a joint of the ring, a road ends at it', async ({ page }) => {
	const zoom = 6;
	await openEditor(page, `topdown&model&cam=0,0,${zoom}`);
	const at = screenAt(zoom);
	const press = async (x: number, y: number) => {
		const p = at(x, y);
		await page.mouse.move(p.x, p.y, { steps: 4 });
		await page.mouse.click(p.x, p.y);
	};
	await page.getByRole('button', { name: 'One-way lane' }).click();
	await page.getByRole('button', { name: 'Circle', exact: true }).click();
	await press(0, 0);
	await press(12.5, 0);
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: 'One-way lane' }).click();
	await page.getByRole('button', { name: 'Straight', exact: true }).click();
	await press(45, 0.4);
	await press(12.9, 0.4);
	expect((await liveGraph(page)).nodes).toHaveLength(9);
});
