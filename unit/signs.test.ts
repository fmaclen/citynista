import { expect, test } from 'bun:test';
import { InstancedMesh, Scene } from 'three';
import type { Control } from '../src/lib/core/types';
import { postsOf, SignRenderer } from '../src/lib/rendering/signs';
import { dot, neg } from '../src/lib/road-model/geometry';
import { nearest } from '../src/lib/geometry/alignment';
import { buildModel, liveShape, readScene } from './model';

function crossroads(control?: Control) {
	const graph = liveShape(readScene('crossroads'));
	const node = [...graph.nodes.values()].find((n) => n.connectedSegments.length === 4)!;
	if (control)
		node.junction = {
			...node.junction,
			control: Object.fromEntries(
				node.connectedSegments.map((id) => [
					`${id}:${graph.segments.get(id)!.startNodeId === node.id ? 'start' : 'end'}`,
					control
				])
			)
		};
	const { scene } = buildModel(graph);
	return { scene, node: scene.node(node.id)! };
}

test('a stop sign stands on the right of the traffic it stops, off the road', () => {
	const { scene, node } = crossroads('stop');
	const posts = postsOf(node);
	expect(posts.map((p) => p.kind)).toEqual(['stop', 'stop', 'stop', 'stop']);
	for (const { at, heading } of posts) {
		const end = node.ends.find((e) => dot(neg(e.frame.out), heading) > 0.99)!;
		const right = { x: -heading.y, y: heading.x };
		expect(dot({ x: at.x - end.frame.p.x, y: at.y - end.frame.p.y }, right)).toBeGreaterThan(2);
		for (const road of scene.roadsById.values()) {
			const driven = road.lanes
				.filter((lane) => lane.role === 'vehicle')
				.reduce((sum, lane) => sum + lane.width, 0);
			expect(nearest(road.path.curve, at.x, at.y).distance).toBeGreaterThan(driven / 2);
		}
	}
});

test('lights hang over each lane they speak to, green for one street and red for the other', () => {
	const { node } = crossroads('signal');
	const posts = postsOf(node);
	const incoming = node.ends.flatMap((e) => e.lanes.filter((lane) => lane.flow === 'in'));
	const heads = posts.filter((p) => p.kind === 'go' || p.kind === 'wait');
	expect(heads).toHaveLength(incoming.length);
	expect(posts.filter((p) => p.kind === 'mast')).toHaveLength(4);
	for (const lane of incoming)
		expect(
			heads.some(({ at, heading }) => {
				const off = { x: at.x - lane.point.x, y: at.y - lane.point.y };
				return Math.abs(dot(off, { x: -heading.y, y: heading.x })) < 0.1 && dot(off, heading) > 5;
			})
		).toBe(true);
	for (const [a, b] of heads.flatMap((a) => heads.map((b) => [a, b])))
		expect(a.kind === b.kind).toBe(Math.abs(dot(a.heading, b.heading)) > 0.7);
});

test('signs follow the junctions, and an unchanged city leaves them as they are', () => {
	const signs = new SignRenderer(new Scene());
	const { scene } = crossroads('stop');
	const matrices = () => {
		const [mesh] = signs.group.children as InstancedMesh[];
		return { count: mesh.count, version: mesh.instanceMatrix.version };
	};
	signs.update(scene);
	const before = matrices();
	expect(before.count).toBe(4);
	signs.update(scene);
	expect(matrices()).toEqual(before);
	signs.update(buildModel(liveShape(readScene('curved-tee'))).scene);
	expect(matrices().count).toBeLessThan(4);
});
