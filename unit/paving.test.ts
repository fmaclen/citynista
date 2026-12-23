import { expect, test } from 'bun:test';
import { Mesh, MeshLambertMaterial, AlwaysDepth, Object3D, Scene } from 'three';
import { stallsAlong, stripWidth } from '../scripts/osm-paving';
import type { OsmWay, Tags } from '../scripts/import-osm';
import { sceneryFrom } from '../scripts/osm-scenery';
import type { Scenery } from '../src/lib/core/types';
import { bounds } from '../src/lib/geometry/bounds';
import { Ground } from '../src/lib/rendering/ground';
import { landOf, Region } from '../src/lib/rendering/land';
import { PavingRenderer, ringOf, STALL, stallRing, TILE } from '../src/lib/rendering/paving';
import { paintPitch } from '../src/lib/rendering/pitches';
import { RoadRenderer } from '../src/lib/rendering/road-renderer';
import { toPath } from '../src/lib/road-model/clip';
import type { Pt } from '../src/lib/road-model/model';
import { liveShape, neighbourhood } from './model';

const box = (x0: number, y0: number, x1: number, y1: number) => [x0, y0, x1, y0, x1, y1, x0, y1];
const scenery = (some: Partial<Scenery>): Scenery => ({
	credit: '',
	water: [],
	parks: [],
	buildings: [],
	paving: { asphalt: [], concrete: [] },
	stalls: [],
	pools: [],
	pitches: [],
	...some
});
const everything = scenery({
	parks: [{ wooded: true, rings: [ringOf(box(300, 300, 400, 400))] }],
	paving: {
		asphalt: [[box(0, 0, 60, 40), box(20, 10, 30, 20)]],
		concrete: [[box(100, 0, 110, 10)]]
	},
	stalls: [[0, 5, 27, 5]],
	pools: [box(102, 2, 108, 8)],
	pitches: [{ sport: 'tennis', ring: box(200, 0, 235, 17) }]
});
const meshesIn = (scene: Object3D) => {
	const found: Mesh[] = [];
	scene.traverse((o) => o instanceof Mesh && found.push(o));
	return found;
};

test('paving is painted onto the ground and under every road, and hides nothing standing on it', () => {
	const scenes = [new Scene(), new Scene(), new Scene()];
	new Ground(scenes[0], 1000).update([[ringOf(box(500, 0, 600, 100))]]);
	new PavingRenderer(scenes[1]).update(everything);
	new RoadRenderer(scenes[2]).update(liveShape(neighbourhood()));
	const [ground, paving, roads] = scenes.map((scene) =>
		meshesIn(scene).map((mesh) => mesh.renderOrder)
	);
	expect(paving.length).toBeGreaterThan(2);
	expect(Math.max(...ground)).toBeLessThan(Math.min(...paving));
	expect(Math.max(...paving)).toBeLessThan(Math.min(...roads));
	for (const mesh of meshesIn(scenes[1])) {
		const { depthWrite, depthFunc, transparent } = mesh.material as MeshLambertMaterial;
		expect([depthWrite, depthFunc, transparent]).toEqual([false, AlwaysDepth, false]);
	}
});

test('trees keep off paving, decks and pitches, but may stand in an island', () => {
	const renderer = new PavingRenderer(new Scene());
	renderer.update(everything);
	const { bare } = landOf([], () => false, [], [], [], renderer.covers);
	const at = (x: number, y: number) => bare({ x, y });
	expect([at(5, 5), at(105, 5), at(215, 8)]).toEqual([true, true, true]);
	expect([at(25, 15), at(80, 5), at(350, 350)]).toEqual([false, false, false]);
	renderer.update(null);
	expect(renderer.covers({ x: 5, y: 5 })).toBe(false);
});

test('the soft edge of a strip cut at a tile stops at the cut', () => {
	const scene = new Scene();
	new PavingRenderer(scene).update(
		scenery({ paving: { asphalt: [[box(TILE - 50, 10, TILE, 16)]], concrete: [] } })
	);
	const at = meshesIn(scene).flatMap(({ geometry }) => {
		const position = geometry.getAttribute('position');
		return Array.from({ length: position.count }, (_, i) => ({
			x: position.getX(i),
			y: position.getZ(i)
		}));
	});
	const { x0, y0, x1, y1 } = bounds(at);
	expect(x1).toBe(TILE);
	for (const [edge, mapped] of [
		[x0, TILE - 50],
		[y0, 10],
		[y1, 16]
	])
		expect(Math.abs(edge - mapped)).toBeGreaterThan(0.2);
});

test('stalls line both sides of an aisle, clear of what stands there and of each other', () => {
	const aisle = (y: number) => ({
		line: [
			{ x: 0, y },
			{ x: 60, y }
		],
		width: 6,
		anywhere: true
	});
	const cars = (rows: number[][]) =>
		rows.map(([x0, y0, x1, y1]) => Math.round(Math.hypot(x1 - x0, y1 - y0) / STALL.wide));
	const open = stallsAlong([aisle(0)], [], []);
	expect(cars(open)).toEqual([22, 22]);
	expect(open.map((row) => bounds(stallRing(row)).y0).sort((a, b) => a - b)).toEqual([
		-3 - STALL.deep,
		3
	]);

	const shop = toPath(ringOf(box(20, 4, 40, 12)));
	const beside = stallsAlong([aisle(0)], [shop], []);
	expect(beside).toHaveLength(3);
	const shopRegion = new Region([ringOf(box(20, 4, 40, 12))]);
	for (const row of beside) expect(stallRing(row).some(shopRegion.has)).toBe(false);

	// Too close for two rows between them, so there is one.
	expect(stallsAlong([aisle(0), aisle(13)], [], [])).toHaveLength(3);
	// A road that is no aisle has stalls only inside a mapped car park.
	const lane = { ...aisle(0), anywhere: false };
	expect(stallsAlong([lane], [], [])).toEqual([]);
	expect(stallsAlong([lane], [], [toPath(ringOf(box(-5, -9, 65, 4)))])).toHaveLength(1);
});

test('courts are laid out to size whichever way they face', () => {
	for (const degrees of [0, 33, 118]) {
		const [c, s] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
		const turned = ringOf(box(-17, -8.5, 17, 8.5)).flatMap(({ x, y }) => [
			x * c - y * s,
			x * s + y * c
		]);
		const { areas, lines } = paintPitch({ sport: 'tennis', ring: turned });
		const long = (points: Pt[]) =>
			points.slice(1).map((p, i) => Math.hypot(p.x - points[i].x, p.y - points[i].y));
		const [court] = lines.map(({ points }) => long(points).sort((a, b) => b - a));
		expect(court[0]).toBeCloseTo(23.77, 2);
		expect(court[2]).toBeCloseTo(10.97, 2);
		const apron = new Region([areas[0].ring]);
		expect(lines.flatMap(({ points }) => points).every(apron.has)).toBe(true);
	}
	const three = paintPitch({ sport: 'basketball', ring: box(0, 0, 45, 25) });
	const one = paintPitch({ sport: 'basketball', ring: box(0, 0, 28, 15) });
	expect(three.lines.length).toBe(3 * one.lines.length);
});

test('the infield lies in the square corner of a ball field', () => {
	const outfield = Array.from({ length: 9 }, (_, i) => {
		const turn = (Math.PI / 2) * (i / 8);
		return [500 + 70 * Math.cos(turn), 200 + 70 * Math.sin(turn)];
	});
	const { areas, lines } = paintPitch({ sport: 'baseball', ring: [500, 200, ...outfield.flat()] });
	const clay = bounds(areas[1].ring);
	expect(Math.hypot(clay.x0 - 500, clay.y0 - 200)).toBeLessThan(1);
	expect(clay.x1).toBeLessThan(535);
	expect(lines).toHaveLength(2);
});

let ways = 0;
const way = (tags: Tags, line: number[], first = 1000 * ++ways): OsmWay => ({
	type: 'way',
	id: ways,
	tags,
	nodes: ringOf(line).map((_, i) => first + i),
	geometry: ringOf(line).map(({ x, y }) => ({ lon: x, lat: y }))
});
const closed = (ring: number[]) => [...ring, ring[0], ring[1]];
const read = (...map: OsmWay[]) =>
	sceneryFrom(
		map,
		({ lon, lat }) => ({ x: lon, y: lat }),
		1000,
		() => true,
		[{ line: ringOf([-200, 0, 200, 0]), half: 4 }]
	);

test('a service road is paved to its width and opens out where it leaves the street', () => {
	const { paving } = read(way({ highway: 'service' }, [10, 0, 10, 60]));
	const strip = new Region(paving.asphalt.flat().map(ringOf));
	const across = (y: number) => {
		const on = Array.from({ length: 300 }, (_, i) => i / 10 - 5).filter((x) => strip.has({ x, y }));
		return on.at(-1)! - on[0];
	};
	expect(across(40)).toBeCloseTo(stripWidth({ highway: 'service' }), 0);
	expect(across(4.3)).toBeGreaterThan(across(40) + 2);
	expect(
		read(way({ highway: 'service', surface: 'gravel' }, [10, 0, 10, 60])).paving.asphalt
	).toEqual([]);
});

test('a house the map already gives a way in is marked, and its neighbour is not', () => {
	const house = (x: number) => way({ building: 'house' }, closed(box(x, 20, x + 14, 32)));
	const kinds = (...map: OsmWay[]) =>
		read(house(0), house(40), ...map).buildings.map(([kind]) => kind);
	expect(kinds()).toEqual([0, 0]);
	expect(kinds(way({ highway: 'service', service: 'driveway' }, [7, 0, 7, 16]))).toEqual([2, 0]);
	// A lane along the front of both.
	expect(kinds(way({ highway: 'service' }, [-60, 9, 120, 9]))).toEqual([2, 2]);
	// One along the back of both is somebody else's.
	expect(kinds(way({ highway: 'service' }, [-60, 45, 120, 45]))).toEqual([0, 0]);
});

test('people park along a service road beside a shop, and not beside a house or far from either', () => {
	const lane = way({ highway: 'service' }, [-10, 60, 70, 60]);
	const rows = (kind: string, y: number) =>
		read(lane, way({ building: kind }, closed(box(20, y, 40, y + 14)))).stalls.length;
	expect(rows('retail', 80)).toBeGreaterThan(0);
	expect(rows('house', 80)).toBe(0);
	expect(rows('retail', 160)).toBe(0);
});
