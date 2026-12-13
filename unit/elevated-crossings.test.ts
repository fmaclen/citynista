import { expect, test } from 'bun:test';
import { join, joinPlan } from '../src/lib/core/join';
import {
	hasLowClearance,
	overlapsRoad,
	resolveCrossings,
	splitSegment,
	watchCrossings,
	watchGrades
} from '../src/lib/core/crossings';
import { Graph, setControlPoint } from '../src/lib/core/graph';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { Editor } from '../src/lib/editor.svelte';
import { preparePreview, splitBlocked } from '../src/lib/modes/placement';
import { Network } from '../src/lib/core/place';

function crossing(height: number, under = 'street') {
	const graph = new Graph();
	const west = graph.createNode(-50, 0, height);
	const east = graph.createNode(50, 0, height);
	const deck = graph.createSegment(west.id, east.id, createLanesFrom('street'));
	const north = graph.createNode(0, -50);
	const south = graph.createNode(0, 50);
	const lower = graph.createSegment(north.id, south.id, createLanesFrom(under));
	return { graph, deck, lower, west, east, north, south };
}

test('a bridge across a road or footpath creates neither a junction nor a crossing in either order', () => {
	for (const kind of ['street', 'path'])
		for (const above of [true, false]) {
			const { graph, deck, lower } = crossing(5, kind);
			const before = graph.toJSON();
			const laid = [above ? deck : lower];
			expect(hasLowClearance(graph, laid)).toBe(false);
			resolveCrossings(graph, null, laid);
			expect(graph.toJSON()).toEqual(before);
		}
});

test('a ramp passes over an existing seam when it reaches clearance at the seam', () => {
	const { graph, deck, lower, west, east } = crossing(5);
	west.height = 0;
	east.height = 10;
	const seam = graph.createNode(0, 0);
	splitSegment(graph, null, lower, 0.5, seam.id);
	expect(resolveCrossings(graph, null, [deck])).toEqual([deck.id]);
	expect(seam.connectedSegments).toHaveLength(2);
	east.height = 9;
	expect(hasLowClearance(graph, [deck])).toBe(true);
});

test('existing bridges cannot be lowered into another road, but a new road can meet at grade', () => {
	const { graph, deck, west, east, north, south } = crossing(7);
	north.height = south.height = 3;
	expect(hasLowClearance(graph, [deck])).toBe(true);
	west.height = east.height = 3;
	expect(hasLowClearance(graph, [deck], true)).toBe(true);
	expect(hasLowClearance(graph, [deck])).toBe(false);
	resolveCrossings(graph, null, [deck]);
	const joint = [...graph.nodes.values()].find((n) => n.connectedSegments.length === 4)!;
	expect(joint.height).toBe(3);
	expect(hasLowClearance(graph, [...graph.segments.values()], true)).toBe(false);
});

test('a ramp from a raised intersection keeps the highway under its landing clear', () => {
	const { graph, deck, lower } = crossing(5, 'highway');
	const joint = graph.createNode(-1, 0);
	splitSegment(graph, null, deck, 0.49, joint.id);
	const ramp = graph.createSegment(
		joint.id,
		graph.createNode(45, 50).id,
		createLanesFrom('street')
	);
	expect(hasLowClearance(graph, [ramp])).toBe(false);
	resolveCrossings(graph, null, [ramp]);
	expect(graph.segments.get(lower.id)).toBe(lower);
	expect(joint.connectedSegments).toHaveLength(3);
	expect(overlapsRoad(graph, new Network().update(graph), [ramp.id])).toBe(false);
});

test('splitting a ramp takes its height from distance along the curve', () => {
	const { graph, deck, east } = crossing(0);
	east.height = 10;
	setControlPoint(deck, -40, 0);
	const cut = graph.createNode(-20, 0);
	splitSegment(graph, null, deck, 0.5, cut.id);
	expect(cut.height).toBeCloseTo(3, 8);
});

test('dragging a bridge over a street respects road height across the deck', () => {
	const { graph, deck, east, west } = crossing(5);
	west.y = east.y = 80;
	const builder = new Network();
	const check = watchCrossings(graph, [deck.id], () => builder.update(graph));
	west.y = east.y = 0;
	expect(check().size).toBe(0);
	west.height = 4;
	expect([...check()]).toEqual([deck.id]);
});

test('dragging across a footpath needs clearance unless the street is at grade', () => {
	const { graph, deck, east, west } = crossing(3, 'path');
	west.y = east.y = 75;
	const builder = new Network();
	const check = watchCrossings(graph, [deck.id], () => builder.update(graph));
	west.y = east.y = 0;
	expect(check().size).toBeGreaterThan(0);
	west.height = east.height = 5;
	expect(check().size).toBe(0);
	west.height = east.height = 0;
	expect(check().size).toBe(0);
});

test('a shared junction exempts only that end of a returning ramp', () => {
	const graph = new Graph();
	const start = graph.createNode(0, 0);
	const far = graph.createNode(200, -80, 6);
	const lanes = createLanesFrom('street');
	graph.createSegment(start.id, graph.createNode(200, 0).id, lanes);
	const ramp = graph.createSegment(start.id, far.id, lanes);
	setControlPoint(ramp, 100, 80);
	expect(hasLowClearance(graph, [ramp], true)).toBe(true);
	far.height = 10;
	expect(hasLowClearance(graph, [ramp], true)).toBe(false);
});

test('raising a continuation or splitting a ramp cannot cut into the street underneath', () => {
	const { graph, deck, west, east, north, south } = crossing(10);
	west.height = 0;
	const far = graph.createNode(110, 0, 10);
	graph.createSegment(east.id, far.id, deck.lanes);
	north.x = south.x = -6;
	expect(hasLowClearance(graph, [deck])).toBe(false);
	const blocked = watchGrades(graph);
	far.height = 11;
	expect(blocked()).toBe(true);
	far.height = 10;
	north.x = south.x = -7;
	north.height = south.height = 10;
	const editor = { graph, roadRenderer: { derived: null } } as unknown as Editor;
	expect(hasLowClearance(graph, [deck])).toBe(false);
	expect(splitBlocked(editor, deck, 0.9, { x: 40, y: 0 })).toBe(true);
	north.height = south.height = 11;
	expect(splitBlocked(editor, deck, 0.9, { x: 40, y: 0 })).toBe(false);
});

test('a preview sees the far landing of a ramp and any street under the changed grade', () => {
	const { graph, deck, west, north, south } = crossing(10);
	west.height = 0;
	north.x = south.x = 2;
	const editor = { graph, roadRenderer: { derived: null } } as unknown as Editor;
	const scratch = new Graph();
	preparePreview(editor, scratch, { points: [west, { x: -100, y: 0 }], reach: 6 });
	const blocked = watchGrades(scratch);
	scratch.createSegment(scratch.createNode(-100, 0).id, west.id, deck.lanes);
	expect(blocked()).toBe(true);

	graph.createSegment(graph.createNode(-100, 0).id, west.id, deck.lanes);
	preparePreview(editor, scratch, { points: [north, south], reach: 6 });
	expect(hasLowClearance(scratch, [scratch.segments.get(deck.id)!])).toBe(true);
});

test('tangent branches still need clearance when they cross again beyond the fork', () => {
	const g = new Graph();
	const lanes = createLanesFrom('street');
	const fork = g.createNode(0, 0);
	g.createSegment(g.createNode(-100, 0).id, fork.id, lanes);
	const first = g.createSegment(fork.id, g.createNode(800, 600).id, lanes);
	const far = g.createNode(400, 600, 15);
	const second = g.createSegment(fork.id, far.id, lanes);
	setControlPoint(first, 100, 0);
	setControlPoint(second, 300, 0);
	expect(hasLowClearance(g, [second], true)).toBe(false);
	const blocked = watchGrades(g);
	far.height--;
	expect(blocked()).toBe(true);
});

test('changing a ramp checks the distant crossing of an attached level path', () => {
	const graph = new Graph();
	const lanes = createLanesFrom('street');
	const foot = graph.createNode(0, 0);
	const ramp = graph.createSegment(foot.id, graph.createNode(100, 0, 10).id, lanes);
	const landing = graph.createNode(50, 5);
	graph.anchors.set(landing, { joined: { road: ramp.id, t: 0.5, side: 'right' } });
	graph.createSegment(landing.id, graph.createNode(50, 125, 5).id, createLanesFrom('path'));
	graph.createSegment(graph.createNode(25, 65).id, graph.createNode(75, 65).id, lanes);
	const editor = { graph, roadRenderer: { derived: null } } as unknown as Editor;
	const scratch = new Graph();
	preparePreview(editor, scratch, { points: [{ x: -100, y: 0 }, foot], reach: 6 });
	const blocked = watchGrades(scratch, true);
	scratch.createSegment(scratch.createNode(-100, 0).id, foot.id, lanes);
	expect(blocked()).toBe(true);
});

test('joining flat roads keeps an existing at-grade path crossing legal', () => {
	const { graph, deck } = crossing(0, 'path');
	const seam = graph.createNode(-25, 0);
	splitSegment(graph, null, deck, 0.25, seam.id);
	const blocked = watchGrades(graph);
	join(graph, null, joinPlan(graph, seam.id)!);
	expect(blocked()).toBe(false);
});

test('an extension, deletion or taper can lower a ramp over an offset street', () => {
	const graph = new Graph();
	const network = new Network();
	const lanes = createLanesFrom('street');
	const foot = graph.createNode(0, 0);
	const top = graph.createNode(100, 0, 10);
	const ramp = graph.createSegment(foot.id, top.id, lanes);
	const edge = graph.createNode(51, 8);
	graph.createSegment(edge.id, graph.createNode(90, 8).id, lanes);
	const build = () => network.update(graph);
	const before = build();
	const extending = watchGrades(graph, true);
	const extension = graph.createSegment(graph.createNode(-100, 0).id, foot.id, lanes);
	expect(extending(build(), before)).toBe(true);

	edge.x = 58;
	const taper = watchCrossings(graph, [ramp.id], build);
	foot.junction = { setbacks: { [ramp.id]: 35 } };
	expect(taper().has(ramp.id)).toBe(true);

	graph.deleteSegment(extension.id);
	edge.x = 44;
	const deck = graph.createSegment(top.id, graph.createNode(200, 0, 10).id, lanes);
	const crest = build();
	const removing = watchGrades(graph);
	graph.deleteSegment(deck.id);
	expect(removing(build(), crest)).toBe(true);
});
