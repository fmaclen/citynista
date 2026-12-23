import { expect, test } from 'bun:test';
import { Graph } from '../src/lib/core/graph';
import { getTotalWidth } from '../src/lib/core/lane-template';
import { Network } from '../src/lib/core/place';
import type { GraphData } from '../src/lib/core/types';
import { fitStreet } from '../scripts/fit-curves';
import {
	applyControls,
	applyTurns,
	index,
	layRoads,
	makeRoom,
	mergeStranded,
	networkOf,
	type OsmRelation,
	type OsmWay,
	sidewalkCover,
	streetsOf,
	type Tags,
	vehicleLanes
} from '../scripts/import-osm';
import { buildingFrom, sceneryFrom, seaFrom } from '../scripts/osm-scenery';

// The hand-made maps are drawn in metres, x east and y south.
const project = (p: { lat: number; lon: number }) => ({ x: p.lon, y: p.lat });
const everywhere = { inTown: () => true, inRegion: () => true };
let ways = 0;
const way = (tags: Tags, ...line: [id: number, x: number, y: number][]): OsmWay => ({
	type: 'way',
	id: ++ways,
	tags: { highway: 'residential', ...tags },
	nodes: line.map(([id]) => id),
	geometry: line.map(([, x, y]) => ({ lon: x, lat: y }))
});
const lay = (map: OsmWay[], signs?: Map<string, Tags>) =>
	layRoads(
		streetsOf(networkOf(map, project, everywhere), () => [false, false]),
		signs
	);
const at = (graph: GraphData, x: number, y: number) =>
	graph.nodes.find((n) => Math.hypot(n.x - x, n.y - y) < 0.1)!;
const junctionAt = (graph: GraphData, x: number, y: number) => {
	const live = new Graph();
	live.fromJSON(graph);
	return new Network().update(live).junctions.get(at(graph, x, y).id)!;
};

test('lanes follow the tags, left to right along the way', () => {
	const section = (t: Tags) =>
		vehicleLanes({ highway: 'secondary', ...t }).map((l) => `${l.direction[0]}${l.width}`);
	expect(section({})).toEqual(['b3.3', 'f3.3']);
	expect(section({ highway: 'residential', lanes: '1' })).toEqual(['b3', 'f3']);
	expect(section({ lanes: '5', 'lanes:forward': '4', 'lanes:backward': '1' })).toEqual([
		'b3.3',
		'f3.3',
		'f3.3',
		'f3.3',
		'f3.3'
	]);
	expect(section({ highway: 'tertiary', junction: 'roundabout' })).toEqual(['f5']);
	expect(section({ highway: 'trunk', oneway: 'yes', lanes: '3' })).toEqual([
		'f3.5',
		'f3.5',
		'f3.5'
	]);
	expect(section({ oneway: '-1', lanes: '1' })).toEqual(['b3.5']);
	expect(section({ lanes: '2', width: '8' })).toEqual(['b4', 'f4']);
});

test('a street keeps nodes only at junctions and changes of section', () => {
	const { graph } = lay([
		way({}, [1, 0, 0], [2, 60, 0.2], [3, 100, 0]),
		way({}, [3, 100, 0], [4, 150, 0], [5, 200, 0]),
		way({ lanes: '4' }, [5, 200, 0], [6, 300, 0]),
		way({}, [3, 100, 0], [7, 100, 80])
	]);
	expect(graph.nodes.map((n) => [n.x, n.y]).sort((a, b) => a[0] - b[0] || a[1] - b[1])).toEqual([
		[0, 0],
		[100, 0],
		[100, 80],
		[200, 0],
		[300, 0]
	]);
	expect(graph.segments.every((s) => s.controlX === undefined)).toBe(true);
});

test('roads that only cross on the map are not joined', () => {
	const { graph } = lay([way({}, [1, -50, 0], [2, 50, 0]), way({}, [3, 0, -50], [4, 0, 50])]);
	expect([graph.nodes.length, graph.segments.length]).toEqual([4, 2]);
});

test('a rounded corner becomes one curve that leaves each side straight', () => {
	const arc = Array.from({ length: 7 }, (_, i) => {
		const a = (Math.PI / 2) * (i / 6);
		return { x: 100 + 20 * Math.sin(a), y: 20 - 20 * Math.cos(a) };
	});
	const points = [{ x: 0, y: 0 }, ...arc, { x: 120, y: 120 }];
	const pieces = fitStreet(points, new Set([0, points.length - 1]), 5);
	expect(pieces.map((p) => !!p.control)).toEqual([false, true, false]);
	const [before, bend, after] = pieces;
	expect(bend.control!.y).toBeCloseTo(before.b.y, 0);
	expect(bend.control!.x).toBeCloseTo(after.a.x, 0);
});

test('a square corner stays a corner', () => {
	const points = [
		{ x: 0, y: 0 },
		{ x: 80, y: 0 },
		{ x: 80, y: 80 }
	];
	const pieces = fitStreet(points, new Set([0, 2]), 5);
	expect(pieces.map((p) => [p.b.x, p.b.y, !!p.control])).toEqual([
		[80, 0, false],
		[80, 80, false]
	]);
});

test('a ring closes without a kink', () => {
	const ring = Array.from({ length: 17 }, (_, i) => {
		const a = (-2 * Math.PI * (i % 16)) / 16;
		return { x: 15 * Math.cos(a), y: 15 * Math.sin(a) };
	});
	const pieces = fitStreet(ring, new Set([0, 4, 8, 12, 16]), 4, { closed: true });
	pieces.forEach((piece, i) => {
		const next = pieces[(i + 1) % pieces.length];
		const u = { x: piece.b.x - piece.control!.x, y: piece.b.y - piece.control!.y };
		const v = { x: next.control!.x - next.a.x, y: next.control!.y - next.a.y };
		expect(Math.abs(Math.atan2(u.x * v.y - u.y * v.x, u.x * v.x + u.y * v.y))).toBeLessThan(0.02);
	});
});

test('roads are cut at the edge of the region, or kept to a junction just beyond', () => {
	const map = [
		way({}, [1, 0, 0], [2, 500, 0]),
		way({}, [1, 0, 0], [3, 0, 230], [4, 0, 400]),
		way({}, [3, 0, 230], [5, 90, 230]),
		way({}, [8, 900, 0], [9, 900, 50])
	];
	const region = { inTown: (p: { x: number }) => p.x < 100, inRegion: () => true };
	const inRegion = (p: { x: number; y: number }) => p.x < 200 && p.y < 200;
	const [chain, ...rest] = networkOf(map, project, { ...region, inRegion });
	const ends = [chain.points[0], chain.points.at(-1)!].map((p) => `${Math.round(p.x)},${p.y}`);
	expect(ends.sort()).toEqual(['0,230', '200,0']);
	expect(rest).toEqual([]);
});

test('a sidewalk belongs to the nearest road on its side', () => {
	const chains = networkOf(
		[way({}, [1, 0, 0], [2, 100, 0]), way({}, [3, 0, 9], [4, 100, 9])],
		project,
		everywhere
	);
	const line = (y: number) => ({ a: { x: 0, y }, b: { x: 100, y } });
	const roads = index([line(0), line(9)]);
	const walks = index([line(14), { a: { x: 50, y: -8 }, b: { x: 50, y: 20 } }]);
	expect(chains.map((c) => sidewalkCover(c, walks, roads))).toEqual([
		[0, 0],
		[0, 1]
	]);
});

test('a sidewalk on one side leaves the lanes on the mapped line', () => {
	const chains = networkOf([way({}, [1, 0, 0], [2, 100, 0])], project, everywhere);
	const [road] = layRoads(streetsOf(chains, () => [false, true])).graph.segments;
	expect(road.lanes.map((l) => l.role)).toEqual(['vehicle', 'vehicle', 'pedestrian']);
	expect([road.offsetStart, road.offsetEnd]).toEqual([0.75, 0.75]);
});

// A two-way street from the west meets one running north and south.
const crossroads = (arrows: Tags) => [
	way(
		{ lanes: '4', 'lanes:forward': '3', 'lanes:backward': '1', ...arrows },
		[1, -90, 0],
		[2, 0, 0]
	),
	way({ lanes: '4' }, [2, 0, 0], [3, 90, 0]),
	way({}, [4, 0, -90], [2, 0, 0], [5, 0, 90])
];
const turnsFrom = (graph: GraphData) => {
	const from = graph.segments.find(
		(s) => s.lanes.length === 4 && s.endNodeId === at(graph, 0, 0).id
	)!;
	const far = (id: string) => {
		const road = graph.segments.find((s) => s.id === id)!;
		const n = [road.startNodeId, road.endNodeId]
			.map((node) => graph.nodes.find((x) => x.id === node)!)
			.find((x) => x.x || x.y)!;
		return n.y < 0 ? 'north' : n.y > 0 ? 'south' : 'east';
	};
	return junctionAt(graph, 0, 0)
		.connections.filter((c) => c.from.road === from.id)
		.map((c) => `${c.from.lane}>${far(c.to.road)}`)
		.sort();
};

test('mapped arrows replace the automatic turns; a bare lane goes straight on', () => {
	const { graph, approaches } = lay(crossroads({ 'turn:lanes:forward': 'left||' }));
	applyTurns(graph, approaches);
	expect(turnsFrom(graph)).toEqual(['l1>north', 'l2>east', 'l3>east', 'l3>south']);
});

test('arrows that carry on past a side street wait for the next junction', () => {
	const tags = { oneway: 'yes', lanes: '2', 'turn:lanes': 'left|through' };
	const { approaches } = lay([
		way(tags, [1, 0, 0], [2, 50, 0], [3, 100, 0]),
		way({}, [2, 50, 0], [4, 50, -50]),
		way({}, [5, 100, -50], [3, 100, 0], [6, 100, 50])
	]);
	expect([...approaches.values()].filter((a) => a.turns)).toHaveLength(1);
});

test('every lane that can leave a junction has an exit', () => {
	const { graph } = lay([
		way({ oneway: 'yes', lanes: '3' }, [1, -90, 0], [2, 0, 0]),
		way({ oneway: 'yes', lanes: '1' }, [2, 0, 0], [3, 90, 0]),
		way({ oneway: 'yes' }, [4, 0, 90], [2, 0, 0])
	]);
	mergeStranded(graph);
	const { connections } = junctionAt(graph, 0, 0);
	expect(new Set(connections.map((c) => `${c.from.road}/${c.from.lane}`)).size).toBe(4);
});

test('a sign stops the traffic it faces, and nobody else', () => {
	const map = [
		way({}, [1, -90, 0], [2, 0, 0], [3, 90, 0]),
		way({}, [2, 0, 0], [4, 0, 8], [5, 0, 90])
	];
	const controlsWith = (direction: string) => {
		const { graph, approaches } = lay(map, new Map([['4', { highway: 'stop', direction }]]));
		applyControls(graph, approaches);
		return [...approaches].filter(([, a]) => a.control).length;
	};
	// The side street is drawn away from the junction.
	expect(controlsWith('backward')).toBe(1);
	expect(controlsWith('forward')).toBe(0);
	const { graph, approaches } = lay(map, new Map([['4', { highway: 'traffic_signals' }]]));
	applyControls(graph, approaches);
	expect(Object.values(junctionAt(graph, 0, 0).control)).toEqual(['signal', 'signal', 'signal']);
});

test('a lake keeps its island, and touching water is one body', () => {
	const ring = (r: number, x = 0) =>
		[
			[x - r, -r],
			[x + r, -r],
			[x + r, r],
			[x - r, r],
			[x - r, -r]
		].map(([lon, lat]) => ({ lon, lat }));
	const lake: OsmRelation = {
		type: 'relation',
		id: 1,
		bounds: { minlat: 0, minlon: 0, maxlat: 0, maxlon: 0 },
		tags: { natural: 'water' },
		members: [
			// An outline in two pieces that run the same way round from each end.
			{ type: 'way', ref: 1, role: 'outer', geometry: ring(50).slice(0, 3) },
			{ type: 'way', ref: 2, role: 'outer', geometry: ring(50).slice(2).reverse() },
			{ type: 'way', ref: 3, role: 'inner', geometry: ring(10) }
		]
	};
	const canal = { ...way({ waterway: 'canal', width: '10' }, [1, 40, 0], [2, 200, 0]) };
	const pond = { ...way({ natural: 'water' }), geometry: ring(2, -300) };
	const wood = { ...way({ natural: 'wood' }), geometry: ring(5) };
	const park = { ...way({ leisure: 'park' }), geometry: ring(60) };
	const { water, parks } = sceneryFrom([lake, canal, pond, wood, park], project, 1000, () => true);
	expect(water).toHaveLength(1);
	expect(water[0]).toHaveLength(2);
	expect(Math.max(...water[0][0].map((p) => p.x))).toBeCloseTo(205, 0);
	// The canal opens the park round the lake. On the island it rings the wood.
	expect(parks.map(({ wooded, rings }) => [wooded, rings.length])).toEqual([
		[true, 1],
		[false, 1],
		[false, 2]
	]);
});

test('the sea fills the world to the right of the coast', () => {
	// Going north up the middle, the sea is to the east.
	const [sea] = seaFrom(
		[
			[
				{ x: 0, y: 200 },
				{ x: 0, y: -200 }
			]
		],
		100
	);
	expect(sea.map((p) => [p.x, p.y])).toEqual([
		[0, 100],
		[0, -100],
		[100, -100],
		[100, 100]
	]);
});

test('a building keeps its outline, and walls lower than the top the map records', () => {
	const ring = (w: number, h: number) =>
		[
			[0, 0],
			[w / 2, 0.1],
			[w, 0],
			[w, h],
			[0, h],
			[0, 0]
		].map(([x, y]) => ({ x, y }));
	expect(buildingFrom({ building: 'yes' }, ring(10, 10))).toEqual([
		0, 3.1, 0, 0, 10, 0, 10, 10, 0, 10
	]);
	const start = (t: Tags, w: number, h: number) => buildingFrom(t, ring(w, h))?.slice(0, 2);
	// The ridge of one storey, then of two.
	expect(start({ building: 'yes', height: '4.5' }, 10, 10)).toEqual([0, 3.1]);
	expect(start({ building: 'yes', height: '8' }, 10, 10)).toEqual([0, 6]);
	// A shop is one whatever its size.
	expect(start({ building: 'yes', shop: 'bakery' }, 10, 10)![0]).toBe(1);
	expect(start({ building: 'yes' }, 30, 30)).toEqual([1, 5]);
	expect(start({ building: 'retail', height: '10' }, 10, 10)).toEqual([1, 5.5]);
	expect(start({ building: 'school', 'building:levels': '2' }, 10, 10)).toEqual([1, 8.4]);
	expect(start({ building: 'shed' }, 3, 3)).toBeUndefined();
});

test('two roads mapped closer than they are wide are narrowed until they fit, if they can', () => {
	const { graph } = lay(
		[0, 5.5, 60, 64].map((y, i) => way({}, [2 * i + 1, 0, y], [2 * i + 2, 100, y]))
	);
	const widths = () => graph.segments.map((s) => getTotalWidth(s.lanes));
	expect(widths()).toEqual([6, 6, 6, 6]);
	makeRoom(graph);
	const [a, b, ...tooClose] = widths();
	expect((a + b) / 2).toBeLessThan(5.5);
	expect((a + b) / 2).toBeGreaterThan(5.4);
	expect(tooClose).toEqual([6, 6]);
});
