import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { SCHEMA_VERSION } from '../src/lib/core/city-store';
import { bare, liveGraph, openEditor, openScene, toScreen } from './app';
import { readScene } from '../unit/model';

const EXAMPLE = JSON.parse(readFileSync('static/examples/neighbourhood.json', 'utf8'));
const EXAMPLE_SEGMENTS: number = EXAMPLE.graph.segments.length;

const TOP_STREET_STUB = toScreen(-240, -180);

const storedCity = (page: Page, id: string) =>
	page.evaluate((id) => {
		const raw = localStorage.getItem(`citynista:city:${id}`);
		return raw ? JSON.parse(raw) : null;
	}, id);

async function bulldozeStub(page: Page) {
	// The city menu blocks canvas input until its closing animation finishes.
	await page.locator('canvas').click({ position: TOP_STREET_STUB });
}

const cityBar = (page: Page) => page.getByRole('toolbar', { name: 'Cities' });

async function menuItem(page: Page, name: string) {
	await cityBar(page).getByLabel('City menu').click();
	await page.getByRole('menuitem', { name, exact: true }).click();
}

const storedIndex = (page: Page) =>
	page.evaluate(() => JSON.parse(localStorage.getItem('citynista:cities') ?? '[]'));

test.describe('Cities', () => {
	test('cities saved with another schema version, or none, are ignored and cleared', async ({
		page
	}) => {
		const graph = readScene('median-corner');
		await page.goto('/robots.txt');
		await page.evaluate(
			({ graph, version }) => {
				const entries = [
					{ id: 'current', version },
					{ id: 'unversioned' },
					{ id: 'newer', version: version + 1 },
					{ id: 'old-record', version }
				].map((e) => ({ ...e, name: e.id }));
				localStorage.setItem('citynista:cities', JSON.stringify(entries));
				for (const entry of entries) {
					const record = { ...entry, graph, camera: null };
					if (entry.id === 'old-record') record.version = version - 1;
					localStorage.setItem('citynista:city:' + entry.id, JSON.stringify(record));
				}
				localStorage.setItem('citynista:cam:unversioned', '{}');
				localStorage.setItem('citynista:current-city', 'current');
			},
			{ graph, version: SCHEMA_VERSION }
		);
		await openEditor(page, 'topdown&model', 'current');

		const loaded = await liveGraph(page);
		expect(loaded.nodes).toMatchObject(graph.nodes);
		expect(loaded.segments).toMatchObject(graph.segments);
		expect((await storedCity(page, 'current')).graph).toEqual(graph);

		await cityBar(page).getByLabel('City menu').click();
		for (const id of ['unversioned', 'newer', 'old-record'])
			await expect(page.getByRole('menuitem', { name: id, exact: true })).toHaveCount(0);
		await page.keyboard.press('Escape');
		expect(await storedIndex(page)).toEqual([
			{ id: 'current', name: 'current', version: SCHEMA_VERSION }
		]);
		const left = await page.evaluate(() =>
			Object.keys(localStorage).filter((k) => k.startsWith('citynista:'))
		);
		expect(left.sort()).toEqual([
			'citynista:cities',
			'citynista:city:current',
			'citynista:current-city',
			'citynista:surroundings'
		]);
	});

	test('a stale current city boots a fresh empty one instead', async ({ page }) => {
		await page.goto('/robots.txt');
		await page.evaluate((graph) => {
			localStorage.clear();
			localStorage.setItem('citynista:cities', JSON.stringify([{ id: 'old', name: 'old' }]));
			localStorage.setItem(
				'citynista:city:old',
				JSON.stringify({ id: 'old', name: 'old', graph, camera: null })
			);
			localStorage.setItem('citynista:current-city', 'old');
		}, readScene('median-corner'));
		await openEditor(page);
		expect(await storedCity(page, 'old')).toBeNull();
		expect((await storedCity(page, 'untitled')).graph).toEqual({ nodes: [], segments: [] });
	});

	test('an example opens untouched; Save makes a city of your own from it', async ({ page }) => {
		const cities = cityBar(page);
		const saveAs = page.getByRole('dialog');
		await openEditor(page, 'example=neighbourhood&topdown', 'Neighbourhood');
		await expect(cities.getByLabel('Unsaved changes')).toHaveCount(0);

		await cities.getByText('Neighbourhood', { exact: true }).click();
		await expect(page.getByRole('menuitem', { name: 'Rename…' })).toBeDisabled();
		await page.keyboard.press('Escape');
		await expect(cities.getByRole('textbox')).toHaveCount(0);

		await page.getByTitle('Bulldoze (click or drag to demolish)').click();
		await bulldozeStub(page);
		await expect(cities.getByLabel('Unsaved changes')).toBeVisible();
		expect(await storedCity(page, 'neighbourhood')).toBeNull();

		await page.keyboard.press('ControlOrMeta+s');
		await expect(saveAs.getByRole('textbox')).toHaveValue('Neighbourhood');
		await saveAs.getByRole('button', { name: 'Save' }).click();
		await expect(cities.getByLabel('Unsaved changes')).toHaveCount(0);
		expect((await storedCity(page, 'neighbourhood')).graph.segments.length).toBe(
			EXAMPLE_SEGMENTS - 1
		);
		expect(await page.evaluate(() => localStorage.getItem('citynista:current-city'))).toBe(
			'neighbourhood'
		);
		await expect(cities.getByText('neighbourhood', { exact: true })).toBeVisible();

		await menuItem(page, 'Neighbourhood');
		await expect(cities.getByText('Neighbourhood', { exact: true })).toBeVisible();
		await bulldozeStub(page);
		await page.keyboard.press('ControlOrMeta+s');
		await saveAs.getByRole('button', { name: 'Save' }).click();
		await expect(cities.getByLabel('Unsaved changes')).toHaveCount(0);
		expect((await storedCity(page, 'neighbourhood-2')).graph.segments.length).toBe(
			EXAMPLE_SEGMENTS - 1
		);
		expect((await storedCity(page, 'neighbourhood')).graph.segments.length).toBe(
			EXAMPLE_SEGMENTS - 1
		);
	});

	test('a map credit stays with a saved copy, and only with that city', async ({ page }) => {
		// A whole town takes a while to draw without a graphics card.
		test.slow();
		const drawn = { timeout: 30_000 };
		const credit = page.getByRole('link', { name: '© OpenStreetMap contributors' });
		const cities = cityBar(page);
		// Close in, where drawing a whole town costs least.
		const close = 'cam=-1186,843,8';
		await bare(page);
		await page.goto(`/?example=palmetto-bay&${close}`);
		await expect(credit).toBeVisible(drawn);
		await page.screenshot({ path: 'test-results/palmetto-bay.png' });
		await menuItem(page, 'Duplicate…');
		await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
		await expect(cities.getByTestId('city-name')).toHaveText('palmetto-bay', drawn);
		await page.goto(`/?${close}`);
		await expect(cities.getByTestId('city-name')).toHaveText('palmetto-bay', drawn);
		await expect(credit).toBeVisible(drawn);
		expect((await storedCity(page, 'palmetto-bay')).scenery).toBe('palmetto-bay');

		// Scenery that arrives after another city has opened is not for that one.
		await menuItem(page, 'Neighbourhood');
		await expect(credit).toHaveCount(0);
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		await page.route('**/palmetto-bay.scenery.json', async (route) => {
			await held;
			await route.continue();
		});
		await menuItem(page, 'Palmetto Bay');
		await expect(cities.getByTestId('city-name')).toHaveText('Palmetto Bay', drawn);
		await menuItem(page, 'Neighbourhood');
		await expect(cities.getByTestId('city-name')).toHaveText('Neighbourhood');
		const arrived = page.waitForResponse('**/palmetto-bay.scenery.json');
		release();
		await (await arrived).finished();
		await page.evaluate(async () => {
			for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);
		});
		await expect(credit).toHaveCount(0);
	});

	test('renaming the current city is stored at once; Escape and empty names cancel', async ({
		page
	}) => {
		await openScene(page, 'median-corner');
		const cities = cityBar(page);
		const name = cities.getByTestId('city-name');
		const input = cities.getByRole('textbox', { name: 'City name' });
		await expect(name).toHaveText('median-corner');

		await menuItem(page, 'Rename…');
		await expect(input).toBeFocused();
		await input.fill('Downtown');
		await input.press('Escape');
		await expect(input).toHaveCount(0);
		await expect(name).toHaveText('median-corner');

		await menuItem(page, 'Rename…');
		await expect(input).toBeFocused();
		await input.fill('  ');
		await input.press('Enter');
		await expect(name).toHaveText('median-corner');

		await page.getByRole('button', { name: 'Street' }).click();
		await page.mouse.click(300, 500);
		await page.mouse.click(700, 500);
		await page.keyboard.press('Escape');
		await page.keyboard.press('Escape');
		await expect(cities.getByLabel('Unsaved changes')).toBeVisible();

		await menuItem(page, 'Rename…');
		await expect(input).toBeFocused();
		await input.fill('Downtown');
		await input.press('Enter');
		await expect(name).toHaveText('Downtown');
		await expect(cities.getByLabel('Unsaved changes')).toBeVisible();

		page.once('dialog', (dialog) => dialog.accept());
		await page.reload();
		await expect(name).toHaveText('Downtown');
		expect(await storedIndex(page)).toEqual([
			{ id: 'median-corner', name: 'Downtown', version: SCHEMA_VERSION }
		]);
		expect((await storedCity(page, 'median-corner')).graph.segments).toHaveLength(2);
	});

	test('Duplicate saves the map, unsaved edits included, as a second city', async ({ page }) => {
		await openScene(page, 'median-corner');
		const cities = cityBar(page);
		const dialog = page.getByRole('dialog');

		await page.getByRole('button', { name: 'Street' }).click();
		await page.mouse.click(300, 500);
		await page.mouse.click(700, 500);
		await page.keyboard.press('Escape');
		await page.keyboard.press('Escape');

		await menuItem(page, 'Duplicate…');
		await expect(dialog.getByRole('textbox')).toHaveValue('median-corner');
		await dialog.getByRole('textbox').fill('copy');
		await dialog.getByRole('button', { name: 'Save' }).click();
		await expect(cities.getByTestId('city-name')).toHaveText('copy');
		await expect(cities.getByLabel('Unsaved changes')).toHaveCount(0);

		expect(await storedIndex(page)).toEqual([
			{ id: 'median-corner', name: 'median-corner', version: SCHEMA_VERSION },
			{ id: 'copy', name: 'copy', version: SCHEMA_VERSION }
		]);
		expect((await storedCity(page, 'copy')).graph.segments).toHaveLength(3);
		expect((await storedCity(page, 'median-corner')).graph.segments).toHaveLength(2);
	});

	test('New, Open and Delete work from the city menu', async ({ page }) => {
		await openScene(page, 'median-corner');
		const name = cityBar(page).getByTestId('city-name');
		const dialog = page.getByRole('dialog');

		const road = toScreen(-75, 0);
		await page.mouse.click(road.x, road.y);
		await expect(page.locator('aside')).toBeVisible();
		await cityBar(page).getByLabel('City menu').click();
		await expect(
			page.getByRole('menuitem').filter({ hasText: /median-corner|Neighbourhood/ })
		).toHaveText(['median-corner', 'Neighbourhood']);
		await page.screenshot({ path: 'test-results/city-menu.png' });
		await page.getByRole('menuitem', { name: 'New city…' }).click();
		await dialog.getByRole('textbox').fill('fresh');
		await dialog.getByRole('button', { name: 'Create' }).click();
		await expect(name).toHaveText('fresh');

		await menuItem(page, 'median-corner');
		await expect(name).toHaveText('median-corner');

		await menuItem(page, 'Delete this city');
		await expect(name).toHaveText('fresh');
		expect(await storedIndex(page)).toEqual([
			{ id: 'fresh', name: 'fresh', version: SCHEMA_VERSION }
		]);
		expect(await storedCity(page, 'median-corner')).toBeNull();
	});
});
