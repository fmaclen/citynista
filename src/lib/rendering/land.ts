import type { Building, Scenery } from '../core/types';
import type { Box } from '../geometry/bounds';
import type { Pt } from '../road-model/model';
import type { Land } from './trees';

const BAND = 20;

// Ground enclosed by a set of rings, holes included. Edges are filed by the
// bands they cross, so asking about a point reads only the few beside it.
export class Region {
	private bands = new Map<number, number[]>();

	constructor(rings: Pt[][]) {
		for (const ring of rings)
			for (const [i, a] of ring.entries()) {
				const b = ring[(i + 1) % ring.length];
				if (a.y === b.y) continue;
				const [low, high] = a.y < b.y ? [a, b] : [b, a];
				for (let k = Math.floor(low.y / BAND); k * BAND < high.y; k++) {
					let band = this.bands.get(k);
					if (!band) this.bands.set(k, (band = []));
					band.push(low.x, low.y, high.x, high.y);
				}
			}
	}

	has = ({ x, y }: Pt) => {
		const band = this.bands.get(Math.floor(y / BAND));
		let within = false;
		for (let i = 0; band && i < band.length; i += 4) {
			const [y0, y1] = [band[i + 1], band[i + 3]];
			if (y < y0 || y >= y1) continue;
			if (band[i] + ((y - y0) / (y1 - y0)) * (band[i + 2] - band[i]) > x) within = !within;
		}
		return within;
	};
}

const CELL = 40;

// Finds the buildings near a point by the cells their boxes touch.
export class Footprints {
	readonly boxes: Box[];
	private cells = new Map<string, number[]>();

	constructor(buildings: Building[]) {
		this.boxes = buildings.map((building) => {
			const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
			for (let i = 2; i < building.length; i += 2) {
				box.x0 = Math.min(box.x0, building[i]);
				box.x1 = Math.max(box.x1, building[i]);
				box.y0 = Math.min(box.y0, building[i + 1]);
				box.y1 = Math.max(box.y1, building[i + 1]);
			}
			return box;
		});
		for (const [k, { x0, y0, x1, y1 }] of this.boxes.entries())
			for (let i = Math.floor(x0 / CELL); i * CELL <= x1; i++)
				for (let j = Math.floor(y0 / CELL); j * CELL <= y1; j++) {
					const key = `${i},${j}`;
					const cell = this.cells.get(key);
					if (cell) cell.push(k);
					else this.cells.set(key, [k]);
				}
	}

	near(p: Pt, margin: number) {
		for (let i = Math.floor((p.x - margin) / CELL); i * CELL <= p.x + margin; i++)
			for (let j = Math.floor((p.y - margin) / CELL); j * CELL <= p.y + margin; j++)
				for (const k of this.cells.get(`${i},${j}`) ?? []) {
					const { x0, y0, x1, y1 } = this.boxes[k];
					if (p.x > x0 - margin && p.x < x1 + margin && p.y > y0 - margin && p.y < y1 + margin)
						return true;
				}
		return false;
	}
}

export function landOf({ parks, buildings }: Scenery, shore: Pt[][]): Land {
	const water = new Region(shore);
	const woods = new Region(parks.filter((park) => park.wooded).flatMap((park) => park.rings));
	const footprints = new Footprints(buildings);
	return {
		wet: water.has,
		wooded: woods.has,
		built: (p, margin) => footprints.near(p, margin),
		houses: footprints.boxes.filter((_, i) => buildings[i][0] === 0)
	};
}
