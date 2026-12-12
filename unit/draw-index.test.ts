import { expect, test } from 'bun:test';
import type { Editor } from '../src/lib/editor.svelte';
import { Graph, setControlPoint } from '../src/lib/core/graph';
import { attachToEdge } from '../src/lib/core/attach';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { PlaceBuilder } from '../src/lib/core/place';
import { crosswalkAt, nodePoint, roadAt } from '../src/lib/core/road-line';
import {
	clearDrawIndex,
	drawIndex,
	footJoinAt,
	nodeHitAt,
	segmentHitAt
} from '../src/lib/modes/picking';

function picker(graph: Graph) {
	const builder = new PlaceBuilder();
	const editor = {
		graph,
		roadRenderer: { derived: builder.build(graph) },
		nodeRingRadius: () => 2,
		sceneManager: { worldPerPixel: () => 0.05 }
	} as Editor;
	return { editor, rebuild: () => (editor.roadRenderer.derived = builder.build(graph)) };
}

test('draw checks nearby candidates in graph order and keeps the same index across hover and zoom', () => {
	const graph = new Graph();
	const road = (y: number) =>
		graph.createSegment(
			graph.createNode(-50, y).id,
			graph.createNode(50, y).id,
			createLanesFrom('lane')
		);
	const first = road(1);
	for (let i = 1; i <= 20; i++) {
		road(i * 50);
		road(-i * 50);
	}
	const last = road(-1);
	const { editor } = picker(graph);
	const index = drawIndex(editor);
	expect(index.segments(0, 0, 0)).toEqual([first, last]);
	expect(nodeHitAt(editor, -50, 0, undefined, index).node?.id).toBe(first.startNodeId);
	expect(segmentHitAt(editor, 0, 0, undefined, index).segment).toBe(first);
	expect(segmentHitAt(editor, 0, 10, undefined, index).segment).toBeNull();
	editor.sceneManager.worldPerPixel = () => 1;
	expect(drawIndex(editor)).toBe(index);
	expect(segmentHitAt(editor, 0, 10, undefined, index).segment).toBe(first);
});

test('snap bounds cover shifted curves, node rings, crosswalk ends and a road attached at an edge', () => {
	const graph = new Graph();
	const a = graph.createNode(-100, 0);
	const b = graph.createNode(100, 0);
	const curve = graph.createSegment(a.id, b.id, createLanesFrom('avenue'));
	setControlPoint(curve, 0, 80);
	curve.offsetStart = 20;
	curve.offsetEnd = 40;
	const crossing = graph.createNode(0, 0);
	graph.anchors.set(crossing, { crosswalk: { road: curve.id, t: 0.5 } });
	const ramp = graph.createSegment(b.id, graph.createNode(220, -50).id, createLanesFrom('lane'));
	attachToEdge(graph, ramp, b.id, curve.id, { x: 0, y: 1 });
	const { editor } = picker(graph);
	const index = drawIndex(editor);
	const ring = nodePoint(graph, a);
	expect(nodeHitAt(editor, ring.x, ring.y, undefined, index).node).toBe(a);
	for (const [s, t] of [
		[curve, 0.5],
		[ramp, 0]
	] as const) {
		const { point: p } = roadAt(graph, s, t)!;
		expect(index.segments(p.x, p.y, 0)).toContain(s);
		expect(segmentHitAt(editor, p.x, p.y, undefined, index)).toEqual(
			segmentHitAt(editor, p.x, p.y)
		);
	}
	const at = crosswalkAt(graph, editor.roadRenderer.derived, crossing)!;
	for (const p of [at.left, at.right]) {
		const hit = footJoinAt(editor, p.x, p.y, 2, index);
		expect(hit?.join).toMatchObject({ crosswalk: crossing.id });
		expect(hit).toEqual(footJoinAt(editor, p.x, p.y, 2));
	}
});

test('a rebuilt road and a pending start between builds both update the snap candidates', () => {
	const graph = new Graph();
	const a = graph.createNode(0, 0);
	const b = graph.createNode(100, 0);
	const road = graph.createSegment(a.id, b.id, createLanesFrom('lane'));
	const { editor, rebuild } = picker(graph);
	expect(drawIndex(editor).segments(50, 0, 0)).toEqual([road]);
	a.y = b.y = 40;
	rebuild();
	expect(drawIndex(editor).segments(50, 0, 0)).toEqual([]);
	expect(drawIndex(editor).segments(50, 40, 0)).toEqual([road]);
	const start = graph.createNode(50, 80);
	expect(drawIndex(editor).nodes(50, 80, 2)).toEqual([start]);
	graph.deleteNode(start.id);
	clearDrawIndex(editor);
	const next = graph.createNode(60, 80);
	expect(drawIndex(editor).nodes(50, 80, 2)).toEqual([]);
	expect(drawIndex(editor).nodes(60, 80, 2)).toEqual([next]);
});
