import { expect, test } from 'bun:test';
import {
	hasLowClearance,
	overlapsRoad,
	resolveCrossings,
	splitSegment,
	watchCrossings
} from '../src/lib/core/crossings';
import { Graph, setControlPoint } from '../src/lib/core/graph';
import { createLanesFrom } from '../src/lib/core/lane-template';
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
