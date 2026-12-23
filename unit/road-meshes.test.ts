import { curveOf } from '../src/lib/geometry/alignment';
import { expect, test } from 'bun:test';
import {
	AlwaysDepth,
	BatchedMesh,
	Box3,
	BufferGeometry,
	LessEqualDepth,
	Mesh,
	MeshBasicMaterial,
	MeshLambertMaterial,
	Raycaster,
	Scene,
	Vector3
} from 'three';
import { check } from '../src/lib/road-model/checks';
import { clippedRings, toPath, toRings } from '../src/lib/road-model/clip';
import type { Material, RoadDescription, Role } from '../src/lib/road-model/description';
import type { Lane } from '../src/lib/core/types';
import { crossesItself, ribbonOf, signedArea } from '../src/lib/road-model/geometry';
import type { Drawing } from '../src/lib/road-model/drawing';
import {
	CURB,
	LAYERS,
	layerOf,
	paintOf,
	signShapes,
	slabEdges,
	trianglesOf
} from '../src/lib/rendering/road-meshes';
import { COLOURS } from '../src/lib/rendering/road-palette';
import { FlatLayers } from '../src/lib/rendering/flat-layers';
import { RoadRenderer } from '../src/lib/rendering/road-renderer';
import { buildModel, liveShape, neighbourhood, readScene } from './model';

const area = (tris: number[]) => {
	let s = 0;
	for (let i = 0; i < tris.length; i += 6) {
		const [ax, ay, bx, by, cx, cy] = tris.slice(i, i + 6);
		s += Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) / 2;
	}
	return s;
};

function road(): RoadDescription {
	const along = [0, 10, 20, 30];
	const line = (y: number) => along.map((x) => ({ x, y }));
	return {
		path: { curve: curveOf({}, line(0)[0], line(0)[3]), from: 0, length: 30 },
		lanes: [],
		edges: [line(-1.75), line(1.75)],
		along,
		surfaces: [
			{ role: 'lane', material: 'asphalt', shape: { left: line(-1.75), right: line(1.75) } },
			{
				role: 'walk',
				material: 'concrete',
				shape: [
					[
						{ x: 0, y: 1.75 },
						{ x: 30, y: 1.75 },
						{ x: 30, y: 3.75 },
						{ x: 0, y: 3.75 }
					]
				]
			}
		],
		markings: [{ colour: 'white', dashed: true, line: line(0), along }],
		crossings: [],
		cut: { start: { paint: 0, nose: null }, end: { paint: 0, nose: null } },
		faults: []
	};
}

test('ribbons, rings and markings become triangles covering just them', () => {
	const batches = new Map(trianglesOf(road()).map((b) => [b.layer, b]));
	expect(area(batches.get('asphalt')!.tris)).toBeCloseTo(30 * 3.5, 6);
	expect(area(batches.get('pavement')!.tris)).toBeCloseTo(30 * 2, 6);
	expect(area(batches.get('white')!.tris)).toBeCloseTo(3 * 3 * 0.15, 6);
	expect(paintOf(road())[0].rings).toHaveLength(3);
	// The sidewalk sits under the lane, the paint over both.
	const level = (layer: string) => batches.get(layer as never)!.level;
	expect(level('pavement')).toBeLessThan(level('asphalt'));
	expect(level('asphalt')).toBeLessThan(level('white'));
});

test('repeated turn arrows keep their own position, direction and scale', () => {
	const d = road();
	d.markings = [];
	d.signs = [
		{ x: 1, y: 0 },
		{ x: 0, y: -1 }
	].map((dir, i) => ({
		kind: 'arrow',
		lane: { road: 'r', end: 'start', lane: 'left' },
		moves: ['left', 'through'],
		dir,
		at: { x: i * 15, y: 2 },
		scale: 1 - i / 2
	}));
	const tris = trianglesOf(d).find((b) => b.layer === 'white')!.tris;
	const rings = d.signs.flatMap(signShapes);
	expect(area(tris)).toBeCloseTo(
		rings.reduce((sum, r) => sum + Math.abs(signedArea(r)), 0),
		6
	);
	for (const p of rings.flat())
		expect(tris.some((x, i) => i % 2 === 0 && x === p.x && tris[i + 1] === p.y)).toBe(true);
});

test('ground stacks by material, paving with the asphalt', () => {
	const at = (s: Parameters<typeof layerOf>[0]) => LAYERS.indexOf(layerOf(s));
	const s = (role: Role, material: Material) => ({ role, material, shape: [] });
	expect(at(s('lane', 'concrete'))).toBe(at(s('walk', 'concrete')));
	expect(at(s('paving', 'concrete'))).toBe(at(s('lane', 'asphalt')));
	expect(at(s('lane', 'asphalt'))).toBeLessThan(at(s('verge', 'grass')));
	expect(at(s('verge', 'grass'))).toBeLessThan(at(s('median', 'concrete')));
});

test('a concrete car lane is painted in the concrete of the sidewalk, not asphalt', () => {
	const concrete = road();
	concrete.surfaces[0].material = 'concrete';
	const batches = trianglesOf(concrete).filter((b) => b.layer !== 'white');
	expect(batches.map((b) => [b.layer, b.colour])).toEqual([['pavement', COLOURS.concrete]]);
	expect(area(batches[0].tris)).toBeCloseTo(30 * 3.5 + 30 * 2, 6);
});

test('a path bend meshes the two materials of the connected lanes', () => {
	const lane = (material: Lane['material'], width: number): Lane => ({
		role: 'pedestrian',
		material,
		width,
		direction: 'bidirectional'
	});
	const { scene } = buildModel({
		nodes: [
			{ id: 'o', x: 0, y: -20 },
			{ id: 'p', x: 0, y: 20 },
			{ id: 'q', x: 20, y: 20 }
		],
		segments: [
			{
				id: 'path',
				startNodeId: 'o',
				endNodeId: 'p',
				lanes: [lane('concrete', 1.5), lane('grass', 3)]
			},
			{ id: 'dirt', startNodeId: 'p', endNodeId: 'q', lanes: [lane('dirt', 2)] }
		]
	});
	const bend = scene.node('p')!;
	expect(bend.paths.map((p) => p.kind)).toEqual(['walk']);
	const colours = bend.paths
		.flatMap((p) => [p.from, p.to])
		.map((ref) => {
			const lane = scene.roadsById.get(ref.road)!.lanes.find((l) => l.id === ref.lane)!;
			return COLOURS[lane.material];
		});
	expect(new Set(trianglesOf(bend).map((b) => b.colour))).toEqual(new Set(colours));
});

test('a strip folded over by a tight bend leaves as rings', () => {
	const left = [
		{ x: 0, y: 0 },
		{ x: 1, y: 0 },
		{ x: 2, y: 0 }
	];
	const straight = left.map((p) => ({ x: p.x, y: p.y + 1 }));
	expect('left' in ribbonOf(left, straight, [])).toBe(true);
	const right = [
		{ x: 0, y: 1 },
		{ x: 1, y: 1 },
		{ x: 1, y: -1 }
	];
	const folded = ribbonOf(left, right, []);
	expect(Array.isArray(folded) && folded.length > 0).toBe(true);
});

const rules = (roads: Record<string, RoadDescription>) =>
	check({
		build: () => {},
		place: {
			roads: Object.keys(roads).map((id) => ({ id, lanes: [{ role: 'vehicle' }] })),
			junctions: []
		},
		road: (id: string) => roads[id],
		node: () => undefined
	} as unknown as Drawing);

const square = (x: number, y: number, side: number) => [
	{ x, y },
	{ x: x + side, y },
	{ x: x + side, y: y + side },
	{ x, y: y + side }
];

test('a clipped contour can touch a second patch or a hole at one point', () => {
	const corner = { x: 0, y: 0 };
	const patch = [corner, { x: -2, y: 0 }, { x: 0, y: -2 }];
	const hole = [corner, { x: 1, y: 3 }, { x: 3, y: 1 }];
	const faults: { x: number; y: number }[] = [];
	for (const [loop, area] of [
		[patch, 102],
		[hole, 96]
	] as const) {
		const rings = clippedRings([toPath([...square(0, 0, 10), ...loop])], faults);
		expect(rings.some((r) => crossesItself(r, true))).toBe(false);
		expect(rings.reduce((sum, r) => sum + signedArea(r), 0)).toBeCloseTo(area, 2);
	}
	expect(faults).toEqual([]);
});

test('a separate hole cuts out only its interior', () => {
	const faults: { x: number; y: number }[] = [];
	const rings = clippedRings(
		[toPath(square(0, 0, 10)), toPath(square(2, 2, 6)).reverse(), toPath(square(4, 4, 2))],
		faults
	);
	expect(rings.reduce((sum, r) => sum + signedArea(r), 0)).toBeCloseTo(68, 2);
	expect(faults).toEqual([]);
});

test('the rules pass a sound road, and report a ring that touches itself', () => {
	expect(rules({ r: road() })).toEqual([]);
	const pinched = road();
	pinched.surfaces[1].shape = [
		[
			...square(0, 1.75, 1).slice(0, 3),
			...square(1, 2.75, 1).slice(1),
			...square(0, 1.75, 1).slice(2)
		]
	];
	expect(rules({ r: pinched })).toEqual(['ring not simple: r']);
});

test('the rules report ground one material covers twice, within a surface and between roads', () => {
	const lapped = road();
	lapped.surfaces[1].shape = [square(0, 1.75, 2), square(1, 1.75, 2)];
	expect(rules({ r: lapped })).toEqual(['double cover: r walk|concrete within one surface']);
	expect(rules({ a: road(), b: road() })).toEqual([
		'double cover: a and b lane|asphalt 102.99 m²',
		'double cover: a and b walk|concrete 58.08 m²'
	]);
});

test('a ring left covering a hole is reported with its road, every time the rules run', () => {
	const holed = { ...road(), faults: [{ x: 3, y: 2 }] };
	expect(rules({ r: holed })).toEqual(['ring left with a hole: r at (3.0, 2.0)']);
	expect(rules({ r: holed })).toEqual(['ring left with a hole: r at (3.0, 2.0)']);
	expect(rules({ r: road() })).toEqual([]);
});

test('a sliver of no width running out along an edge and back is left off a ring', () => {
	const out = [-185.991, -183.991, -181.991, -179.991, -177.991, -175.991, -173.991];
	const side = (x: number) => ({ x, y: 2.511 + Math.round((x + 185.991) * 0.75) / 1000 });
	const spiked = [
		{ x: -186.815, y: 1.01 },
		{ x: -187.295, y: 1.21 },
		{ x: -187.491, y: 1.681 },
		{ x: -187.492, y: 1.831 },
		{ x: -187.289, y: 2.317 },
		{ x: -186.817, y: 2.51 },
		...out.map(side),
		...out.reverse().map((x) => ({ ...side(x), x: x - 0.001 })),
		{ x: -187.992, y: 2.509 },
		{ x: -187.991, y: 1.009 }
	];
	expect(crossesItself(spiked, true)).toBe(true);
	const rings = toRings([toPath(spiked)], []);
	expect(rings.length).toBe(1);
	expect(crossesItself(rings[0], true)).toBe(false);
	expect(signedArea(rings[0])).toBeCloseTo(signedArea(spiked), 3);
});

test('a row of give-way teeth that just fits is drawn whole however the road is turned', () => {
	const misses: number[] = [];
	for (let deg = 0; deg < 360; deg++) {
		const t = (deg * Math.PI) / 180;
		const a = { x: 12.3 * Math.cos(t + 1), y: 45.6 * Math.sin(t + 1) };
		const b = { x: a.x + 3.3 * Math.cos(t), y: a.y + 3.3 * Math.sin(t) };
		const teeth = signShapes({
			kind: 'yield',
			lanes: [],
			a,
			b,
			toward: { x: -Math.sin(t), y: Math.cos(t) }
		});
		if (teeth.length !== 4) misses.push(deg);
	}
	expect(misses).toEqual([]);
});

test('moving one street rewrites its own part of the flat map and nothing else', () => {
	const graph = liveShape(readScene('setbacks'));
	const three = new Scene();
	const renderer = new RoadRenderer(three);
	const layers = () => {
		const list: BatchedMesh[] = [];
		three.traverse((o) => {
			if (o instanceof BatchedMesh) list.push(o);
		});
		return list;
	};
	renderer.update(graph);
	const before = layers();
	const spans = (mesh: BatchedMesh) =>
		Array.from({ length: mesh.instanceCount }, (_, i) =>
			mesh.getBoundingBoxAt(mesh.getGeometryIdAt(i), new Box3())!.clone()
		);
	const old = before.map(spans);
	for (const node of graph.nodes.values()) node.x += 100;
	renderer.update(graph);
	expect(layers()).toEqual(before);
	for (const [k, mesh] of before.entries())
		for (const [i, box] of spans(mesh).entries()) {
			expect(box.min.x).toBeCloseTo(old[k][i].min.x + 100, 2);
			expect(box.max.x).toBeCloseTo(old[k][i].max.x + 100, 2);
		}
	renderer.setShowConnections(true);
	expect(three.getObjectByProperty('isLineSegments', true)).toBeDefined();
	renderer.setShowConnections(false);
	expect(three.getObjectByProperty('isLineSegments', true)).toBeUndefined();
	graph.clear();
	renderer.update(graph);
	expect(layers().every((mesh) => mesh.instanceCount === 0)).toBe(true);
});

test('the flat map keeps every street as it outgrows its first buffers', () => {
	const flat = new Scene();
	const layers = new FlatLayers(flat);
	const material = new MeshLambertMaterial();
	const strip = (x: number, triangles: number) =>
		Float32Array.from({ length: triangles * 9 }, (_, i) => (i % 3 === 0 ? x : 0));
	const put = (id: number, triangles: number) =>
		layers.set(`${id}`, [{ material, order: -1, y: 0, positions: strip(id, triangles) }]);
	for (let id = 0; id < 600; id++) put(id, 40);
	for (let id = 0; id < 600; id += 3) layers.set(`${id}`, []);
	for (let id = 1; id < 600; id += 3) put(id, 90);
	const [mesh] = flat.children as BatchedMesh[];
	expect(flat.children).toHaveLength(1);
	const xs = new Map<number, number>();
	for (let i = 0; i < 600; i++) {
		let geometry: number;
		try {
			geometry = mesh.getGeometryIdAt(i);
		} catch {
			continue;
		}
		const { min, max } = mesh.getBoundingBoxAt(geometry, new Box3())!;
		expect(min.x).toBe(max.x);
		xs.set(min.x, mesh.getGeometryRangeAt(geometry)!.count / 3);
	}
	expect(xs.size).toBe(400);
	for (const [id, triangles] of xs) expect(triangles).toBe(id % 3 === 1 ? 90 : 40);
});

test('the signal bars at both crossovers follow the asphalt on each sloping approach', () => {
	const graph = liveShape(neighbourhood());
	const three = new Scene();
	const renderer = new RoadRenderer(three);
	const nodes = new Set(['node-321', 'node-322']);
	const roads = new Set([...nodes].flatMap((id) => graph.nodes.get(id)!.connectedSegments));
	renderer.update(graph, { nodes, roads });
	three.updateMatrixWorld();
	for (const id of nodes) {
		const bars = renderer.scene!.node(id)!.signs.filter((s) => s.kind === 'stop');
		expect(bars).toHaveLength(2);
		for (const { a, b } of bars) {
			const above = new Vector3(a.x, 20, a.y).lerp(new Vector3(b.x, 20, b.y), 0.4);
			const ray = new Raycaster(above, new Vector3(0, -1, 0));
			const [paint, road] = ray.intersectObjects<Mesh<BufferGeometry, MeshBasicMaterial>>(
				three.children
			);
			expect(paint.object.material.name).toBe(COLOURS.white);
			expect(road.object.material.name).toBe(COLOURS.asphalt);
			expect(paint.point.y - road.point.y).toBeLessThan(0.04);
		}
	}
	renderer.destroy();
});

test('every corner of a painted line knows it lies on the edge of that line, on the flat and on a slope', () => {
	const three = new Scene();
	const renderer = new RoadRenderer(three);
	renderer.update(liveShape(neighbourhood()));
	// How far corners lie from the middle of their line, in halves of its width.
	const off = { flat: [] as number[], sloping: [] as number[] };
	three.traverse((o) => {
		if (!(o instanceof Mesh)) return;
		const [position, stroke] = ['position', 'stroke'].map((name) => o.geometry.getAttribute(name));
		if (!stroke) return;
		for (let i = 0; i < stroke.count; i++) {
			const [x, y, z] = [stroke.getX(i), stroke.getY(i), stroke.getZ(i)];
			if (x || y)
				off[o instanceof BatchedMesh ? 'flat' : 'sloping'].push(
					Math.abs(x * position.getX(i) + y * position.getZ(i) + z)
				);
		}
	});
	const most = (list: number[]) => list.reduce((a, b) => Math.max(a, b));
	expect(most(off.flat.map((d) => Math.abs(d - 1)))).toBeLessThan(0.01);
	// Cutting a line up to follow a slope adds corners inside it, never outside.
	expect(most(off.sloping)).toBeCloseTo(1, 2);
	renderer.destroy();
});

test('a flat preview respects an existing bridge without its pavement masking its own paint', () => {
	const three = new Scene();
	new RoadRenderer(three, { opacity: 0.45, lift: 0.06 }).update(liveShape(readScene('setbacks')));
	const layers: Mesh<BufferGeometry, MeshBasicMaterial>[] = [];
	three.traverse((o) => {
		if (o instanceof Mesh) layers.push(o);
	});
	const asphalt = layers.find((m) => m.material.name === COLOURS.asphalt)!;
	const paint = layers.find((m) => m.material.name === COLOURS.white)!;
	expect(asphalt.renderOrder).toBeLessThan(paint.renderOrder);
	for (const { material } of [asphalt, paint]) {
		expect(material.depthTest).toBe(true);
		expect(material.depthFunc).toBe(LessEqualDepth);
		expect(material.depthWrite).toBe(false);
	}
});

test('the roadway paints first in one plane, then the curbs, then the slabs above them', () => {
	const three = new Scene();
	new RoadRenderer(three).update(liveShape(readScene('setbacks')));
	const meshes: Mesh<BufferGeometry, MeshLambertMaterial>[] = [];
	three.traverse((o) => {
		if (o instanceof Mesh) meshes.push(o);
	});
	expect(meshes.every((m) => m.renderOrder < 0)).toBe(true);
	const top = (m: Mesh) => {
		m.geometry.computeBoundingBox();
		return m.position.y + m.geometry.boundingBox!.max.y;
	};
	const faces = meshes.filter((m) => m.material.depthFunc === LessEqualDepth);
	const flat = meshes.filter((m) => m.material.depthFunc === AlwaysDepth);
	const [road, slab] = [...new Set(flat.map(top))].sort((a, b) => a - b);
	expect(new Set(flat.map(top)).size).toBe(2);
	expect(slab - road).toBeCloseTo(CURB);
	expect(faces.length).toBeGreaterThan(0);
	for (const m of faces) expect(top(m)).toBeCloseTo(slab);
	const orders = (list: Mesh[]) => list.map((m) => m.renderOrder);
	const on = (height: number) => flat.filter((m) => top(m) === height);
	expect(Math.max(...orders(on(road)))).toBeLessThan(Math.min(...orders(faces)));
	expect(Math.max(...orders(faces))).toBeLessThan(Math.min(...orders(on(slab))));
	const paint = (colour: string) => orders(on(road).filter((m) => m.material.name === colour));
	expect(Math.max(...paint(COLOURS.asphalt))).toBeLessThan(Math.min(...paint(COLOURS.white)));
	expect(new Set(on(slab).map((m) => m.material.name))).toContain(COLOURS.concrete);
});

test('a curb stands along the roadway and stops where a road meets its junction', () => {
	const slab = road();
	const edges = slabEdges(slab);
	const lengthwise = edges.filter(({ a, b }) => a.y === b.y);
	expect(edges).toEqual(lengthwise);
	expect(new Set(edges.map(({ a }) => a.y))).toEqual(new Set([1.75, 3.75]));
	for (const { a, inA } of edges) expect(Math.sign(inA.y - a.y)).toBe(a.y === 1.75 ? 1 : -1);
});
