import { expect, test } from 'bun:test';
import { Graph } from '../src/lib/core/graph.svelte';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { closestOnRoad, roadAt, roadLine } from '../src/lib/core/road-line';
import { applyParallel, traceRoad, laneCentre } from '../src/lib/core/parallel';
import { resolveCrossings, splitSegment } from '../src/lib/core/crossings';
import { layPaste } from '../src/lib/modes/place';
import { liveShape, buildModel } from './model';

function road(preset = 'lane') {
	const graph = new Graph();
	const a = graph.createNode(0, 0),
		b = graph.createNode(40, 0);
	const host = graph.createSegment(a.id, b.id, createLanesFrom(preset));
	return { graph, a, b, host };
}

test('picking, splitting and the visible tangent use the same distance along a shifted road', () => {
	const { graph, host, b } = road();
	host.offsetEnd = 8;
	const at = roadAt(graph, host, 0.25)!;
	expect(at.point).toEqual({ x: 10, y: 2 });
	expect(at.tangent.y / at.tangent.x).toBeCloseTo(0.2, 10);
	host.setControlPoint(4, 38);
	const samples = roadLine(graph, host, 37);
	for (const i of [1, 7, 22, 36]) {
		const t = i / 37;
		const { point } = roadAt(graph, host, t)!;
		expect(samples[i]).toMatchObject(point);
		expect(closestOnRoad(graph, host, point.x, point.y).distance).toBeLessThan(0.00001);
	}
	b.x = 65;
	expect(roadAt(graph, host, 1)!.line.x).toBe(65);
});

test('both ways of adding a lane keep the old curved lane fixed over a varying shift', () => {
	for (const separate of [false, true])
		for (const flip of [false, true]) {
			const { graph, host, a, b } = road();
			host.setControlPoint(15, -20);
			host.offsetStart = -2;
			host.offsetEnd = 4;
			const samples = roadLine(graph, host, 20);
			const plan = traceRoad(
				graph,
				a.id,
				b.id,
				samples[0],
				samples.at(-1)!,
				createLanesFrom('lane'),
				0.1,
				flip,
				separate
			)!;
			const result = applyParallel(graph, plan);
			expect(result.alignmentId === host.alignmentId).toBe(!separate);
			for (const p of samples) {
				const next = laneCentre(graph, result, plan, p.t);
				const at = roadAt(graph, host, p.t)!;
				const centre = separate ? 0 : plan.side * 1.75;
				for (const axis of ['x', 'y'] as const) {
					expect(at.point[axis] - centre * p.normal[axis]).toBeCloseTo(p[axis], 9);
					expect(next[axis]).toBeCloseTo(p[axis] + 3.5 * p.normal[axis] * plan.side, 9);
				}
			}
		}
});

test('lane IDs survive centered edits, splitting and a translated copy', () => {
	const { graph, host } = road('street');
	host.editSection((lanes) => lanes.splice(1, 0, { ...lanes[1] }));
	expect(host.lanes[2].id).toBe('l1');
	expect(host.lanes[1].id).not.toBe('l1');
	host.editSection((lanes) => (lanes[0].width = 5));
	expect([host.offsetStart, host.offsetEnd]).toEqual([0, 0]);
	const cut = graph.createNode(20, 0);
	const { left, right } = splitSegment(graph, null, host, 0.5, cut.id)!;
	expect(left.lanes).toEqual(right.lanes);
	const copy = layPaste(
		graph,
		{ kind: 'segments', ...graph.toJSON() },
		{ translation: { dx: 0, dy: 55 }, snap: null }
	);
	const pasted = [...copy.segmentIds.values()].map((id) => graph.segments.get(id)!);
	expect(pasted[0].alignmentId).toBe(pasted[1].alignmentId);
	expect(pasted[0].alignmentId).not.toBe(left.alignmentId);
	expect(pasted[0].lanes).toEqual(left.lanes);
	left.editSection((lanes) => lanes.splice(2, 1));
	expect(left.lanes.some((l) => l.id === 'l1')).toBe(false);
	expect(right.lanes[2].id).toBe('l1');
});

test('a crossing of parallel axes lands on both visible roads in either drawing order', () => {
	for (const id of ['first', 'second']) {
		const graph = liveShape({
			nodes: [
				{ id: 'a', x: 0, y: 0 },
				{ id: 'b', x: 100, y: 0 },
				{ id: 'c', x: 0, y: 6 },
				{ id: 'd', x: 100, y: 6 }
			],
			segments: [
				{
					id: 'first',
					startNodeId: 'a',
					endNodeId: 'b',
					lanes: createLanesFrom('lane'),
					offsetStart: -8,
					offsetEnd: 8
				},
				{
					id: 'second',
					startNodeId: 'c',
					endNodeId: 'd',
					lanes: createLanesFrom('lane'),
					offsetStart: 8,
					offsetEnd: -8
				}
			]
		});
		resolveCrossings(graph, null, [id]);
		const loaded = liveShape(graph.toJSON());
		const intersection = [...loaded.nodes.values()].find((n) => n.connectedSegments.length === 4)!;
		expect(intersection).toMatchObject({ x: 68.75, y: 3 });
		for (const s of loaded.segments.values()) {
			const t = s.startNodeId === intersection.id ? 0 : 1;
			expect(roadAt(loaded, s, t)!.point).toEqual({ x: 68.75, y: 3 });
			const { x, y } = roadAt(loaded, s, 0.5)!.point;
			expect(y).toBeCloseTo(s.alignmentId === 'first' ? x * 0.16 - 8 : 14 - x * 0.16, 8);
		}
		expect(
			buildModel(loaded.toJSON()).derived.junctions.get(intersection.id)!.connections.length
		).toBeGreaterThanOrEqual(2);
	}
});

test('millimetre changes to the lane offset no longer create a multi-metre taper jump', () => {
	const length = (offset: number) => {
		const { graph, b, host } = road();
		const next = graph.createSegment(b.id, graph.createNode(80, 0).id, createLanesFrom('lane'));
		next.offsetStart = next.offsetEnd = offset;
		const { derived } = buildModel(graph.toJSON());
		return 40 - derived.spans.get(host.id)!.length + derived.spans.get(next.id)!.d0;
	};
	expect(Math.abs(length(0.049) - length(0.051))).toBeLessThan(0.02);
	expect(length(3.5)).toBeCloseTo(21);
});

test('asymmetric lane edits preserve the full visible alignment of a manually offset curve', () => {
	const { graph, host } = road('avenue');
	host.offsetStart = -2;
	host.offsetEnd = 4;
	host.setControlPoint(15, -20);
	const before = roadLine(graph, host);
	host.editSection((lanes) => (lanes[0].width += 2));
	host.editSection((lanes) => (lanes[4].width += 1));
	host.editSection((lanes) => lanes.unshift(...lanes.splice(4, 1)));
	expect(roadLine(graph, host)).toEqual(before);
});
