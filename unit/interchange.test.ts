import { expect, test } from 'bun:test';
import { CLEARANCE, heightAlong } from '../src/lib/core/elevation';
import { hasLowClearance } from '../src/lib/core/crossings';
import { buildModel, liveShape, neighbourhood } from './model';

test('all eight ramps continue the freeway lane straight into the first curve', () => {
	const { scene } = buildModel(neighbourhood());
	for (const id of [302, 65, 69, 71]) {
		const junction = scene.node('node-' + id)!;
		const ramps = junction.ends.filter((e) => e.lanes.length === 1);
		expect(ramps).toHaveLength(2);
		for (const { road } of ramps) {
			const path = junction.paths.find((p) => p.from.road === road.id || p.to.road === road.id)!;
			const highway = path.from.road === road.id ? path.line.at(-1)! : path.line[0];
			// The freeway runs north-south. The attached end and its handle
			// must both lie on the auxiliary lane's centreline.
			const { a, c } = road.path.curve;
			expect(a.x).toBeCloseTo(highway.x, 6);
			expect(c!.x).toBeCloseTo(highway.x, 6);
			expect(path.widths[0]).toBeCloseTo(path.widths.at(-1)!, 6);
		}
	}
});

test('Neighbourhood crosses traffic twice and keeps the walkways inside the two decks', () => {
	const { scene } = buildModel(neighbourhood());
	for (const [node, turns] of [
		[321, ['470>487', '486>467']],
		[322, ['468>488', '489>471']]
	] as const) {
		const crossover = scene.node('node-' + node)!;
		const drive = crossover.paths.filter((p) => p.kind === 'drive');
		expect(drive).toHaveLength(4);
		expect(
			new Set(drive.map(({ from, to }) => from.road.slice(8) + '>' + to.road.slice(8)))
		).toEqual(new Set(turns));
		expect(crossover.approaches.map((a) => a.control)).toEqual(['signal', 'signal']);
	}
	for (const id of [467, 468, 470, 471])
		expect(scene.road('segment-' + id)!.crossings).toHaveLength(1);
	const north = scene.roadsById.get('segment-456')!,
		south = scene.roadsById.get('segment-469')!;
	expect(north.lanes.at(-1)?.role).toBe('pedestrian');
	expect(south.lanes[0].role).toBe('pedestrian');
});

test('the fork stays level until the climbing and descending ramps separate', () => {
	const graph = liveShape(neighbourhood());
	const { scene } = buildModel(graph);
	for (const id of [317, 318, 319, 320]) {
		const fork = graph.nodes.get('node-' + id)!;
		const branches = scene.node(fork.id)!.ends.filter((e) => e.ref.end === 'start');
		expect(branches).toHaveLength(2);
		for (const { road } of branches) {
			const grade = heightAlong(graph, graph.segments.get(road.id)!);
			expect(grade(road.path.from)).toBeCloseTo(fork.height, 4);
		}
		// The two inside corners meet at the nose without crossing over.
		const [west, east] = branches.sort((a, b) => a.frame.p.x - b.frame.p.x);
		const right = scene.road(west.road.id)!.edges.map((edge) => edge[0].x);
		const left = scene.road(east.road.id)!.edges.map((edge) => edge[0].x);
		expect(Math.min(...left)).toBeGreaterThanOrEqual(Math.max(...right));
	}
});

test('Neighbourhood ramps stay on fill and the approaches climb gradually all the way to the decks', () => {
	const graph = liveShape(neighbourhood());
	const { derived } = buildModel(graph);
	const raised = [...graph.segments.values()].filter((s) => derived.roadsById.get(s.id)?.elevated);
	expect(hasLowClearance(graph, raised, true)).toBe(false);
	for (const s of raised) {
		const profile = heightAlong(graph, s);
		const length = derived.roadsById.get(s.id)!.path.curve.length;
		if (s.lanes.length === 1)
			expect(Math.max(profile(0), profile(length)), s.id).toBeLessThan(CLEARANCE);
		let peak = 0;
		for (let d = 0; d < length; d++) peak = Math.max(peak, Math.abs(profile(d + 1) - profile(d)));
		expect(peak, s.id).toBeLessThan(0.07);
	}
});
