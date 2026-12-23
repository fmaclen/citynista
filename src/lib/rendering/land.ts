import type { Building, Park } from '../core/types';
import { bounds, extend } from '../geometry/bounds';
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

// Decides what grows round a set of houses. `built` knows which still stand.
export function landOf(
	houses: Building[],
	built: Land['built'],
	beds: Pt[] = [],
	parks: Park[] = [],
	shore: Pt[][] = [],
	paved: (p: Pt) => boolean = () => false
): Land {
	const wet = new Region(shore);
	const woods = parks.filter((park) => park.wooded).flatMap((park) => park.rings);
	return {
		bare: (p) => wet.has(p) || paved(p),
		wooded: new Region(woods).has,
		woods: woods.map((ring) => bounds(ring)),
		built,
		beds,
		houses: houses
			.filter(([kind]) => kind !== 1)
			.map((house) => {
				const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
				for (let i = 2; i < house.length; i += 2)
					extend(box, { x0: house[i], x1: house[i], y0: house[i + 1], y1: house[i + 1] });
				return box;
			})
	};
}
