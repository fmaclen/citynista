// Run bun scripts/measure-drag.ts against the preview slot. Build with --minify false for names.
// Frame cost includes input and the slowest subsequent animation frame. SAVE=<prefix> keeps profiles.
// Pass --sustained to count full road redraws per second during continuous drags.
import { chromium, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';

const port = readFileSync('.env', 'utf8').match(/PREVIEW_PORT=(\d+)/)![1];
const [RUNS, STEPS, ZOOM] = [5, 20, 4];
const CASES = [
	{ name: 'busiest junction (node-118)', at: [200, -300], step: [0.5, 0] },
	{ name: 'loose footpath node (node-28)', at: [80, 70], step: [0.5, 0] },
	{ name: 'crosswalk slid (node-29)', at: [0, 69.84], step: [0, 0.5] },
	{ name: 'lane width (segment-202)', at: [200, -340], step: [0, 0], lane: true },
	{ name: 'hover (by node-29)', at: [10, 69.84], step: [0.5, 0], hover: true },
	// Choose a zoom where each half-metre step moves a whole pixel. Browsers truncate pointer positions.
	{
		name: 'street grid',
		at: [100, -180],
		step: [0.5, 0],
		zoom: 25 / 18,
		box: [-140, -315, 285, -45]
	},
	{
		name: 'block of junctions',
		at: [200, -300],
		step: [0.5, 0],
		zoom: 1.5,
		box: [85, -315, 215, -165]
	},
	{ name: 'ten junctions', at: [200, -300], step: [0.5, 0], zoom: 1.5, box: [60, -450, 320, -155] }
];
type Timing = { input: number; frames: number[]; last: number };
const timing = () => {
	const t: Timing = { input: 0, frames: [], last: -1 };
	const raf = window.requestAnimationFrame.bind(window);
	window.requestAnimationFrame = (cb) =>
		raf((ts) => {
			const s = performance.now();
			cb(ts);
			if (ts !== t.last) t.frames.push(0);
			t.last = ts;
			t.frames[t.frames.length - 1] += performance.now() - s;
		});
	const add = EventTarget.prototype.addEventListener;
	EventTarget.prototype.addEventListener = function (type, fn, options) {
		if ((type !== 'mousemove' && type !== 'change') || typeof fn !== 'function')
			return add.call(this, type, fn, options);
		const timed = (e: Event) => {
			const s = performance.now();
			fn.call(this, e);
			t.input += performance.now() - s;
		};
		return add.call(this, type, timed, options);
	};
	Object.assign(window, { __t: t });
};
const t = () => (window as unknown as { __t: Timing }).__t;
const frames = (page: Page) =>
	page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const median = (xs: number[]) => xs.sort((a, b) => a - b)[xs.length >> 1];

async function begin(page: Page, c: (typeof CASES)[number]) {
	const zoom = c.zoom ?? ZOOM;
	const url = `?example=neighbourhood&stats&topdown&cam=${c.at[0]},${c.at[1]},${zoom}`;
	await page.goto(`http://localhost:${port}/${url}`);
	await page.waitForFunction(() => '__perfMove' in window);
	const screen = (x: number, y: number) => ({
		x: 640 + (x - c.at[0]) * 1.44 * zoom,
		y: 360 + (y - c.at[1]) * 1.44 * zoom
	});
	if (c.box) {
		const [a, b] = [screen(c.box[0], c.box[1]), screen(c.box[2], c.box[3])];
		await page.mouse.move(a.x, a.y);
		await page.mouse.down();
		await page.mouse.move(b.x, b.y, { steps: 5 });
		await page.mouse.up();
	}
	await page.mouse.move(640, 360);
	if (c.lane) await page.mouse.click(640, 360);
	else if (!c.hover) await page.mouse.down();
	return zoom;
}

async function sustained(page: Page, c: (typeof CASES)[number]) {
	await begin(page, c);
	const rate = await page.evaluate(async () => {
		const { __work, __renderFrame } = window as unknown as {
			__work: () => { roads: number; junctions: number };
			__renderFrame: () => number;
		};
		const canvas = document.querySelector('canvas')!;
		await new Promise(requestAnimationFrame);
		__work();
		// Move one pixel per frame, reversing every 16 pixels to stay in the same block.
		const warmup = 8;
		const count = 40;
		let start = 0;
		for (let i = 1; i <= warmup + count; i++) {
			const x = 640 + 16 - Math.abs(16 - (i % 32));
			const frame = __renderFrame();
			if (i === warmup + 1) start = performance.now();
			canvas.dispatchEvent(
				new MouseEvent('mousemove', { clientX: x, clientY: 360, buttons: 1, bubbles: true })
			);
			await new Promise(requestAnimationFrame);
			const { roads, junctions } = __work();
			if (i > warmup && (!roads || !junctions || __renderFrame() !== frame + 1))
				throw new Error(`Missing road redraw on move ${i}`);
		}
		return (count * 1000) / (performance.now() - start);
	});
	await page.keyboard.press('Escape');
	await page.mouse.up();
	return rate;
}

async function run(page: Page, c: (typeof CASES)[number], before?: () => Promise<unknown>) {
	const zoom = await begin(page, c);
	const width = page.locator('input[type=number]').first();
	const at = (i: number) => ({
		x: 640 + c.step[0] * i * 1.44 * zoom,
		y: 360 + c.step[1] * i * 1.44 * zoom
	});
	await before?.();
	const times: number[][] = [];
	let done = {};
	for (let i = 1; i <= STEPS; i++) {
		await frames(page);
		await page.evaluate(`Object.assign((${t})(), { input: 0, frames: [] }); __work()`);
		if (c.lane) await width.fill(String(3 + (i % 2) / 2)).then(() => width.press('Tab'));
		else await page.mouse.move(at(i).x, at(i).y);
		await frames(page);
		const { input, frames: f } = (await page.evaluate(`(${t})()`)) as Timing;
		times.push([input + Math.max(...f), input]);
		if (i === 2) done = await page.evaluate('__work()');
		if (c.lane) await width.focus();
	}
	if (!c.lane && !c.hover) await page.mouse.up();
	return { ms: [0, 1].map((k) => median(times.map((x) => x[k]))), done };
}

const browser = await chromium.launch({ args: ['--enable-gpu', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const continuous = process.argv.includes('--sustained');
if (!continuous) await page.addInitScript(timing);
for (const c of CASES) {
	if (continuous) {
		if (!c.box && c !== CASES[0]) continue;
		const rates = [];
		for (let r = 0; r < 3; r++) rates.push(await sustained(page, c));
		console.log(`${c.name}: ${median(rates).toFixed(1)} road redraws/s`);
		continue;
	}
	const runs: number[][] = [];
	let done = {};
	for (let r = 0; r < RUNS; r++) ({ ms: runs[r], done } = await run(page, c));
	const [frame, input] = [0, 1].map((k) => runs.map((x) => x[k]).sort((a, b) => a - b));
	const ms = (xs: number[]) => xs.map((x) => x.toFixed(1)).join(' ');
	console.log(
		`\n${c.name}: frame ${ms([frame[RUNS >> 1]])} ms (runs ${ms(frame)}),`,
		`input ${ms([median(input)])}, load ${loadavg()[0].toFixed(1)}`,
		`\n  work ${JSON.stringify(done)}`
	);
	const cdp = await page.context().newCDPSession(page);
	await run(page, c, async () => {
		await cdp.send('Profiler.enable');
		await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
		await cdp.send('Profiler.start');
	});
	const { profile } = await cdp.send('Profiler.stop');
	if (process.env.SAVE)
		writeFileSync(`${process.env.SAVE}-${CASES.indexOf(c)}.cpuprofile`, JSON.stringify(profile));
	const node = new Map(profile.nodes.map((n) => [n.id, n]));
	const parent = new Map(profile.nodes.flatMap((n) => (n.children ?? []).map((k) => [k, n.id])));
	const spent = new Map<string, number>();
	profile.samples!.forEach((id, i) => {
		const stack = new Set<string>();
		for (let n: number | undefined = id; n !== undefined; n = parent.get(n)) {
			const f = node.get(n)!.callFrame;
			if (f.url)
				stack.add(`${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`);
		}
		// The render loop also runs a drag's rebuild before it draws: that stays.
		const keys = [...stack];
		if (
			keys.some((k) => k.startsWith('animate ')) &&
			!keys.some((k) => k.startsWith('applyChanges '))
		)
			return;
		for (const k of stack)
			spent.set(k, (spent.get(k) ?? 0) + profile.timeDeltas![i] / 1000 / STEPS);
	});
	for (const [k, v] of [...spent].sort((a, b) => b[1] - a[1]).slice(0, 30))
		console.log(`  ${v.toFixed(1).padStart(6)}  ${k}`);
}
await browser.close();
