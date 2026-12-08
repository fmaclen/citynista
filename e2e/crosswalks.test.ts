import { expect, test, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { carries } from '../src/lib/core/lane-types';
import type { GraphData } from '../src/lib/core/types';
import { Drawing } from '../src/lib/road-model/drawing';
import type { Pt } from '../src/lib/road-model/model';
import { editorLook, liveGraph, openGraph, openScene, roadModel, screenAt } from './app';
import { nodeOf } from '../unit/model';
import { RAMPS } from './ramps';

// Crosswalk points (core/crosswalks.ts): drawing a footpath across a street
// makes one, joined to the path's two pieces; the Crosswalk tool places one
// by hand; its badge steps its control.

const at = screenAt(4);
const gap = (p: Pt, q: Pt) => Math.hypot(p.x - q.x, p.y - q.y);

async function draw(page: Page, view: (x: number, y: number) => Pt, ...points: Pt[]) {
	for (const p of points)
		await page.locator('canvas').click({ position: view(p.x, p.y), force: true });
	await page.locator('body').press('Escape');
}

async function drag(page: Page, from: Pt, to: Pt) {
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 8 });
	await page.mouse.up();
}

async function brush(page: Page, name: string) {
	await page.locator('nav').getByRole('button', { name, exact: true }).click();
	await page.getByRole('button', { name: 'Straight', exact: true }).click();
}

// The crosswalk points in the editor's graph, and in its drawing each
// joined footpath end and the crosswalk end it lies on.
async function crosswalks(page: Page) {
	const graph = await liveGraph(page);
	const scene = new Drawing((await roadModel(page))!);
	scene.build();
	const ends = graph.nodes.flatMap((n) => {
		const j = n.joined;
		if (!j || !('crosswalk' in j)) return [];
		const cw = graph.nodes.find((c) => c.id === j.crosswalk)!;
		const line = scene.road(cw.crosswalk!.road)!.crossings.find((c) => c.line.length === 2)!.line;
		const joint = scene.place.joints.find((p) => p.id === n.id)!.at;
		return [{ side: j.side, joint, end: line[j.side === 'left' ? 0 : 1] }];
	});
	return { graph, points: graph.nodes.filter((n) => n.crosswalk), ends };
}

// A street of the given lanes along y = 0 (out of the lane panel's way).
const streetOf = (lanes: string): GraphData => ({
	nodes: [
		{ id: 'w', x: -60, y: 0 },
		{ id: 'e', x: 60, y: 0 }
	],
	segments: [{ id: 'street', startNodeId: 'w', endNodeId: 'e', lanes: createLanesFrom(lanes) }]
});

test('a footpath drawn across a street leaves a crosswalk joined to its two pieces', async ({
	page
}) => {
	for (const [name, lanes] of [
		['street', 'street'],
		['divided', 'avenue'],
		['no-sidewalk', 'highway']
	] as const) {
		await openGraph(page, streetOf(lanes), 'topdown&model&cam=0,0,4');
		await brush(page, 'Path');
		// At an angle, from well clear of the road on either side.
		await draw(page, at, { x: -20, y: -30 }, { x: 20, y: 30 });
		const { graph, points, ends } = await crosswalks(page);
		expect(graph.segments.filter((s) => carries(s.lanes))).toHaveLength(1);
		expect(points).toHaveLength(1);
		expect(graph.segments.filter((s) => !carries(s.lanes))).toHaveLength(2);
		expect(ends.map((e) => e.side).sort()).toEqual(['left', 'right']);
		for (const e of ends) expect(gap(e.joint, e.end)).toBeLessThan(0.05);
		await page.screenshot({ path: `test-results/crosswalk-${name}.png` });
	}
	// The one draw click is one undo step, and redo lays it again.
	await page.keyboard.press('ControlOrMeta+z');
	expect((await crosswalks(page)).points).toHaveLength(0);
	await page.keyboard.press('ControlOrMeta+Shift+z');
	expect((await crosswalks(page)).points).toHaveLength(1);
	// Dragged, it slides along its road.
	await page.keyboard.press('Escape');
	const from = at(0, 0);
	const to = at(12, 4);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 6 });
	await page.mouse.up();
	const moved = await crosswalks(page);
	const place = (await roadModel(page))!.roads.find((r) => r.crossings?.length)!.crossings![0].at;
	expect(place).toBeGreaterThan(60 + 10);
	for (const e of moved.ends) expect(gap(e.joint, e.end)).toBeLessThan(0.05);
	// Deleted, it leaves the path ends where they lie, free; undo brings it back.
	const joints = moved.ends.map((e) => e.joint);
	await page.locator('canvas').click({ position: at(12, 0) });
	await page.keyboard.press('Delete');
	const freed = await liveGraph(page);
	expect(freed.nodes.filter((n) => n.crosswalk || n.joined)).toEqual([]);
	const left = (await roadModel(page))!.joints;
	for (const p of joints) expect(left.some((j) => gap(j.at, p) < 0.05)).toBe(true);
	await page.keyboard.press('ControlOrMeta+z');
	expect((await crosswalks(page)).ends).toHaveLength(2);
});

test('the Crosswalk tool places one by hand, and a path drawn onto its end joins it', async ({
	page
}) => {
	// Zoomed out, so a node ring reaches across the street; a footpath lies
	// under it at x = 30, as in a city saved before crosswalks.
	const view = screenAt(1);
	const graph = streetOf('street');
	graph.nodes.push({ id: 'pn', x: 30, y: -30 }, { id: 'ps', x: 30, y: 30 });
	graph.segments.push({
		id: 'under',
		startNodeId: 'pn',
		endNodeId: 'ps',
		lanes: createLanesFrom('path')
	});
	await openGraph(page, graph, 'topdown&model&cam=0,0,1');
	await page
		.locator('nav')
		.getByTitle(/^Crosswalk/)
		.click();
	// A second click there adds none.
	for (let i = 0; i < 2; i++) await page.locator('canvas').click({ position: view(30, 3) });
	const placed = await crosswalks(page);
	expect(placed.points.map((p) => p.crosswalk!.road)).toEqual(['street']);
	expect(placed.graph.segments).toHaveLength(2);
	// From its south end, the street's edge 5.5 m off its line, the nearer of
	// its two ends in reach: on the far one the path would cross the street.
	await brush(page, 'Path');
	await draw(page, view, { x: 30, y: 5.5 }, { x: 50, y: 25 });
	const { graph: drawn, points } = await crosswalks(page);
	expect(points).toHaveLength(1);
	expect(drawn.nodes.filter((n) => n.joined).map((n) => n.joined!.side)).toEqual(['right']);
	await page.keyboard.press('ControlOrMeta+z');
	await page.keyboard.press('ControlOrMeta+z');
	expect((await crosswalks(page)).points).toHaveLength(0);
	// Beside a junction it is drawn clear of it, metres from where it was
	// clicked; a second click there still adds none, nor does one between the
	// two, more than its depth from each, which would be drawn on it.
	const tee = streetOf('street');
	tee.nodes.push({ id: 'c', x: 0, y: 0 }, { id: 'n', x: 0, y: -60 });
	tee.segments = [
		{ id: 'west', startNodeId: 'w', endNodeId: 'c', lanes: createLanesFrom('street') },
		{ id: 'east', startNodeId: 'c', endNodeId: 'e', lanes: createLanesFrom('street') },
		{ id: 'north', startNodeId: 'c', endNodeId: 'n', lanes: createLanesFrom('street') }
	];
	await openGraph(page, tee, 'topdown&model&cam=0,0,4');
	await page
		.locator('nav')
		.getByTitle(/^Crosswalk/)
		.click();
	await page.locator('canvas').click({ position: at(-3.5, 2) });
	const [first] = (await crosswalks(page)).points;
	expect(first.crosswalk!.road).toBe('west');
	expect(first.x).toBeLessThan(-9);
	for (const x of [-3.5, (-3.5 + first.x) / 2]) {
		await page.locator('canvas').click({ position: at(x, 2) });
		expect((await crosswalks(page)).points).toHaveLength(1);
	}
	// Clicked where it is drawn, a click between it and the junction, more
	// than its depth from it, adds none either, being drawn there too; one
	// twice its depth the other way is drawn clear of it and added.
	await page.keyboard.press('ControlOrMeta+z');
	expect((await crosswalks(page)).points).toHaveLength(0);
	for (const x of [first.x, first.x + 3.5])
		await page.locator('canvas').click({ position: at(x, 2) });
	expect((await crosswalks(page)).points).toHaveLength(1);
	await page.locator('canvas').click({ position: at(first.x - 6, 2) });
	expect((await crosswalks(page)).points).toHaveLength(2);
});

test('the Crosswalk tool previews the band a click makes, red where one lies, and outlines one hovered', async ({
	page
}) => {
	const tee = streetOf('street');
	tee.nodes.push(
		{ id: 'c', x: 0, y: 0 },
		{ id: 'n', x: 0, y: -60 },
		{ id: 'cw', x: 30, y: 0, crosswalk: { road: 'east', t: 0.5 } },
		{ id: 's0', x: -40, y: 40 },
		{ id: 's1', x: -37, y: 40 }
	);
	tee.segments = [
		// Bent, so the band lands on a curve.
		{
			id: 'west',
			startNodeId: 'w',
			endNodeId: 'c',
			lanes: createLanesFrom('street'),
			controlX: -30,
			controlY: 40
		},
		{ id: 'east', startNodeId: 'c', endNodeId: 'e', lanes: createLanesFrom('street') },
		{ id: 'north', startNodeId: 'c', endNodeId: 'n', lanes: createLanesFrom('street') },
		{ id: 'stub', startNodeId: 's0', endNodeId: 's1', lanes: createLanesFrom('street') }
	];
	await openGraph(page, tee, 'topdown&model&cam=0,0,4');
	await page
		.locator('nav')
		.getByTitle(/^Crosswalk/)
		.click();
	const look = async () => (await editorLook(page)).preview;
	// On a crosswalk's stripes, that crosswalk is outlined, as Select hovers it.
	const on = at(30, 2);
	await page.mouse.move(on.x, on.y);
	await expect
		.poll(async () => (await editorLook(page)).crosswalks)
		.toEqual([{ key: 'cw', tone: 'hover' }]);
	expect(await look()).toBeNull();
	// Beside the junction, the band is previewed clear of it, where the
	// click draws it.
	const aim = at(-3.5, 4.5);
	await page.mouse.move(aim.x, aim.y);
	await expect.poll(async () => (await look())?.blocked).toBe(false);
	const { band } = (await look())!;
	await page.screenshot({ path: 'test-results/crosswalk-preview.png' });
	await page.mouse.click(aim.x, aim.y);
	const placed = (await crosswalks(page)).points.find((p) => p.id !== 'cw')!;
	const scene = new Drawing((await roadModel(page))!);
	scene.build();
	const body = scene.road('west')!.crossings.find((c) => c.node === placed.id)!.body[0];
	// Round its stripes where it is drawn: curb to curb (the street's 2 m
	// sidewalks in from its edges, where its body reaches) and 3 m deep, on
	// the drawn band's middle.
	expect(band).toHaveLength(4);
	expect(gap(band![0], band![1])).toBeCloseTo(gap(body[0], body[1]) - 4, 2);
	expect(gap(band![1], band![2])).toBeCloseTo(3, 2);
	const middle = (r: Pt[]) => ({
		x: r.reduce((a, p) => a + p.x, 0) / 4,
		y: r.reduce((a, p) => a + p.y, 0) / 4
	});
	expect(gap(middle(band!), middle(body))).toBeLessThan(1e-3);
	// Aimed there again, it would be drawn on that one: red.
	await page.mouse.move(640, 700);
	await page.mouse.move(aim.x, aim.y);
	await expect.poll(async () => (await look())?.blocked).toBe(true);
	await page.screenshot({ path: 'test-results/crosswalk-preview-refused.png' });
	// A street too short to draw one previews no band.
	const stub = at(-38.5, 40);
	await page.mouse.move(stub.x, stub.y);
	await expect.poll(look).toEqual({ band: null, blocked: false });
});

test('a dragged crosswalk takes the footpath ends joined to it along', async ({ page }) => {
	await openGraph(page, streetOf('street'), 'topdown&model&cam=0,0,4');
	await brush(page, 'Path');
	await draw(page, at, { x: 0, y: -30 }, { x: 0, y: 30 });
	await page.locator('body').press('Escape');
	const [from, to] = [at(0, 0), at(12, 0)];
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 6 });
	await page.mouse.up();
	const { points, ends } = await crosswalks(page);
	expect(points[0].x).toBeCloseTo(12, 0);
	expect(ends).toHaveLength(2);
	for (const { joint, end } of ends) expect(gap(joint, end)).toBeLessThan(0.05);
});

test('a dragged crosswalk goes where on its road the pointer is, stopping a sign’s room short of its end', async ({
	page
}) => {
	const graph = streetOf('street');
	graph.nodes.push({ id: 'cw', x: -40, y: 0, crosswalk: { road: 'street', t: 20 / 120 } });
	await openGraph(page, graph, 'topdown&model&cam=-40,0,4');
	const view = screenAt(4, { x: -40, y: 0 });
	// Past the street's west end and back to half a metre from it.
	const [from, past, back] = [view(-40, 0), view(-65, 0), view(-59.5, 0)];
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(past.x, past.y, { steps: 10 });
	await page.mouse.move(back.x, back.y, { steps: 7 });
	await page.mouse.up();
	// Stored where it is drawn, its 3 m band a sign's room (2.4 m) clear of
	// the end, for the stop line the junction there would stand behind it.
	const t = (await liveGraph(page)).nodes.find((n) => n.id === 'cw')!.crosswalk!.t;
	expect(t * 120 - 60).toBeCloseTo(-56.1, 2);
	// Still selected, Delete takes it away.
	await page.keyboard.press('Delete');
	await expect.poll(async () => (await crosswalks(page)).points).toHaveLength(0);
});

test('a crosswalk at a junction is picked by its stripes, slides along its road, is made deeper by its width handle, and Delete switches it off', async ({
	page
}) => {
	// The handles scene's T junction j at (70, -30): its east arm's crossing
	// lies 10.5 m out.
	await openScene(page, 'handles', 'topdown&model&cam=0,0,4');
	const east = async () =>
		nodeOf(await liveGraph(page), 'j').junction?.crossings?.find((c) => c.road === 'je');
	const outlined = async () => (await editorLook(page)).crosswalks;
	const key = 'j|je|start|l0,l3';
	const [from, to] = [at(80.5, -32), at(86.5, -32)];
	await page.mouse.move(from.x, from.y);
	await expect.poll(outlined).toEqual([{ key, tone: 'hover' }]);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 8 });
	await page.mouse.up();
	// 6 m further from the junction, still on, and selected.
	await expect.poll(async () => (await east())?.at).toBeCloseTo(16.5, 0);
	expect((await east())?.on).toBe(true);
	await expect.poll(outlined).toEqual([{ key, tone: 'selected' }]);
	// Its edge away from the junction dragged 2 m further: 5 m deep, the
	// edge nearer the junction where it was.
	// (Each handle sits 12 px out from its edge, 2 m at this zoom.)
	await drag(page, at(90.1, -30), at(92.1, -30));
	// (A pixel is a sixth of a metre at this zoom.)
	await expect.poll(async () => Math.abs((await east())!.depth! - 5)).toBeLessThan(0.2);
	expect(Math.abs((await east())!.at! - 17.5)).toBeLessThan(0.2);
	await page.keyboard.press('Delete');
	await expect.poll(async () => (await east())?.on).toBe(false);
	expect(await outlined()).toEqual([]);
});

test('a selected crosswalk’s width handles make it deeper or narrower, never narrower than its sidewalks', async ({
	page
}) => {
	const view = screenAt(8);
	const graph = streetOf('street');
	graph.nodes.push({ id: 'cw', x: 0, y: 0, crosswalk: { road: 'street', t: 0.5 } });
	await openGraph(page, graph, 'topdown&model&cam=0,0,8');
	await page.locator('canvas').click({ position: view(0, 2) });
	const cw = async () => (await liveGraph(page)).nodes.find((n) => n.id === 'cw')!.crosswalk!;
	// Its edge ahead along the street, by its handle 12 px (a metre) out from
	// it, lit under the pointer, dragged 2 m out: 5 m deep, its edge behind
	// where it was.
	const ahead = view(2.55, 0);
	await page.mouse.move(ahead.x, ahead.y);
	await expect
		.poll(async () => (await editorLook(page)).handle?.ref)
		.toEqual({ kind: 'width', index: 0 });
	await drag(page, ahead, view(4.55, 0));
	await expect.poll(async () => (await cw()).depth).toBeCloseTo(5, 1);
	expect((await cw()).t * 120 - 60).toBeCloseTo(1, 1);
	// Pushed back past its other edge: as narrow as the street's 2 m
	// sidewalks, no narrower.
	await drag(page, view(4.55, 0), view(-5, 0));
	await expect.poll(async () => (await cw()).depth).toBeCloseTo(2, 1);
	await page.screenshot({ path: 'test-results/crosswalk-narrowest.png' });
});

test('zoomed out, a crosswalk’s stripes slide it and each width handle sizes its own edge', async ({
	page
}) => {
	const view = screenAt(2);
	const graph = streetOf('street');
	graph.nodes.push({ id: 'cw', x: 0, y: 0, crosswalk: { road: 'street', t: 0.5 } });
	await openGraph(page, graph, 'topdown&model&cam=0,0,2');
	await page.locator('canvas').click({ position: view(0, 2) });
	const cw = async () => (await liveGraph(page)).nodes.find((n) => n.id === 'cw')!.crosswalk!;
	const middle = async () => (await cw()).t * 120 - 60;
	// Its edge behind, by its handle 12 px (4 m) out, dragged 2 m further back.
	await drag(page, view(-5.7, 0), view(-7.7, 0));
	await expect.poll(async () => (await cw()).depth ?? 3).toBeGreaterThan(4);
	expect(await middle()).toBeLessThan(-0.5);
	// Its stripes, pressed in the middle, slide it 10 m and keep its depth.
	const [depth, before] = [(await cw()).depth, await middle()];
	await drag(page, view(before, 0), view(before + 10, 0));
	await expect.poll(middle).toBeGreaterThan(before + 9);
	expect((await cw()).depth).toBe(depth);
});

test('the Crosswalk tool keeps a new crosswalk a sign’s room clear of another', async ({
	page
}) => {
	await openGraph(page, streetOf('street'), 'topdown&model&cam=0,0,4');
	await page
		.locator('nav')
		.getByTitle(/^Crosswalk/)
		.click();
	await page.locator('canvas').click({ position: at(0, 2) });
	const blocked = async (x: number) => {
		const p = at(x, 2);
		await page.mouse.move(640, 700);
		await page.mouse.move(p.x, p.y);
		await expect.poll(async () => (await editorLook(page)).preview).not.toBeNull();
		return (await editorLook(page)).preview!.blocked;
	};
	// Two 3 m crosswalks a stop line's 2.4 m apart: their middles 5.4 m apart.
	expect(await blocked(5)).toBe(true);
	expect(await blocked(6)).toBe(false);
});

test('a crosswalk slid until the path joined to it crosses another path is refused', async ({
	page
}) => {
	const graph = streetOf('street');
	graph.nodes.push(
		{ id: 'cw', x: 0, y: 0, crosswalk: { road: 'street', t: 0.5 } },
		{ id: 'pn', x: 0, y: -5.5, joined: { crosswalk: 'cw', side: 'left' } },
		{ id: 'n', x: 0, y: -30 },
		{ id: 'p', x: 8, y: -20 },
		{ id: 'q', x: 30, y: -20 }
	);
	graph.segments.push(
		{ id: 'north', startNodeId: 'pn', endNodeId: 'n', lanes: createLanesFrom('path') },
		{ id: 'cross', startNodeId: 'p', endNodeId: 'q', lanes: createLanesFrom('path') }
	);
	await openGraph(page, graph, 'topdown&model&cam=0,0,4');
	const before = await liveGraph(page);
	const [from, to] = [at(0, 1), at(40, 1)];
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 8 });
	await expect.poll(async () => (await editorLook(page)).refused).toEqual(['north']);
	await page.mouse.up();
	expect(await liveGraph(page)).toEqual(before);
});

test('a footpath end dragged on its own slides along the sidewalk it is joined to, holds on off the street until Control frees it, and joins a path end it is dropped on', async ({
	page
}) => {
	const graph = streetOf('street');
	graph.nodes.push(
		{ id: 'pj', x: 0, y: -4.5, joined: { road: 'street', t: 0.5, side: 'left' } },
		{ id: 'pf', x: 0, y: -30 },
		{ id: 'po', x: 25, y: -15 },
		{ id: 'pg', x: 25, y: -30 }
	);
	for (const [id, a, b] of [
		['foot', 'pj', 'pf'],
		['other', 'po', 'pg']
	])
		graph.segments.push({ id, startNodeId: a, endNodeId: b, lanes: createLanesFrom('path') });
	await openGraph(page, graph, 'topdown&model&cam=0,0,4');
	const drag = async (from: Pt, to: Pt, key?: string) => {
		const [a, b] = [at(from.x, from.y), at(to.x, to.y)];
		await page.mouse.move(a.x, a.y);
		await page.mouse.down();
		if (key) await page.keyboard.down(key);
		await page.mouse.move(b.x, b.y, { steps: 6 });
		await page.mouse.up();
		if (key) await page.keyboard.up(key);
		return (await liveGraph(page)).nodes.find((n) => n.id === 'pj');
	};
	// Along the street, over its roadway: on the north sidewalk's middle there.
	const slid = (await drag({ x: 0, y: -4.5 }, { x: 10, y: -2 }))!;
	expect(slid.joined).toMatchObject({ road: 'street', side: 'left' });
	expect(gap(slid, { x: 10, y: -4.5 })).toBeLessThan(0.2);
	// Off the street: still joined, on the sidewalk nearest the pointer.
	const held = (await drag({ x: 10, y: -4.5 }, { x: 20, y: -15 }))!;
	expect(held.joined).toMatchObject({ road: 'street', side: 'left' });
	expect(gap(held, { x: 20, y: -4.5 })).toBeLessThan(0.2);
	// With Control held: free, at the pointer.
	const free = (await drag({ x: 20, y: -4.5 }, { x: 10, y: -15 }, 'Control'))!;
	expect(free.joined).toBeUndefined();
	expect(gap(free, { x: 10, y: -15 })).toBeLessThan(0.2);
	// Onto another path's end: one node, both paths ending there.
	expect(await drag({ x: 10, y: -15 }, { x: 24, y: -15 })).toBeUndefined();
	const ends = (await liveGraph(page)).segments.flatMap((s) => [s.startNodeId, s.endNodeId]);
	expect(ends.filter((id) => id === 'po')).toHaveLength(2);
	// Drawn so at once: the dropped node's joint is gone from the drawing.
	expect((await roadModel(page))!.joints.map((j) => j.id)).not.toContain('pj');
});

test('a crosswalk is as deep as the widest footpath joined to it', async ({ page }) => {
	// 6 m paths off both ends of a crosswalk across a street.
	const graph = streetOf('street');
	const wide = createLanesFrom('path').map((l) => ({ ...l, width: 6 }));
	graph.nodes.push(
		{ id: 'cw', x: 0, y: 0, crosswalk: { road: 'street', t: 0.5 } },
		{ id: 'pn', x: 0, y: -5.5, joined: { crosswalk: 'cw', side: 'left' } },
		{ id: 'n', x: -5, y: -30 },
		{ id: 'ps', x: 0, y: 5.5, joined: { crosswalk: 'cw', side: 'right' } },
		{ id: 's', x: 5, y: 30 }
	);
	graph.segments.push(
		{ id: 'north', startNodeId: 'pn', endNodeId: 'n', lanes: wide },
		{ id: 'south', startNodeId: 'ps', endNodeId: 's', lanes: wide }
	);
	await openGraph(page, graph, 'topdown&model&cam=0,0,4');
	const scene = new Drawing((await roadModel(page))!);
	scene.build();
	const crossing = scene.road('street')!.crossings[0];
	const xs = crossing.body.flat().map((p) => p.x);
	expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(6, 1);
	for (const e of (await crosswalks(page)).ends) expect(gap(e.joint, e.end)).toBeLessThan(0.05);
	await page.screenshot({ path: 'test-results/crosswalk-wide.png' });
});

test('a crosswalk shows and is picked by its band of stripes, the street beside it by the street', async ({
	page
}) => {
	const view = screenAt(10);
	const graph = streetOf('street');
	graph.nodes.push(
		{ id: 'cw', x: 0, y: 0, crosswalk: { road: 'street', t: 0.5 } },
		{ id: 'pn', x: 0, y: -5.5, joined: { crosswalk: 'cw', side: 'left' } },
		{ id: 'n', x: 0, y: -30 }
	);
	graph.segments.push({
		id: 'north',
		startNodeId: 'pn',
		endNodeId: 'n',
		lanes: createLanesFrom('path')
	});
	await openGraph(page, graph, 'topdown&model&cam=0,0,10');
	const shown = async () => (await editorLook(page)).nodes;
	const outlined = async () => (await editorLook(page)).crosswalks;
	// Off its middle, on the stripes near the band's corner.
	const stripes = view(1, 2.5);
	await page.mouse.move(stripes.x, stripes.y);
	await expect.poll(outlined).toEqual([{ key: 'cw', tone: 'hover' }]);
	await page.screenshot({ path: 'test-results/crosswalk-hovered.png' });
	await page.mouse.click(stripes.x, stripes.y);
	await page.mouse.move(640, 700);
	await expect.poll(outlined).toEqual([{ key: 'cw', tone: 'selected' }]);
	expect(await shown()).toEqual([]);
	await page.screenshot({ path: 'test-results/crosswalk-selected.png' });
	// Past the band, beside its width handle, the street.
	await page.locator('canvas').click({ position: view(3, 2) });
	const street = (await shown()).filter((n) => n.tone === 'selected');
	expect(street.map((n) => n.id).sort()).toEqual(['e', 'w']);
	expect(await outlined()).toEqual([]);
	// A path end joined to it lies on the sidewalk's edge, and its ring picks
	// the end.
	const end = (await liveGraph(page)).nodes.find((n) => n.id === 'pn')!;
	const ring = view(end.x, end.y + 0.5);
	await page.mouse.click(ring.x, ring.y);
	await page.mouse.move(640, 700);
	await expect.poll(shown).toContainEqual({ id: 'pn', tone: 'selected' });
	expect(await outlined()).toEqual([]);
});

test('a crosswalk its street is too short to draw shows a ring, selected on its own, and its band once the street is long enough', async ({
	page
}) => {
	const view = screenAt(10);
	const graph: GraphData = {
		nodes: [
			// Too short even for one as narrow as its 2 m sidewalks.
			{ id: 'w', x: -1, y: 0 },
			{ id: 'e', x: 1, y: 0 },
			{ id: 'cw', x: 0, y: 0, crosswalk: { road: 'street', t: 0.5 } },
			{ id: 'a', x: -15, y: 12 },
			{ id: 'b', x: 15, y: 12 }
		],
		segments: [
			{ id: 'street', startNodeId: 'w', endNodeId: 'e', lanes: createLanesFrom('street') },
			{ id: 'other', startNodeId: 'a', endNodeId: 'b', lanes: createLanesFrom('street') }
		]
	};
	await openGraph(page, graph, 'topdown&model&cam=0,0,10');
	const ring = view(0, 0);
	await page.mouse.move(ring.x, ring.y);
	await expect
		.poll(async () => (await editorLook(page)).nodes)
		.toContainEqual({ id: 'cw', tone: 'hover' });
	// Its ring selected, then another street Shift-clicked: just the street,
	// so no hint offered adding to the ring.
	await page.mouse.click(ring.x, ring.y);
	await expect
		.poll(async () => (await editorLook(page)).nodes)
		.toContainEqual({
			id: 'cw',
			tone: 'selected'
		});
	expect((await editorLook(page)).hints.map((h) => h.label)).not.toContain('Add to the selection');
	await page.locator('canvas').click({ position: view(0, 12), modifiers: ['Shift'] });
	await page.mouse.move(640, 700);
	await expect
		.poll(async () => (await editorLook(page)).selection.map((s) => s.id))
		.toEqual(['other']);
	expect((await editorLook(page)).nodes.some((n) => n.id === 'cw')).toBe(false);
	await page.keyboard.press('Escape');
	// Drag the street's east end out to 12 m: the crosswalk is drawn now.
	await drag(page, view(1, 0), view(12, 0));
	const band = view(5.5, 2);
	await page.mouse.move(band.x, band.y);
	await expect
		.poll(async () => (await editorLook(page)).crosswalks)
		.toEqual([{ key: 'cw', tone: 'hover' }]);
});

test('a crosswalk’s badge steps its control, painted before it each way', async ({ page }) => {
	const view = screenAt(8);
	const graph = streetOf('street');
	graph.nodes.push({ id: 'cw', x: 0, y: 0, crosswalk: { road: 'street', t: 0.5 } });
	await openGraph(page, graph, 'topdown&model&cam=0,0,8');
	const point = view(0, 0);
	const badge = page.getByRole('button', { name: /^Approach control/ });
	for (const control of ['none', 'stop', 'yield', 'signal'] as const) {
		if (control !== 'none') {
			await page.mouse.dblclick(point.x, point.y);
			await badge.click();
			await page.keyboard.press('Escape');
		}
		const graph = await liveGraph(page);
		expect(graph.nodes.find((n) => n.id === 'cw')!.crosswalk!.control ?? 'none').toBe(control);
		const crossing = (await roadModel(page))!.roads[0].crossings![0];
		expect(crossing.control ?? 'none').toBe(control);
		await page.mouse.move(640, 700);
		await page.screenshot({ path: `test-results/crosswalk-${control}.png` });
	}
	await page.mouse.dblclick(point.x, point.y);
	await expect(badge).toHaveText('Signal');
});

test('a street copied with its crosswalk and the paths joined to it pastes them joined to the copy', async ({
	page
}) => {
	const view = screenAt(2);
	const graph = streetOf('street');
	graph.nodes.push(
		{ id: 'cw', x: 30, y: 0, crosswalk: { road: 'street', t: 0.75, control: 'stop' } },
		{ id: 'pn', x: 30, y: -5.5, joined: { crosswalk: 'cw', side: 'left' } },
		{ id: 'n', x: 25, y: -30 },
		{ id: 'ps', x: 30, y: 5.5, joined: { crosswalk: 'cw', side: 'right' } },
		{ id: 's', x: 35, y: 30 },
		{ id: 'pw', x: -30, y: -4.5, joined: { road: 'street', t: 0.25, side: 'left' } },
		{ id: 'nw', x: -30, y: -30 }
	);
	for (const [id, a, b] of [
		['north', 'pn', 'n'],
		['south', 'ps', 's'],
		['west', 'pw', 'nw']
	])
		graph.segments.push({ id, startNodeId: a, endNodeId: b, lanes: createLanesFrom('path') });
	await openGraph(page, graph, 'topdown&model&cam=0,0,2');
	const canvas = page.locator('canvas');
	await canvas.click({ position: view(-45, 0) });
	for (const [x, y] of [
		[27.5, -18],
		[32.5, 18],
		[-30, -18]
	])
		await canvas.click({ position: view(x, y), modifiers: ['Shift'] });
	// The paste is held by the middle of the copied roads' ends, wherever
	// along them the crosswalk lies.
	const ends = (await liveGraph(page)).nodes.filter((n) => !n.crosswalk);
	const middle = {
		x: ends.reduce((sum, n) => sum + n.x, 0) / ends.length,
		y: ends.reduce((sum, n) => sum + n.y, 0) / ends.length
	};
	await page.keyboard.press('ControlOrMeta+c');
	await page.keyboard.press('Escape');
	await page.keyboard.press('ControlOrMeta+v');
	const drop = view(-100, -80);
	await page.mouse.move(drop.x, drop.y);
	await page.mouse.click(drop.x, drop.y);
	const pasted = await liveGraph(page);
	const copy = pasted.segments.find((s) => carries(s.lanes) && s.id !== 'street')!;
	const cw = pasted.nodes.find((n) => n.crosswalk?.road === copy.id)!;
	expect(cw.crosswalk).toMatchObject({ t: 0.75, control: 'stop' });
	const start = pasted.nodes.find((n) => n.id === copy.startNodeId)!;
	expect(gap(start, { x: -100 - 60 - middle.x, y: -80 - middle.y })).toBeLessThan(0.5);
	const joins = pasted.nodes.filter((n) => n.joined && !graph.nodes.some((o) => o.id === n.id));
	expect(joins.map((n) => n.joined)).toEqual([
		{ crosswalk: cw.id, side: 'left' },
		{ crosswalk: cw.id, side: 'right' },
		{ road: copy.id, t: 0.25, side: 'left' }
	]);
});

// What it changes of the ramps is held in unit/crosswalks.test.ts.
test('a footpath across two ramps just past their split crosses each', async ({ page }) => {
	const view = screenAt(6, { x: 0, y: -40 });
	await openGraph(page, RAMPS, 'topdown&model&cam=0,-40,6');
	await brush(page, 'Path');
	await draw(page, view, { x: -15, y: -44 }, { x: 15, y: -44 });
	const { points, ends } = await crosswalks(page);
	expect(points.map((p) => p.crosswalk!.road).sort()).toEqual(['entry-ramp-n-a', 'exit-ramp-n']);
	for (const e of ends) expect(gap(e.joint, e.end)).toBeLessThan(0.05);
	await page.mouse.move(640, 700);
	await page.screenshot({ path: 'test-results/crosswalk-ramps.png' });
});
