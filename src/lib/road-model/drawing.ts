import type { Road } from './model';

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

const FREE: EndCut = { paint: 0, nose: null };

export interface Preview {
	roads: ReadonlySet<string>;
	nodes: ReadonlySet<string>;
}

export class Drawing {
	place: Place;
	roadsById: Map<string, Road>;
	private roads = new Map<string, { road: Road; key: string; description: RoadDescription }>();
	private nodes = new Map<string, { key: string; description: NodeDescription }>();
	constructor(place: Place, roadsById?: Map<string, Road>) {
		this.place = place;
		this.roadsById = roadsById ?? new Map(place.roads.map((r) => [r.id, r]));
	}

	// Where each junction stops the paint of the roads that end at it.
	private cuts = new Map<string, EndCut>();

	// Junctions first, for their cuts. A road is looked at again only if it or a
	// junction at one of its ends changed.
	build(only?: Preview) {
		const live = new Set<string>();
		const fresh: NodeDescription[] = [];
		const touched = new Set<string>();
		const roadOf = (end: string) => end.slice(0, end.lastIndexOf(':'));
		const forget = ({ cuts }: NodeDescription) => {
			for (const end of cuts.keys()) {
				this.cuts.delete(end);
				touched.add(roadOf(end));
			}
		};
		for (const j of this.place.junctions) {
			// A hidden junction can still determine the paint cut on a preview road.
			if (
				only &&
				!j.members.some((id) => only.nodes.has(id)) &&
				!j.ends.some((e) => only.roads.has(e.road))
			)
				continue;
			live.add(j.id);
			const known = this.nodes.get(j.id);
			if (known?.key === j.key) continue;
			if (known) forget(known.description);
			const ends = endsOf(j, this.roadsById);
			const description = describeJunction(j, ends, pavingOf(j, this.roadsById));
			this.nodes.set(j.id, { key: j.key, description });
			fresh.push(description);
		}
		for (const [id, { description }] of [...this.nodes]) {
			if (live.has(id)) continue;
			forget(description);
			this.nodes.delete(id);
		}
		for (const { cuts } of fresh)
			for (const [end, cut] of cuts) {
				this.cuts.set(end, cut);
				touched.add(roadOf(end));
			}
		const roads: typeof this.roads = new Map();
		for (const road of this.place.roads) {
			if (only && !only.roads.has(road.id)) continue;
			let known = this.roads.get(road.id);
			if (known?.road !== road || touched.has(road.id)) {
				const [start, end] = (['start', 'end'] as const).map(
					(end) => this.cuts.get(endKey({ road: road.id, end })) ?? FREE
				);
				const key = [
					road.key,
					...[start, end].map((c) => `${c.paint}:${c.nose}:${c.landing}`)
				].join('|');
				const description =
					known?.key === key
						? known.description
						: describeRoad(road, { start, end }, this.roadsById);
				known = { road, key, description };
			}
			roads.set(road.id, known);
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
