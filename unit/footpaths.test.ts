import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { buildModel, liveShape, pieces, readScene } from './model';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { carries } from '../src/lib/core/lane-types';
import { PlaceBuilder } from '../src/lib/core/place';
import { keepKinds } from '../src/lib/core/separate';
import type { GraphData } from '../src/lib/core/types';
import { check } from '../src/lib/road-model/checks';
import { inside, toPath } from '../src/lib/road-model/clip';
import { curveBetween } from '../src/lib/road-model/geometry';
import { Drawing } from '../src/lib/road-model/drawing';

// Footpaths (segments with no vehicle lane) are a network of their own: a
// node holds car roads or footpaths, never both (core/separate.ts). The
// scene e2e/scenes/footpaths.json was stored with paths sharing nodes with
// streets: at `cross` a street runs north-south and two paths cross it.

const scene = () => liveShape(readScene('footpaths'));
const kindsAt = (graph: ReturnType<typeof scene>, nodeId: string) =>
	new Set(
		graph.nodes.get(nodeId)!.connectedSegments.map((s) => carries(graph.segments.get(s)!.lanes))
	);

test('a stored node holding a street and footpaths reads as two nodes at one place', () => {
	const graph = scene();
	for (const id of graph.nodes.keys()) expect(kindsAt(graph, id).size).toBeLessThanOrEqual(1);
	// The street stays on `cross`; both paths moved to one node of their own there.
	expect(graph.nodes.get('cross')!.connectedSegments.sort()).toEqual([
		'cross-street-a',
		'cross-street-b'
	]);
	const path = graph.segments.get('cross-path-w')!;
	expect(path.endNodeId).not.toBe('cross');
	expect(graph.segments.get('cross-path-e')!.startNodeId).toBe(path.endNodeId);
	const own = graph.nodes.get(path.endNodeId)!;
	expect([own.x, own.y]).toEqual([0, 0]);
	// A node's edits naming a path that left it go with it: `corner` held a
	// connection from the street into the path, and now holds nothing.
	expect(graph.nodes.get('corner')!.junction).toBeUndefined();
});

test('a road whose lanes change kind leaves the node where the other kind remains', () => {
	const graph = scene();
	// Both paths at `cross` moved to a node of their own there: one of them
	// made a street moves on to another, the other path stays.
	const east = graph.segments.get('cross-path-e')!;
	const paths = east.startNodeId;
	east.lanes = createLanesFrom('street');
	keepKinds(graph, [east]);
	expect(graph.nodes.get(paths)!.connectedSegments).toEqual(['cross-path-w']);
	expect(kindsAt(graph, east.startNodeId)).toEqual(new Set([true]));
	// A street half made a path leaves `cross` to the street's other half.
	const north = graph.segments.get('cross-street-b')!;
	north.lanes = createLanesFrom('path');
	keepKinds(graph, [north]);
	expect(graph.nodes.get('cross')!.connectedSegments).toEqual(['cross-street-a']);
	expect(graph.nodes.get(north.startNodeId)).toMatchObject({ x: 0, y: 0 });
});

test('footpaths are paved node to node, and each of their nodes paves a round joint', () => {
	const { derived, scene: drawing } = buildModel(readScene('footpaths'));
	const live = scene();
	const junctions = new Set(derived.place.junctions.flatMap((j) => j.members));
	for (const s of live.segments.values()) {
		if (carries(s.lanes)) continue;
		const road = derived.place.roads.find((r) => r.id === s.id)!;
		const [a, b] = [live.nodes.get(s.startNodeId)!, live.nodes.get(s.endNodeId)!];
		// Untrimmed: the road's line runs from one node to the other.
		expect(road.points[0]).toMatchObject({ x: a.x, y: a.y });
		expect(road.points.at(-1)).toMatchObject({ x: b.x, y: b.y });
		for (const n of [a, b]) {
			expect(junctions.has(n.id)).toBe(false);
			const joint = derived.place.joints.find((j) => j.id === n.id)!;
			expect(joint.roads).toContain(s.id);
			// The path's square end lies inside the joint's disc.
			const disc = drawing.joint(n.id)!.surfaces[0].shape as { x: number; y: number }[][];
			const end = drawing.road(s.id)!;
			const k = n === a ? 0 : end.along.length - 1;
			for (const edge of [end.edges[0], end.edges.at(-1)!]) {
				const p = edge[k];
				const nudged = { x: p.x + (joint.at.x - p.x) * 0.01, y: p.y + (joint.at.y - p.y) * 0.01 };
				expect(inside(disc.map(toPath), nudged)).toBe(true);
			}
		}
	}
	expect(check(drawing)).toEqual([]);
});

// Every test scene and the neighbourhood example, with every footpath taken
// out of it.
const withoutPaths = (data: GraphData): GraphData => ({
	nodes: data.nodes,
	segments: data.segments.filter((s) => carries(s.lanes))
});

// The first place two values differ by more than a micrometre, or null.
function differs(a: unknown, b: unknown, at = ''): string | null {
	if (typeof a === 'number' && typeof b === 'number')
		return Math.abs(a - b) < 1e-6 ? null : `${at}: ${a} vs ${b}`;
	if (typeof a !== 'object' || typeof b !== 'object' || !a || !b)
		return a === b ? null : `${at}: ${String(a)} vs ${String(b)}`;
	if (a instanceof Map && b instanceof Map)
		return differs(Object.fromEntries(a), Object.fromEntries(b), at);
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const k of keys) {
		const d = differs(
			(a as Record<string, unknown>)[k],
			(b as Record<string, unknown>)[k],
			`${at}.${k}`
		);
		if (d) return d;
	}
	return null;
}

const graphs: [string, GraphData][] = [
	...readdirSync('e2e/scenes').map((f): [string, GraphData] => [
		f,
		readScene(f.replace('.json', ''))
	]),
	['neighbourhood', JSON.parse(readFileSync('static/examples/neighbourhood.json', 'utf8')).graph]
];

test('the car roads and junctions draw the same with and without footpaths', () => {
	const draw = (data: GraphData) => {
		const derived = new PlaceBuilder().build(liveShape(structuredClone(data)));
		const drawing = new Drawing(derived.place, derived.geos);
		drawing.build();
		const paths = new Set(
			data.segments.filter((s) => !carries(s.lanes)).map((s) => `road:${s.id}`)
		);
		return new Map(
			[...pieces(drawing)].filter(([id]) => !paths.has(id) && !id.startsWith('joint:'))
		);
	};
	let compared = 0;
	for (const [name, data] of graphs) {
		if (data.segments.every((s) => carries(s.lanes))) continue;
		const [a, b] = [draw(data), draw(withoutPaths(data))];
		expect([name, ...a.keys()]).toEqual([name, ...b.keys()]);
		for (const [id, piece] of b)
			expect([name, id, differs(a.get(id), piece)]).toEqual([name, id, null]);
		compared++;
	}
	expect(compared).toBeGreaterThan(3);
});

test('ends nearly in line are joined by an even S, not a straight run', () => {
	// 14 m along, 4.5 m across, the far end turned 1° off the near one.
	const tilt = Math.PI / 180;
	const pts = curveBetween(
		{ x: 0, y: 0 },
		{ x: 1, y: 0 },
		{ x: 14, y: 4.5 },
		{ x: Math.cos(tilt), y: Math.sin(tilt) },
		40
	);
	// Its handles are a third of the chord, so it moves along evenly.
	expect(pts[10].x).toBeGreaterThan(14 / 4 - 0.5);
	expect(pts[10].x).toBeLessThan(14 / 4 + 0.5);
});
