import { pathEnds } from '../src/lib/geometry/alignment';
import { test, expect, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { editorLook, openGraph, openScene, liveGraph, roadModel, screenAt } from './app';
import { nodeOf } from '../unit/model';

// The lane connector is a per-junction mode entered by double-clicking a
// junction. Dragging from an incoming lane dot to an outgoing lane dot toggles
// that movement, persisted on the node as a hand edit (`junction.added` or
// `junction.removed`, depending on whether the movement is a default). Dot
// screen positions are for the connectors-demo scene's 4-way at zoom 18 (world
// origin = viewport centre).
const editCount = async (page: Page) => {
	const junction = nodeOf(await liveGraph(page), 'c').junction;
	return (junction?.added?.length ?? 0) + (junction?.removed?.length ?? 0);
};

async function openConnectorsDemo(page: Page) {
	await openScene(page, 'connectors-demo');
	await page.mouse.move(640, 360);
	for (let i = 0; i < 18; i++) await page.mouse.wheel(0, -100);
	await page.mouse.dblclick(640, 360);
}

// The handles scene at 4x: T junction j at (70, -30), its east arm `je` with
// a crossing on, its west arm `jw` with one switched off, each handle 10.5 m
// out along its arm.
const at = screenAt(4);
const junctionOf = async (page: Page) => nodeOf(await liveGraph(page), 'j').junction;

async function openHandlesConnector(page: Page) {
	await openScene(page, 'handles', 'topdown&model&cam=0,0,4');
	const junction = at(70, -30);
	await page.mouse.dblclick(junction.x, junction.y);
	await expect(page.getByRole('button', { name: /^Approach control/ })).toHaveCount(3);
}

// An avenue along y = 0 at 6x, cut at the origin once open, so undo can take
// the cut's node away again. With the connector open on that node, the inner
// eastbound lane (3 m right of the line) is joined to the outer one beyond
// (6.5 m right): a lane's width across, which needs a taper 21 m long. The
// lane dots sit 5 m either side of the node.
const at6 = screenAt(6);
const AVENUE = {
	nodes: [
		{ id: 'w', x: -60, y: 0 },
		{ id: 'e', x: 60, y: 0 }
	],
	segments: [{ id: 'avenue', startNodeId: 'w', endNodeId: 'e', lanes: createLanesFrom('avenue') }]
};

async function shiftLaneAtCut(page: Page) {
	await openGraph(page, AVENUE, 'topdown&model&cam=0,0,6');
	const cut = at6(0, 0);
	await page.getByTitle(/^Split/).click();
	await page.mouse.click(cut.x, cut.y);
	await expect.poll(async () => (await liveGraph(page)).nodes.length).toBe(3);
	await page.keyboard.press('Escape');
	await page.mouse.dblclick(cut.x, cut.y);
	const from = at6(-5, 3);
	const to = at6(5, 6.5);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 8 });
	await page.mouse.up();
	await expect.poll(() => addedAtCut(page)).toBe(1);
}

const addedAtCut = async (page: Page) =>
	(await liveGraph(page)).nodes.find((n) => n.id !== 'w' && n.id !== 'e')?.junction?.added?.length;

// How far apart the two roads' ends at the cut are drawn.
const gapAtCut = async (page: Page) => {
	const xs = (await roadModel(page))!.roads
		.flatMap((r) => pathEnds(r.path).map((p) => p.x))
		.sort((a, b) => a - b);
	return xs[2] - xs[1];
};

test.describe('Lane connector', () => {
	test('the taper held while it is open follows its connections once undo takes its node away', async ({
		page
	}) => {
		await shiftLaneAtCut(page);
		// Open, the roads stay where they were: just short of the node.
		expect(await gapAtCut(page)).toBeCloseTo(1.2, 3);
		// Undo the connection, then the cut: its node goes, and the connector
		// with it. Redo brings both back with the connector closed.
		await page.keyboard.press('ControlOrMeta+z');
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(async () => (await liveGraph(page)).nodes.length).toBe(2);
		await page.keyboard.press('ControlOrMeta+Shift+z');
		await page.keyboard.press('ControlOrMeta+Shift+z');
		await expect.poll(() => addedAtCut(page)).toBe(1);
		expect(await gapAtCut(page)).toBeCloseTo(21, 3);
	});

	test('picking another tool while it is open lets its taper go', async ({ page }) => {
		await shiftLaneAtCut(page);
		await page.getByTitle(/^Split/).click();
		await expect.poll(() => gapAtCut(page)).toBeCloseTo(21, 3);
	});

	test('double-click opens it; dragging a movement toggles it on and off', async ({ page }) => {
		await openConnectorsDemo(page);

		const drag = async () => {
			// North incoming dot (filled) -> East outgoing dot (ring).
			await page.mouse.move(620, 322);
			await page.mouse.down();
			await page.mouse.move(649, 350, { steps: 5 });
			await page.mouse.move(678, 379, { steps: 5 });
			await page.mouse.up();
		};

		await drag();
		await expect.poll(() => editCount(page)).toBe(1);

		// Dragging the same movement again undoes the edit.
		await drag();
		await expect.poll(() => editCount(page)).toBe(0);
	});

	test("hovering a movement's line lights it; a click removes it as one undo step", async ({
		page
	}) => {
		await openConnectorsDemo(page);
		const junction = async () => nodeOf(await liveGraph(page), 'c').junction;
		const lit = async () =>
			(await editorLook(page)).movements.map((m) => [m.from.segmentId, m.to.segmentId]);

		// Straight on from the north runs down x = 620; the pointer is a few
		// pixels off it, and nearer to it than to any other line.
		await page.mouse.move(614, 360);
		await expect.poll(lit).toEqual([['seg-n', 'seg-s']]);

		await page.mouse.down();
		await page.mouse.up();
		await expect.poll(async () => (await junction())?.removed).toHaveLength(1);
		const [removed] = (await junction())!.removed!;
		expect([removed.from.road, removed.to.road]).toEqual(['seg-n', 'seg-s']);
		expect((await junction())?.added ?? []).toEqual([]);
		// The line is gone, so nothing there lights.
		await page.mouse.move(615, 360);
		await expect.poll(lit).toEqual([]);

		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => editCount(page)).toBe(0);
		await page.mouse.move(614, 360);
		await expect.poll(lit).toEqual([['seg-n', 'seg-s']]);
	});

	test('a click removes a line no drag could draw, left by a lane since turned round', async ({
		page
	}) => {
		// The avenue in two roads at the origin, its node keeping a connection
		// added from the inner eastbound lane to what is now a westbound one.
		const lanes = createLanesFrom('avenue').map((lane, i) => ({ ...lane, id: `lane-${i}` }));
		const stale = {
			from: { road: 'west', end: 'end' as const, lane: 'lane-5' },
			to: { road: 'east', end: 'start' as const, lane: 'lane-3' }
		};
		await openGraph(
			page,
			{
				nodes: [
					{ id: 'w', x: -60, y: 0 },
					{ id: 'm', x: 0, y: 0, junction: { added: [stale] } },
					{ id: 'e', x: 60, y: 0 }
				],
				segments: [
					{ id: 'west', startNodeId: 'w', endNodeId: 'm', lanes },
					{ id: 'east', startNodeId: 'm', endNodeId: 'e', lanes }
				]
			},
			'topdown&model&cam=0,0,6'
		);
		const node = at6(0, 0);
		await page.mouse.dblclick(node.x, node.y);

		// The suspended turn stays editable without widening the taper.
		expect((await roadModel(page))!.junctions[0].connections).not.toContainEqual(stale);
		const on = at6(1.5, -1.4);
		await page.mouse.move(on.x, on.y);
		await expect
			.poll(async () => (await editorLook(page)).movements)
			.toEqual([
				{ from: { segmentId: 'west', laneIndex: 5 }, to: { segmentId: 'east', laneIndex: 3 } }
			]);
		await page.mouse.down();
		await page.mouse.up();
		await expect.poll(async () => nodeOf(await liveGraph(page), 'm').junction?.added).toEqual([]);
	});

	test("a crossing's handle lying over the lines still switches at a click", async ({ page }) => {
		// The avenue in two roads at the origin, a crossing added on the east
		// one by a drag between its two sidewalk dots: its handle lies mid-road,
		// where the lanes' lines run across from road to road.
		const lanes = createLanesFrom('avenue');
		await openGraph(
			page,
			{
				nodes: [
					{ id: 'w', x: -60, y: 0 },
					{ id: 'm', x: 0, y: 0 },
					{ id: 'e', x: 60, y: 0 }
				],
				segments: [
					{ id: 'west', startNodeId: 'w', endNodeId: 'm', lanes },
					{ id: 'east', startNodeId: 'm', endNodeId: 'e', lanes }
				]
			},
			'topdown&model&cam=0,0,6'
		);
		const junction = async () => nodeOf(await liveGraph(page), 'm').junction;
		const node = at6(0, 0);
		await page.mouse.dblclick(node.x, node.y);
		const from = at6(5, -10.5);
		const to = at6(5, 10.5);
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(to.x, to.y, { steps: 8 });
		await page.mouse.up();
		await expect.poll(async () => (await junction())?.crossings?.map((c) => c.on)).toEqual([true]);

		const handle = at6(3.6, 0);
		await page.mouse.move(handle.x, handle.y);
		await expect
			.poll(async () => (await editorLook(page)).handle?.ref)
			.toEqual({ kind: 'crossing', index: 0 });
		expect((await editorLook(page)).movements).toEqual([]);
		await page.mouse.down();
		await page.mouse.up();
		await expect.poll(async () => (await junction())?.crossings?.map((c) => c.on)).toEqual([false]);
		expect((await junction())?.removed ?? []).toEqual([]);
	});

	test('a double-click on a line removes that one line and stays in the connector', async ({
		page
	}) => {
		await openConnectorsDemo(page);
		// Just below the north dot, where its three lines still run together:
		// the second press finds another line within reach.
		await page.mouse.dblclick(621, 336);
		await expect.poll(() => editCount(page)).toBe(1);
		// Nor does a second press that slid onto the dot drop the dot's last line.
		await page.mouse.click(621, 336);
		await page.mouse.move(620, 326);
		await page.mouse.down({ clickCount: 2 });
		await page.mouse.up({ clickCount: 2 });
		await expect.poll(() => editCount(page)).toBe(2);
		// Still open: the dot lights the line it has left.
		await page.mouse.move(620, 322);
		await expect.poll(async () => (await editorLook(page)).movements).toHaveLength(1);
	});

	test('a double-click on a lane dot drops every line it has', async ({ page }) => {
		await openConnectorsDemo(page);
		// The north dot: left, straight on and right.
		await page.mouse.dblclick(620, 322);
		await expect
			.poll(async () => nodeOf(await liveGraph(page), 'c').junction?.removed)
			.toHaveLength(3);
		await page.mouse.move(620, 323);
		await expect.poll(async () => (await editorLook(page)).movements).toEqual([]);
	});

	test('a press on a dot straight after a line is clicked still starts a drag', async ({
		page
	}) => {
		await openConnectorsDemo(page);
		// Straight on from the north goes at a click; the next press, counted
		// as that click's second, drags it back from the north dot to the south.
		await page.mouse.click(614, 360);
		await expect.poll(() => editCount(page)).toBe(1);
		await page.mouse.move(620, 322);
		await page.mouse.down({ clickCount: 2 });
		await page.mouse.move(620, 360, { steps: 5 });
		await page.mouse.move(620, 398, { steps: 5 });
		await page.mouse.up({ clickCount: 2 });
		await expect.poll(() => editCount(page)).toBe(0);
	});

	test('is modal: clicking a road is ignored until Escape returns to select', async ({ page }) => {
		await openConnectorsDemo(page);

		// Clicking the road next to the junction does nothing — no selection,
		// still in connector mode (the lane panel never opens).
		await page.mouse.click(640, 250);
		await expect(page.locator('aside')).not.toBeVisible();

		// Escape returns to select mode, where that road selects normally.
		await page.keyboard.press('Escape');
		await page.mouse.click(640, 250);
		await expect(page.locator('aside')).toBeVisible();
	});

	test('one click on a crossing handle switches it; another switches it back', async ({ page }) => {
		await openHandlesConnector(page);
		const westOn = async () =>
			(await junctionOf(page))?.crossings?.find((c) => c.road === 'jw')?.on;
		const handle = at(59.5, -30.2);
		await page.mouse.click(handle.x, handle.y);
		await expect.poll(westOn).toBe(true);
		await page.mouse.click(handle.x, handle.y);
		await expect.poll(westOn).toBe(false);
	});

	test('clicking an approach badge cycles none, stop, yield, signal', async ({ page }) => {
		await openHandlesConnector(page);
		const order = ['none', 'stop', 'yield', 'signal'] as const;
		const titles = ['No control: traffic goes on', 'Stop sign', 'Yield', 'Traffic signals'];
		const badge = page.getByRole('button', { name: /^Approach control/ }).first();
		const label = (await badge.getAttribute('aria-label'))!;
		const first = titles.findIndex((t) => label.endsWith(t));
		expect(first).toBeGreaterThanOrEqual(0);

		// Four clicks step the one approach round the whole cycle and back.
		for (let i = 1; i <= 4; i++) {
			const next = (first + i) % 4;
			await badge.click();
			await expect(badge).toHaveAccessibleName(`Approach control: ${titles[next]}`);
			expect(Object.values((await junctionOf(page))?.control ?? {})).toEqual([order[next]]);
		}
	});
});
