import type { Road } from './model';
// A place's drawing: cached road and node descriptions that rebuild only when
// their keys (set by core/place.ts) or a road's end cuts change.
// rendering/road-renderer.ts turns them into meshes.

import type { Material, EndCut, NodeDescription, RoadDescription } from './description';

import { endsOf } from './ends';
import { describeJunction } from './node';
import { endKey, isDrive, type Junction, type Place } from './model';
import { describeRoad } from './road';

const PAVING_ORDER: Material[] = ['asphalt', 'concrete', 'dirt', 'grass'];

function pavingOf(junction: Junction, roads: Map<string, Road>) {
	const width = new Map<Material, number>();
	const driving = junction.ends.some((end) => roads.get(end.road)?.lanes.some(isDrive));
	for (const e of junction.ends) {
		for (const lane of roads.get(e.road)?.lanes ?? [])
			if (!driving || isDrive(lane))
				width.set(lane.material, (width.get(lane.material) ?? 0) + lane.width);
	}
	let best: Material = 'asphalt';
	for (const surface of PAVING_ORDER)
		if ((width.get(surface) ?? 0) > (width.get(best) ?? 0)) best = surface;
	return best;
}

export class Drawing {
	place: Place;
	roadsById: Map<string, Road>;
	private roads = new Map<string, { key: string; description: RoadDescription }>();
	private nodes = new Map<string, { key: string; description: NodeDescription }>();
	constructor(place: Place, roadsById?: Map<string, Road>) {
		this.place = place;
		this.roadsById = roadsById ?? new Map(place.roads.map((r) => [r.id, r]));
	}

	// Nodes first: each says where the paint of the roads ending at it stops.
	build() {
		const live = new Set<string>();
		const cuts = new Map<string, EndCut>();
		for (const j of this.place.junctions) {
			live.add(j.id);
			let node = this.nodes.get(j.id);
			if (node?.key !== j.key) {
				const description = describeJunction(
					j,
					endsOf(j, this.roadsById),
					pavingOf(j, this.roadsById)
				);
				node = { key: j.key, description };
				this.nodes.set(j.id, node);
			}
			for (const [end, cut] of node.description.cuts) cuts.set(end, cut);
		}
		for (const id of [...this.nodes.keys()]) if (!live.has(id)) this.nodes.delete(id);
		const free: EndCut = { paint: 0, nose: null };
		// Only the roads drawn now are kept for next time.
		const roads: typeof this.roads = new Map();
		for (const road of this.place.roads) {
			const c = {
				start: cuts.get(endKey({ road: road.id, end: 'start' })) ?? free,
				end: cuts.get(endKey({ road: road.id, end: 'end' })) ?? free
			};
			const key = `${road.key}|${c.start.paint}:${c.start.nose}|${c.end.paint}:${c.end.nose}`;
			const known = this.roads.get(road.id);
			if (known?.key === key) roads.set(road.id, known);
			else {
				roads.set(road.id, { key, description: describeRoad(road, c, this.roadsById) });
			}
		}
		this.roads = roads;
	}

	road(id: string) {
		return this.roads.get(id)?.description;
	}

	node(id: string) {
		return this.nodes.get(id)?.description;
	}
}
