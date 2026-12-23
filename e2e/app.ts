import { expect, type Page } from '@playwright/test';
import { SCHEMA_VERSION } from '../src/lib/core/city-store';
import { shownAt } from '../src/lib/core/road-line';
import type { CameraState, GraphData, LaneRef } from '../src/lib/core/types';
import type { Measure } from '../src/lib/core/measure';
import type { HandleRef } from '../src/lib/editor.svelte';
import type { HandleState } from '../src/lib/rendering/editor-palette';
import type { Hint } from '../src/lib/modes/types';
import type { Place } from '../src/lib/road-model/model';
import { nodeOf, readScene, segmentOf } from '../unit/model';

export type Pt = { x: number; y: number };

// Houses and trees are beside the point of most tests, and slow to draw
// without a graphics card.
export const bare = (page: Page) =>
	page.addInitScript(() => {
		if (!localStorage.getItem('citynista:surroundings'))
			localStorage.setItem('citynista:surroundings', '0');
	});

export async function openEditor(page: Page, query = 'topdown&model', city = 'untitled') {
	await bare(page);
	await page.goto(`/?${query}`);
	await expect(page.getByTestId('city-name')).toHaveText(city);
}

export async function openScene(page: Page, name: string, query = 'topdown&model') {
	await openGraph(page, readScene(name), query, name);
}

// Boots the editor on a graph stored as the only city, at the current schema
// version, the way a city of your own would boot: through `camera` when given
// (and the query leaves out `topdown`).
export async function openGraph(
	page: Page,
	graph: GraphData,
	query = 'topdown&model',
	id = 'test',
	camera: CameraState | null = null
) {
	// Any same-origin page that doesn't boot the editor, so nothing saves first.
	await page.goto('/robots.txt');
	await page.evaluate(
		({ id, graph, camera, version }) => {
			localStorage.clear();
			localStorage.setItem(
				`citynista:city:${id}`,
				JSON.stringify({ id, name: id, graph, camera, version })
			);
			localStorage.setItem('citynista:cities', JSON.stringify([{ id, name: id, version }]));
			localStorage.setItem('citynista:current-city', id);
		},
		{ id, graph, camera, version: SCHEMA_VERSION }
	);
	await openEditor(page, query, id);
}

export async function saveCity(page: Page) {
	await page.keyboard.press('ControlOrMeta+s');
	await expect(page.getByLabel('Unsaved changes')).toHaveCount(0);
}

export const liveGraph = (page: Page) =>
	page.evaluate(() => (window as Window & { __graph?: () => GraphData }).__graph!());
export const ghostGraph = (page: Page) =>
	page.evaluate(() => (window as unknown as { __ghostGraph: () => GraphData }).__ghostGraph());
export const roadModel = (page: Page) =>
	page.evaluate(() => (window as Window & { __roadModel?: () => Place }).__roadModel?.());

// Screen pixels per metre at the top-down camera at zoom 1, in the 1280×720
// viewport.
export const PX_PER_M = 720 / 500;

export const screenAt =
	(zoom = 1, centre: Pt = { x: 0, y: 0 }) =>
	(x: number, y: number) => ({
		x: 640 + (x - centre.x) * PX_PER_M * zoom,
		y: 360 + (y - centre.y) * PX_PER_M * zoom
	});
export const toScreen = screenAt();

export interface EditorLook {
	lane: number | null;
	handle: { ref: HandleRef; state: HandleState } | null;
	guides: [Pt, Pt][];
	offsetGuides: Pt[][];
	nodes: { id: string; tone: string }[];
	crosswalks: { key: string; tone: string }[];
	preview: { band: Pt[] | null; blocked: boolean } | null;
	loose: string[];
	selection: { id: string; from: Pt; to: Pt; guide: Pt[] }[];
	refused: string[];
	movements: { from: LaneRef; to: LaneRef }[];
	hints: Hint[];
	readout: Measure[];
	joined: { id: string; lanes: string[] }[];
}
export const editorLook = (page: Page) =>
	page.evaluate(() => (window as unknown as { __editorLook: () => EditorLook }).__editorLook());

export async function dragOffset(
	page: Page,
	view: (x: number, y: number) => Pt,
	road: string,
	by: number,
	snap = false
) {
	const graph = await liveGraph(page);
	const s = segmentOf(graph, road);
	const shifted = { ...s, offsetStart: s.offsetStart ?? 0, offsetEnd: s.offsetEnd ?? 0 };
	const [a, b] = [nodeOf(graph, s.startNodeId), nodeOf(graph, s.endNodeId)];
	const on = shownAt(shifted, a, b, 0.6).point;
	const middle = view(on.x, on.y);
	await page.mouse.click(middle.x, middle.y);
	await expect(page.locator('aside')).toBeVisible();
	const { point, normal } = shownAt(shifted, a, b, 0.25);
	const from = view(point.x, point.y);
	const to = view(point.x + normal.x * by, point.y + normal.y * by);
	if (snap) await page.keyboard.down('Shift');
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 8 });
	await page.mouse.up();
	if (snap) await page.keyboard.up('Shift');
	await page.keyboard.press('Escape');
}

export async function expectSelectMode(page: Page) {
	const nav = page.locator('nav');
	await expect(nav.locator('button[aria-label][aria-pressed="true"]')).toHaveCount(0);
	await expect(nav.getByTitle(/^Split/)).toHaveAttribute('aria-pressed', 'false');
	await expect(nav.getByTitle(/^Bulldoze/)).toHaveAttribute('aria-pressed', 'false');
}
