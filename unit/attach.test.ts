import { expect, test } from 'bun:test';
import { attachToEdge } from '../src/lib/core/attach';
import { splitSegment } from '../src/lib/core/crossings';
import { join, joinPlan } from '../src/lib/core/join';
import { Network } from '../src/lib/core/place';
import { roadAt } from '../src/lib/core/road-line';
import { layPaste } from '../src/lib/modes/place';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { GraphData, Lane } from '../src/lib/core/types';
import { inside, offset, toPath, union } from '../src/lib/road-model/clip';
import { check } from '../src/lib/road-model/checks';
import type { Description, Marking, Role } from '../src/lib/road-model/description';
import type { Drawing } from '../src/lib/road-model/drawing';
import type { Pt } from '../src/lib/road-model/model';
import { attachedEnd, buildModel, liveShape } from './model';

const preset = (id: string): Lane[] => createLanesFrom(id).map((l, i) => ({ ...l, id: `l${i}` }));

function sideRoad(lanes: Lane[], { through = true, into = false, y = 0 } = {}): GraphData {
	const data: GraphData = {
		nodes: [
			{ id: 'n', x: 0, y: -100 },
			{ id: 'm', x: 0, y: 0 },
			{ id: 's', x: 0, y: 100 },
			{ id: 'e', x: 100, y }
		],
		segments: [
			{ id: 'north', startNodeId: 'n', endNodeId: 'm', lanes: preset('avenue') },
			...(through
				? [{ id: 'south', startNodeId: 'm', endNodeId: 's', lanes: preset('avenue') }]
				: []),
			{ id: 'side', startNodeId: into ? 'e' : 'm', endNodeId: into ? 'm' : 'e', lanes }
		]
	};
	data.nodes[1].junction = { sides: { side: { road: 'north', side: 'right' } } };
	return data;
}

const shapesOf = (d: Description, role: (r: Role) => boolean) =>
	d.surfaces
		.filter((s) => role(s.role))
		.flatMap((s) =>
			'left' in s.shape
				? [toPath([...s.shape.left, ...[...s.shape.right].reverse()])]
				: s.shape.map(toPath)
		);
const drawn = (scene: Drawing, role: (r: Role) => boolean) =>
	union([
		...scene.place.roads.flatMap((r) => shapesOf(scene.road(r.id)!, role)),
		...scene.place.junctions.flatMap((j) => shapesOf(scene.node(j.id)!, role))
	]);
const asphaltOf = (scene: Drawing) => drawn(scene, (r) => r === 'lane' || r === 'paving');

const sideMoves = (data: GraphData) =>
	buildModel(data)
		.derived.junctions.get('m')!
		.connections.filter((c) => c.from.road === 'side' || c.to.road === 'side')
		.map((c) => `${c.from.road}/${c.from.lane} > ${c.to.road}/${c.to.lane}`)
		.sort();

const distance = (p: Pt, q: Pt) => Math.hypot(p.x - q.x, p.y - q.y);
const lengthOf = (m: Marking) => m.along[m.along.length - 1] - m.along[0];

test('a two-way street ended on an avenue edge attaches to the near carriageway only, the median whole', () => {
	const data = sideRoad(preset('street'));
	// Its 7 m roadway just outside the avenue's on the east: its middle
	// 11.5 m off the avenue's line.
	const end = attachedEnd(data, 'side', 'm');
	expect(end.x).toBeCloseTo(11.5, 6);
	expect(end.y).toBeCloseTo(0, 6);

	const { scene } = buildModel(data);
	const node = scene.node('m')!;
	expect(node.approaches).toEqual([]);
	expect(node.signs).toEqual([]);
	const turning = node.paths.filter(
		(p) => p.kind === 'drive' && (p.from.road === 'side' || p.to.road === 'side')
	);
	expect(turning).toHaveLength(2);
	for (const p of turning) for (const q of p.line) expect(q.x).toBeGreaterThan(4.5);
	const median = drawn(scene, (r) => r === 'median');
	const asphalt = asphaltOf(scene);
	for (let y = -60; y <= 60; y += 0.5)
		for (const x of [-0.8, 0, 0.8]) {
			expect(inside(median, { x, y }), `median at ${x}, ${y}`).toBe(true);
			expect(inside(asphalt, { x, y }), `asphalt at ${x}, ${y}`).toBe(false);
		}
	expect(check(scene)).toEqual([]);
});

test('both directions connect to the near carriageway at either approach angle', () => {
	for (const y of [0, -0.5, 0.5, -20, 20])
		expect(sideMoves(sideRoad(preset('street'), { y })), `far end at y ${y}`).toEqual([
			'side/l1 > north/l2',
			'south/l2 > side/l2'
		]);
	for (const y of [-0.5, 0.5]) {
		expect(sideMoves(sideRoad(preset('lane'), { y, into: true }))).toEqual(['side/l0 > north/l2']);
		expect(sideMoves(sideRoad(preset('lane'), { y }))).toEqual(['south/l2 > side/l0']);
	}
	expect(sideMoves(sideRoad(preset('avenue')))).toEqual([
		'side/l2 > north/l2',
		'side/l3 > north/l2',
		'south/l2 > side/l5',
		'south/l2 > side/l6'
	]);
});

test('a saved side road stays on the chosen carriageway as its far end swings through square', () => {
	const data = sideRoad(preset('street'), { y: 0.01 });
	const graph = liveShape(data);
	for (const y of [0.01, 0, -0.01]) {
		graph.nodes.get('e')!.y = y;
		const saved = graph.toJSON();
		expect(attachedEnd(saved, 'side', 'm')).toEqual({ x: 11.5, y: 0 });
		expect(sideMoves(saved)).toEqual(['side/l1 > north/l2', 'south/l2 > side/l2']);
	}
});

test('splitting a bent avenue far from a ramp keeps its chosen host, position and taper', () => {
	const data = sideRoad(preset('lane'), { y: 65 });
	data.nodes[2].x = 36;
	data.segments.reverse();
	const graph = liveShape(data);
	const builder = new Network();
	const ramp = graph.segments.get('side')!;
	attachToEdge(graph, ramp, 'm', 'north', { x: 1, y: 0 });
	const end = () => ({
		point: roadAt(graph, ramp, 0)!.point,
		trim: builder.update(graph).spans.get('side')!.d0
	});
	const before = end();
	expect(before.point).toEqual({ x: 9.75, y: 0 });
	const cut = graph.createNode(0, -50);
	const halves = splitSegment(graph, null, graph.segments.get('north')!, 0.5, cut.id)!;
	const edge = () => graph.nodes.get('m')!.junction?.sides?.side;
	expect(edge()).toEqual({ road: halves.right.id, side: 'right' });
	expect(end()).toEqual(before);
	cut.connectedSegments.reverse();
	const merged = join(graph, null, joinPlan(graph, cut.id)!);
	expect(edge()).toEqual({ road: merged.id, side: 'right' });
	expect(end()).toEqual(before);
});

test('the two parts of a cut curve follow the original ramp all the way to its attached edge', () => {
	for (const into of [false, true]) {
		const data = sideRoad(preset('lane'), { into, y: 50 });
		Object.assign(data.segments[2], { controlX: 35, controlY: 18, offsetStart: 2, offsetEnd: 2 });
		const graph = liveShape(data);
		const ramp = graph.segments.get('side')!;
		const samples = [0, 0.2, 0.4, 0.7, 1].map((t) => ({ t, ...roadAt(graph, ramp, t)! }));
		const { x, y } = samples[2].line;
		const { left, right } = splitSegment(graph, null, ramp, 0.4, graph.createNode(x, y).id)!;
		for (const { t, point } of samples) {
			const at = t < 0.4 ? roadAt(graph, left, t / 0.4) : roadAt(graph, right, (t - 0.4) / 0.6);
			expect(distance(at!.point, point)).toBeLessThan(1e-9);
		}
	}
});

test('cutting and joining an attached street keeps its curve and crosswalk in place', () => {
	const data = sideRoad(preset('street'), { y: 50 });
	Object.assign(data.segments[2], { controlX: 60, controlY: 15 });
	data.nodes.push({ id: 'cw', x: 0, y: 0, crosswalk: { road: 'side', t: 0.35 } });
	const graph = liveShape(data);
	const builder = new Network();
	const drawn = builder.update(graph);
	const crossing = graph.nodes.get('cw')!;
	const before = { x: crossing.x, y: crossing.y };
	const ramp = graph.segments.get('side')!;
	const cut = roadAt(graph, ramp, 0.5)!.line;
	const node = graph.createNode(cut.x, cut.y);
	splitSegment(graph, drawn, ramp, 0.5, node.id);
	const split = builder.update(graph);
	expect(distance(before, crossing)).toBeLessThan(0.01);
	const merged = join(graph, split, joinPlan(graph, node.id)!);
	builder.update(graph);
	expect([merged.controlX, merged.controlY]).toEqual([60, 15]);
	expect(distance(before, crossing)).toBeLessThan(0.01);
});

test('a copied side road attaches to the copied host and lets go when that host is deleted', () => {
	const data = sideRoad(preset('lane'), { y: 10 });
	const graph = liveShape(data);
	const { nodeIds, segmentIds } = layPaste(
		graph,
		{ ...data, kind: 'segments' },
		{
			translation: { dx: 200, dy: 0 },
			snap: null
		}
	);
	const node = graph.nodes.get(nodeIds.get('m')!)!;
	const copy = graph.segments.get(segmentIds.get('side')!)!;
	const host = segmentIds.get('north')!;
	expect(node.junction?.sides?.[copy.id]).toEqual({ road: host, side: 'right' });
	expect(roadAt(graph, copy, 0)!.point).toEqual({ x: 209.75, y: 0 });
	graph.deleteSegment(host);
	expect(node.junction?.sides).toBeUndefined();
});

test('between the two lanes of a street attached at an avenue edge the ground is ground: only the lanes are paved', () => {
	const { scene } = buildModel(sideRoad(preset('street')));
	const asphalt = asphaltOf(scene);
	const walk = drawn(scene, (r) => r === 'walk');
	const verge = drawn(scene, (r) => r === 'verge');
	expect(inside(verge, { x: 8.5, y: 0 })).toBe(true);
	expect(inside(walk, { x: 10.5, y: 0 })).toBe(true);
	for (let x = 12.5; x <= 22; x += 0.5)
		for (const role of [asphalt, walk, verge])
			expect(inside(role, { x, y: 0 }), `drawn at ${x}, 0`).toBe(false);
	expect(inside(asphalt, { x: 20, y: -3 })).toBe(true);
	expect(inside(asphalt, { x: 20, y: 3 })).toBe(true);
	expect(inside(asphalt, { x: 26.5, y: 0 })).toBe(true);
});

test('edge attachment keeps markings on the lane and the centerline continuous to the fork', () => {
	const { scene } = buildModel(sideRoad(preset('street')));
	const node = scene.node('m')!;
	const asphalt = asphaltOf(scene);
	const raised = drawn(scene, (r) => r !== 'lane' && r !== 'paving');
	for (const m of node.markings)
		for (const [k, q] of m.line.entries()) {
			const pts = k ? [{ x: (q.x + m.line[k - 1].x) / 2, y: (q.y + m.line[k - 1].y) / 2 }, q] : [q];
			for (const p of pts) {
				expect(inside(asphalt, p), `on asphalt at ${p.x}, ${p.y}`).toBe(true);
				expect(inside(raised, p), `off the raised ground at ${p.x}, ${p.y}`).toBe(false);
			}
		}
	const meeting = (road: string, colour: Marking['colour'], at: Pt) => {
		const end = scene
			.road(road)!
			.markings.filter((m) => m.colour === colour && !m.dashed)
			.flatMap((m) => [m.line[0], m.line[m.line.length - 1]])
			.reduce((a, b) => (distance(b, at) < distance(a, at) ? b : a));
		expect(distance(end, at), `${road}'s line near ${at.x}, ${at.y}`).toBeLessThan(0.3);
		const found = node.markings.filter(
			(m) =>
				m.colour === colour &&
				!m.dashed &&
				Math.min(distance(m.line[0], end), distance(m.line[m.line.length - 1], end)) < 0.02
		);
		expect(found, `a ${colour} line from ${road}'s at ${at.x}, ${at.y}`).toHaveLength(1);
		return found[0];
	};
	for (const y of [-0.2, 0.2])
		expect(lengthOf(meeting('side', 'yellow', { x: 27.25, y }))).toBeGreaterThan(8);
	const crossing = offset(union(node.crossings.flatMap((c) => c.body.map(toPath))), 0.3);
	for (const [y, road, end] of [
		[-3.3, 'north', -15.75],
		[3.3, 'south', 15.75]
	] as const) {
		const ends = [
			{ line: meeting('side', 'white', { x: 27.25, y }), at: { x: 27.25, y } },
			{ line: meeting(road, 'white', { x: 7.8, y: end }), at: { x: 7.8, y: end } }
		];
		for (const { line, at } of ends) {
			const [a, b] = [line.line[0], line.line[line.line.length - 1]];
			const far = distance(a, at) > distance(b, at) ? a : b;
			expect(inside(crossing, far), `${road}: stops at the crossing`).toBe(true);
		}
		expect(ends.reduce((sum, e) => sum + lengthOf(e.line), 0)).toBeGreaterThan(18);
	}
	const mouth = node.outline.mouths.filter((m) => m.end === 'side:start').flatMap((m) => m.line);
	expect(mouth.length).toBeGreaterThan(1);
	for (const p of mouth) expect(p.x).toBeCloseTo(27.25, 6);
});

test('a sidewalk becomes a crossing where an attached road cuts through it', () => {
	for (const lanes of [preset('street'), preset('lane')]) {
		const { scene } = buildModel(sideRoad(lanes));
		const node = scene.node('m')!;
		const zebra = union(node.crossings.flatMap((c) => c.body.map(toPath)));
		const walk = drawn(scene, (r) => r === 'walk');
		const cars = node.paths.filter(
			(p) => p.kind === 'drive' && (p.from.road === 'side' || p.to.road === 'side')
		);
		for (const car of cars) {
			const k = car.line.findIndex(
				(p, i) => i > 0 && (p.x - 10.5) * (car.line[i - 1].x - 10.5) <= 0
			);
			expect(k, 'the lane crosses the sidewalk').toBeGreaterThan(0);
			const [a, b] = [car.line[k - 1], car.line[k]];
			const f = (10.5 - a.x) / (b.x - a.x || 1);
			const at = { x: 10.5, y: a.y + (b.y - a.y) * f };
			expect(inside(zebra, at), `a crossing at ${at.x}, ${at.y}`).toBe(true);
			expect(inside(walk, at), `no sidewalk at ${at.x}, ${at.y}`).toBe(false);
			for (const d of [-4.5, 4.5])
				expect(inside(walk, { x: 10.5, y: at.y + d }), `sidewalk beside it at ${d}`).toBe(true);
		}
		expect(node.crossings.flatMap((c) => c.runs.map((r) => r.kind))).toEqual(
			node.crossings.map(() => 'zebra')
		);
		expect(node.crossings.length).toBeGreaterThan(0);
		expect(check(scene)).toEqual([]);
	}
});

test('a shallow merge clears the sidewalk inside its junction', () => {
	const data = sideRoad(preset('lane'), { into: true });
	Object.assign(data.nodes[3], { x: 42, y: 90 });
	Object.assign(data.segments[2], { controlX: 12, controlY: 45 });
	const { scene } = buildModel(data);
	const road = scene.road('side')!;
	const mouth = road.edges.map((edge) => edge[edge.length - 1]);
	for (const p of mouth) expect(p.x).toBeGreaterThan(11.94);
	const node = scene.node('m')!;
	expect(node.crossings).toHaveLength(1);
	expect(node.crossings[0].runs.map((r) => r.kind)).toEqual(['zebra']);
	// The sidewalk runs north-south. Each stripe spans it without stretching
	// lengthwise up the ramp, even though vehicles merge almost parallel to it.
	for (const ring of node.crossings[0].runs[0].rings) {
		const y = ring.map((p) => p.y);
		expect(Math.max(...y) - Math.min(...y)).toBeLessThanOrEqual(0.5);
	}
	expect(check(scene)).toEqual([]);
});

test('a perpendicular one-way approach connects to the nearest avenue lane', () => {
	const data = sideRoad(preset('lane'), { into: true });
	// Just outside the avenue's roadway on the east: its 3.5 m lane's middle
	// 1.75 m past the edge, 8 m off the avenue's line.
	const end = attachedEnd(data, 'side', 'm');
	expect(end.x).toBeCloseTo(9.75, 6);
	expect(end.y).toBeCloseTo(0, 6);

	const { scene } = buildModel(data);
	expect(sideMoves(data)).toEqual(['side/l0 > north/l2']);
	expect(scene.node('m')!.approaches).toEqual([]);
	expect(check(scene)).toEqual([]);
});

test('where the road it joins ends, a two-way street takes over the edge it was ended on', () => {
	const data = sideRoad(preset('street'), { through: false });
	expect(attachedEnd(data, 'side', 'm').x).toBeCloseTo(4.5, 6);
});

test('a side road at the fork of a Y joins it, rather than carrying on the stem', () => {
	const lane = createLanesFrom('lane')[0];
	const lanes = (...directions: Lane['direction'][]) =>
		directions.map((direction, i) => ({ ...lane, direction, id: `l${i}` }));
	for (const [x, y] of [
		[-80, 0],
		[-70, 50],
		[-60, -60],
		[80, 5]
	]) {
		const { derived, scene } = buildModel({
			nodes: [
				{ id: 's', x: 0, y: 120 },
				{
					id: 'm',
					x: 0,
					y: 0,
					junction: {
						sides: { left: { road: 'stem', side: 'right' }, right: { road: 'stem', side: 'left' } }
					}
				},
				{ id: 'a', x: -45, y: -110 },
				{ id: 'b', x: 45, y: -110 },
				{ id: 'w', x, y }
			],
			segments: [
				{
					id: 'stem',
					startNodeId: 's',
					endNodeId: 'm',
					lanes: lanes('backward', 'backward', 'forward', 'forward')
				},
				{ id: 'left', startNodeId: 'a', endNodeId: 'm', lanes: lanes('forward', 'forward') },
				{ id: 'right', startNodeId: 'm', endNodeId: 'b', lanes: lanes('forward', 'forward') },
				{ id: 'side', startNodeId: 'w', endNodeId: 'm', lanes: lanes('backward', 'forward') }
			]
		});
		const to = (from: string) =>
			derived.junctions
				.get('m')!
				.connections.filter((c) => c.from.road === from)
				.map((c) => c.to.road);
		const at = `side road to ${x}, ${y}`;
		expect(to('stem'), at).toContain('right');
		expect(to('left'), at).toContain('stem');
		expect(to('side').length, at).toBeGreaterThan(0);
		expect(check(scene), at).toEqual([]);
	}
});
