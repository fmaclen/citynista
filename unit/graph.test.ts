import { expect, test } from 'bun:test';
import { Graph } from '../src/lib/core/graph';
import { copySelection, paste } from '../src/lib/clipboard';
import type { Editor } from '../src/lib/editor.svelte';
import { createLanesFrom, reverseLanes } from '../src/lib/core/lane-template';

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

test('changing a section preserves shared endpoints and their controls', () => {
	const graph = new Graph();
	const center = graph.createNode(0, 0);
	const arm = (x: number, y: number) =>
		graph.createSegment(center.id, graph.createNode(x, y).id, createLanesFrom('street'));
	const west = arm(-40, 0),
		east = arm(40, 0),
		north = arm(0, -40);
	center.junction = { control: { [north.id + ':start']: 'yield' } };
	graph.editSections([west, east], createLanesFrom('path'));
	expect(center.connectedSegments).toEqual([west.id, east.id, north.id]);
	expect(graph.nodes.size).toBe(4);
	expect(center.junction.control![north.id + ':start']).toBe('yield');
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

test('pasted turns follow the lane slots when the destination arms were drawn backwards', () => {
	const graph = new Graph();
	const src = graph.createNode(0, 0),
		dst = graph.createNode(0, 80);
	const lanes = createLanesFrom('street');
	const [a, b] = [-40, 40].map((x) =>
		graph.createSegment(src.id, graph.createNode(x, 0).id, lanes)
	);
	const [c, d] = [-40, 40].map((x) =>
		graph.createSegment(graph.createNode(x, 80).id, dst.id, reverseLanes(lanes))
	);
	src.junction = {
		added: [
			{
				from: { road: a.id, end: 'start', lane: 'l1' },
				to: { road: b.id, end: 'start', lane: 'l2' }
			}
		]
	};
	const editor = {
		graph,
		selectedSegments: new Set(),
		selectedNodes: new Set([src.id]),
		rebuildRoads() {}
	} as unknown as Editor;
	const copied = copySelection(editor)!;
	editor.selectedNodes.clear();
	editor.selectedNodes.add(dst.id);
	paste(editor, copied);
	expect(dst.junction?.added).toEqual([
		{ from: { road: c.id, end: 'end', lane: 'l2' }, to: { road: d.id, end: 'end', lane: 'l1' } }
	]);
});
