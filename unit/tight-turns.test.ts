import { expect, test } from 'bun:test';
import { Graph, setControlPoint } from '../src/lib/core/graph';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { Network } from '../src/lib/core/place';
import {
	overlapsRoad,
	resolveCrossings,
	splitSegment,
	tightTurnAt,
	watchCrossings
} from '../src/lib/core/crossings';
import { folded } from '../src/lib/core/road-line';

function closeLoop(scale = 1) {
	const graph = new Graph();
	const lanes = createLanesFrom('street');
	const a = graph.createNode(-40, 0);
	const b = graph.createNode(10 * scale, 0);
	const c = graph.createNode(30 * scale, 12 * scale);
	const host = graph.createSegment(a.id, b.id, lanes);
	const curve = graph.createSegment(b.id, c.id, lanes);
	setControlPoint(curve, c.x, 0);
	const p = graph.createNode(0, 0);
	splitSegment(graph, null, host, 40 / (40 + b.x), p.id);
	const closing = graph.createSegment(c.id, p.id, lanes);
	return { graph, c, curve, closing };
}

test('a loop can close at the same angle once there is enough room for the inside sidewalk', () => {
	const { graph, curve, closing, c } = closeLoop();
	expect(folded(graph, curve) || folded(graph, closing)).toBe(false);
	expect(tightTurnAt(new Network().update(graph), c.id)).toBe(true);
	const wide = closeLoop(3);
	const build = new Network().update(wide.graph);
	expect(tightTurnAt(build, wide.c.id)).toBe(false);
	expect(overlapsRoad(wide.graph, build, [wide.closing.id])).toBe(false);
});

function hairpin() {
	const graph = new Graph();
	const lanes = createLanesFrom('street');
	const a = graph.createNode(-100, 0);
	const b = graph.createNode(0, 0);
	const c = graph.createNode(-50 * Math.sqrt(3), 50);
	const ab = graph.createSegment(a.id, b.id, lanes);
	const bc = graph.createSegment(b.id, c.id, lanes);
	const network = new Network();
	const watch = () => watchCrossings(graph, [ab.id], () => network.update(graph));
	return { b, c, ab, bc, watch };
}

test('changing only the setback can fold a turn, and restoring the automatic setback clears it', () => {
	const { b, ab, bc, watch } = hairpin();
	const refused = watch();
	b.junction = { setbacks: { [ab.id]: 30 } };
	expect(refused()).toEqual(new Set([ab.id, bc.id]));
	expect(watch()()).toEqual(new Set());
	b.junction = undefined;
	expect(refused()).toEqual(new Set());
});

test('shortening one arm can leave too little room to turn', () => {
	const { c, ab, bc, watch } = hairpin();
	const refused = watch();
	c.x *= 0.15;
	c.y *= 0.15;
	expect(refused()).toEqual(new Set([ab.id, bc.id]));
});

test('drawing beside another street leaves room for both sidewalks or for traffic underneath', () => {
	const graph = new Graph();
	const lanes = createLanesFrom('street');
	const existing = graph.createSegment(
		graph.createNode(-60, 0).id,
		graph.createNode(60, 0).id,
		lanes
	);
	const a = graph.createNode(-30, 0);
	const b = graph.createNode(30, 0);
	const road = graph.createSegment(a.id, b.id, lanes);
	const network = new Network();
	const blocked = () => overlapsRoad(graph, network.update(graph), [road.id]);
	a.y = b.y = existing.totalWidth;
	expect(blocked()).toBe(false);
	a.y = b.y = existing.totalWidth - 1;
	expect(blocked()).toBe(true);
	a.height = b.height = 5;
	expect(blocked()).toBe(false);
});

test('an ordinary crossing joins at grade, but tracing over one of its arms would double the pavement', () => {
	const graph = new Graph();
	const lanes = createLanesFrom('street');
	graph.createSegment(graph.createNode(-60, 0).id, graph.createNode(60, 0).id, lanes);
	const cross = graph.createSegment(graph.createNode(0, -60).id, graph.createNode(0, 60).id, lanes);
	const placed = resolveCrossings(graph, null, [cross]);
	const network = new Network();
	expect(placed).toHaveLength(2);
	expect(overlapsRoad(graph, network.update(graph), placed)).toBe(false);
	const arm = graph.segments.get(placed[0])!;
	const duplicate = graph.createSegment(arm.endNodeId, arm.startNodeId, lanes);
	expect(overlapsRoad(graph, network.update(graph), [duplicate.id])).toBe(true);
});
