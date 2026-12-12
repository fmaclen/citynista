import type { Road } from './model';
// A place's drawing: cached road and node descriptions that rebuild only when
// their keys (set by core/place.ts) or a road's end cuts change.
// rendering/road-renderer.ts turns them into meshes.

import { toPath, toRings } from './clip';
import type {
	Material,
	EndCut,
	JointDescription,
	NodeDescription,
	RoadDescription
} from './description';

import { endsOf } from './ends';
import { describeJunction } from './node';
import { endKey, type Joint, type Junction, type Place } from './model';
import { describeRoad } from './road';

// A footpath joint's disc: a polygon of this many sides drawn round the
// circle as wide as the joint, so the footpaths' square corners, on that
// circle, lie inside it.
const JOINT_SIDES = 24;

function describeJoint(joint: Joint): JointDescription {
	const r = joint.width / 2 / Math.cos(Math.PI / JOINT_SIDES);
	const ring = Array.from({ length: JOINT_SIDES }, (_, k) => {
		const a = (2 * Math.PI * k) / JOINT_SIDES;
		return { x: joint.at.x + r * Math.cos(a), y: joint.at.y + r * Math.sin(a) };
	});
	const faults: JointDescription['faults'] = [];
	const shape = toRings([toPath(ring)], faults);
	const material = joint.material;
	return { surfaces: [{ role: 'walk', material, shape }], markings: [], crossings: [], faults };
}

// A node is paved in the material that carries the most car-lane width
// across its arms, each arm counting its car lanes where it meets the node.
// It reads only lane widths and materials, so dragging a road never changes
// it. Ties go to the first material in this order, asphalt first.
const PAVING_ORDER: Material[] = ['asphalt', 'concrete', 'dirt', 'grass'];

function pavingOf(junction: Junction, roads: Map<string, Road>) {
	const width = new Map<Material, number>();
	for (const e of junction.ends) {
		for (const lane of roads.get(e.road)?.lanes ?? [])
			if (lane.role === 'vehicle')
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
	private joints = new Map<string, { key: string; description: JointDescription }>();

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
			const key = `${road.key}|${JSON.stringify(c)}`;
			const known = this.roads.get(road.id);
			if (known?.key === key) roads.set(road.id, known);
			else {
				roads.set(road.id, { key, description: describeRoad(road, c) });
			}
		}
		this.roads = roads;
		const joints: typeof this.joints = new Map();
		for (const joint of this.place.joints) {
			const key = JSON.stringify(joint);
			const known = this.joints.get(joint.id);
			joints.set(joint.id, known?.key === key ? known : { key, description: describeJoint(joint) });
		}
		this.joints = joints;
	}

	road(id: string) {
		return this.roads.get(id)?.description;
	}

	node(id: string) {
		return this.nodes.get(id)?.description;
	}

	joint(id: string) {
		return this.joints.get(id)?.description;
	}
}
