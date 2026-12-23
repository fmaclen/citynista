import { expect, test } from 'bun:test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { GraphData, JunctionData, Lane } from '../src/lib/core/types';
import { endPlaces, placeAt, placeToward, sidePlaces } from '../src/lib/modes/lane-places';
import { check } from '../src/lib/road-model/checks';
import { attachedEnd, buildModel, drawnCentre } from './model';

const oneWay = (n: number, tag: string, way: Lane['direction'] = 'forward'): Lane[] =>
	Array.from({ length: n }, (_, i) => ({
		...createLanesFrom('lane')[0],
		direction: way,
		id: `${tag}${i}`
	}));
const preset = (id: string): Lane[] => createLanesFrom(id).map((l, i) => ({ ...l, id: `l${i}` }));
const taken = (places: ReturnType<typeof endPlaces>) => places.map((p) => p.lanes.map((l) => l.id));

test('a road with a median between its own lanes fits no run of lanes', () => {
	// Two lanes 7 m apart would lie on the first and fourth of four.
	const median: Lane = { ...oneWay(1, 'm')[0], role: 'buffer', width: 7 };
	const [left, right] = oneWay(2, 'b');
	expect(endPlaces(oneWay(4, 'h'), [left, median, right], true)).toEqual([]);
});

test('the place picked is the one whose lanes the cursor is over, however wide its neighbours', () => {
	const host = oneWay(2, 'h').map((l, i) => ({ ...l, width: i ? 8 : 2 }));
	const places = endPlaces(host, [{ ...oneWay(1, 'b')[0], width: 1.5 }], true);
	expect(placeAt(places, -2)!.lanes.map((l) => l.id)).toEqual(['h1']);
	expect(placeAt(places, -3.5)!.lanes.map((l) => l.id)).toEqual(['h0']);
	const pairs = endPlaces(oneWay(3, 'h'), oneWay(2, 'b'), true);
	expect(placeAt(pairs, -1)!.lanes.map((l) => l.id)).toEqual(['h0', 'h1']);
	expect(placeAt(pairs, 1)!.lanes.map((l) => l.id)).toEqual(['h1', 'h2']);
	expect(placeAt([], 0)).toBeNull();
});

test('pressed about on the line between two lanes, a road takes the one on the side it heads to', () => {
	const places = endPlaces(preset('street'), oneWay(1, 'b'), true);
	const picked = (across: number, lean: number) =>
		placeToward(places, across, lean)!.lanes.map((l) => l.id);
	const [left, right] = places.map((p) => p.lanes.map((l) => l.id));
	for (const across of [-0.8, 0, 0.8]) {
		expect(picked(across, -0.2)).toEqual(left);
		expect(picked(across, 0.2)).toEqual(right);
	}
	// Pressed well inside a lane, it is that lane wherever the road goes.
	expect(picked(-1.75, 0.2)).toEqual(left);
	expect(picked(1.75, -0.2)).toEqual(right);
	// Straight ahead tells nothing, so the press decides.
	expect(picked(0.4, 0)).toEqual(right);
	expect(placeToward([], 0, 1)).toBeNull();
});

test('how many places a road end offers follows from the lanes in hand', () => {
	const three = oneWay(3, 'h');
	const one = endPlaces(three, oneWay(1, 'b'), true);
	expect(taken(one)).toEqual([['h0'], ['h1'], ['h2']]);
	expect(one.map((p) => p.at)).toEqual([-3.5, 0, 3.5]);
	expect(one.map((p) => p.fit)).toEqual(['lo', 'between', 'hi']);
	const two = endPlaces(three, oneWay(2, 'b'), true);
	expect(taken(two)).toEqual([
		['h0', 'h1'],
		['h1', 'h2']
	]);
	expect(two.map((p) => p.at)).toEqual([-1.75, 1.75]);
	expect(endPlaces(three, oneWay(3, 'b'), true).map((p) => p.fit)).toEqual(['whole']);
	expect(endPlaces(three, oneWay(4, 'b'), true)).toEqual([]);
});

test('only lanes running the way the lanes in hand run are offered', () => {
	const highway = preset('highway');
	const pair = endPlaces(highway, oneWay(2, 'b'), true);
	expect(pair.map((p) => p.flow)).toEqual(['backward', 'backward', 'forward', 'forward']);
	expect(endPlaces(highway, preset('street'), true)).toEqual([]);
	const twoWay: Lane[] = [...oneWay(1, 'a', 'backward'), ...oneWay(1, 'b')];
	const wrong: Lane[] = [...oneWay(1, 'a'), ...oneWay(1, 'b', 'backward')];
	expect(endPlaces(twoWay, twoWay, true).map((p) => p.fit)).toEqual(['whole']);
	expect(endPlaces(twoWay, wrong, true)).toEqual([]);
	expect(endPlaces(twoWay, twoWay, false).map((p) => p.fit)).toEqual(['whole']);
});

test('arriving beside a road that carries on, the places are just outside its two edges', () => {
	const places = sidePlaces(oneWay(3, 'h'), oneWay(1, 'b'));
	expect(places.map((p) => p.at)).toEqual([-7, 7]);
	expect(taken(places)).toEqual([['h0'], ['h2']]);
});

const end = (
	lanes: number,
	roads: GraphData['segments'],
	sides: JunctionData['sides'] = {}
): GraphData => ({
	nodes: [
		{ id: 'w', x: -100, y: 0 },
		{ id: 'm', x: 0, y: 0, ...(Object.keys(sides).length && { junction: { sides } }) },
		...roads.map((r) => ({ id: r.endNodeId, x: 100, y: Number(r.endNodeId) }))
	],
	segments: [{ id: 'host', startNodeId: 'w', endNodeId: 'm', lanes: oneWay(lanes, 'h') }, ...roads]
});
const lane = (id: string, y: number, offsetStart = 0) => ({
	id,
	startNodeId: 'm',
	endNodeId: String(y),
	lanes: oneWay(1, id),
	...(offsetStart && { offsetStart })
});

test("a place on a middle lane is stored as the new road's shift at that end, and draws on that lane", () => {
	const { derived, scene } = buildModel(end(4, [lane('mid', -1.75, -1.75)]));
	expect(derived.junctions.get('m')!.link).toEqual([['host:end'], ['mid:start']]);
	expect(scene.node('m')!.approaches).toEqual([]);
	expect(drawnCentre(scene.place.roads.find((r) => r.id === 'mid')!, 0).y).toBeCloseTo(-1.75, 2);
	expect(check(scene)).toEqual([]);
});

test('three lanes fan off a three-lane end, one lane each: the edges as sides, the middle plain', () => {
	const data = end(3, [lane('left', -30), lane('mid', 0), lane('right', 30)], {
		left: { road: 'host', side: 'right' },
		right: { road: 'host', side: 'left' }
	});
	expect(attachedEnd(data, 'left', 'm').y).toBeCloseTo(-3.5, 6);
	expect(attachedEnd(data, 'right', 'm').y).toBeCloseTo(3.5, 6);
	const { derived, scene } = buildModel(data);
	const moves = derived.junctions
		.get('m')!
		.connections.map((c) => `${c.from.lane} > ${c.to.road}`)
		.sort();
	expect(moves).toEqual(['h0 > left', 'h1 > mid', 'h2 > right']);
	expect(check(scene)).toEqual([]);
});
