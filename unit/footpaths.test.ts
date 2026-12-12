import { expect, test } from 'bun:test';
import { buildModel, liveShape, readScene } from './model';
import { loose } from '../src/lib/core/anchors';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { check } from '../src/lib/road-model/checks';
import { curveBetween } from '../src/lib/road-model/geometry';

const scene = () => liveShape(readScene('footpaths'));
test('a path junction connects every branch through the same paved surface', () => {
	const { derived, scene } = buildModel({
		nodes: [
			{ id: 'c', x: 0, y: 0 },
			{ id: 'a', x: -35, y: 0 },
			{ id: 'b', x: 35, y: 0 },
			{ id: 'd', x: 0, y: 35 }
		],
		segments: ['a', 'b', 'd'].map((id) => ({
			id,
			startNodeId: 'c',
			endNodeId: id,
			lanes: createLanesFrom('path')
		}))
	});
	expect(derived.junctions.get('c')!.connections).toHaveLength(3);
	const node = scene.node('c')!;
	expect(node.paths.every((p) => p.kind === 'walk')).toBe(true);
	expect(node.surfaces.map((s) => s.material)).toEqual(['concrete']);
	expect(check(scene)).toEqual([]);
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

test.each([
	['street', 0],
	['street', 30],
	['path', 0]
] as const)('a branch at a street and %s junction clears the curb (skew %d)', (east, skew) => {
	const { scene, derived } = buildModel({
		nodes: [
			{ id: 'c', x: 0, y: 0 },
			{ id: 'a', x: -60, y: 0 },
			{ id: 'b', x: 60, y: 0 },
			{ id: 'd', x: skew, y: 60 }
		],
		segments: ['a', 'b', 'd'].map((id, i) => ({
			id,
			startNodeId: 'c',
			endNodeId: id,
			lanes: createLanesFrom(['street', east, 'path'][i])
		}))
	});
	const walk = scene.node('c')!.paths.find((p) => p.from.road === 'd')!;
	expect(walk.kind).toBe('walk');
	expect(derived.roadsById.get(walk.to.road)?.lanes.find((l) => l.id === walk.to.lane)?.role).toBe(
		'pedestrian'
	);
	expect(check(scene)).toEqual([]);
});
