import * as THREE from 'three';
import { nearest } from '../geometry/alignment';
import { bounds, type Box } from '../geometry/bounds';
import type { RoadDescription } from '../road-model/description';
import type { Drawing } from '../road-model/drawing';
import { dist, mix, offsetPoint } from '../road-model/geometry';
import { isDrive, isWalk, type Pt, type Road } from '../road-model/model';
import { chance, nameChance } from './chance';
import { foliage, foliageMaterial, SPECIES, type Species } from './foliage';
import { alongEdge } from './frontage';
import { takeTiles } from './unfolding';

// The map is planted one tile at a time, so an edit replants only what it touches.
const TILE = 200;
// Open blocks are planted this far from a street and no further.
const REACH = 90;
// From a trunk to the edge of any street it doesn't belong to.
const CLEAR = 2.6;

const MEDIAN = { spacing: 12, width: 1.4 };
// Street trees stand just behind the sidewalk, clear of the corners.
const ROW = { spacing: 13, back: 2.4, corner: 9, lanes: 4 };
// Lamps stand at the back of the sidewalk, on alternate sides of a street.
const LAMP = { spacing: 38, back: 0.35, corner: 6 };
const GROVE = { cell: 62, share: 0.5, clear: 11, spacing: 5.4 };
const WOOD = { cell: 8.6 };
// Room for the bank beside a raised road.
const BANK_ROOM = 9;

// What besides the streets decides where a tree can stand.
export interface Land {
	// Water, or paved.
	bare(p: Pt): boolean;
	wooded(p: Pt): boolean;
	// Boxes round the woods, which are planted however far from a street.
	woods: Box[];
	built(p: Pt, margin: number): boolean;
	// Boxes round the houses, whose yards get trees of their own.
	houses: Box[];
	// Where shrubs stand against their walls.
	beds: Pt[];
}

const grown = (b: Box, by: number) => ({
	x0: b.x0 - by,
	y0: b.y0 - by,
	x1: b.x1 + by,
	y1: b.y1 + by
});
function tilesOf(b: Box) {
	const keys: string[] = [];
	for (let i = Math.floor(b.x0 / TILE); i * TILE <= b.x1; i++)
		for (let j = Math.floor(b.y0 / TILE); j * TILE <= b.y1; j++) keys.push(`${i},${j}`);
	return keys;
}
const distanceTo = (b: Box, { x, y }: Pt) =>
	Math.hypot(Math.max(b.x0 - x, 0, x - b.x1), Math.max(b.y0 - y, 0, y - b.y1));

// Pixels a tree must stand on screen to earn its trunk and every leaf, and to
// be told apart from its neighbours.
const DETAILED = 26;
const DISTINCT = 7;
// Smaller than this they only shimmer. The ground under a wood is tinted for it.
const VISIBLE = 1.6;

// How tall each kind stands, roughly.
const TALL: Record<Species, number> = { oak: 6, street: 6, palm: 6, lamp: 6, shrub: 1.5 };
const BED = 1.4;

interface Planted {
	road: Road;
	drawn?: RoadDescription;
	box: Box;
	half: number;
	raised: boolean;
	tiles: string[];
}

interface Stand {
	mesh: THREE.InstancedMesh;
	species: Species;
	trees: number;
}

interface Tile {
	roads: Set<Planted>;
	stands: Stand[];
}

type Spot = Pt & { size: number; species: Species; turn?: number };

export class TreeRenderer {
	private geometry = foliage();
	private material = foliageMaterial();
	private planted = new Map<string, Planted>();
	private tiles = new Map<string, Tile>();
	private land: Land | null = null;
	private yards = new Map<string, Box[]>();
	private beds = new Map<string, Pt[]>();
	private forest = new Set<string>();
	private stale = new Set<string>();

	readonly group = new THREE.Group();

	constructor(scene: THREE.Scene) {
		scene.add(this.group);
	}

	settle(land: Land | null) {
		this.clear();
		this.land = land;
		this.yards.clear();
		this.beds.clear();
		this.forest.clear();
		for (const box of land?.woods ?? []) for (const key of tilesOf(box)) this.forest.add(key);
		for (const house of land?.houses ?? []) {
			const key = `${Math.floor((house.x0 + house.x1) / 2 / TILE)},${Math.floor((house.y0 + house.y1) / 2 / TILE)}`;
			const list = this.yards.get(key);
			if (list) list.push(house);
			else this.yards.set(key, [house]);
		}
		for (const p of land?.beds ?? []) {
			const key = `${Math.floor(p.x / TILE)},${Math.floor(p.y / TILE)}`;
			const list = this.beds.get(key);
			if (list) list.push(p);
			else this.beds.set(key, [p]);
		}
	}

	// Replants the ground round the streets that changed. With a `view`, a town
	// of it is spread over several calls: true while there is more to do.
	update(drawing: Drawing, view?: Pt) {
		const { stale } = this;
		for (const key of this.forest)
			if (!this.tiles.has(key)) {
				this.tiles.set(key, { roads: new Set(), stands: [] });
				stale.add(key);
			}
		const forget = (id: string, { tiles }: Planted) => {
			const known = this.planted.get(id)!;
			for (const key of tiles) {
				this.tiles.get(key)!.roads.delete(known);
				stale.add(key);
			}
			this.planted.delete(id);
		};
		for (const [id, known] of this.planted) if (!drawing.roadsById.has(id)) forget(id, known);
		for (const [id, road] of drawing.roadsById) {
			const drawn = drawing.road(id);
			const known = this.planted.get(id);
			if (known?.road === road && known.drawn === drawn) continue;
			if (known) forget(id, known);
			const raised = !!(road.elevated || road.sloped);
			const half =
				road.lanes.reduce((sum, lane) => sum + lane.width, 0) / 2 +
				Math.max(
					Math.abs(road.offset),
					Math.abs(road.offset + (road.lean ?? 0) * road.path.length)
				) +
				(raised ? BANK_ROOM : 0);
			const { a, b, c } = road.path.curve;
			const box = grown(bounds([a, b, c ?? a]), half);
			const around = grown(box, REACH);
			const next: Planted = { road, drawn, box, half, raised, tiles: [] };
			for (const key of tilesOf(around)) {
				let tile = this.tiles.get(key);
				if (!tile) this.tiles.set(key, (tile = { roads: new Set(), stands: [] }));
				tile.roads.add(next);
				next.tiles.push(key);
				stale.add(key);
			}
			this.planted.set(id, next);
		}
		return takeTiles(stale, TILE, view, (key) => {
			const tile = this.tiles.get(key)!;
			this.uproot(tile);
			if (tile.roads.size || this.forest.has(key))
				tile.stands = this.stand(this.plant(key, [...tile.roads]));
			else this.tiles.delete(key);
		});
	}

	// Spend triangles only on trees near enough to show them.
	detail(camera: THREE.PerspectiveCamera, screenHeight: number) {
		const across = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
		for (const { stands } of this.tiles.values())
			for (const { mesh, species, trees } of stands) {
				if (!mesh.boundingSphere) mesh.computeBoundingSphere();
				const { center, radius } = mesh.boundingSphere!;
				const distance = Math.max(1, camera.position.distanceTo(center) - radius);
				const pixels = (TALL[species] * screenHeight) / (across * distance);
				mesh.visible = pixels > VISIBLE;
				mesh.geometry = this.geometry[species][pixels > DETAILED ? 'near' : 'far'];
				mesh.count = Math.ceil(trees * Math.min(1, Math.max(0.3, pixels / DISTINCT)));
			}
	}

	private plant(key: string, roads: Planted[]) {
		const [x0, y0] = key.split(',').map((n) => Number(n) * TILE);
		const { land } = this;
		const spots: Spot[] = [];
		const here = ({ x, y }: Pt) => x >= x0 && x < x0 + TILE && y >= y0 && y < y0 + TILE;
		// The gap to the nearest street but its own, looking no further than `far`.
		const gap = (p: Pt, far: number, own?: Planted) => {
			let least = far;
			for (const other of roads) {
				if (other === own || distanceTo(other.box, p) > least) continue;
				const { distance } = nearest(other.road.path.curve, p.x, p.y);
				least = Math.min(least, distance - other.half);
				if (least < 0) return least;
			}
			return least;
		};
		const open = (p: Pt, room: number) => !land?.bare(p) && !land?.built(p, room);
		const put = (p: Pt, species: Species, size: number, room: number, own?: Planted) => {
			if (here(p) && open(p, room) && gap(p, CLEAR, own) >= CLEAR)
				spots.push({ ...p, species, size });
		};

		const light = (p: Pt, turn: number, own: Planted) => {
			if (open(p, 0.3) && gap(p, CLEAR, own) > 0.2)
				spots.push({ ...p, turn, species: 'lamp', size: 1 });
		};
		for (const own of roads) this.plantStreet(own, here, put, light);

		for (const [k, box] of (this.yards.get(key) ?? []).entries()) {
			const middle = { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 };
			const out = Math.hypot(box.x1 - box.x0, box.y1 - box.y0) / 2;
			const seed = (salt: number) => chance(middle.x * 10, middle.y * 10 + k, salt);
			const count = 2 + Math.floor(3 * seed(20));
			for (let i = 0; i < count; i++) {
				const turn = (i / count + 0.6 * seed(21 + i)) * Math.PI * 2;
				const reach = out * (0.75 + 0.35 * seed(31 + i)) + 2;
				const p = { x: middle.x + Math.cos(turn) * reach, y: middle.y + Math.sin(turn) * reach };
				const pick = seed(41 + i);
				const species = pick < 0.3 ? 'oak' : pick < 0.72 ? 'street' : 'palm';
				put(p, species, 0.75 + 0.35 * seed(51 + i), species === 'oak' ? 2.6 : 1.4);
			}
		}

		// Only against a wall that still stands, and off its neighbour's drive.
		for (const p of this.beds.get(key) ?? [])
			if (land?.built(p, BED) && open(p, 0.4))
				spots.push({ ...p, species: 'shrub', size: 0.85 + 0.4 * chance(p.x * 100, p.y * 100, 5) });

		if (land)
			for (const { p, seed } of grid(x0, y0, WOOD.cell)) {
				if (!land.wooded(p)) continue;
				put(p, seed(3) < 0.72 ? 'oak' : 'street', 0.75 + 0.5 * seed(4), 2);
			}

		// With no houses to stand among, open ground gets a grove here and there.
		if (!land?.houses.length)
			for (const { p, seed } of grid(x0 - TILE / 2, y0 - TILE / 2, GROVE.cell, TILE * 2)) {
				if (seed(3) > GROVE.share) continue;
				const count = 3 + Math.floor(7 * seed(4));
				const species: Species = seed(5) < 0.7 ? 'oak' : 'street';
				for (let i = 0; i < count; i++) {
					// A sunflower spiral: close, even, and never in rows.
					const reach = GROVE.spacing * Math.sqrt(i + 0.3) * 0.9;
					const turn = i * 2.39996 + seed(6) * 6;
					const q = { x: p.x + Math.cos(turn) * reach, y: p.y + Math.sin(turn) * reach };
					if (!here(q) || land?.wooded(q)) continue;
					const room = gap(q, REACH);
					if (room < GROVE.clear || room >= REACH || !open(q, 2)) continue;
					const wobble = chance(q.x * 100, q.y * 100, 7);
					spots.push({ ...q, species, size: (i ? 0.72 : 1) + 0.3 * wobble });
				}
			}
		return spots;
	}

	private plantStreet(
		own: Planted,
		here: (p: Pt) => boolean,
		put: (p: Pt, species: Species, size: number, room: number, own: Planted) => void,
		light: (p: Pt, turn: number, own: Planted) => void
	) {
		const { road, drawn } = own;
		if (!drawn?.edges.length || own.raised) return;
		const { along, edges } = drawn;
		const length = along[along.length - 1];
		// One kind of tree for the whole street, whatever pieces it is cut into.
		const name = road.alignmentId ?? road.id;
		const line = (points: Pt[], other: Pt[], from: number, to: number, spacing: number) => {
			const found: { p: Pt; across: Pt; wide: number }[] = [];
			const count = Math.floor((to - from) / spacing);
			let r = 1;
			for (let i = 0; i <= count; i++) {
				const s = (from + to - count * spacing) / 2 + i * spacing;
				if (s < 0 || s > length) continue;
				while (r < along.length - 1 && along[r] < s) r++;
				const f = (s - along[r - 1]) / (along[r] - along[r - 1] || 1);
				const [a, b] = [mix(points[r - 1], points[r], f), mix(other[r - 1], other[r], f)];
				const wide = dist(a, b);
				const across = { x: (a.x - b.x) / (wide || 1), y: (a.y - b.y) / (wide || 1) };
				found.push({ p: a, across, wide });
			}
			return found;
		};
		const size = (p: Pt, base: number) => base + 0.18 * chance(p.x * 100, p.y * 100, 4);
		let shaded = false;
		for (const [k, lane] of road.lanes.entries()) {
			if (lane.role !== 'buffer' || lane.material !== 'grass' || lane.width < MEDIAN.width)
				continue;
			shaded = true;
			const species = lane.width < 3 || nameChance(name, 2) < 0.6 ? 'palm' : 'street';
			for (const { p, across, wide } of line(edges[k], edges[k + 1], 4, length - 4, MEDIAN.spacing))
				if (wide >= MEDIAN.width) {
					const q = offsetPoint(p, across, -wide / 2);
					if (here(q)) put(q, species, size(q, 0.85), 0, own);
				}
		}
		const drives = road.lanes.filter(isDrive).length;
		if (drives && road.lanes.some(isWalk))
			for (const [k, side] of (['left', 'right'] as const).entries())
				for (const [i, { p, out }] of alongEdge(drawn, side, LAMP.corner, LAMP.spacing).entries()) {
					const q = offsetPoint(p, out, LAMP.back);
					// Its arm points back across the street.
					if (i % 2 === k && here(q)) light(q, Math.atan2(out.x, out.y), own);
				}
		if (shaded || !drives || drives > ROW.lanes) return;
		const species = nameChance(name, 1) < 0.75 ? 'street' : 'palm';
		for (const [side, outer] of [
			['left', road.lanes[0]],
			['right', road.lanes[road.lanes.length - 1]]
		] as const) {
			if (!isWalk(outer)) continue;
			for (const { p, out } of alongEdge(drawn, side, ROW.corner, ROW.spacing)) {
				const q = offsetPoint(p, out, ROW.back);
				// A gap now and then, where a driveway would be.
				if (here(q) && chance(q.x * 10, q.y * 10, 8) > 0.14) put(q, species, size(q, 0.86), 1, own);
			}
		}
	}

	private stand(spots: Spot[]) {
		// In no order, so drawing only the first of them thins a wood evenly.
		const order = ({ x, y }: Pt) => chance(x * 100, y * 100, 10);
		spots.sort((a, b) => order(a) - order(b));
		return SPECIES.flatMap((species): Stand[] => {
			const list = spots.filter((spot) => spot.species === species);
			if (!list.length) return [];
			const mesh = new THREE.InstancedMesh(this.geometry[species].near, this.material, list.length);
			const [matrix, turn, tint] = [new THREE.Matrix4(), new THREE.Matrix4(), new THREE.Color()];
			for (const [k, { x, y, size, turn: way }] of list.entries()) {
				if (way !== undefined) {
					mesh.setMatrixAt(k, turn.makeRotationY(way).setPosition(x, 0, y));
					mesh.setColorAt(k, tint.setRGB(1, 1, 1));
					continue;
				}
				const seed = (salt: number) => chance(x * 100, y * 100, salt);
				matrix.makeScale(size, size * (0.92 + 0.2 * seed(6)), size);
				matrix.premultiply(turn.makeRotationY(seed(7) * Math.PI * 2)).setPosition(x, 0, y);
				mesh.setMatrixAt(k, matrix);
				const shade = 0.9 + 0.2 * seed(8);
				mesh.setColorAt(k, tint.setRGB(shade * (0.95 + 0.14 * seed(9)), shade, shade * 0.94));
			}
			mesh.castShadow = mesh.receiveShadow = true;
			mesh.name = 'trees';
			// Trees are scenery. The pointer reaches the road behind them.
			mesh.raycast = () => {};
			this.group.add(mesh);
			return [{ mesh, species, trees: list.length }];
		});
	}

	private uproot(tile: Tile) {
		for (const { mesh } of tile.stands) {
			mesh.removeFromParent();
			mesh.dispose();
		}
		tile.stands = [];
	}

	clear() {
		for (const tile of this.tiles.values()) this.uproot(tile);
		this.tiles.clear();
		this.stale.clear();
		this.planted.clear();
	}

	destroy() {
		this.clear();
		this.group.removeFromParent();
		for (const { near, far } of Object.values(this.geometry)) {
			near.dispose();
			far.dispose();
		}
		this.material.map?.dispose();
		this.material.dispose();
	}
}

// Jittered cells whose origin is the map's, so neighbouring tiles agree on them.
function* grid(x0: number, y0: number, cell: number, size = TILE) {
	for (let u = Math.floor(x0 / cell); u * cell < x0 + size; u++)
		for (let v = Math.floor(y0 / cell); v * cell < y0 + size; v++) {
			const seed = (salt: number) => chance(u, v, salt);
			yield {
				p: { x: (u + 0.15 + 0.7 * seed(1)) * cell, y: (v + 0.15 + 0.7 * seed(2)) * cell },
				seed
			};
		}
}
