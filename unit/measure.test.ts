import { expect, test } from 'bun:test';
import { sideToward } from '../src/lib/core/attach';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { measureRoads } from '../src/lib/core/measure';
import type { Graph } from '../src/lib/core/graph.svelte';
import type { SegmentData } from '../src/lib/core/types';
import { liveShape } from './model';

// The numbers on the map (core/measure.ts): a road's length on its middle,
// and beside it at each end the angle in the corner it makes with the road
// it lies nearest to, 10 m into that corner here.

const road = (id: string, startNodeId: string, endNodeId: string, control?: [number, number]) => {
	const data: SegmentData = { id, startNodeId, endNodeId, lanes: createLanesFrom('lane') };
	return control ? { ...data, controlX: control[0], controlY: control[1] } : data;
};

// A street w–j–e running east through j, a side road j–s leaving it on a
// 3-4-5 slant toward the west, and a curve e–n that leaves e heading south.
const data = {
	nodes: [
		{ id: 'w', x: -40, y: 0 },
		{ id: 'j', x: 0, y: 0 },
		{ id: 'e', x: 40, y: 0 },
		{ id: 's', x: -30, y: 40 },
		{ id: 'n', x: 80, y: 0 }
	],
	segments: [
		road('west', 'w', 'j'),
		road('east', 'j', 'e'),
		road('side', 'j', 's'),
		road('curve', 'e', 'n', [40, 40])
	]
};
const graph = liveShape(data);
const measure = (...ids: string[]) => measureIn(graph, ...ids);
const measureIn = (g: Graph, ...ids: string[]) =>
	measureRoads(
		g,
		ids.map((id) => g.segments.get(id)!),
		10
	).map((m) => `${m.kind} ${m.value} at ${m.x.toFixed(1)}, ${m.y.toFixed(1)}`);

test('a road reads its length on its middle and the sharper corner where it meets a through road', () => {
	// 53° to the street's west half, 127° to its east: the 53° corner, half
	// way between the side road and the west half. Nothing else reaches s.
	expect(measure('side')).toEqual(['length 50 at -15.0, 20.0', 'angle 53 at -8.9, 4.5']);
});

test('two roads measured together show the corner they share once', () => {
	expect(measure('west', 'side')).toEqual([
		'length 40 at -20.0, 0.0',
		'length 50 at -15.0, 20.0',
		'angle 53 at -8.9, 4.5'
	]);
});

test('a curve is measured along itself, and its corner by the way it leaves', () => {
	// 40 m end to end, 61.6 m round the bend; it leaves e square to the
	// street, though n lies straight on.
	expect(measure('curve')).toEqual(['length 61.6 at 50.0, 20.0', 'angle 90 at 32.9, 7.1']);
});

test('two roads in one line read 180°, beside the node', () => {
	const line = liveShape({
		nodes: [
			{ id: 'w', x: -40, y: 0 },
			{ id: 'j', x: 0, y: 0 },
			{ id: 'e', x: 40, y: 0 }
		],
		segments: [road('west', 'w', 'j'), road('east', 'j', 'e')]
	});
	const numbers = measureRoads(line, [...line.segments.values()], 10);
	expect(numbers.filter((m) => m.kind === 'angle')).toEqual([
		{ kind: 'angle', value: 180, x: 0, y: -10 }
	]);
});

test('a road attached at a street’s edge is measured from that edge', () => {
	// The side road ended on the street's south edge, 3.5 m off j: it shows
	// from (0, 3.5) to s, shorter and nearer the street's line than j–s.
	const side = sideToward(graph, graph.segments.get('side')!, 'j', { x: 0, y: 1 })!;
	const attached = liveShape({
		...data,
		nodes: data.nodes.map((n) => (n.id === 'j' ? { ...n, junction: { sides: { side } } } : n))
	});
	expect(measureIn(attached, 'side')).toEqual([
		'length 47.2 at -15.0, 21.8',
		'angle 51 at -9.0, 7.8'
	]);
});

test('a road shown beside its line is measured where it shows', () => {
	// The curve 2 m to its right, the outside of its bend: 4.7 m further
	// round, its end at e shown 2 m west of the node.
	const offset = liveShape({
		...data,
		segments: data.segments.map((s) =>
			s.id === 'curve' ? { ...s, offsetStart: 2, offsetEnd: 2 } : s
		)
	});
	expect(measureIn(offset, 'curve')).toEqual([
		'length 66.3 at 50.0, 22.0',
		'angle 90 at 30.9, 7.1'
	]);
});

test('a curve whose handle lies on or close by its end still reads the way it leaves', () => {
	const angles = (control: [number, number]) => {
		const line = liveShape({
			nodes: data.nodes,
			segments: [road('west', 'w', 'j'), road('east', 'j', 'e', control)]
		});
		return measureIn(line, 'east');
	};
	// Its handle on j, it runs straight on from west, bunched toward j.
	expect(angles([0, 0])).toEqual(['length 40 at 10.0, 0.0', 'angle 180 at 0.0, 10.0']);
	// Its handle 10 cm south of j, it leaves square to west.
	expect(angles([0, 0.1])[1]).toStartWith('angle 90 ');
});

test('a footpath end joined to a street reads the corner it makes with the street', () => {
	// A path from k, on the street's side three quarters of the way along it,
	// away on a 3-4-5 slant: 53° to the street running west, at k or at a
	// crosswalk there.
	const street = {
		id: 'street',
		startNodeId: 'w',
		endNodeId: 'e',
		lanes: createLanesFrom('street')
	};
	const path = { id: 'path', startNodeId: 'k', endNodeId: 'q', lanes: createLanesFrom('path') };
	const nodes = [
		{ id: 'w', x: -40, y: 0 },
		{ id: 'e', x: 40, y: 0 },
		{ id: 'q', x: -10, y: -45 }
	];
	const side = liveShape({
		nodes: [...nodes, { id: 'k', x: 20, y: -5, joined: { road: 'street', t: 0.75, side: 'left' } }],
		segments: [street, path]
	});
	expect(measureIn(side, 'path')).toEqual(['length 50 at 5.0, -25.0', 'angle 53 at 11.1, -9.5']);
	const crossing = liveShape({
		nodes: [
			...nodes,
			{ id: 'cw', x: 20, y: 0, crosswalk: { road: 'street', t: 0.75 } },
			{ id: 'k', x: 20, y: -5, joined: { crosswalk: 'cw', side: 'left' } }
		],
		segments: [street, path]
	});
	expect(measureIn(crossing, 'path')).toEqual(measureIn(side, 'path'));
	// The street's east end shown 8 m south of its line, it slants by 6°
	// toward the path.
	const slanted = liveShape({
		nodes: [...nodes, { id: 'k', x: 20, y: -5, joined: { road: 'street', t: 0.75, side: 'left' } }],
		segments: [{ ...street, offsetStart: 0, offsetEnd: 8 }, path]
	});
	expect(measureIn(slanted, 'path')[1]).toStartWith('angle 47 ');
});
