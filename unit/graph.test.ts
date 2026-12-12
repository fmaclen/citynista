import { expect, test } from 'bun:test';
import { Graph } from '../src/lib/core/graph';
import { createLanesFrom } from '../src/lib/core/lane-template';

test('a local preview shares the unchanged section and predicts the next IDs without editing the map', () => {
	const map = new Graph();
	const a = map.createNode(0, 0),
		b = map.createNode(30, 0);
	const road = map.createSegment(a.id, b.id, createLanesFrom('lane'));
	a.junction = { setbacks: { [road.id]: 3 } };
	map.createSegment(map.createNode(100, 0).id, map.createNode(150, 0).id, createLanesFrom('lane'));
	const before = map.toJSON();
	const preview = new Graph();
	preview.copyFrom(map, [a.id, b.id], [road.id]);
	const copy = preview.segments.get(road.id)!;
	expect(copy.lanes).toBe(road.lanes);
	preview.editSections([copy], (lanes) => lanes.push({ ...lanes[0] }));
	expect(copy.totalWidth).toBe(7);
	expect(copy.lanesKey).not.toBe(road.lanesKey);
	preview.nodes.get(a.id)!.junction!.setbacks![road.id] = 1;
	const extend = (graph: Graph) =>
		graph.createSegment(b.id, graph.createNode(60, 0).id, createLanesFrom('lane'));
	const next = extend(preview);
	expect(map.toJSON()).toEqual(before);
	expect(extend(map)).toMatchObject({ id: next.id, endNodeId: next.endNodeId });
});

test('changing two arms to paths keeps them together and leaves the other street in place', () => {
	const graph = new Graph();
	const center = graph.createNode(0, 0);
	const arm = (x: number, y: number) =>
		graph.createSegment(center.id, graph.createNode(x, y).id, createLanesFrom('street'));
	const west = arm(-40, 0),
		east = arm(40, 0),
		north = arm(0, -40);
	graph.editSections([west, east], createLanesFrom('path'));
	expect(center.connectedSegments).toEqual([north.id]);
	expect(west.startNodeId).toBe(east.startNodeId);
	expect(graph.nodes.get(west.startNodeId)!.connectedSegments).toEqual([west.id, east.id]);
	graph.deleteNode(west.startNodeId);
	expect([...graph.segments.keys()]).toEqual([north.id]);
});

test('a replacement lane never inherits the deleted lane’s turns or crossing', () => {
	const graph = new Graph();
	const node = graph.createNode(0, 0);
	const a = graph.createSegment(graph.createNode(-50, 0).id, node.id, createLanesFrom('street'));
	const b = graph.createSegment(node.id, graph.createNode(50, 0).id, createLanesFrom('street'));
	const turn = (lane: string) => ({
		from: { road: a.id, end: 'end' as const, lane },
		to: { road: b.id, end: 'start' as const, lane: 'l2' }
	});
	node.junction = {
		added: [turn('l2')],
		removed: [turn('l1')],
		crossings: [{ road: a.id, end: 'end', lanes: ['l0', 'l3'] }],
		setbacks: { [a.id]: 5 }
	};
	graph.editSections([a], (lanes) => lanes.splice(0, 2));
	graph.editSections([a], (lanes) => lanes.unshift(...createLanesFrom('street').slice(0, 2)));
	expect(node.junction).toEqual({ added: [turn('l2')], setbacks: { [a.id]: 5 } });
});
