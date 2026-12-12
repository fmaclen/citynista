import { pathEnds } from '../src/lib/geometry/alignment';
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { buildModel, liveShape, pieces, readScene } from './model';
import { loose } from '../src/lib/core/anchors';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { carries } from '../src/lib/core/lane-types';
import { PlaceBuilder } from '../src/lib/core/place';
import type { GraphData } from '../src/lib/core/types';
import { check } from '../src/lib/road-model/checks';
import { inside, toPath } from '../src/lib/road-model/clip';
import { curveBetween } from '../src/lib/road-model/geometry';
import { Drawing } from '../src/lib/road-model/drawing';

// Footpaths (segments with no vehicle lane) are a network of their own: a
// node holds car roads or footpaths, never both (Graph.keepKinds). In the
// scene e2e/scenes/footpaths.json a street runs north-south through `cross`
// and two paths cross it on a node of their own there.

const scene = () => liveShape(readScene('footpaths'));
const kindsAt = (graph: ReturnType<typeof scene>, nodeId: string) =>
	new Set(
		graph.nodes.get(nodeId)!.connectedSegments.map((s) => carries(graph.segments.get(s)!.lanes))
	);

test('a road whose lanes change kind leaves the node where the other kind remains', () => {
	const graph = scene();
	// Of the two paths on their own node at `cross`, one made a street moves
	// on to another, the other path stays.
	const east = graph.segments.get('cross-path-e')!;
	const paths = east.startNodeId;
	graph.editSections([east], createLanesFrom('street'));
	expect(graph.nodes.get(paths)!.connectedSegments).toEqual(['cross-path-w']);
	expect(kindsAt(graph, east.startNodeId)).toEqual(new Set([true]));
	// A street half made a path leaves `cross` to the street's other half,
	// and the edits there naming it go with it: a footpath node is no junction.
	const north = graph.segments.get('cross-street-b')!;
	graph.nodes.get('cross')!.junction = { setbacks: { 'cross-street-a': 2, 'cross-street-b': 4 } };
	graph.editSections([north], createLanesFrom('path'));
	expect(graph.nodes.get('cross')!.connectedSegments).toEqual(['cross-street-a']);
	expect(graph.nodes.get('cross')!.junction).toEqual({ setbacks: { 'cross-street-a': 2 } });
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
		expect(pathEnds(road.path)[0]).toMatchObject({ x: a.x, y: a.y });
		expect(pathEnds(road.path)[1]).toMatchObject({ x: b.x, y: b.y });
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
		const drawing = new Drawing(derived.place, derived.roadsById);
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

test('an end is loose where one road ends and nothing is joined to it', () => {
	const graph = scene();
	const isLoose = (id: string) => loose(graph, graph.nodes.get(id)!);
	// A street's dead end, a path's end on open ground or lying unjoined on a
	// street's end; not where two streets or two paths meet.
	expect(['crosss', 'crossw', 'node-2'].map(isLoose)).toEqual([true, true, true]);
	expect(['cross', 'node-0'].map(isLoose)).toEqual([false, false]);
	// A path end joined to a street's side connects while that side has a
	// sidewalk, whatever the other side has.
	const street = graph.segments.get('leave-street')!;
	const lanes = street.lanes;
	graph.anchors.set(graph.nodes.get('node-2')!, {
		joined: { road: street.id, t: 1, side: 'left' }
	});
	expect(isLoose('node-2')).toBe(false);
	graph.editSections([street], lanes.slice(lanes.findIndex((l) => l.role !== 'pedestrian')));
	expect(street.lanes.some((l) => l.role === 'pedestrian')).toBe(true);
	expect(isLoose('node-2')).toBe(true);
	graph.editSections([street], lanes);
	// Joined to a crosswalk's end it connects; the crosswalk point, holding
	// no road, is never loose.
	const cw = graph.createNode(220, 0);
	graph.anchors.set(cw, { crosswalk: { road: street.id, t: 0.5 } });
	graph.anchors.set(graph.nodes.get('node-2')!, { joined: { crosswalk: cw.id, side: 'left' } });
	expect([isLoose('node-2'), isLoose(cw.id)]).toEqual([false, false]);
});
