import { chromium, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { auditNeighbourhood, summarise } from './neighbourhood-audit';

// With the dev server running, bun scripts/build-neighbourhood.ts [--shots <dir>]
// replaces static/examples/neighbourhood.json using the editor controls.

const W = 1280;
const H = 720;
const SCALE = H / 500;
const WHEEL = 1.12;
const ORBIT_PX = [224.4, 100];
const FRAME_NOTCHES = 9;

const shotsAt = process.argv.indexOf('--shots');
const shotsDir = shotsAt > 0 ? process.argv[shotsAt + 1] : null;
const port = process.env.PORT ?? '5173';

const browser = await chromium.launch({
	args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist']
});
const page = await browser.newPage({ viewport: { width: W, height: H } });
await page.addInitScript(() => localStorage.setItem('citynista:draw-style', 'curve'));
await page.goto(`http://localhost:${port}/?topdown&model`);
await page.waitForSelector('canvas');
await page.waitForSelector('nav');
await page.addStyleTag({
	content: `body:has(nav button[aria-label][aria-pressed="true"]) aside,
		[aria-label="Draw style"] { pointer-events: none; }`
});

const camera = { x: 0, y: 0, notches: 0 };
const pxPerMetre = () => SCALE * WHEEL ** camera.notches;
const screen = (x: number, y: number) => ({
	x: W / 2 + (x - camera.x) * pxPerMetre(),
	y: H / 2 + (y - camera.y) * pxPerMetre()
});

async function wheelTo(notches: number) {
	await page.mouse.move(W / 2, H / 2);
	while (camera.notches < notches) {
		await page.mouse.wheel(0, -100);
		camera.notches++;
	}
	while (camera.notches > notches) {
		await page.mouse.wheel(0, 100);
		camera.notches--;
	}
}

async function view(x: number, y: number, notches = 0) {
	await wheelTo(0);
	let dx = Math.round((camera.x - x) * SCALE);
	let dy = Math.round((camera.y - y) * SCALE);
	camera.x -= dx / SCALE;
	camera.y -= dy / SCALE;
	await page.keyboard.down('Alt');
	while (dx !== 0 || dy !== 0) {
		const sx = Math.max(-280, Math.min(280, dx));
		const sy = Math.max(-220, Math.min(220, dy));
		const start = { x: W / 2 - 240 - Math.trunc(sx / 2), y: H / 2 - Math.trunc(sy / 2) };
		await page.mouse.move(start.x, start.y);
		await page.mouse.down();
		await page.mouse.move(start.x + sx, start.y + sy, { steps: 8 });
		await page.mouse.up();
		dx -= sx;
		dy -= sy;
	}
	await page.keyboard.up('Alt');
	await wheelTo(notches);
}

async function save() {
	await page.keyboard.press('ControlOrMeta+s');
	await page.getByLabel('Unsaved changes').waitFor({ state: 'detached' });
}

async function shot(name: string) {
	if (!shotsDir) return;
	await save();
	const graph = await page.evaluate(() => {
		const id = localStorage.getItem('citynista:current-city');
		return JSON.parse(localStorage.getItem(`citynista:city:${id}`) ?? 'null')?.graph;
	});
	writeFileSync(`${shotsDir}/${name}.json`, JSON.stringify(graph));
	await page.mouse.move(W - 4, H / 2);
	await page.screenshot({ path: `${shotsDir}/${name}.png` });
}

async function click(x: number, y: number, opts: { shift?: boolean } = {}) {
	const p = screen(x, y);
	if (opts.shift) await page.keyboard.down('Shift');
	await page.mouse.click(p.x, p.y);
	if (opts.shift) await page.keyboard.up('Shift');
}

async function brush(name: string) {
	await page.getByRole('button', { name, exact: true }).click();
}

// A chain of clicks with one brush, then Escape twice (end the chain, leave
// draw mode). Free clicks land on the snapping grid; Shift would also stop a leg
// auto-curving onto the road it continues, but drops the grid snap.
async function road(name: string, points: [number, number][], opts: { shift?: boolean } = {}) {
	await brush(name);
	for (const [x, y] of points) await click(x, y, opts);
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
}

async function reach(x: number, y: number) {
	const p = screen(x, y);
	if (camera.notches === 0 && p.x > 40 && p.x < 760 && p.y > 110 && p.y < 610) return;
	await view(x, y);
}

async function tap(x: number, y: number, opts: { shift?: boolean } = {}) {
	await reach(x, y);
	await click(x, y, opts);
}

async function street(name: string, points: [number, number][], opts: { shift?: boolean } = {}) {
	await brush(name);
	for (const [x, y] of points) await tap(x, y, opts);
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
}
async function bend(mid: [number, number], to: [number, number]) {
	await reach(...mid);
	await selectRoad(...mid);
	await drag(mid, to);
	await deselect();
}

async function pickRoads(points: [number, number][]) {
	for (const [i, [x, y]] of points.entries()) {
		await tap(x, y, { shift: i > 0 });
		if (i === 0) await panel.waitFor();
	}
}

async function drag(from: [number, number], to: [number, number]) {
	const a = screen(...from);
	const b = screen(...to);
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y, { steps: 12 });
	await page.mouse.up();
}

const panel = page.locator('aside');

async function selectRoad(x: number, y: number) {
	await click(x, y);
	await panel.waitFor();
}

async function deselect() {
	await panel.getByTitle('Close').click();
	await panel.waitFor({ state: 'hidden' });
}

async function pickOption(trigger: ReturnType<Page['locator']>, label: string) {
	await trigger.click();
	await page.getByRole('option', { name: label, exact: true }).click();
}

const laneRow = (index: number) => panel.locator('[role="listitem"]').nth(index);

const DIRECTION = 'Direction of travel (relative to drawing direction)';

async function removeLanes(rows: number[]) {
	for (const row of rows) {
		const count = await panel.locator('[role="listitem"]').count();
		await laneRow(row).getByTitle('Remove lane').click();
		await page.waitForFunction(
			(n) => document.querySelectorAll('aside [role="listitem"]').length === n,
			count - 1
		);
	}
}

async function slide(a: readonly [number, number], b: readonly [number, number], by: number) {
	const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
	const n = [-(b[1] - a[1]) / l, (b[0] - a[0]) / l];
	const h = [a[0] + (b[0] - a[0]) * 0.25, a[1] + (b[1] - a[1]) * 0.25] as const;
	await page.keyboard.down('Shift');
	await drag([h[0], h[1]], [h[0] + n[0] * by, h[1] + n[1] * by]);
	await page.keyboard.up('Shift');
}

async function pocket(
	a: readonly [number, number],
	b: readonly [number, number],
	backward = false
) {
	const at = [a[0] + (b[0] - a[0]) * 0.5, a[1] + (b[1] - a[1]) * 0.5] as const;
	await view(at[0], at[1], 8);
	await selectRoad(...at);
	await panel.getByRole('button', { name: 'Add lane' }).click();
	const added = (await panel.locator('[role="listitem"]').count()) - 1;
	if (backward) await laneRow(added).getByTitle(DIRECTION).click();
	await laneRow(added).getByTitle('Drag to reorder').dragTo(laneRow(2));
	await slide(a, b, backward ? -1.6 : 1.6);
	await deselect();
}

// Select the avenue pieces whose both ends lie between two x positions: a
// marquee from open ground beside the avenue. Short pieces sit entirely inside
// their end nodes' rings, where a click would pick the node instead.
async function selectAvenue(fromX: number, toX: number) {
	await drag([fromX, 25], [toX, -25]);
	await panel.waitFor();
}

async function avenuePocket(span: readonly [number, number], westbound: boolean) {
	await selectAvenue(...span);
	await setLane(4, { width: 1.5 });
	await addLaneAt(westbound ? 4 : 5, {
		role: 'Vehicle',
		material: 'Asphalt',
		width: 3.5,
		backward: westbound
	});
	await deselect();
}

async function carriageway(y: number, rows: number[]) {
	await view(-680, 0, 8);
	await brush('Avenue');
	await click(-680, y);
	await view(-420, 0, 8);
	await click(-410, y, { shift: true });
	await click(-380, Math.sign(y) * 8, { shift: true });
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await view(-530, 0);
	await drag([-700, 20 * Math.sign(y)], [-375, -Math.sign(y)]);
	await panel.waitFor();
	await removeLanes(rows);
	await deselect();
}

async function setKind(index: number, role: string, material: string) {
	const triggers = laneRow(index).locator('[data-slot="select-trigger"]');
	await pickOption(triggers.nth(0), role);
	await pickOption(triggers.nth(1), material);
}

async function addLaneAt(
	index: number,
	lane: { role?: string; material?: string; width: number; backward?: boolean }
) {
	await panel.getByRole('button', { name: 'Add lane' }).click();
	const added = (await panel.locator('[role="listitem"]').count()) - 1;
	if (lane.role && lane.material) await setKind(added, lane.role, lane.material);
	if (lane.backward) await laneRow(added).getByTitle(DIRECTION).click();
	await setLane(added, { width: lane.width });
	await laneRow(added).getByTitle('Drag to reorder').dragTo(laneRow(index));
}

async function setLane(index: number, edit: { material?: string; width?: number }) {
	const row = laneRow(index);
	if (edit.material)
		await pickOption(row.locator('[data-slot="select-trigger"]').nth(1), edit.material);
	if (edit.width !== undefined) {
		const input = row.locator('input[type="number"]');
		await input.fill(String(edit.width));
		await input.press('Tab');
	}
}

// ---- Plan (metres; +y is south). Every click stays clear of the city bar,
// the toolbar and the lane panel in the view it is made from.
await page.getByTitle('Toggle snapping grid').click();

await brush('Avenue');
await click(-380, 0);
await click(150, 0);
await brush('Street');
await click(380, 0);
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');

await selectRoad(-100, 0);
await setLane(4, { material: 'Grass', width: 5 });
await deselect();
await shot('01-avenue');

await road('Street', [
	[-320, -90],
	[320, -90]
]);
await road('Street', [
	[-280, -180],
	[280, -180]
]);
await selectRoad(-50, -180);
await laneRow(1).getByTitle('Direction of travel (relative to drawing direction)').click();
await deselect();
for (const x of [-200, -100, 0, 100, 200]) {
	await road('Street', [
		[x, -180],
		[x, 0]
	]);
}
await shot('02-grid');

await road('Street', [
	[0, 0],
	[0, 150]
]);
await road('Street', [
	[-200, 0],
	[-200, 130]
]);
await road(
	'Street',
	[
		[-200, 130],
		[0, 150]
	],
	{ shift: true }
);
await road(
	'Street',
	[
		[0, 150],
		[260, 0]
	],
	{ shift: true }
);
await selectRoad(-100, 140);
await drag([-100, 140], [-200, 180]);
await deselect();
await selectRoad(130, 75);
await drag([130, 75], [160, 126]);
await deselect();
await shot('03-south');

await road('Street', [
	[-380, 100],
	[-290, 0]
]);
await shot('04-merge');

await road('Path', [
	[-195.5, 70],
	[80, 70],
	[165, 83]
]);
await shot('05-paths');

await page.getByTitle('Split (click a road to cut it at that point)').click();
for (const [x, y] of [
	[-50, 0],
	[50, 0],
	[0, -45],
	[0, 35],
	[-240, 0],
	[-160, 0],
	[-200, -35],
	[-200, 40],
	[0, -130],
	[0, -60],
	[-40, -90],
	[40, -90]
] as const) {
	await click(x, y);
}
await page.keyboard.press('Escape');

const avenuePockets = [
	[[-53, 3], false],
	[[53, -3], true],
	[[-243, -197], false],
	[[-157, -203], true]
] as const;
for (const [span, westbound] of avenuePockets) await avenuePocket(span, westbound);

const pockets = [
	[[0, -45], [0, 0], false],
	[[0, 0], [0, 35], true],
	[[-200, -35], [-200, 0], false],
	[[-200, 0], [-200, 40], true],
	[[0, -130], [0, -90], false],
	[[0, -90], [0, -60], true],
	[[-40, -90], [0, -90], false],
	[[0, -90], [40, -90], true]
] as const;
for (const [a, b, backward] of pockets) await pocket(a, b, backward);
await shot('06-pockets');

await street('Path', [
	[-120, -175.5],
	[-120, 70]
]);
await street('Path', [
	[-195.5, -60],
	[-104.5, -60]
]);
await street('Path', [
	[-100, 70],
	[-100, 155.5]
]);
await shot('07-path-network');

await page.getByTitle('Toggle snapping grid').click();
await carriageway(-6, [0, 0, 2, 2, 2, 2, 2]);
await carriageway(6, [0, 0, 0, 0, 0, 2, 2]);
await page.getByTitle('Toggle snapping grid').click();
await shot('08-west-split');

await view(300, -150);
await brush('Highway');
await click(500, -320);
await view(300, 150);
await click(500, 280);
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');
await view(300, 0);
await road('Street', [
	[380, 0],
	[640, 0]
]);
await view(400, 0);
await road('Street', [
	[489, -150],
	[440, 0]
]);
await road('Street', [
	[489, 150],
	[440, 0]
]);
await view(420, 0);
await selectRoad(461.5, -34.5);
await click(461.5, 34.5, { shift: true });
await removeLanes([0, 0, 1]);
await setLane(0, { width: 3.75 });
await deselect();
await selectRoad(461.5, 34.5);
await laneRow(0).getByTitle(DIRECTION).click();
await deselect();
await view(500, -200);
await page.getByTitle('Split (click a road to cut it at that point)').click();
await click(500, -250);
await page.keyboard.press('Escape');
await selectRoad(500, -200);
await panel.getByRole('button', { name: 'Add lane' }).click();
await setLane(7, { width: 3.5 });
await slide([500, -250], [500, -150], 1.75);
await deselect();
await view(500, 200);
await page.getByTitle('Split (click a road to cut it at that point)').click();
await click(500, 250);
await page.keyboard.press('Escape');
await selectRoad(500, 200);
await panel.getByRole('button', { name: 'Add lane' }).click();
await setLane(7, { width: 3.5 });
await slide([500, 150], [500, 250], 1.75);
await deselect();
await shot('09-freeway');

await view(0, 230, 6);
await road('Street', [
	[0, 210],
	[-20, 230],
	[0, 250],
	[20, 230],
	[0, 210]
]);
await drag([-40, 190], [40, 270]);
await panel.waitFor();
await removeLanes([0]);
await laneRow(0).getByTitle(DIRECTION).click();
await setLane(0, { width: 3.5 });
await setLane(1, { width: 3.5 });
await deselect();
for (const [mid, corner] of [
	[
		[-10, 220],
		[-20, 210]
	],
	[
		[-10, 240],
		[-20, 250]
	],
	[
		[10, 240],
		[20, 250]
	],
	[
		[10, 220],
		[20, 210]
	]
] as const) {
	await selectRoad(...mid);
	await drag(mid, corner);
	await deselect();
}
await road(
	'Path',
	[
		[30, 200],
		[-30, 200],
		[-30, 260],
		[30, 260],
		[30, 200]
	],
	{ shift: true }
);
for (const [mid, out] of [
	[
		[0, 200],
		[0, 170]
	],
	[
		[-30, 230],
		[-60, 230]
	],
	[
		[0, 260],
		[0, 290]
	],
	[
		[30, 230],
		[60, 230]
	]
] as const) {
	await selectRoad(...mid);
	await drag(mid, out);
	await deselect();
}
for (const arm of [
	[
		[0, 150],
		[0, 210]
	],
	[
		[-20, 230],
		[-140, 230]
	],
	[
		[20, 230],
		[140, 230]
	],
	[
		[0, 250],
		[0, 310]
	]
] as [number, number][][]) {
	await road('Street', arm, { shift: true });
}
await shot('10-roundabout');

// ---- The wider town. Everything from here is drawn through helpers that
// re-centre the view on each click that would fall outside the clear part of
// the screen, so long roads can run across several views.

await street('Highway', [
	[500, -320],
	[500, -700]
]);
await street('Highway', [
	[500, 280],
	[500, 600]
]);

await street('Avenue', [
	[-560, -420],
	[760, -420]
]);
await pickRoads([
	[0, -420],
	[600, -420]
]);
await setLane(4, { material: 'Grass', width: 5 });
await deselect();
await street('Avenue', [
	[380, -680],
	[380, 0],
	[380, 640]
]);
await pickRoads([
	[380, -550],
	[380, -200],
	[380, 300]
]);
await setLane(4, { material: 'Grass', width: 5 });
await deselect();
await shot('14-arterials');

await street('Street', [
	[-200, -180],
	[-200, -700]
]);
await street('Street', [
	[100, -180],
	[100, -680]
]);
await street('Street', [
	[-660, 380],
	[380, 380]
]);
await street(
	'Street',
	[
		[-380, 100],
		[-460, 380]
	],
	{ shift: true }
);
await bend([-420, 240], [-470, 200]);
await page.getByTitle('Split (click a road to cut it at that point)').click();
for (const [x, y] of [
	[-200, -370],
	[-200, -470],
	[100, -370],
	[100, -470],
	[330, 380]
] as const) {
	await tap(x, y);
}
await page.keyboard.press('Escape');
for (const [a, b, backward] of [
	[[-200, -370], [-200, -420], false],
	[[-200, -420], [-200, -470], true],
	[[100, -370], [100, -420], false],
	[[100, -420], [100, -470], true],
	[[330, 380], [380, 380], false]
] as const) {
	await reach((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
	await pocket(a, b, backward);
}
await shot('15-collectors');

await street('Street', [
	[-280, -300],
	[380, -300]
]);
await street('Street', [
	[-100, -180],
	[-100, -300]
]);
await street('Street', [
	[-70, -300],
	[-70, -420]
]);
await street('Street', [
	[0, -180],
	[0, -420]
]);
await street('Street', [
	[200, -180],
	[200, -300]
]);
await street('Street', [
	[200, -300],
	[200, -420]
]);
// Shift: left alone, this leg would curve to continue the street below it.
await street(
	'Street',
	[
		[200, -300],
		[290, -420]
	],
	{ shift: true }
);
await street('Street', [
	[-200, -240],
	[100, -240]
]);
await pickRoads([
	[-150, -240],
	[-50, -240],
	[50, -240]
]);
await removeLanes([0, 2]);
await deselect();
await street('Path', [
	[-150, -304.5],
	[-150, -408]
]);
await shot('16-downtown-north');

await street(
	'Street',
	[
		[-200, -520],
		[100, -520]
	],
	{ shift: true }
);
await bend([-50, -520], [-50, -490]);
await street(
	'Street',
	[
		[-200, -640],
		[100, -640]
	],
	{ shift: true }
);
await bend([-50, -640], [-50, -670]);
// Where each crescent runs at x = -100 and x = 0 (a third of the way along
// either end): roads meeting it there are drawn to its middle, not its edge,
// so they meet it at a junction instead of attaching beside it.
const FIRST_CRESCENT = -520 + 40 / 3;
const SECOND_CRESCENT = -640 - 40 / 3;
for (const x of [-100, 0]) {
	await street(
		'Street',
		[
			[x, FIRST_CRESCENT],
			[x, -600]
		],
		{ shift: true }
	);
	await view(x, -625, 8);
	for (const side of [-4.5, 4.5])
		await road('Path', [
			[x + side, -601],
			[x + side, SECOND_CRESCENT + 4.5]
		]);
}
await street(
	'Street',
	[
		[-100, SECOND_CRESCENT],
		[-100, -710]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[0, SECOND_CRESCENT],
		[0, -720]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[-420, -420],
		[-420, -540],
		[-380, -580],
		[-200, -580]
	],
	{ shift: true }
);
await bend([-400, -560], [-420, -580]);
await street(
	'Street',
	[
		[-420, -500],
		[-500, -500]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[100, -600],
		[240, -600],
		[380, -600]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[240, -600],
		[240, -660]
	],
	{ shift: true }
);
await street('Path', [
	[244.5, -661],
	[368.5, -660]
]);
await street(
	'Path',
	[
		[-196, -440],
		[92.5, -440]
	],
	{ shift: true }
);
await street('Path', [
	[0, -440],
	[0, FIRST_CRESCENT + 4.5]
]);
await shot('17-north-suburb');

await street(
	'Street',
	[
		[-400, 380],
		[-400, 260],
		[-350, 210],
		[-300, 260],
		[-300, 380]
	],
	{ shift: true }
);
await bend([-375, 235], [-400, 210]);
await bend([-325, 235], [-300, 210]);
await street(
	'Street',
	[
		[-460, 300],
		[-420, 300]
	],
	{ shift: true }
);
await view(-410, 300, 8);
for (const y of [295.5, 304.5])
	await road('Path', [
		[-419, y],
		[-404.5, y]
	]);
await street(
	'Street',
	[
		[-300, 320],
		[-240, 320]
	],
	{ shift: true }
);
await street('Path', [
	[-239.5, 324],
	[-240.3, 375.5]
]);
await street('Street', [
	[0, 310],
	[0, 380]
]);
await street(
	'Street',
	[
		[-660, 240],
		[-450, 240]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[-560, 140],
		[-560, 380]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[-660, 330],
		[-560, 330]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[-610, 240],
		[-610, 160]
	],
	{ shift: true }
);
await shot('18-south-west');

await street('Street', [
	[640, -420],
	[640, 0],
	[640, 300]
]);
await street(
	'Street',
	[
		[740, -420],
		[740, -100]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[640, -200],
		[740, -200]
	],
	{ shift: true }
);
await shot('19-detached-paths');

await street('Street', [
	[-280, 520],
	[380, 520]
]);
for (const x of [-200, 0, 200]) {
	await street('Street', [
		[x, 380],
		[x, 520]
	]);
}
for (const [x, end] of [
	[-100, 580],
	[100, 590],
	[280, 580]
] as const) {
	await street('Street', [
		[x, 520],
		[x, end]
	]);
}
await street('Path', [
	[-95.5, 581],
	[95.5, 591]
]);
await street('Path', [
	[284.5, 581],
	[368.5, 580]
]);
await street('Path', [
	[-100, 384.5],
	[-100, 515.5]
]);
await street(
	'Path',
	[
		[-195.5, 400],
		[368, 400]
	],
	{ shift: true }
);
await shot('20-south-band');

await page.getByTitle('Split (click a road to cut it at that point)').click();
await tap(-280, -90);
await page.keyboard.press('Escape');
await page.getByTitle('Bulldoze (click or drag to demolish)').click();
await tap(-300, -90);
await page.keyboard.press('Escape');
await street(
	'Street',
	[
		[-320, -420],
		[-320, -130],
		[-280, -90]
	],
	{ shift: true }
);
await bend([-300, -110], [-320, -90]);
await street(
	'Street',
	[
		[-280, -300],
		[-320, -300]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[-320, -200],
		[-420, -200],
		[-460, -240],
		[-460, -420]
	],
	{ shift: true }
);
await bend([-440, -220], [-460, -200]);
await street(
	'Street',
	[
		[-460, -310],
		[-380, -310]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[-390, -200],
		[-390, -120]
	],
	{ shift: true }
);
await view(-350, -310, 8);
for (const y of [-314.9, -305.9])
	await road('Path', [
		[-379.5, y],
		[-324.6, y]
	]);
await street('Path', [
	[-385.8, -119],
	[-324.6, -120]
]);
await page.getByTitle('Split (click a road to cut it at that point)').click();
await tap(-320, -370);
await page.keyboard.press('Escape');
await reach(-320, -395);
await pocket([-320, -420], [-320, -370], true);
await street(
	'Path',
	[
		[-660, 30],
		[-430, 30],
		[-383.3, 97]
	],
	{ shift: true }
);
await bend([-406.65, 63.5], [-383.3, 30]);
await view(-610, 95, 8);
for (const x of [-614.9, -605.9])
	await road('Path', [
		[x, 158.7],
		[x, 30]
	]);
await street('Path', [
	[4.5, 110],
	[197.3, 56.4]
]);

await street('Street', [
	[640, 200],
	[760, 200]
]);
await street(
	'Street',
	[
		[640, 100],
		[680, 100],
		[720, 140],
		[720, 200]
	],
	{ shift: true }
);
await bend([700, 120], [720, 100]);
for (const y of [-560, 200, 460]) {
	await street(
		'Street',
		[
			[380, y],
			[470, y]
		],
		{ shift: true }
	);
}
for (const [end, to] of [
	[
		[-280, -180],
		[-320, -180]
	],
	[
		[280, -180],
		[380, -180]
	],
	[
		[320, -90],
		[380, -90]
	]
] as const) {
	await reach(...end);
	const at = screen(...end);
	await page.mouse.dblclick(at.x, at.y);
	await tap(...to, { shift: true });
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
}
await street(
	'Street',
	[
		[-140, 160],
		[-140, 230],
		[-140, 380]
	],
	{ shift: true }
);
await street(
	'Street',
	[
		[140, 100],
		[140, 230],
		[140, 380]
	],
	{ shift: true }
);
await street(
	'Path',
	[
		[400, -408],
		[400, 455.5]
	],
	{ shift: true }
);
// Footpaths from two dead ends that otherwise stop in open ground: from the
// south band's western stub up to the collector, and the small grid's north
// end's two sidewalks on to the rural highway's footpath.
await street(
	'Path',
	[
		[-281, 515.5],
		[-280, 384.5]
	],
	{ shift: true }
);
await view(-560, 85, 8);
for (const x of [-564.5, -555.5])
	await road(
		'Path',
		[
			[x, 139],
			[x, 30]
		],
		{ shift: true }
	);
await shot('21-west-and-east');

// Frame the saved camera in the normal (tilted, eased) view. Save first: the
// reload would otherwise drop every edit since the last save.
await save();
await page.goto(`http://localhost:${port}/`);
await page.waitForSelector('nav');
await shot('12-default-camera');
await page.mouse.move(W / 2, H / 2);
await page.mouse.down({ button: 'middle' });
await page.mouse.move(W / 2 + ORBIT_PX[0], H / 2 + ORBIT_PX[1], { steps: 20 });
await page.mouse.up({ button: 'middle' });
for (let i = 0; i < FRAME_NOTCHES; i++) await page.mouse.wheel(0, 100);
await page.waitForTimeout(1000);
await page.getByTitle('Toggle snapping grid').click();
await shot('13-framed');

const saved = await page.evaluate(() => {
	const id = localStorage.getItem('citynista:current-city');
	const city = JSON.parse(localStorage.getItem(`citynista:city:${id}`) ?? 'null');
	const camera = JSON.parse(localStorage.getItem(`citynista:cam:${id}`) ?? 'null');
	return { version: city?.version, graph: city?.graph, camera };
});
if (!saved.version || !saved.graph || !saved.camera)
	throw new Error('nothing to save: no city version, graph or camera');
writeFileSync('static/examples/neighbourhood.json', JSON.stringify(saved, null, '\t') + '\n');
const issues = auditNeighbourhood(saved.graph);
for (const issue of issues) {
	console.log(`${issue.kind}\t(${issue.at.x}, ${issue.at.y})\t${issue.detail}`);
}
console.log('audit', summarise(issues));
console.log(
	`wrote static/examples/neighbourhood.json: ${saved.graph.nodes.length} nodes, ${saved.graph.segments.length} segments`
);

await browser.close();
if (issues.length > 0) {
	console.error(`neighbourhood audit failed: ${issues.length} issue(s)`);
	process.exit(1);
}
