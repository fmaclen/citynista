import type { Graph } from '../core/graph';
import type { Pt } from '../road-model/model';

const BATCH = 220;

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
