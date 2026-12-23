import type { CameraState, CityRecord, CitySummary, GraphData, Scenery } from './types';

// A schema bump discards older cities on the next boot.
export const SCHEMA_VERSION = 5;

const INDEX_KEY = 'citynista:cities';
const CURRENT_KEY = 'citynista:current-city';
const cityKey = (id: string) => `citynista:city:${id}`;
const cameraKey = (id: string) => `citynista:cam:${id}`;

type StoredSummary = CitySummary & { version: number };
type StoredCity = CityRecord & { version: number };

const EMPTY_GRAPH: GraphData = { nodes: [], segments: [] };

export const EXAMPLES: CitySummary[] = [
	{ id: 'neighbourhood', name: 'Neighbourhood' },
	{ id: 'palmetto-bay', name: 'Palmetto Bay' },
	{ id: 'lane-workshop', name: 'Lane workshop' },
	{ id: 'overpass', name: 'Overpass' }
];

function slugify(name: string) {
	const slug = name
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	return slug || 'untitled';
}

export class CityStore {
	private index(): StoredSummary[] {
		try {
			const index = JSON.parse(localStorage.getItem(INDEX_KEY) ?? '[]');
			return Array.isArray(index) ? index.filter((c) => typeof c?.id === 'string') : [];
		} catch {
			return [];
		}
	}

	list(): CitySummary[] {
		return this.index().map(({ id, name }) => ({ id, name }));
	}

	prune() {
		const index = this.index();
		const kept = index.filter((c) => c?.version === SCHEMA_VERSION && this.load(c.id));
		for (const c of index) if (!kept.includes(c)) this.removeKeys(c.id);
		if (kept.length !== index.length) this.writeIndex(kept);
	}

	load(id: string): CityRecord | null {
		let city: StoredCity | null = null;
		try {
			city = JSON.parse(localStorage.getItem(cityKey(id)) ?? 'null');
		} catch {
			city = null;
		}
		if (city?.version !== SCHEMA_VERSION) return null;
		const { name, graph, camera, scenery } = city;
		return { id: city.id, name, graph, camera: camera ?? null, scenery };
	}

	// Roll back the record if the index write runs out of storage.
	save(city: CityRecord) {
		const stored: StoredCity = { ...city, version: SCHEMA_VERSION };
		const key = cityKey(city.id);
		const index = this.list();
		const at = index.findIndex((c) => c.id === city.id);
		const indexed = at >= 0 && index[at].name === city.name;
		const before = indexed ? null : localStorage.getItem(key);
		try {
			localStorage.setItem(key, JSON.stringify(stored));
		} catch {
			return false;
		}
		if (indexed) return true;
		if (at >= 0) index[at] = { id: city.id, name: city.name };
		else index.push({ id: city.id, name: city.name });
		if (this.writeIndex(index)) return true;
		if (before === null) this.removeKeys(city.id);
		else {
			try {
				localStorage.setItem(key, before);
			} catch {
				// best-effort: the old record no longer fits
			}
		}
		return false;
	}

	private writeIndex(index: CitySummary[]) {
		const stored: StoredSummary[] = index.map(({ id, name }) => ({
			id,
			name,
			version: SCHEMA_VERSION
		}));
		try {
			localStorage.setItem(INDEX_KEY, JSON.stringify(stored));
			return true;
		} catch {
			return false;
		}
	}

	private removeKeys(id: string) {
		localStorage.removeItem(cityKey(id));
		localStorage.removeItem(cameraKey(id));
	}

	// A rename touches only the name; the stored map stays as last saved.
	rename(id: string, name: string) {
		const city = this.load(id);
		return city ? this.save({ ...city, name }) : false;
	}

	remove(id: string) {
		this.removeKeys(id);
		this.writeIndex(this.list().filter((c) => c.id !== id));
	}

	currentId() {
		return localStorage.getItem(CURRENT_KEY);
	}

	setCurrentId(id: string) {
		try {
			localStorage.setItem(CURRENT_KEY, id);
		} catch {
			// best-effort: a reload then opens another city
		}
	}

	private freeId(name: string) {
		const taken = new Set(this.list().map((c) => c.id));
		const base = slugify(name);
		let id = base;
		let n = 2;
		while (taken.has(id)) id = `${base}-${n++}`;
		return id;
	}

	create(
		name: string,
		graph: GraphData = EMPTY_GRAPH,
		camera: CameraState | null = null,
		scenery?: string
	) {
		const id = this.freeId(name);
		const city: CityRecord = { id, name: id, graph, camera, scenery };
		return this.save(city) ? city : null;
	}

	ensureCurrent() {
		this.prune();
		const id = this.currentId();
		if (id) {
			const current = this.load(id);
			if (current) return { city: current, stored: true };
		}
		const name = this.freeId('untitled');
		const city: CityRecord = { id: name, name, graph: EMPTY_GRAPH, camera: null };
		const stored = this.save(city);
		this.setCurrentId(city.id);
		return { city, stored };
	}
}

export async function loadExample(id: string): Promise<CityRecord | null> {
	const example = EXAMPLES.find((e) => e.id === id);
	if (!example) return null;
	try {
		const response = await fetch(`/examples/${id}.json`);
		if (!response.ok) return null;
		const data = await response.json();
		// A stale example fails loudly rather than drawing wrong.
		if (data?.version !== SCHEMA_VERSION) {
			console.error(`Example ${id} is version ${data?.version}, expected ${SCHEMA_VERSION}`);
			return null;
		}
		const graph: GraphData = data?.graph;
		const camera: CameraState | null = data?.camera ?? null;
		if (!Array.isArray(graph?.nodes) || !Array.isArray(graph?.segments)) return null;
		return { id, name: example.name, graph, camera, scenery: data.scenery };
	} catch {
		return null;
	}
}

export async function loadScenery(id: string): Promise<Scenery | null> {
	if (!EXAMPLES.some((e) => e.id === id)) return null;
	try {
		const response = await fetch(`/examples/${id}.scenery.json`);
		return response.ok ? await response.json() : null;
	} catch {
		return null;
	}
}
