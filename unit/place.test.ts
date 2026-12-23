import { expect, test } from 'bun:test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { Network } from '../src/lib/core/place';
import type { GraphData, Lane } from '../src/lib/core/types';
import { check } from '../src/lib/road-model/checks';
import {
	buildModel,
	editorDrawing,
	liveShape,
	nodeOf,
	pieces,
	readScene,
	segmentOf
} from './model';

type Live = ReturnType<typeof liveShape>;

const live = (name: string) => liveShape(readScene(name));
const fresh = (graph: Live) => pieces(editorDrawing()(graph));
const moveTo = (graph: Live, id: string, x: number, y: number) =>
	Object.assign(graph.nodes.get(id)!, { x, y });

function trimsAt(builder: Network, graph: Live, nodeId: string) {
	const derived = builder.update(graph);
	return graph.nodes.get(nodeId)!.connectedSegments.map((id) => {
		const s = graph.segments.get(id)!;
		const span = derived.spans.get(id)!;
		return [id, s.startNodeId === nodeId ? span.d0 : span.total - span.d0 - span.length];
	});
}

test('deleting a road drops its junction edits before another road can reuse its id', () => {
	const graph = liveShape({ nodes: [], segments: [] });
	const a = graph.createNode(0, 0);
	const b = graph.createNode(100, 0);
	const c = graph.createNode(200, 0);
	const kept = graph.createSegment(a.id, b.id, createLanesFrom('street'));
	const onward = graph.createSegment(c.id, graph.createNode(300, 0).id, createLanesFrom('street'));
	const gone = graph.createSegment(b.id, c.id, createLanesFrom('street'));
	b.junction = {
		control: { [kept.id + ':end']: 'yield', [gone.id + ':start']: 'stop' },
		setbacks: { [gone.id]: 19 }
	};
	c.junction = { sides: { [gone.id]: { road: onward.id, side: 'left' } } };
	graph.deleteSegment(gone.id);

	const reopened = liveShape(graph.toJSON());
	reopened.createSegment(b.id, c.id, createLanesFrom('street'));
	expect(reopened.nodes.get(b.id)!.junction).toEqual({ control: { [kept.id + ':end']: 'yield' } });
	expect(reopened.nodes.get(c.id)!.junction).toBeUndefined();
});

test('a crossing stored on a node no road ends at is not drawn, before or after it goes', () => {
	const graph = liveShape({
		nodes: [
			{ id: 'a', x: 0, y: 0 },
			{ id: 'b', x: 80, y: 0 },
			{
				id: 'loose',
				x: 10,
				y: 40,
				junction: { crossings: [{ road: 'street', end: 'start', at: 20, lanes: ['l0', 'l3'] }] }
			}
		],
		segments: [
			{
				id: 'street',
				startNodeId: 'a',
				endNodeId: 'b',
				lanes: createLanesFrom('street').map((l, i) => ({ ...l, id: `l${i}` }))
			}
		]
	});
	const builder = new Network();
	expect(builder.update(graph).roadsById.get('street')!.crossings ?? []).toHaveLength(0);
	graph.deleteNode('loose');
	expect(builder.update(graph).roadsById.get('street')!.crossings ?? []).toHaveLength(0);
});

test('a node dragged to a place directly or by a detour draws the same there', () => {
	const direct = live('attached-ramp');
	const drawDirect = editorDrawing();
	drawDirect(direct);
	moveTo(direct, 's', 5, 200);
	const viaDirect = pieces(drawDirect(direct));

	const detour = live('attached-ramp');
	const drawDetour = editorDrawing();
	drawDetour(detour);
	let arrived = new Map<string, unknown>();
	for (const [x, y] of [
		[2, 200],
		[8, 204],
		[-3, 196],
		[5, 200]
	]) {
		moveTo(detour, 's', x, y);
		arrived = pieces(drawDetour(detour));
	}
	expect(arrived).toEqual(viaDirect);
	expect(viaDirect).toEqual(fresh(direct));
});

function sharpRamp() {
	const data = readScene('attached-ramp');
	nodeOf(data, 'm').junction = { sides: { ramp: { road: 'north', side: 'right' } } };
	Object.assign(nodeOf(data, 'r'), { x: -60, y: -60 });
	Object.assign(segmentOf(data, 'ramp'), { controlX: -10, controlY: 5 });
	return data;
}

test('a ramp bent sharply into the road it joins goes with one side of the node, for its connections and its drawing alike', () => {
	const data = sharpRamp();
	const { derived, scene } = buildModel(data);
	const into = derived.junctions
		.get('m')!
		.connections.filter((c) => c.from.road === 'ramp')
		.map((c) => `${c.to.road}:${c.to.lane}`);
	expect(into).toEqual(['south:l4']);
	expect(check(scene)).toEqual([]);
});

test('a ramp bent into the road it joins goes with the same side when the whole place is drawn four times the size', () => {
	const data = sharpRamp();
	for (const n of data.nodes) Object.assign(n, { x: n.x * 4, y: n.y * 4 });
	for (const s of data.segments) {
		for (const key of ['controlX', 'controlY', 'offsetStart', 'offsetEnd'] as const)
			if (s[key] !== undefined) s[key] *= 4;
		s.lanes = s.lanes.map((l) => ({ ...l, width: l.width * 4 }));
	}
	const { derived, scene } = buildModel(data);
	const into = derived.junctions
		.get('m')!
		.connections.filter((c) => c.from.road === 'ramp')
		.map((c) => `${c.to.road}:${c.to.lane}`);
	expect(into).toEqual(['south:l4']);
	expect(check(scene)).toEqual([]);
});

test('a shallow ramp leaves no gap along the through lane as they part', () => {
	const data = readScene('attached-ramp');
	Object.assign(segmentOf(data, 'ramp'), { controlX: -15.5, controlY: -87 });
	expect(check(buildModel(data).scene)).toEqual([]);
});

test('a ramp that never gets clear of the roads it joins goes with the side it arrives on', () => {
	const data = readScene('attached-ramp');
	Object.assign(nodeOf(data, 'r'), { x: -5, y: -150 });
	Object.assign(segmentOf(data, 'ramp'), { controlX: -5, controlY: -300 });
	const { derived } = buildModel(data);
	const into = derived.junctions
		.get('m')!
		.connections.filter((c) => c.from.road === 'ramp')
		.map((c) => `${c.to.road}:${c.to.lane}`);
	expect(into).toEqual(['south:l7']);
});

test('two roads whose lanes line up at their node need no taper, however far apart their far ends are shifted', () => {
	const lanes: Lane[] = [
		{ id: 'l0', role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'forward' }
	];
	const data: GraphData = {
		nodes: [
			{ id: 'a', x: -100, y: 0 },
			{ id: 'm', x: 0, y: 0 },
			{ id: 'b', x: 100, y: 0 }
		],
		segments: [
			{ id: 'in', startNodeId: 'a', endNodeId: 'm', offsetStart: -5, offsetEnd: 0, lanes },
			{ id: 'out', startNodeId: 'm', endNodeId: 'b', offsetStart: 0, offsetEnd: 5, lanes }
		]
	};
	const graph = liveShape(data);
	const trims = trimsAt(new Network(), graph, 'm');
	expect(trims.map(([id]) => id)).toEqual(['in', 'out']);
	for (const [, trim] of trims) expect(trim).toBeCloseTo(0.6, 6);
	const { scene } = buildModel(data);
	const across = scene.node('m')!.paths.flatMap((path) => path.line);
	expect(across.length).toBeGreaterThan(2);
	for (const p of across) expect(Math.abs(p.y - 0.05 * p.x)).toBeLessThan(0.01);
	expect(check(scene)).toEqual([]);
});

test('a held taper draws as it was while connections change, and follows them once let go', () => {
	const graph = live('handles');
	const node = graph.nodes.get('t')!;
	node.junction = undefined;
	const builder = new Network();
	const draw = editorDrawing(builder);
	draw(graph);
	const before = trimsAt(builder, graph, 't');
	builder.hold('t');
	const removed = builder.update(graph).junctions.get('t')!.connections;
	node.junction = { removed };
	// Held, the whole drawing is the one a taper set by hand to the lengths
	// it had would give, not the one this graph draws left to itself.
	const pinned = live('handles');
	pinned.nodes.get('t')!.junction = { removed, setbacks: Object.fromEntries(before) };
	const held = pieces(draw(graph));
	expect(held).toEqual(fresh(pinned));
	expect(held).not.toEqual(fresh(graph));
	builder.hold(null);
	expect(pieces(draw(graph))).toEqual(fresh(graph));
});

test('a taper set by hand below the least its shifts allow is clamped in one build', () => {
	const graph = live('handles');
	graph.nodes.get('t')!.junction = { setbacks: { narrow: 0, wide: 10 } };
	const builder = new Network();
	expect(trimsAt(builder, graph, 't')).toEqual([
		['narrow', 7],
		['wide', 10]
	]);
	expect(builder.limits.get('t')!.get('narrow')!.min).toBe(7);
});

test('a road with different shifts at its two ends tapers the same however it got them', () => {
	const graph = live('road-joints');
	const draw = editorDrawing();
	draw(graph);
	const road = graph.segments.get('widen-narrow')!;
	road.offsetStart = 0.5;
	road.offsetEnd = -0.5;
	expect(pieces(draw(graph))).toEqual(fresh(graph));
	expect(pieces(draw(graph))).toEqual(fresh(graph));
});

test('a bend uses the same space and lane pairings whether drawn in place or offset to it', () => {
	const bend = (offset: number) => {
		const graph = liveShape({
			nodes: [
				{ id: 'corner', x: 0, y: 20 - offset },
				{ id: 'east', x: 100, y: 20 - offset },
				{ id: 'north', x: 0, y: -30 }
			],
			segments: [
				{
					id: 'main',
					startNodeId: 'corner',
					endNodeId: 'east',
					lanes: Array.from({ length: 4 }, () => createLanesFrom('lane')[0]),
					offsetStart: offset,
					offsetEnd: offset
				},
				{
					id: 'branch',
					startNodeId: 'corner',
					endNodeId: 'north',
					lanes: createLanesFrom('street'),
					startOrigin: { x: 0, y: offset }
				}
			]
		});
		const builder = new Network();
		const trims = trimsAt(builder, graph, 'corner');
		return { trims, connections: builder.update(graph).junctions.get('corner')!.connections };
	};
	expect(bend(20)).toEqual(bend(0));
});

test('a street that splits into two one-way roads leaves no sliver of ground where they part', () => {
	const numbered = (lanes: Lane[]) => lanes.map((l, i) => ({ ...l, id: `l${i}` }));
	const half = (id: string, y: number, direction: 'forward' | 'backward') => ({
		id,
		startNodeId: 'fork',
		endNodeId: `${id}-end`,
		controlX: -12.4,
		controlY: Math.sign(y) * 1.75,
		lanes: numbered([{ ...createLanesFrom('lane')[0], width: 3.5, direction }])
	});
	for (const y of [5, 7.4, 10]) {
		const { scene } = buildModel({
			nodes: [
				{ id: 'far', x: 60, y: 0 },
				{
					id: 'fork',
					x: 0,
					y: 0,
					junction: {
						sides: { out: { road: 'street', side: 'left' }, in: { road: 'street', side: 'right' } }
					}
				},
				{ id: 'out-end', x: -24, y: -y },
				{ id: 'in-end', x: -24, y }
			],
			segments: [
				{
					id: 'street',
					startNodeId: 'far',
					endNodeId: 'fork',
					lanes: numbered(createLanesFrom('street'))
				},
				half('out', -y, 'forward'),
				half('in', y, 'backward')
			]
		});
		expect(check(scene), `ends ${2 * y} m apart`).toEqual([]);
	}
});
