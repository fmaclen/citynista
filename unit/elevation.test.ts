import { expect, test } from 'bun:test';
import { Scene } from 'three';
import { copySegments } from '../src/lib/clipboard';
import { addCrosswalk } from '../src/lib/core/crosswalks';
import { heightAlong, heightAt, heightProfile, nodeHeight } from '../src/lib/core/elevation';
import { Graph, setControlPoint } from '../src/lib/core/graph';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { Editor } from '../src/lib/editor.svelte';
import { layPaste, setupPlaceMode } from '../src/lib/modes/place';

function ramp() {
	const graph = new Graph();
	const a = graph.createNode(0, 0);
	const b = graph.createNode(100, 0, 8);
	const road = graph.createSegment(a.id, b.id, createLanesFrom('street'));
	return { graph, road, a, b };
}

test('a raised endpoint survives snapshots and previews without adding height to flat nodes', () => {
	const { graph, road, a, b } = ramp();
	const data = graph.toJSON();
	expect(data.nodes).toEqual([
		{ id: a.id, x: 0, y: 0 },
		{ id: b.id, x: 100, y: 0, height: 8 }
	]);
	b.height = 0;
	graph.fromJSON(data);
	expect(graph.nodes.get(a.id)!.height).toBe(0);
	const preview = new Graph();
	preview.copyFrom(graph, [a.id, b.id], [road.id]);
	expect(preview.nodes.get(b.id)!.height).toBe(8);
});

test('slope follows distance even when halfway through a curve is only a quarter of the length', () => {
	const { graph, road, a, b } = ramp();
	setControlPoint(road, a.x, a.y);
	const before = heightProfile(graph, road);
	expect(before(0.5)).toBeCloseTo(2, 8);
	b.height = 12;
	expect(heightAt(graph, road, 0.5)).toBeCloseTo(3, 8);
});

test('a ramp climbs inside both tapers and meets each level road with zero grade', () => {
	const { graph, road, a, b } = ramp();
	graph.createSegment(graph.createNode(-100, 0).id, a.id, road.lanes);
	const deck = graph.createSegment(b.id, graph.createNode(200, 0, 8).id, road.lanes);
	const original = heightAlong(graph, road);
	expect(original(0)).toBe(0);
	expect(original(100)).toBe(8);
	expect(original(0.01)).toBeCloseTo(0, 6);
	expect(original(99.99)).toBeCloseTo(8, 6);
	expect(original(10)).toBeGreaterThan(0);
	expect(original(90)).toBeLessThan(8);
	for (const side of [road, deck]) {
		b.junction = { setbacks: { [side.id]: 30 } };
		const longer = heightAlong(graph, road);
		expect(longer(90)).toBeGreaterThan(original(90));
		expect(longer(100)).toBe(8);
		expect(heightAt(graph, road, 0.9)).toBeCloseTo(longer(90), 8);
	}
	b.x = 40;
	b.junction = undefined;
	expect(heightAlong(graph, road)(20)).toBeCloseTo(4);
	b.junction = { setbacks: { [road.id]: 20 } };
	expect(heightAlong(graph, road)(20)).toBeGreaterThan(4);
});

test('a path follows its crosswalk and keeps its current height when copied or detached', () => {
	const { graph, road, b } = ramp();
	const crossing = addCrosswalk(graph, road, 0.5);
	const foot = graph.createNode(50, 5);
	const path = graph.createSegment(foot.id, graph.createNode(50, 65).id, createLanesFrom('path'));
	graph.anchors.set(foot, { joined: { crosswalk: crossing.id, side: 'right' } });
	expect(nodeHeight(graph, crossing)).toBe(4);
	b.height = 12;
	expect(heightAt(graph, path, 0)).toBe(6);
	const copied = copySegments({
		graph,
		selectedSegments: new Set([path.id])
	} as unknown as Editor)!;
	const pasted = layPaste(graph, copied, { translation: { dx: 150, dy: 0 }, snap: null });
	const end = graph.nodes.get(pasted.nodeIds.get(foot.id)!)!;
	expect(end.joined).toBeUndefined();
	expect(end.height).toBe(6);
	graph.deleteSegment(road.id);
	expect(foot.joined).toBeUndefined();
	expect(foot.height).toBe(6);
});

test('a low crossing on the second pasted road blocks the whole placement', () => {
	const graph = new Graph();
	const lanes = createLanesFrom('street');
	graph.createSegment(graph.createNode(25, -50).id, graph.createNode(25, 50).id, lanes);
	const copy = new Graph();
	const mid = copy.createNode(0, 0, 4);
	copy.createSegment(copy.createNode(-50, 0, 4).id, mid.id, lanes);
	copy.createSegment(mid.id, copy.createNode(50, 0, 4).id, lanes);
	const editor = {
		graph,
		pendingPlacement: { kind: 'segments', ...copy.toJSON() },
		roadRenderer: { derived: null },
		sceneManager: {
			scene: new Scene(),
			screenSized: new Map(),
			screenToWorld: (x: number) => ({ x, z: 0 })
		},
		nodeRingRadius: () => 2,
		setHoveredNode() {},
		rebuildRoads() {}
	} as unknown as Editor;
	const mode = setupPlaceMode(editor);
	const place = (clientX: number) => mode.onMouseDown!({ button: 0, clientX } as MouseEvent);
	place(0);
	expect(editor.ghost!.blocked).toBe(true);
	expect(graph.segments.size).toBe(1);
	place(100);
	expect(editor.ghost!.blocked).toBe(false);
	expect(graph.segments.size).toBe(3);
	mode.cleanup!();
});
