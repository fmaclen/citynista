import { expect, test } from 'bun:test';
import * as THREE from 'three';
import { GRADE_EASE, heightAlong } from '../src/lib/core/elevation';
import { Graph, setControlPoint } from '../src/lib/core/graph';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { SupportRenderer } from '../src/lib/rendering/road-supports';
import {
	junctionProfile,
	roadProfile,
	type SurfaceProfile
} from '../src/lib/rendering/surface-profile';
import type { Description } from '../src/lib/road-model/description';
import { editorDrawing } from './model';
import { check } from '../src/lib/road-model/checks';

function bridge() {
	const graph = new Graph();
	const a = graph.createNode(0, 0, 6);
	const b = graph.createNode(84, 0, 6);
	const deck = graph.createSegment(a.id, b.id, createLanesFrom('street'));
	const parent = new THREE.Group();
	const draw = editorDrawing();
	const renderer = new SupportRenderer(parent);
	const update = () => renderer.update(graph, draw(graph));
	const through = (x: number, height: number) => {
		const ray = new THREE.Raycaster(new THREE.Vector3(x, height, -30), new THREE.Vector3(0, 0, 1));
		return ray.intersectObjects(parent.children)[0]?.point;
	};
	return { graph, a, b, deck, renderer, parent, update, through };
}

test('a street crossing under an existing bridge clears only the affected piers as it moves', () => {
	const { graph, renderer, update, through } = bridge();
	update();
	expect(through(42, 2)).toBeDefined();
	const a = graph.createNode(42, -40);
	const b = graph.createNode(42, 40);
	graph.createSegment(a.id, b.id, createLanesFrom('street'));
	update();
	expect(through(42, 2)).toBeUndefined();
	expect(through(14, 2)).toBeDefined();
	a.x = b.x = 14;
	update();
	expect(through(42, 2)).toBeDefined();
	expect(through(14, 2)).toBeUndefined();
	renderer.destroy();
});

test('a pier stands in a median with room for it, and beside the road otherwise', () => {
	const { graph, renderer, update, through } = bridge();
	const a = graph.createNode(42, -40);
	const b = graph.createNode(42, 40);
	const car = createLanesFrom('street')[1];
	const piers = (width: number) => {
		const median = { ...car, role: 'buffer' as const, material: 'concrete' as const, width };
		const road = graph.createSegment(a.id, b.id, [car, car, median, car, car])!;
		update();
		graph.deleteSegment(road.id);
		const met = Array.from({ length: 169 }, (_, i) => i / 2).filter((x) => through(x, 2));
		return met.filter((x) => !met.includes(x - 0.5));
	};
	const near = (x: number) => Math.abs(x - 42);
	expect(piers(4).map(near).sort()[0]).toBeLessThan(1);
	const beside = piers(1.5);
	expect(beside).toHaveLength(3);
	expect(Math.min(...beside.map(near))).toBeGreaterThan(7.75);
	renderer.destroy();
});

test('a ramp flares towards the ground and the entire structure goes away when flattened', () => {
	const { a, b, parent, renderer, update, through } = bridge();
	a.height = 0;
	update();
	const bank = through(63, 1)!;
	const shoulder = through(63, 4)!;
	expect(bank.z).toBeLessThan(shoulder.z);
	// The grass meets the pavement directly, without a slab or a rail.
	expect(shoulder.z).toBeLessThan(-5.5);
	expect(through(63, 4.56)!.z).toBeCloseTo(-5.5, 1);
	expect(through(63, 4.8)).toBeUndefined();
	b.height = 0;
	update();
	expect(parent.children).toHaveLength(0);
	renderer.destroy();
});

test('the parapet continues through a joint without a seam across the deck', () => {
	const { graph, b, parent, renderer, update, through } = bridge();
	const c = graph.createNode(144, 0, 6);
	graph.createSegment(b.id, c.id, createLanesFrom('street'));
	update();
	expect(through(b.x, 6.4)?.z).toBeCloseTo(-5.5);
	const along = new THREE.Raycaster(
		new THREE.Vector3(80, 5.7, 0),
		new THREE.Vector3(1, 0, 0),
		0,
		8
	);
	expect(along.intersectObjects(parent.children)).toHaveLength(0);
	renderer.destroy();
});

test('a bridge narrows smoothly where the sidewalks stop, without connecting pedestrians', () => {
	const { graph, b, renderer, through, update } = bridge();
	const c = graph.createNode(168, 0, 6);
	graph.createSegment(b.id, c.id, createLanesFrom('street').slice(1, 3));
	update();
	const widths = [-7, -3, 0, 3, 7].map((dx) => -through(b.x + dx, 6.3)!.z);
	expect(widths[0]).toBeCloseTo(5.5);
	expect(widths[2]).toBeCloseTo(4.5);
	expect(widths[4]).toBeCloseTo(3.5);
	expect(widths[1]).toBeGreaterThan(widths[2]);
	expect(widths[1]).toBeLessThan(widths[0]);
	expect(widths[3]).toBeGreaterThan(widths[4]);
	expect(widths[3]).toBeLessThan(widths[2]);
	const scene = editorDrawing()(graph);
	const node = scene.node(b.id)!;
	expect(node.paths.map((path) => path.kind)).toEqual(['drive', 'drive']);
	expect(node.surfaces.filter((s) => s.role === 'verge' && s.material === 'concrete')).toHaveLength(
		2
	);
	expect(check(scene)).toEqual([]);
	renderer.destroy();
});

test('the parapet follows the grade on both sides of the adjustable approach cut', () => {
	const { graph, b, parent, renderer } = bridge();
	const c = graph.createNode(168, 0);
	const down = graph.createSegment(b.id, c.id, createLanesFrom('street'));
	const draw = editorDrawing();
	for (const reach of [GRADE_EASE, 8]) {
		if (reach !== GRADE_EASE) b.junction = { setbacks: { [down.id]: reach } };
		const scene = draw(graph);
		const road = scene.road(down.id)!;
		const node = scene.node(b.id)!;
		const profiles = new Map<Description, SurfaceProfile>([
			[road, roadProfile(graph, down, road)],
			[node, junctionProfile(graph, node, b.height)!]
		]);
		renderer.update(graph, scene, 1, undefined, profiles);
		expect(road.path.from).toBeCloseTo(reach);
		const grade = heightAlong(graph, down);
		for (const d of [reach - 1, reach + 1]) {
			const ray = new THREE.Raycaster(
				new THREE.Vector3(b.x + d, 20, -5.4),
				new THREE.Vector3(0, -1, 0)
			);
			const top = ray.intersectObjects(parent.children)[0].point.y;
			expect(top).toBeCloseTo(grade(d) + 0.07 + 0.72, 2);
		}
	}
	renderer.destroy();
});

test('a nearby street does not open a gap under a low curved road', () => {
	const { graph, a, b, deck, parent, update, through, renderer } = bridge();
	a.height = b.height = 2;
	setControlPoint(deck, 42, 28);
	const c = graph.createNode(0, 12.5);
	const d = graph.createNode(84, 12.5);
	setControlPoint(graph.createSegment(c.id, d.id, createLanesFrom('street')), 42, 40.5);
	update();
	// The centre of the curve is at z=14. The bank fans out below the 11m street.
	expect(through(42, 0.3)!.z).toBeLessThan(14 - 5.5);
	expect(through(42, 2.4)).toBeUndefined();
	expect(
		parent.children.some((mesh) => mesh instanceof THREE.Mesh && mesh.material.transparent)
	).toBe(false);
	renderer.destroy();
});

test('a four-metre T carries its banks across the joint without a transverse wall', () => {
	const { graph, a, b, parent, update, through, renderer } = bridge();
	a.height = b.height = 4;
	const c = graph.createNode(168, 0, 4);
	const d = graph.createNode(84, 60, 4);
	graph.createSegment(b.id, c.id, createLanesFrom('street'));
	graph.createSegment(b.id, d.id, createLanesFrom('street'));
	update();
	const across = new THREE.Raycaster(
		new THREE.Vector3(64, 1, 0),
		new THREE.Vector3(1, 0, 0),
		0,
		40
	);
	expect(across.intersectObjects(parent.children)).toHaveLength(0);
	expect(through(84, 1)!.z).toBeLessThan(-5.5);
	expect(through(84, 4)!.z).toBeLessThan(-5.5);
	expect(through(84, 4.4)).toBeUndefined();
	renderer.destroy();
});

test('fill meets the open span at five metres between sampled rows, in either direction', () => {
	const { a, b, through, parent, update, renderer } = bridge();
	for (const reverse of [false, true]) {
		a.height = reverse ? 8 : 0;
		b.height = reverse ? 0 : 8;
		update();
		const sign = reverse ? -1 : 1;
		const edge = a.x + sign * 52.5 + (reverse ? 84 : 0);
		expect(through(edge - sign * 0.1, 1)!.z).toBeLessThan(-5.5);
		expect(through(edge + sign * 0.1, 1)).toBeUndefined();
		expect(through(edge - sign * 0.1, 5.4)).toBeUndefined();
		expect(through(edge + sign * 0.1, 5.4)?.z).toBeCloseTo(-5.5);
		const rail = new THREE.Raycaster(
			new THREE.Vector3(edge - sign, 5.4, -5.4),
			new THREE.Vector3(sign, 0, 0),
			0,
			2
		);
		expect(rail.intersectObjects(parent.children)[0]?.point.x).toBeCloseTo(edge);
		const ray = new THREE.Raycaster(
			new THREE.Vector3(edge - sign, 1, 0),
			new THREE.Vector3(sign, 0, 0),
			0,
			2
		);
		expect(ray.intersectObjects(parent.children)[0].point.x).toBeCloseTo(edge);
		// The retaining wall ends beneath the slab, clear of the pavement.
		ray.ray.origin.y = 5;
		expect(ray.intersectObjects(parent.children)).toHaveLength(0);
	}
	renderer.destroy();
});

test('a rising deck clears both edges of the street below the five-metre crossing', () => {
	const { graph, a, b, through, update, renderer } = bridge();
	a.height = 0;
	b.height = 8;
	const x = (84 * 5) / 8;
	const north = graph.createNode(x, -30);
	const south = graph.createNode(x, 30);
	graph.createSegment(north.id, south.id, createLanesFrom('street'));
	update();
	expect(through(x - 5, 1)).toBeUndefined();
	expect(through(x + 5, 1)).toBeUndefined();
	expect(through(x - 17, 1)!.z).toBeLessThan(-5.5);
	renderer.destroy();
});

test('a ramp that reaches five metres inside its joint closes the bank there, not at the mouth', () => {
	const { graph, a, b, deck, parent, renderer, through } = bridge();
	a.x = -96;
	a.height = 0;
	b.x = 0;
	b.height = 5.1;
	const c = graph.createNode(96, 0, b.height);
	graph.createSegment(b.id, c.id, createLanesFrom('street'));
	const scene = editorDrawing()(graph);
	const ramp = scene.road(deck.id)!;
	const joint = scene.node(b.id)!;
	const profiles = new Map<Description, SurfaceProfile>([
		[ramp, roadProfile(graph, deck, ramp)],
		[joint, junctionProfile(graph, joint, b.height)!]
	]);
	renderer.update(graph, scene, 1, undefined, profiles);
	const mouth = a.x + ramp.path.length;
	expect(through(mouth + 1, 1)!.z).toBeLessThan(-5.5);
	expect(through(-4, 1)).toBeUndefined();
	expect(through(mouth + 1, 5.4)).toBeUndefined();
	expect(through(-4, 5.4)?.z).toBeCloseTo(-5.5);
	const along = new THREE.Raycaster(
		new THREE.Vector3(mouth - 1, 1, 0),
		new THREE.Vector3(1, 0, 0),
		0,
		1 - mouth
	);
	const wall = along.intersectObjects(parent.children)[0]?.point;
	expect(wall).toBeDefined();
	expect(heightAlong(graph, deck)(wall!.x - a.x)).toBeCloseTo(5, 2);
	renderer.destroy();
});

test('moving the tapers keeps barriers outside the crossing and the curved street', () => {
	const { graph, a, b, deck, parent, renderer, update } = bridge();
	a.x = -50;
	b.x = 0;
	const bend = graph.createSegment(b.id, graph.createNode(50, 45, 6).id, createLanesFrom('street'));
	setControlPoint(bend, 50, 0);
	const side = graph.createSegment(
		b.id,
		graph.createNode(0, -70, 6).id,
		createLanesFrom('street').slice(1, 3)
	);
	const hits = (x: number, z: number, dx: number, dz: number, length: number) =>
		new THREE.Raycaster(
			new THREE.Vector3(x, 6.4, z),
			new THREE.Vector3(dx, 0, dz),
			0,
			length
		).intersectObjects(parent.children);
	for (const d of [13, 7, 0]) {
		b.junction = { setbacks: { [deck.id]: d, [bend.id]: d, [side.id]: d } };
		update();
		const crossing = -Math.max(3.4, d) - 1;
		// A person crossing can reach both sidewalks. The rail resumes beyond the landing.
		expect(hits(-4, crossing, 1, 0, 8)).toHaveLength(0);
		expect(hits(0, crossing - 2, 1, 0, 4)[0]?.point.x).toBeCloseTo(3.26, 2);
		// No rail along the hairline seam between asphalt and pavement.
		expect(hits(12.9, 0, 0, -1, 4)).toHaveLength(0);
	}
	renderer.destroy();
});

test('a parallel street narrows only the bank beside it on the approach to a bridge', () => {
	const { graph, a, b, renderer, update, through } = bridge();
	a.height = 0;
	b.height = 8;
	graph.createSegment(
		graph.createNode(0, -12).id,
		graph.createNode(84, -12).id,
		createLanesFrom('street')
	);
	update();
	const foot = through(42, 0.2)!;
	expect(foot.z).toBeLessThan(-5.5);
	expect(foot.z).toBeGreaterThan(-6.5);
	renderer.destroy();
});

test('a narrowed bank continues through the joint up to the start of a five-metre deck', () => {
	const { graph, a, b, deck, parent, renderer, through } = bridge();
	a.height = 0;
	b.height = 5;
	graph.createSegment(b.id, graph.createNode(168, 0, 5).id, createLanesFrom('street'));
	graph.createSegment(
		graph.createNode(0, -12).id,
		graph.createNode(84, -12).id,
		createLanesFrom('street')
	);
	graph.createSegment(
		graph.createNode(98, -40).id,
		graph.createNode(98, 40).id,
		createLanesFrom('highway')
	);
	const scene = editorDrawing()(graph);
	const ramp = scene.road(deck.id)!;
	const joint = scene.node(b.id)!;
	const profiles = new Map<Description, SurfaceProfile>([
		[ramp, roadProfile(graph, deck, ramp)],
		[joint, junctionProfile(graph, joint, b.height)!]
	]);
	renderer.update(graph, scene, 1, undefined, profiles);
	const mouth = ramp.path.length;
	const approach = through(mouth - 0.01, 1)!.z;
	expect(through(mouth + 0.01, 1)?.z).toBeCloseTo(approach, 2);
	expect(through(b.x - 0.1, 1)!.z).toBeGreaterThan(-6.5);
	// The crossing highway leaves room for the full slope on the opposite side.
	const far = new THREE.Raycaster(new THREE.Vector3(b.x - 0.1, 1, 30), new THREE.Vector3(0, 0, -1));
	expect(far.intersectObjects(parent.children)[0].point.z).toBeGreaterThan(11);
	expect(through(b.x + 0.1, 1)).toBeUndefined();
	for (const x of [b.x + 0.1, 97.99, 98.01]) expect(through(x, 5.4)?.z).toBeCloseTo(-5.5);
	renderer.destroy();
});
