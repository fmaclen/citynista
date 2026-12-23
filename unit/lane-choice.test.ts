import { expect, test } from 'bun:test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { GraphData, Lane } from '../src/lib/core/types';
import { frameAt } from '../src/lib/road-model/geometry';
import type { Junction } from '../src/lib/road-model/model';
import { check } from '../src/lib/road-model/checks';
import { buildModel, readScene } from './model';

const lanes = (direction: 'forward' | 'backward', count: number): Lane[] =>
	Array.from({ length: count }, () => ({ ...createLanesFrom('lane')[0], direction }));
const F = (count: number) => lanes('forward', count);
const B = (count: number) => lanes('backward', count);

type Road = [id: string, from: string, to: string, lanes: Lane[], control?: [number, number]];
const graphOf = (nodes: Record<string, [number, number]>, roads: Road[]): GraphData => ({
	nodes: Object.entries(nodes).map(([id, [x, y]]) => ({ id, x, y })),
	segments: roads.map(([id, startNodeId, endNodeId, section, control]) => ({
		id,
		startNodeId,
		endNodeId,
		lanes: section.map((l, i) => ({ ...l, id: `l${i}` })),
		...(control && { controlX: control[0], controlY: control[1] })
	}))
});

const moves = (junction: Junction, from: string) =>
	junction.connections
		.filter((c) => !c.corner && c.from.road === from)
		.map((c) => `${c.from.lane}>${c.to.road}:${c.to.lane}`)
		.sort();

// A road of two carriageways, northbound on the right, crossed by a street.
// Of the four lanes across the median westward, two carry on and two turn south.
function dividedRoad(gap: number, eastbound = 0) {
	return graphOf(
		{
			west: [-90, 0],
			a: [0, 0],
			b: [gap, 0],
			east: [gap + 90, 0],
			an: [0, -90],
			as: [0, 90],
			bn: [gap, -90],
			bs: [gap, 90]
		},
		[
			['south', 'an', 'a', F(2)],
			['south2', 'a', 'as', F(2)],
			['north', 'bs', 'b', F(4)],
			['north2', 'b', 'bn', F(2)],
			['street', 'west', 'a', [...B(2), ...F(eastbound)]],
			['link', 'a', 'b', [...B(4), ...F(eastbound)]],
			['street2', 'b', 'east', [...B(4), ...F(eastbound)]]
		]
	);
}

test('two left turns across a median keep side by side into the lanes that carry on', () => {
	for (const gap of [18, 24, 34]) {
		const { derived } = buildModel(dividedRoad(gap));
		const beyond = moves(derived.junctions.get('a')!, 'link');
		// Numbered from the north: the outer two go on west, the inner two south.
		expect(beyond.filter((m) => m.includes('street'))).toEqual(['l0>street:l0', 'l1>street:l1']);
		expect(beyond.filter((m) => m.includes('south2'))).toHaveLength(2);
		const left = moves(derived.junctions.get('b')!, 'north').filter((m) => m.includes('link'));
		expect(left, `${gap} m median`).toEqual(['l0>link:l1', 'l1>link:l0']);
	}
});

test('a left turn onto a road that leads nowhere else may still come back', () => {
	const graph = dividedRoad(20);
	graph.segments = graph.segments.filter((s) => s.id !== 'street');
	graph.nodes = graph.nodes.filter((n) => n.id !== 'west');
	const { derived } = buildModel(graph);
	const left = moves(derived.junctions.get('b')!, 'north').filter((m) => m.includes('link'));
	expect(left).toHaveLength(2);
});

test('a junction drawn over a median turns no lane back that has a turn to make, nor round the block', () => {
	const { scene } = buildModel(dividedRoad(12, 1));
	const [junction] = scene.place.junctions;
	expect(junction.members).toEqual(expect.arrayContaining(['a', 'b']));
	const left = moves(junction, 'north').filter(
		(m) => !m.includes('north2') && !m.includes('street2')
	);
	expect(left.length).toBeGreaterThan(0);
	expect(left.every((m) => m.includes('>street:'))).toBe(true);
	// The outer lanes turn right at once, never by way of the other carriageway.
	const right = moves(junction, 'north').filter((m) => m.includes('street2'));
	expect(right).toEqual(['l3>street2:l4']);
});

test('nobody turns back sharply where there is a real turn on that side', () => {
	const rad = (deg: number) => (deg * Math.PI) / 180;
	const at = (deg: number): [number, number] => [80 * Math.sin(rad(deg)), -80 * Math.cos(rad(deg))];
	// Coming from the south: straight on, a left, and a road almost beside this one.
	const { derived } = buildModel(
		graphOf({ c: [0, 0], s: [0, 80], n: at(0), w: at(-90), back: at(-155) }, [
			['stem', 's', 'c', [...B(1), ...F(1)]],
			['ahead', 'c', 'n', [...B(1), ...F(1)]],
			['left', 'c', 'w', [...B(1), ...F(1)]],
			['sharp', 'c', 'back', [...B(1), ...F(1)]]
		])
	);
	const to = moves(derived.junctions.get('c')!, 'stem').map((m) => m.split(/[>:]/)[1]);
	expect(new Set(to)).toEqual(new Set(['ahead', 'left']));
});

test('at the stem of a T the left lane turns left and the right lane right', () => {
	for (const reversed of [false, true]) {
		const { derived } = buildModel(
			graphOf({ c: [0, 0], s: [0, 80], w: [-80, 0], e: [80, 0] }, [
				reversed ? ['stem', 'c', 's', B(2)] : ['stem', 's', 'c', F(2)],
				['west', 'c', 'w', F(1)],
				['east', 'c', 'e', F(1)]
			])
		);
		// Lanes count from the left of the drawing direction.
		const [left, right] = reversed ? ['l1', 'l0'] : ['l0', 'l1'];
		expect(moves(derived.junctions.get('c')!, 'stem')).toEqual(
			[`${left}>west:l0`, `${right}>east:l0`].sort()
		);
	}
});

test('a lane with no turn on its side merges into the road ahead', () => {
	const { derived } = buildModel(
		graphOf({ s: [0, 80], c: [0, 0], n: [0, -80], e: [80, 0] }, [
			['stem', 's', 'c', F(4)],
			['ahead', 'c', 'n', F(2)],
			['side', 'c', 'e', F(1)]
		])
	);
	const from = moves(derived.junctions.get('c')!, 'stem').map((m) => m.slice(0, 2));
	expect(new Set(from)).toEqual(new Set(['l0', 'l1', 'l2', 'l3']));
});

test('of two exits that part gradually, each takes the lane on the side it comes out on', () => {
	const seen = new Set<boolean>();
	for (const bend of [-14, -10, -7])
		for (const end of [10, 25, 45]) {
			const { derived } = buildModel(
				graphOf({ s: [0, 80], c: [0, 0], n: [0, -80], x: [end, -80] }, [
					['stem', 's', 'c', F(2)],
					['ahead', 'c', 'n', F(1)],
					// Off to the left at first, then across to the right.
					['bending', 'c', 'x', F(1), [bend, -40]]
				])
			);
			const left = frameAt(derived.roadsById.get('bending')!.path, 0).p.x < 0;
			seen.add(left);
			expect(moves(derived.junctions.get('c')!, 'stem'), `${bend} to ${end}`).toEqual(
				left ? ['l0>bending:l0', 'l1>ahead:l0'] : ['l0>ahead:l0', 'l1>bending:l0']
			);
		}
	expect(seen.size).toBe(2);
});

test('where an entry and an exit share a node of a ring, both join it and the entry yields', () => {
	const { derived, scene } = buildModel(readScene('roundabout-shared-ends'));
	const ring = (road: string) => +road.slice(8) < 8;
	const shared = [...derived.junctions.values()].filter((j) => j.ends.length === 4);
	expect(shared).toHaveLength(4);
	for (const { connections, control, ends } of shared) {
		const entry = ends.find((e) => !ring(e.road) && control[`${e.road}:${e.end}`])!;
		expect(new Set(connections.map((c) => [c.from.road, c.to.road].map(ring).join()))).toEqual(
			new Set(['true,true', 'true,false', 'false,true', 'false,false'])
		);
		expect(control[`${entry.road}:${entry.end}`]).toBe('yield');
	}
	expect(check(scene)).toEqual([]);
});

test('lanes carry straight on where one road joins and another leaves', () => {
	for (const count of [1, 3])
		for (const same of [true, false]) {
			// Sides are read looking away from the node: the exit is on the right.
			const data = graphOf(
				{ s: [0, 120], m: [0, 0], n: [0, -120], on: [same ? 40 : -40, 100], off: [40, -100] },
				[
					['south', 's', 'm', F(count)],
					['north', 'm', 'n', F(count)],
					['entry', 'on', 'm', F(1)],
					['exit', 'm', 'off', F(1)]
				]
			);
			data.nodes.find((n) => n.id === 'm')!.junction = {
				sides: {
					entry: { road: 'south', side: same ? 'left' : 'right' },
					exit: { road: 'north', side: 'right' }
				}
			};
			const { derived, scene } = buildModel(data);
			const junction = derived.junctions.get('m')!;
			const last = `l${count - 1}`;
			const at = `${count} lanes, same edge: ${same}`;
			expect(moves(junction, 'south'), at).toEqual(
				[...F(count).map((_, i) => `l${i}>north:l${i}`), `${last}>exit:l0`].sort()
			);
			expect(moves(junction, 'entry'), at).toEqual(
				same ? ['l0>exit:l0', `l0>north:${last}`] : ['l0>north:l0']
			);
			expect(check(scene), at).toEqual([]);
		}
});

test('two one-way roads that meet at a hairpin, and nothing else, run round it', () => {
	const { derived } = buildModel(
		graphOf({ tip: [0, 0], a: [80, -12], b: [80, 12] }, [
			['in', 'a', 'tip', F(2)],
			['out', 'tip', 'b', F(2)]
		])
	);
	expect(moves(derived.junctions.get('tip')!, 'in')).toEqual(['l0>out:l0', 'l1>out:l1']);
});
