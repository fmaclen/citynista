import type { RoadDescription } from '../road-model/description';
import { dist, mix } from '../road-model/geometry';
import type { Pt } from '../road-model/model';

// Points along one edge of a street, evenly spaced and centred on it, each
// with the direction that leads away from the street.
export function alongEdge(
	{ along, edges }: RoadDescription,
	side: 'left' | 'right',
	margin: number,
	spacing: number
) {
	const found: { p: Pt; out: Pt }[] = [];
	const length = along[along.length - 1];
	const count = Math.floor((length - 2 * margin) / spacing);
	if (!edges.length || count < 0) return found;
	const [near, far] = side === 'left' ? [edges[0], edges.at(-1)!] : [edges.at(-1)!, edges[0]];
	let r = 1;
	for (let i = 0; i <= count; i++) {
		const s = (length - count * spacing) / 2 + i * spacing;
		while (r < along.length - 1 && along[r] < s) r++;
		const f = (s - along[r - 1]) / (along[r] - along[r - 1] || 1);
		const [p, q] = [mix(near[r - 1], near[r], f), mix(far[r - 1], far[r], f)];
		const wide = dist(p, q) || 1;
		found.push({ p, out: { x: (p.x - q.x) / wide, y: (p.y - q.y) / wide } });
	}
	return found;
}
