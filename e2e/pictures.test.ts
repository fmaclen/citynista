import { expect, test, type Page } from '@playwright/test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { editorLook, liveGraph, openGraph, saveCity, toScreen } from './app';

// 400 × 200 pixels, so 60 × 30 m to begin with.
const PNG =
	'iVBORw0KGgoAAAANSUhEUgAAAZAAAADICAIAAABJdyC1AAACBUlEQVR42u3UMQ0AAAgEsReGEnQiEBUMJE2q4IbLdAG8EAkAwwIwLMCwAAwLwLAAwwIwLADDAgwLwLAADAswLADDAjAswLAADAvAsADDAjAsAMMCDAvAsAAMCzAsAMMCMCzAsAAMCzAsFQDDAjAswLAADAvAsADDAjAsAMMCDAvAsAAMCzAsAMMCMCzAsAAMC8CwAMMCMCwAwwIMC8CwAAwLMCwAwwIwLMCwAAwLMCwVAMMCMCzAsAAMC8CwAMMCMCwAwwIMC8CwAAwLMCwAwwIwLMCwAAwLwLAAwwIwLADDAgwLwLAADAswLADDAjAswLAADAswLADDAjAswLAADAvAsADDAjAsAMMCDAvAsAAMCzAsAMMCMCzAsAAMC8CwAMMCMCwAwwIMC8CwAAwLMCwAwwIwLMCwAAwLMCwAwwIwLMCwAAwLwLAAwwIwLADDAgwLwLAADAswLADDAjAswLAADAvAsADDAjAsAMMCDAvAsAAMCzAsAMMCMCzAsAAMCzAsAMMCMCzAsAAMC8CwAMMCMCwAwwIMC8CwAAwLMCwAwwIwLMCwAAwLwLAAwwIwLADDAgwLwLAADAswLADDAjAswLAADAswLADDAjAswLAADAvAsADDAjAsAMMCDAvAsAAMCzAsAMMCMCzAsAAMC8CwAMMCMCwAwwIMC8CwAAwLMCyAOwsBH+yPxxNdGQAAAABJRU5ErkJggg==';

const STREET = {
	nodes: [
		{ id: 'node-0', x: -20, y: -60 },
		{ id: 'node-1', x: 20, y: -60 }
	],
	segments: [
		{
			id: 'segment-0',
			startNodeId: 'node-0',
			endNodeId: 'node-1',
			lanes: createLanesFrom('street')
		}
	]
};

// The pointer lands on whole pixels, so to within one of them.
const near = (metres: number) => expect.closeTo(metres, 0);

const pictures = async (page: Page) => (await liveGraph(page)).pictures ?? [];
const selected = async (page: Page) => (await editorLook(page)).pictures;
const panel = (page: Page) => page.getByLabel(/^(Picture|\d pictures)$/).and(page.locator('aside'));

// Paste under the pointer, the way a screenshot arrives.
async function pasteAt(page: Page) {
	const before = (await pictures(page)).length;
	await page.evaluate((data) => {
		const files = new DataTransfer();
		const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
		files.items.add(new File([bytes], 'photo.png', { type: 'image/png' }));
		document.body.dispatchEvent(
			new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: files })
		);
	}, PNG);
	await expect.poll(async () => (await pictures(page)).length).toBe(before + 1);
	return (await pictures(page)).at(-1)!;
}

async function pastePicture(page: Page, x: number, y: number) {
	const at = toScreen(x, y);
	await page.mouse.move(at.x, at.y);
	return pasteAt(page);
}

async function click(page: Page, x: number, y: number, modifiers: 'Shift'[] = []) {
	const at = toScreen(x, y);
	for (const key of modifiers) await page.keyboard.down(key);
	await page.mouse.click(at.x, at.y);
	for (const key of modifiers) await page.keyboard.up(key);
}

async function drag(page: Page, from: [number, number], to: [number, number]) {
	const [a, b] = [toScreen(...from), toScreen(...to)];
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2);
	await page.mouse.move(b.x, b.y);
	await page.mouse.up();
}

test.beforeEach(({ page }) => openGraph(page, STREET));

test('pictures are picked, moved, sized and deleted one by one, and each step can be undone', async ({
	page
}) => {
	const first = await pastePicture(page, -60, 40);
	expect(first).toMatchObject({ x: near(-60), y: near(40), width: 60, aspect: 2 });
	expect(await selected(page)).toEqual([first.id]);
	await expect(panel(page)).toBeVisible();
	const second = await pastePicture(page, 60, 40);
	expect(await selected(page)).toEqual([second.id]);

	await click(page, 0, 120);
	expect(await selected(page)).toEqual([]);
	await expect(panel(page)).toHaveCount(0);
	await click(page, -60, 40);
	expect(await selected(page)).toEqual([first.id]);

	await drag(page, [-60, 40], [-70, 60]);
	let [moved, still] = await pictures(page);
	expect(moved).toMatchObject({ x: near(-70), y: near(60), width: 60 });
	expect(still).toEqual(second);

	// Its south east corner, pulled to twice the size from the one across.
	await drag(page, [-40, 75], [20, 105]);
	[moved, still] = await pictures(page);
	expect(moved.width / 120).toBeCloseTo(1, 1);
	expect(moved.x - moved.width / 2).toEqual(near(-100));
	expect(still).toEqual(second);
	await page.screenshot({ path: 'test-results/pictures.png' });

	await page.keyboard.press('Delete');
	expect(await pictures(page)).toEqual([second]);
	await expect(panel(page)).toHaveCount(0);

	const undo = () => page.keyboard.press('ControlOrMeta+z');
	await undo();
	expect(await pictures(page)).toEqual([moved, second]);
	await undo();
	expect((await pictures(page))[0]).toMatchObject({ x: near(-70), width: 60 });
	await undo();
	expect(await pictures(page)).toEqual([first, second]);
	await undo();
	expect(await pictures(page)).toEqual([first]);
	await undo();
	expect(await pictures(page)).toEqual([]);
	await page.keyboard.press('ControlOrMeta+Shift+z');
	expect(await pictures(page)).toEqual([first]);
});

test('a picture is brought to scale by the length of something in it', async ({ page }) => {
	await pastePicture(page, 0, 40);
	const ruler = page.getByRole('button', { name: 'Set scale…' });
	const readout = page.getByTestId('readout');
	await ruler.click();
	await click(page, -10, 40);
	await click(page, 5, 40);
	await expect(readout).toHaveText(/^1[45]\.\d\d m$/);
	// Either end can be put right, and what has been typed stays.
	await page.keyboard.type('5');
	await drag(page, [5, 40], [10, 40]);
	await expect(readout).toHaveText(/^(19|20)\.\d\d m$/);
	await page.keyboard.press('Enter');
	const [sized] = await pictures(page);
	expect(sized.width).toEqual(near(15));
	// The first mark stays put.
	expect(sized.x).toEqual(near(-10 + 10 / 4));
	await expect(readout).toHaveCount(0);

	// Dragging from one end to the other does as well as clicking both.
	await ruler.click();
	await drag(page, [-14, 40], [-4, 40]);
	await page.keyboard.type('60');
	await page.keyboard.press('Enter');
	expect((await pictures(page))[0].width / 90).toBeCloseTo(1, 1);

	const width = page.getByRole('spinbutton', { name: 'Width' });
	await width.fill('90');
	await width.press('Enter');
	expect((await pictures(page))[0].width).toBeCloseTo(90, 3);
	await expect(page.getByRole('spinbutton', { name: 'Height' })).toHaveValue('45');
	// What cannot be is put back.
	await width.fill('0');
	await width.press('Enter');
	await expect(width).toHaveValue('90');
	// Enter hands the keyboard back to the map.
	await page.keyboard.press('Delete');
	expect(await pictures(page)).toEqual([]);
});

test('the ends being measured show exactly where they were marked in a tilted view', async ({
	page
}) => {
	const tilted = { zoom: 12, targetX: 0, targetZ: 0, azimuth: 0.5, polar: 1 };
	await openGraph(page, STREET, 'model', 'test', tilted);
	await page.mouse.move(640, 360);
	await pasteAt(page);
	await page.getByRole('button', { name: 'Set scale…' }).click();
	const ends = [
		{ x: 560, y: 420 },
		{ x: 700, y: 340 }
	];
	for (const { x, y } of ends) await page.mouse.click(x, y);
	await expect(page.getByTestId('readout')).toBeVisible();
	const shot = (await page.screenshot()).toString('base64');
	const colours = await page.evaluate(
		async ([data, ends]) => {
			const image = await createImageBitmap(
				await (await fetch(`data:image/png;base64,${data}`)).blob()
			);
			const paper = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
			paper.drawImage(image, 0, 0);
			return ends.map(({ x, y }) => [...paper.getImageData(x, y, 1, 1).data.slice(0, 3)]);
		},
		[shot, ends] as const
	);
	// The white middle of each cross, over a picture that is brown.
	for (const colour of colours) expect(Math.min(...colour)).toBeGreaterThan(150);
});

test('a picture is turned from just outside a corner, and sized by it as it lies', async ({
	page
}) => {
	await pastePicture(page, 0, 40);
	const cursor = () => page.locator('canvas').evaluate((canvas) => canvas.style.cursor);
	const over = async (x: number, y: number) => {
		const at = toScreen(x, y);
		await page.mouse.move(at.x, at.y);
		return cursor();
	};
	expect(await over(0, 40)).toBe('move');
	expect(await over(30, 55)).toBe('nwse-resize');
	expect(await over(30, 25)).toBe('nesw-resize');
	expect(await over(38, 63)).toContain('url(');
	expect(await over(80, 40)).toBe('default');

	// A quarter turn: from outside the south east corner to the south west.
	await drag(page, [38, 63], [-23, 78]);
	const [turned] = await pictures(page);
	expect(Math.abs(turned.angle! - 90)).toBeLessThan(1.5);
	expect(turned).toMatchObject({ x: near(0), y: near(40), width: 60 });
	await page.keyboard.press('ControlOrMeta+z');
	expect((await pictures(page))[0].angle ?? 0).toBe(0);
	await click(page, 0, 40);
	await page.keyboard.down('Shift');
	await drag(page, [38, 63], [-23, 78]);
	await page.keyboard.up('Shift');
	expect((await pictures(page))[0].angle).toBe(90);

	// Its corner is at the south west now.
	expect(await over(-15, 70)).toBe('nesw-resize');
	await drag(page, [-15, 70], [-30, 100]);
	const [sized] = await pictures(page);
	expect(sized.width / 90).toBeCloseTo(1, 1);
	expect(sized.angle).toBe(90);
	await expect(page.getByRole('spinbutton', { name: 'Rotation' })).toHaveValue('90');
	await page.screenshot({ path: 'test-results/picture-turned.png' });

	// Escape lets go of a turn half way.
	const [from, to] = [toScreen(-36, 107), toScreen(-50, 0)];
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 3 });
	expect((await pictures(page))[0].angle).not.toBe(90);
	await page.keyboard.press('Escape');
	await page.mouse.up();
	expect(await pictures(page)).toEqual([sized]);
});

test('several pictures move and go together, and roads on them are still picked first', async ({
	page
}) => {
	const under = await pastePicture(page, 0, -60);
	const other = await pastePicture(page, 0, 40);
	await page.keyboard.press('Escape');
	// A box drawn from a picture picks the roads in it and leaves the picture.
	await drag(page, [-28, -74], [28, -47]);
	expect((await editorLook(page)).selection.map((s) => s.id)).toEqual(['segment-0']);
	expect(await pictures(page)).toEqual([under, other]);
	await page.keyboard.press('Escape');
	await click(page, 5, -60);
	expect((await editorLook(page)).selection.map((s) => s.id)).toEqual(['segment-0']);

	await click(page, 0, -73);
	await click(page, 20, 40, ['Shift']);
	expect(await selected(page)).toEqual([under.id, other.id]);
	await expect(panel(page)).toContainText('2 pictures');
	await drag(page, [20, 40], [40, 40]);
	expect((await pictures(page)).map((p) => p.x)).toEqual([near(20), near(20)]);
	await page.keyboard.press('ControlOrMeta+c');
	await page.keyboard.press('Delete');
	expect(await pictures(page)).toEqual([]);
	await page.keyboard.press('ControlOrMeta+v');
	await expect.poll(async () => (await pictures(page)).length).toBe(2);
});

test('a locked picture stays put and lets everything through, until it is double-clicked', async ({
	page
}) => {
	const laid = await pastePicture(page, 0, 40);
	await page.getByRole('button', { name: 'Lock' }).click();
	await expect.poll(() => pictures(page)).toEqual([{ ...laid, locked: true }]);
	await expect(page.getByRole('spinbutton', { name: 'Width' })).toBeDisabled();
	// How it looks can still change.
	await page.getByRole('button', { name: 'Over roads' }).click();
	const still = await pictures(page);
	expect(still).toEqual([{ ...laid, locked: true, over: true, opacity: 0.5 }]);

	await drag(page, [0, 40], [30, 60]);
	expect(await selected(page)).toEqual([]);
	await click(page, 0, 40);
	expect(await selected(page)).toEqual([]);
	await page.getByTitle(/^Bulldoze/).click();
	await click(page, 0, 40);
	await page.keyboard.press('Escape');
	expect(await pictures(page)).toEqual(still);

	const at = toScreen(0, 40);
	await page.mouse.dblclick(at.x, at.y);
	expect(await selected(page)).toEqual([laid.id]);
	await page.keyboard.press('Delete');
	expect(await pictures(page)).toEqual(still);
	await page.getByRole('button', { name: 'Unlock' }).click();
	await drag(page, [0, 40], [20, 40]);
	expect((await pictures(page))[0].x - laid.x).toBeGreaterThan(18);
	await page.keyboard.press('Delete');
	expect(await pictures(page)).toEqual([]);
});

test('pictures are saved with their city, and the bulldozer takes them', async ({ page }) => {
	const laid = await pastePicture(page, 0, 40);
	const bare = await page.locator('canvas').screenshot();
	await page.getByRole('spinbutton', { name: 'Opacity' }).fill('50');
	await page.keyboard.press('Enter');
	await expect
		.poll(async () => (await page.locator('canvas').screenshot()).equals(bare))
		.toBe(false);
	await saveCity(page);
	await page.reload();
	await expect(page.getByText('Idle', { exact: true })).toBeVisible();
	expect(await pictures(page)).toEqual([{ ...laid, opacity: 0.5 }]);

	await page.getByTitle(/^Bulldoze/).click();
	await drag(page, [-20, 40], [20, 45]);
	expect(await pictures(page)).toHaveLength(1);
	await click(page, 0, 40);
	expect(await pictures(page)).toEqual([]);
	expect((await liveGraph(page)).segments).toHaveLength(1);
});
