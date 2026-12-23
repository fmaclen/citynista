import type { Graph } from '../core/graph';
import type { Pt } from '../road-model/model';

const BATCH = 220;
// Milliseconds of building or planting to fit in a frame.
const SLICE = 30;

// Does one frame's worth of the tiles that are waiting, nearest the view first,
// or all of them without a view. True while some are left.
export function takeTiles(
	waiting: Set<string> | Map<string, unknown>,
	size: number,
	view: Pt | undefined,
	visit: (key: string) => void
) {
	const far = (key: string) => {
		const [x, y] = key.split(',').map((n) => (Number(n) + 0.5) * size);
		return view ? Math.hypot(x - view.x, y - view.y) : 0;
	};
	const tiles = [...waiting.keys()].map((key) => ({ key, far: far(key) }));
	tiles.sort((a, b) => a.far - b.far);
	const until = view ? performance.now() + SLICE : Infinity;
	for (const { key } of tiles) {
		visit(key);
		waiting.delete(key);
		if (performance.now() > until) break;
	}
	return waiting.size > 0;
}

// The streets of a large city that has just opened, as they are drawn a batch
// at a time from the view outwards.
export class Unfolding {
	readonly roads = new Set<string>();
	readonly nodes = new Set<string>();
	private waiting: Set<string>;

	constructor(private graph: Graph) {
		this.waiting = new Set(graph.segments.keys());
	}

	// Adds the next batch. False once nothing is left to come.
	next(view: Pt) {
		const { nodes, segments } = this.graph;
		const batch = [...this.waiting]
			.flatMap((id) => {
				const road = segments.get(id);
				if (!road) return [];
				const [a, b] = [nodes.get(road.startNodeId)!, nodes.get(road.endNodeId)!];
				const far = Math.hypot((a.x + b.x) / 2 - view.x, (a.y + b.y) / 2 - view.y);
				return { road, far };
			})
			.sort((a, b) => a.far - b.far)
			.slice(0, BATCH);
		for (const { road } of batch) {
			this.waiting.delete(road.id);
			this.roads.add(road.id);
			this.nodes.add(road.startNodeId).add(road.endNodeId);
		}
		return batch.length === BATCH;
	}
}
