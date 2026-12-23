import { expect, test } from 'bun:test';
import { splitSegment } from '../src/lib/core/crossings';
import type { Graph } from '../src/lib/core/graph';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { roadAt } from '../src/lib/core/road-line';
import type { GraphData, Lane } from '../src/lib/core/types';
import { curveOf, frameAt } from '../src/lib/geometry/alignment';
import { paintOf } from '../src/lib/rendering/road-meshes';
import { check } from '../src/lib/road-model/checks';
import { inside, offset, subtract, toPath, union } from '../src/lib/road-model/clip';
import type { Drawing } from '../src/lib/road-model/drawing';
import { dist, offsetPoint } from '../src/lib/road-model/geometry';
import type { Pt } from '../src/lib/road-model/model';
import { buildModel, liveShape, nodeOf, readScene, segmentOf } from './model';

const LANE = 5;
const ring = (graph: GraphData) => graph.segments.filter((s) => s.id.startsWith('ring-'));
const legs = (graph: GraphData, way: 'in' | 'out') =>
	graph.segments.map((s) => s.id).filter((id) => id.endsWith(`-${way}-leg`));

function layers(scene: Drawing) {
	const all = [
		...scene.place.roads.map((r) => scene.road(r.id)!),
		...scene.place.junctions.map((j) => scene.node(j.id)!)
	];
	const ground = (roles: string[]) =>
		union(
			all.flatMap((d) =>
				d.surfaces
					.filter((s) => roles.includes(s.role))
					.flatMap((s) =>
						'left' in s.shape ? [[...s.shape.left, ...[...s.shape.right].reverse()]] : s.shape
					)
					.map(toPath)
			)
		);
	const paint = (colour: string) =>
		union(
			all.flatMap((d) =>
				paintOf(d)
					.filter((p) => p.colour === colour)
					.flatMap((p) => p.rings.map(toPath))
			)
		);
	return {
		asphalt: ground(['lane', 'paving']),
		sidewalk: ground(['walk']),
		white: paint('white'),
		yellow: paint('yellow')
	};
}

// Places drawn in one and not the other, leaving out slivers up to `width`.
function differences(a: Drawing, b: Drawing, width: number) {
	const [p, q] = [layers(a), layers(b)];
	return (['asphalt', 'sidewalk', 'white', 'yellow'] as const).filter(
		(k) => offset([...subtract(p[k], q[k]), ...subtract(q[k], p[k])], -width / 2).length
	);
}

function split(graph: Graph, id: string, t: number) {
	const road = graph.segments.get(id)!;
	const { x, y } = roadAt(graph, road, t)!.point;
	splitSegment(graph, null, road, t, graph.createNode(x, y).id, { x, y });
}

// Every half metre round the ring: its centre, and the way out from the island.
function around(graph: GraphData) {
	return ring(graph).flatMap((s) => {
		const curve = curveOf(s, nodeOf(graph, s.startNodeId), nodeOf(graph, s.endNodeId));
		const path = { curve, from: 0, length: curve.length };
		return Array.from({ length: Math.floor(curve.length * 2) }, (_, i) => {
			const { p, n } = frameAt(path, i / 2);
			return { p, out: n, road: s.id, along: i / 2 / curve.length };
		});
	});
}

test('a compact roundabout of short segments keeps its lane width and inner line all the way round', () => {
	const graph = readScene('compact-roundabout');
	const { scene } = buildModel(graph);
	expect(check(scene)).toEqual([]);
	const { asphalt, white, yellow } = layers(scene);
	const lines = { white: offset(white, 0.05), yellow: offset(yellow, 0.05) };
	const bare: Pt[] = [];
	const mouths: Pt[] = [];
	for (const { p, out, road, along } of around(graph)) {
		const at = (d: number) => offsetPoint(p, out, d);
		const where = `${road} at ${along.toFixed(2)}`;
		expect(inside(asphalt, at(-LANE / 2 + 0.1)), where).toBe(true);
		expect(inside(asphalt, at(LANE / 2 - 0.1)), where).toBe(true);
		expect(inside(asphalt, at(-LANE / 2 - 0.1)), where).toBe(false);
		expect(inside(lines.yellow, at(-LANE / 2 + 0.2)), where).toBe(true);
		if (!inside(lines.white, at(LANE / 2 - 0.2))) bare.push(p);
		if (inside(asphalt, at(LANE / 2 + 0.4))) mouths.push(p);
		// Past an island, from an arm's exit to its entry.
		else if (road.endsWith('-out') && Math.abs(along - 0.5) < 0.1)
			expect(inside(lines.white, at(LANE / 2 - 0.2)), where).toBe(true);
	}
	// The outer line stops only for a mouth and its rounded corners.
	for (const p of bare) expect(Math.min(...mouths.map((q) => dist(p, q)))).toBeLessThan(1.5);
});

test('a roundabout is entered, followed and left one way, and only its entries yield', () => {
	const graph = readScene('compact-roundabout');
	const { derived, scene } = buildModel(graph);
	const joins = [...derived.junctions.values()].filter((j) =>
		j.ends.some((e) => e.road.startsWith('ring-'))
	);
	expect(joins).toHaveLength(8);
	for (const j of joins) {
		const [arm, way] = j.id.split('-');
		const leg = `${j.id}-leg`;
		const into = j.ends.find((e) => e.road !== leg && e.end === 'end')!.road;
		const on = `ring-${arm}-${way}`;
		const moves = j.connections.map((c) => `${c.from.road}>${c.to.road}`).sort();
		expect(moves).toEqual(
			[`${into}>${on}`, way === 'in' ? `${leg}>${on}` : `${into}>${leg}`].sort()
		);
		expect(j.control).toEqual({
			[`${into}:end`]: 'none',
			...(way === 'in' && { [`${leg}:end`]: 'yield' })
		});
	}
	// Nor does an exit turn back into the entry beside it at the far end.
	for (const arm of ['n', 'e', 's', 'w']) {
		const fork = derived.junctions.get(`${arm}-fork`)!;
		expect(fork.connections.map((c) => `${c.from.road}>${c.to.road}`).sort()).toEqual([
			`${arm}-arm>${arm}-in-leg`,
			`${arm}-out-leg>${arm}-arm`
		]);
		expect(new Set(Object.values(fork.control))).toEqual(new Set(['none']));
	}
	const signs = scene.place.junctions.flatMap((j) => scene.node(j.id)!.signs);
	const yields = signs.flatMap((s) => (s.kind === 'yield' ? s.lanes.map((l) => l.road) : []));
	expect(yields.sort()).toEqual(legs(graph, 'in').sort());
	expect(signs.some((s) => s.kind === 'stop')).toBe(false);
});

test("an arm's double yellow runs on to its island, one line to each leg", () => {
	const { scene } = buildModel(readScene('compact-roundabout'));
	const ends = (lines: { colour: string; line: { x: number; y: number }[] }[]) =>
		lines.filter((m) => m.colour === 'yellow').flatMap((m) => [m.line[0], m.line.at(-1)!]);
	for (const arm of ['n', 'e', 's', 'w']) {
		const carried = scene.node(`${arm}-fork`)!.markings.filter((m) => m.colour === 'yellow');
		expect(carried).toHaveLength(2);
		const roads = [`${arm}-arm`, `${arm}-in-leg`, `${arm}-out-leg`].map((id) =>
			ends(scene.road(id)!.markings)
		);
		const met = ends(carried).map((p) =>
			roads.findIndex((road) => road.some((q) => Math.hypot(p.x - q.x, p.y - q.y) < 0.02))
		);
		expect(met.sort()).toEqual([0, 0, 1, 2]);
	}
});

test('a node where the ring only carries on changes nothing about the roundabout', () => {
	const graph = readScene('compact-roundabout');
	const { scene } = buildModel(graph);
	for (const t of [0.5, 0.2, 0.85]) {
		const live = liveShape(graph);
		for (const { id } of ring(graph)) split(live, id, t);
		const cut = buildModel(live).scene;
		expect(check(cut), `split at ${t}`).toEqual([]);
		// Curves are drawn as chords, which start again at each cut.
		expect(differences(scene, cut, 0.1), `split at ${t}`).toEqual([]);
	}
});

function resized(k: number) {
	const graph = readScene('compact-roundabout');
	for (const n of graph.nodes) [n.x, n.y] = [n.x * k, n.y * k];
	for (const s of graph.segments)
		if (s.controlX !== undefined) [s.controlX, s.controlY] = [s.controlX * k, s.controlY! * k];
	return graph;
}

test('the same roundabout drawn smaller or larger is as clean', () => {
	for (const k of [0.8, 0.9, 1.25, 1.6])
		expect(check(buildModel(resized(k)).scene), `scale ${k}`).toEqual([]);
});

// Side streets at `sides` along a street, on alternate sides, and nodes at
// `cuts` where the street only carries on.
function sideStreets(sides: number[], cuts: number[] = []): GraphData {
	const along = [-80, ...[...sides, ...cuts].sort((a, b) => a - b), 90];
	const lanes = () => createLanesFrom('street').map((l, i) => ({ ...l, id: `l${i}` }));
	const road = (id: string, startNodeId: string, endNodeId: string) => ({
		id,
		startNodeId,
		endNodeId,
		lanes: lanes()
	});
	return {
		nodes: [
			...along.map((x) => ({ id: `at${x}`, x, y: 0 })),
			...sides.map((x, i) => ({ id: `off${x}`, x, y: i % 2 ? 80 : -80 }))
		],
		segments: [
			...along.slice(1).map((x, i) => road(`to${x}`, `at${along[i]}`, `at${x}`)),
			...sides.map((x) => road(`side${x}`, `off${x}`, `at${x}`))
		]
	};
}

test('side streets a few metres apart have whole corners, in any drawing order', () => {
	for (const apart of [5, 6, 7, 8, 9, 10, 12])
		for (const cuts of [[], [2], [3.5]])
			for (const reversed of [false, true]) {
				const graph = sideStreets([0, apart], cuts);
				if (reversed) graph.segments.reverse();
				const { scene } = buildModel(graph);
				expect(check(scene), `${apart} m apart, cut at ${cuts}, ${reversed}`).toEqual([]);
			}
});

test('splitting a street beside a junction leaves its corner alone', () => {
	const { scene } = buildModel(sideStreets([0]));
	for (const cut of [1, 2, 4, 6, 8]) {
		const other = buildModel(sideStreets([0], [cut])).scene;
		expect(check(other), `${cut} m`).toEqual([]);
		expect(differences(scene, other, 0.02), `${cut} m`).toEqual([]);
	}
});

test('splitting an arm beside a junction keeps its sign, and its crosswalk where that has room', () => {
	for (const cut of [2, 4, 6, 9, 14]) {
		const graph = liveShape(sideStreets([0]));
		split(graph, 'side0', 1 - cut / 80);
		const { scene } = buildModel(graph);
		expect(check(scene), `${cut} m`).toEqual([]);
		const signs = scene.place.junctions.flatMap((j) => scene.node(j.id)!.signs);
		expect(
			signs.filter((s) => s.kind === 'stop'),
			`${cut} m`
		).toHaveLength(1);
		const crossings = scene.place.roads.flatMap((r) => scene.road(r.id)!.crossings);
		expect(crossings, `${cut} m`).toHaveLength(cut < 6 ? 0 : 1);
	}
	const graph = liveShape(readScene('compact-roundabout'));
	split(graph, 'e-in-leg', 0.92);
	const { scene } = buildModel(graph);
	expect(check(scene)).toEqual([]);
	const signs = scene.place.junctions.flatMap((j) => scene.node(j.id)!.signs);
	expect(signs.filter((s) => s.kind === 'yield')).toHaveLength(4);
});

test('a road that loops back to its own junction is drawn all the way round', () => {
	const lanes = () => createLanesFrom('street').map((l, i) => ({ ...l, id: `l${i}` }));
	const at = (deg: number) => ({
		x: 24 - 20 * Math.cos((deg * Math.PI) / 180),
		y: 20 * Math.sin((deg * Math.PI) / 180)
	});
	for (const count of [3, 4, 6]) {
		const stops = Array.from({ length: count }, (_, i) => ({
			id: i ? `loop${i}` : 'mouth',
			...at((360 * i) / count)
		}));
		const graph: GraphData = {
			nodes: [{ id: 'far', x: -60, y: 0 }, ...stops],
			segments: [
				{ id: 'stem', startNodeId: 'far', endNodeId: 'mouth', lanes: lanes() },
				...stops.map((from, i) => {
					const middle = at((360 * (i + 0.5)) / count);
					const reach = 1 / Math.cos(Math.PI / count) ** 2;
					return {
						id: `round${i}`,
						startNodeId: from.id,
						endNodeId: stops[(i + 1) % count].id,
						controlX: 24 + (middle.x - 24) * Math.sqrt(reach),
						controlY: middle.y * Math.sqrt(reach),
						lanes: lanes()
					};
				})
			]
		};
		const { scene } = buildModel(graph);
		expect(check(scene), `${count} pieces`).toEqual([]);
		expect(scene.place.roads, `${count} pieces`).toHaveLength(count + 1);
	}
});

test('a small roundabout with a sidewalk round the outside keeps its island', () => {
	for (const k of [0.7, 0.8, 1]) {
		const graph = resized(k);
		// The right of a road going anticlockwise round the ring is its outside.
		for (const s of graph.segments)
			if (!s.id.endsWith('-arm')) {
				s.lanes.push({ ...createLanesFrom('street')[0], id: 'walk' });
				s.offsetStart = s.offsetEnd = 1;
			}
		const { scene } = buildModel(graph);
		expect(check(scene), `scale ${k}`).toEqual([]);
		expect(inside(layers(scene).asphalt, { x: 0, y: 0 }), `scale ${k}`).toBe(false);
	}
});

test('no road is left with both ends in one junction where a divided road is crossed', () => {
	const lanes = (count: number) =>
		Array.from({ length: count }, (_, i) => ({ ...createLanesFrom('lane')[0], id: `l${i}` }));
	const street = () => createLanesFrom('street').map((l, i) => ({ ...l, id: `l${i}` }));
	for (const gap of [12, 14, 16])
		for (const skew of [0, 4, 8]) {
			const places: Record<string, [number, number]> = {
				southFrom: [0, -90],
				south: [0, 0],
				cut: [0, 6],
				southTo: [0, 90],
				northFrom: [gap, 90],
				north: [gap, skew],
				northTo: [gap, -90],
				west: [-70, -10],
				east: [gap + 70, skew + 10]
			};
			const roads: [string, string, Lane[]][] = [
				['southFrom', 'south', lanes(3)],
				['south', 'cut', lanes(3)],
				['cut', 'southTo', lanes(2)],
				['northFrom', 'north', lanes(3)],
				['north', 'northTo', lanes(3)],
				['west', 'south', street()],
				['north', 'east', street()],
				['south', 'north', lanes(1)],
				['cut', 'north', lanes(1)]
			];
			const { scene } = buildModel({
				nodes: Object.entries(places).map(([id, [x, y]]) => ({ id, x, y })),
				segments: roads.map(([startNodeId, endNodeId, lanes]) => ({
					id: `${startNodeId}-${endNodeId}`,
					startNodeId,
					endNodeId,
					lanes
				}))
			});
			const at = `${gap} m apart, ${skew} m askew`;
			for (const { ends } of scene.place.junctions)
				expect(new Set(ends.map((e) => e.road)).size, at).toBe(ends.length);
			expect(check(scene), at).toEqual([]);
		}
});

// Rings a few metres across, anticlockwise, each arm split into its two halves.
type Arm = [id: string, x: number, y: number, node: number, way: 'in' | 'out', control?: Pt];
function smallRing(nodes: [number, number, control: [number, number]][], arms: Arm[]): GraphData {
	const lane = { ...createLanesFrom('lane')[0], width: 3.5 };
	const walk = { ...createLanesFrom('street')[0], width: 1.5 };
	const numbered = (lanes: Lane[]) => lanes.map((l, i) => ({ ...l, id: `l${i}` }));
	return {
		nodes: [
			...nodes.map(([x, y], i) => ({ id: `r${i}`, x, y })),
			...arms.map(([id, x, y]) => ({ id: `${id}-far`, x, y }))
		],
		segments: [
			...nodes.map(([, , [controlX, controlY]], i) => ({
				id: `ring-${i}`,
				startNodeId: `r${i}`,
				endNodeId: `r${(i + 1) % nodes.length}`,
				controlX,
				controlY,
				lanes: numbered([{ ...lane, width: 5 }])
			})),
			...arms.map(([id, , , node, way, control]) => ({
				id,
				startNodeId: way === 'in' ? `${id}-far` : `r${node}`,
				endNodeId: way === 'in' ? `r${node}` : `${id}-far`,
				...(control && { controlX: control.x, controlY: control.y }),
				offsetStart: 0.75,
				offsetEnd: 0.75,
				lanes: numbered([lane, walk])
			}))
		]
	};
}

test('a ring merged into two halves keeps its island round, and the way round it', () => {
	const graph = smallRing(
		[
			[9.4, 1.4, [10.1, -1.8]],
			[8.7, -4.7, [6.4, -9.3]],
			[1.4, -10.1, [-1.8, -10.5]],
			[-4.7, -9, [-7.6, -7.4]],
			[-8.9, -4.5, [-10.6, -0.9]],
			[-9.2, 2.8, [-8.1, 5.9]],
			[-5.3, 7.6, [-0.2, 10.9]],
			[6.4, 6.7, [8.6, 5.3]]
		],
		[
			['e-out', 45, 1, 0, 'out'],
			['e-in', 45, -7, 1, 'in'],
			['n-out', 0.3, -47.6, 2, 'out'],
			['n-in', -4.6, -47.1, 3, 'in', { x: -6.8, y: -25.5 }],
			['w-out', -47.9, -4.6, 4, 'out'],
			['w-in', -47.9, 3.4, 5, 'in'],
			['s-out', 0.5, 49.6, 6, 'out'],
			['s-in', 8, 49.6, 7, 'in']
		]
	);
	const { scene } = buildModel(graph);
	const { asphalt } = layers(scene);
	for (let a = 0; a < 2 * Math.PI; a += Math.PI / 12) {
		const at = (r: number) => ({ x: Math.cos(a) * r, y: Math.sin(a) * r });
		expect(inside(asphalt, at(6)), `island at ${a}`).toBe(false);
		expect(inside(asphalt, at(9)), `ring at ${a}`).toBe(true);
	}
	const round = scene.place.junctions.filter((j) => j.members.some((m) => m.startsWith('r')));
	expect(Math.max(...round.map((j) => j.members.length))).toBeGreaterThan(2);
	for (const { id, connections } of round)
		expect(
			connections.some((c) => [c.from, c.to].every((l) => l.road.startsWith('ring'))),
			id
		).toBe(true);
});

test('a slip road that leaves back over its junction has a whole mouth', () => {
	const lanes = (direction: 'forward' | 'backward') => ({
		...createLanesFrom('lane')[0],
		direction
	});
	const two = [lanes('backward'), lanes('forward')];
	const at = {
		e: [80, 0],
		a: [0, 0],
		b: [-20, 0],
		w: [-90, 0],
		nw: [-60, -60],
		s: [-45, -70],
		on: [-80, 8]
	};
	const roads: [string, string, string, Lane[]][] = [
		['east', 'e', 'a', two],
		['link', 'a', 'b', two],
		['west', 'b', 'w', two],
		['north', 'b', 'nw', [lanes('forward'), lanes('forward')]],
		['slip', 'a', 's', [lanes('forward')]],
		['entry', 'on', 'a', [lanes('forward')]]
	];
	const { scene } = buildModel({
		nodes: Object.entries(at).map(([id, [x, y]]) => ({ id, x, y })),
		segments: roads.map(([id, startNodeId, endNodeId, section]) => ({
			id,
			startNodeId,
			endNodeId,
			lanes: section.map((l, i) => ({ ...l, id: `l${i}` })),
			...(id === 'slip' && { controlX: -30, controlY: -30 })
		}))
	});
	expect(scene.place.junctions.some((j) => j.members.length > 1)).toBe(true);
	expect(check(scene).filter((f) => f.startsWith('hole'))).toEqual([]);
});

test('a sidewalk lies outside the curb where two mouths stand proud of it', () => {
	const street = createLanesFrom('street');
	const carriageway = [0, 1].map(() => createLanesFrom('lane')[0]);
	const roads: [string, string, string, Lane[]][] = [
		['west', 'w', 'a', street],
		['middle', 'a', 'b', street],
		['east', 'b', 'e', street],
		['in', 's', 'a', carriageway],
		['out', 'b', 't', carriageway]
	];
	const at = { w: [-60, 0], a: [0, 0], b: [3, 0], e: [60, 0], s: [0, 28], t: [3, 28] };
	const { scene } = buildModel({
		nodes: Object.entries(at).map(([id, [x, y]]) => ({ id, x, y })),
		segments: roads.map(([id, startNodeId, endNodeId, section]) => ({
			id,
			startNodeId,
			endNodeId,
			lanes: section.map((l, i) => ({ ...l, id: `l${i}` }))
		}))
	});
	expect(check(scene).filter((f) => f.includes('seam'))).toEqual([]);
});

test('an entry that bends as it meets a small ring keeps its width all the way in', () => {
	const graph = smallRing(
		[
			[8.8, -4.3, [8, -6.3]],
			[5.2, -8, [-0.2, -11.2]],
			[-5.3, -7.5, [-7.1, -6.3]],
			[-8.1, -4.4, [-11, 0.8]],
			[-6.6, 6.8, [-5.8, 7.9]],
			[-4.5, 8.4, [3.1, 11.4]],
			[6.7, 7.3, [7.5, 6.4]],
			[8.3, 5.4, [11.1, 2.2]]
		],
		[
			['s-in', 4.6, 40, 6, 'in', { x: 3.6, y: 14 }],
			['s-out', -2.1, 40, 5, 'out', { x: -2.5, y: 14.5 }],
			['e-in', 33, 1.3, 0, 'in'],
			['e-out', 32.9, 3.5, 7, 'out']
		]
	);
	const { scene } = buildModel(graph);
	const { asphalt } = layers(scene);
	const { curve } = scene.roadsById.get('s-in')!.path;
	for (let d = 1; d < curve.length; d += 0.5) {
		const { p, n } = frameAt({ curve, from: 0, length: curve.length }, d);
		for (const side of [-1, 1])
			expect(inside(asphalt, offsetPoint(p, n, side * 1.4)), `${d} m in, ${side}`).toBe(true);
	}
});

test('a zebra and its stop line keep clear of each other however near the road is split', () => {
	for (const x of [0, 50, 90])
		for (const cut of [6, 8, 10, 12, 14, 16]) {
			const data = sideStreets([0]);
			nodeOf(data, 'off0').x = x;
			// A side road without sidewalks takes its zebra from the street's.
			segmentOf(data, 'side0').lanes = ['forward', 'backward'].map((direction, i) => ({
				...createLanesFrom('lane')[0],
				direction: direction as Lane['direction'],
				id: `l${i}`
			}));
			const graph = liveShape(data);
			split(graph, 'side0', 1 - cut / Math.hypot(x, 80));
			const faults = check(buildModel(graph).scene);
			expect(faults, `${cut} m from the junction, ${x} m aslant`).toEqual([]);
		}
});
