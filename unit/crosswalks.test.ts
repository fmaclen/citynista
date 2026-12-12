import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createLanesFrom } from '../src/lib/core/lane-template';
import { carries } from '../src/lib/core/lane-types';
import type { Control, GraphData } from '../src/lib/core/types';
import { check } from '../src/lib/road-model/checks';
import { inside, intersect, offset, toPath, union, area } from '../src/lib/road-model/clip';
import type { Crossing, NodeDescription, Surface } from '../src/lib/road-model/description';
import { crossSection, frameAt, offsetPoint, project } from '../src/lib/road-model/geometry';
import {
	buildModel,
	drawnEnd,
	editorDrawing,
	liveShape,
	nodeOf,
	readScene,
	segmentOf
} from './model';
import { RAMPS } from '../e2e/ramps';
import {
	addCrosswalk,
	drawnCrosswalks,
	mouthZebras,
	placeCrosswalk,
	sizeTo,
	slideTo
} from '../src/lib/core/crosswalks';
import { resolveCrossings, splitSegment } from '../src/lib/core/crossings';
import { Graph, setControlPoint, nodeData, segmentData } from '../src/lib/core/graph';
import { join, joinPlan } from '../src/lib/core/join';
import { reverseLanes } from '../src/lib/core/lane-template';
import { Network, type Derived } from '../src/lib/core/place';
import { closestOnRoad, crosswalkAt, nodePoint, roadAt } from '../src/lib/core/road-line';
import { Drawing } from '../src/lib/road-model/drawing';
import { CROSSING_DEPTH, SIGN_ROOM } from '../src/lib/road-model/approach';
import { MIN_PIECE, STOP_LINE, YIELD_HEIGHT } from '../src/lib/road-model/paint';
import { footJoinAt } from '../src/lib/modes/picking';
import { layPaste } from '../src/lib/modes/place';
import { hostsOf } from '../src/lib/core/anchors';
import type { Pt } from '../src/lib/road-model/model';

// Crosswalk points (core/crosswalks.ts): a node on a car road that cuts
// nothing, drawn square across the whole road, with the footpath ends joined
// to it lying on its ends. Here a street runs east along y = 0 with a
// crosswalk halfway, a path off each of its ends: north from its left end,
// south from its right.
function street(control?: Control, lanes = createLanesFrom('street')): GraphData {
	return {
		nodes: [
			{ id: 'a', x: -50, y: 0 },
			{ id: 'b', x: 50, y: 0 },
			{ id: 'cw', x: 0, y: 0, crosswalk: { road: 'street', t: 0.5, control } },
			{ id: 'pn', x: 0, y: -5.5, joined: { crosswalk: 'cw', side: 'left' } },
			{ id: 'n', x: 0, y: -30 },
			{ id: 'ps', x: 0, y: 5.5, joined: { crosswalk: 'cw', side: 'right' } },
			{ id: 's', x: 10, y: 30 }
		],
		segments: [
			{ id: 'street', startNodeId: 'a', endNodeId: 'b', lanes },
			{ id: 'north', startNodeId: 'pn', endNodeId: 'n', lanes: createLanesFrom('path') },
			{ id: 'south', startNodeId: 'ps', endNodeId: 's', lanes: createLanesFrom('path') }
		]
	};
}

const zebra = (data: GraphData) => {
	const { scene } = buildModel(data);
	const road = scene.road('street')!;
	return { scene, road, crossing: road.crossings[0] };
};
const runOf = (c: Crossing, kind: string) =>
	c.runs.filter((r) => r.kind === kind).flatMap((r) => r.rings.map(toPath));
const groundOf = (s: Surface) =>
	'left' in s.shape ? [[...s.shape.left, ...[...s.shape.right].reverse()]] : s.shape;
const sum = (paths: ReturnType<typeof toPath>[]) => paths.reduce((s, p) => s + area(p), 0);

test('a crosswalk point is drawn edge to edge, zebra on the roadway, and moves no lane', () => {
	const { scene, road, crossing } = zebra(street());
	expect(road.crossings).toHaveLength(1);
	// From the north edge to the south, 15 m, at the road's middle.
	expect(crossing.line[0].x).toBeCloseTo(0, 1);
	expect(crossing.line[0].y).toBeCloseTo(-5.5, 2);
	expect(crossing.line[1].y).toBeCloseTo(5.5, 2);
	// Stripes over the 7 m roadway only, nothing painted on the sidewalks.
	const lanes = road.surfaces
		.filter((s) => s.role === 'lane')
		.flatMap((s) => groundOf(s).map(toPath));
	const stripes = runOf(crossing, 'zebra');
	expect(sum(stripes)).toBeGreaterThan(0);
	expect(sum(intersect(stripes, union(lanes)))).toBeCloseTo(sum(stripes), 2);
	expect(runOf(crossing, 'paved')).toEqual([]);
	// The street's surfaces are those of the street with no crosswalk.
	const bare = street();
	bare.nodes = bare.nodes.filter((n) => !n.crosswalk && !n.joined);
	bare.segments = bare.segments.filter((s) => carries(s.lanes));
	expect(road.surfaces).toEqual(buildModel(bare).scene.road('street')!.surfaces);
	expect(check(scene)).toEqual([]);
});

test('across a divided road a crosswalk is one, its median a refuge', () => {
	const { scene, crossing } = zebra(street(undefined, createLanesFrom('avenue')));
	expect(crossing.line[1].y - crossing.line[0].y).toBeCloseTo(24, 2);
	// The 2 m median, 3 m deep.
	expect(sum(runOf(crossing, 'refuge'))).toBeCloseTo(2 * 3, 1);
	// The grass verges are paved through.
	expect(sum(runOf(crossing, 'paved'))).toBeCloseTo(2 * 1 * 3, 1);
	expect(check(scene)).toEqual([]);
});

test('a crosswalk’s control stops each approaching lane short of it', () => {
	for (const control of ['stop', 'yield', 'signal'] as const) {
		const { scene, road } = zebra(street(control));
		const signs = road.signs ?? [];
		const kind = control === 'yield' ? 'yield' : 'stop';
		// One across each way's travel lane, either side of the crossing.
		expect(signs.map((s) => s.kind)).toEqual([kind, kind]);
		const spans = crossSection(scene.place.roads.find((r) => r.id === 'street')!, 50);
		const travel = spans.filter((s) => s.lane.role === 'vehicle').map((s) => s.lane.id);
		expect(signs.flatMap((s) => ('lanes' in s ? s.lanes.map((l) => l.lane) : [])).sort()).toEqual(
			travel.sort()
		);
		for (const sign of signs) {
			if (!('a' in sign)) continue;
			const back = Math.abs(sign.a.x);
			expect(back).toBeGreaterThan(1.5);
			expect(back).toBeLessThan(3.5);
		}
		// The lane lines stop at the stop line's back edge, 2 m short of it.
		for (const m of road.markings)
			for (const p of m.line) expect(Math.abs(p.x) < 3.5 - 0.01, `line at ${p.x}`).toBe(false);
		expect(check(scene)).toEqual([]);
	}
	expect(zebra(street('none')).road.signs).toBeUndefined();
});

// How far p lies from where a footpath `width` wide joined to the road's
// `side` meets it in the drawing: the middle of its outermost lane there if
// a sidewalk, else half the path's width in from its edge.
function offSidewalk(scene: Drawing, id: string, p: Pt, side: 'left' | 'right', width = 2) {
	const road = scene.roadsById.get(id)!;
	const { path } = road;
	const s = project(path, p).s;
	const f = frameAt(path, s);
	const spans = crossSection(road, s);
	const lane = side === 'left' ? spans[0] : spans[spans.length - 1];
	const k = side === 'left' ? 1 : -1;
	const edge = side === 'left' ? lane.left : lane.right;
	const off =
		lane.lane.role === 'pedestrian' ? (lane.left + lane.right) / 2 : edge + (k * width) / 2;
	return Math.hypot(...(['x', 'y'] as const).map((c) => p[c] - offsetPoint(f.p, f.n, off)[c]));
}

test('joined footpath ends stay on the crosswalk’s ends and the sidewalk whatever the street does', () => {
	const edits: [string, (g: GraphData) => void][] = [
		['as drawn', () => {}],
		['widened', (g) => (g.segments[0].lanes = createLanesFrom('avenue'))],
		['shifted', (g) => Object.assign(g.segments[0], { offsetStart: 2, offsetEnd: 3 })],
		['given other lanes', (g) => (g.segments[0].lanes = createLanesFrom('highway'))],
		['dragged', (g) => Object.assign(g.nodes[1], { x: 40, y: 25 })],
		['curved', (g) => Object.assign(g.segments[0], { controlX: 0, controlY: 20 })]
	];
	for (const [name, edit] of edits) {
		const data = street();
		// A path off the north sidewalk, joined to it a fifth of the way along.
		data.nodes.push(
			{ id: 'pw', x: -30, y: -4.5, joined: { road: 'street', t: 0.2, side: 'left' } },
			{ id: 'w', x: -30, y: -30 }
		);
		data.segments.push({
			id: 'west',
			startNodeId: 'pw',
			endNodeId: 'w',
			lanes: createLanesFrom('path')
		});
		edit(data);
		const { scene, crossing } = zebra(data);
		const joint = (id: string) => drawnEnd(scene, data, id);
		const gap = (p: { x: number; y: number }, q: { x: number; y: number }) =>
			Math.hypot(p.x - q.x, p.y - q.y);
		expect([name, gap(joint('pn'), crossing.line[0]) < 0.05]).toEqual([name, true]);
		expect([name, gap(joint('ps'), crossing.line[1]) < 0.05]).toEqual([name, true]);
		expect([name, offSidewalk(scene, 'street', joint('pw'), 'left') < 0.05]).toEqual([name, true]);
	}
});

test('the neighbourhood example draws every stored crosswalk', () => {
	const graph: GraphData = JSON.parse(
		readFileSync('static/examples/neighbourhood.json', 'utf8')
	).graph;
	const crosswalks = graph.nodes.filter((n) => n.crosswalk);
	expect(crosswalks.length).toBeGreaterThanOrEqual(10);
	const { scene } = buildModel(graph);
	const drawn = scene.place.roads.flatMap((r) => (r.crossings ?? []).filter((c) => c.whole));
	expect(drawn).toHaveLength(crosswalks.length);
});

test('no two crosswalks drawn on a road overlap: a crosswalk point is the crossing where a junction’s lies under it', () => {
	const graph: GraphData = JSON.parse(
		readFileSync('static/examples/neighbourhood.json', 'utf8')
	).graph;
	const list = drawnCrosswalks(buildModel(graph).derived);
	const overlaps = list.filter((a) =>
		list.some(
			(b) => a !== b && a.road === b.road && Math.abs(a.along - b.along) < (a.depth + b.depth) / 2
		)
	);
	expect(overlaps).toEqual([]);
	// East of the avenue crossing at (400, 0), the footpath's crosswalk.
	const there = list.filter((cw) => Math.hypot(cw.corners[0].x - 400, cw.corners[0].y) < 10);
	expect(there.map((cw) => !cw.crossing)).toEqual([true]);
});

test('a junction’s mouth zebras are picked by each piece of their stripes, and are none of the crosswalks slid, sized or deleted', () => {
	const data: GraphData = JSON.parse(
		readFileSync('static/examples/neighbourhood.json', 'utf8')
	).graph;
	const derived = new Network().update(liveShape(data));
	const scene = new Drawing(derived.place, derived.roadsById);
	scene.build();
	const mouths = mouthZebras(scene);
	// Twelve, four of them in two pieces either side of a median.
	expect(new Set(mouths.map((m) => m.key.split('#')[0])).size).toBe(12);
	expect(mouths).toHaveLength(16);
	expect(mouths.every((m) => scene.node(m.node))).toBe(true);
	const drawn = new Set(drawnCrosswalks(derived).map((cw) => cw.key));
	expect(mouths.some((m) => drawn.has(m.key))).toBe(false);
});

test('a crosswalk is as deep as set, never narrower than the sidewalks and footpaths it meets, 3 m unset', () => {
	const depthOf = (data: GraphData, road: string) =>
		drawnCrosswalks(buildModel(data).derived).find((cw) => cw.road === road)!.depth;
	// A crosswalk point on a street of 2 m sidewalks, a 4 m path joined to it.
	const point = (depth?: number, path = false) => {
		const data = street();
		const cw = nodeOf(data, 'cw');
		cw.crosswalk = { ...cw.crosswalk!, depth };
		if (path) segmentOf(data, 'north').lanes = [{ ...createLanesFrom('path')[0], width: 4 }];
		return depthOf(data, 'street');
	};
	// One set deeper than its 100 m street has room for is drawn as deep as
	// fits, half a metre from either end.
	expect([point(), point(1), point(6), point(2, true), point(200)]).toEqual([3, 2, 6, 4, 99]);
	// The handles scene's junction crossing between two 2 m sidewalks.
	const junction = (depth?: number, driven = false) => {
		const data = readScene('handles');
		// A sidewalk it ran to made a 4 m traffic lane: it meets the other only.
		if (driven)
			segmentOf(data, 'je').lanes = segmentOf(data, 'je').lanes.map((l) =>
				l.id === 'l3' ? { ...l, role: 'vehicle' as const, width: 4 } : l
			);
		const j = nodeOf(data, 'j');
		const crossings = j.junction!.crossings!.map((c) => (c.road === 'je' ? { ...c, depth } : c));
		j.junction = { ...j.junction, crossings };
		return depthOf(data, 'je');
	};
	expect([junction(), junction(1), junction(6), junction(1, true)]).toEqual([3, 2, 6, 2]);
});

// Every stop line and row of give-way teeth on `road` (a junction's on its
// approach, a crosswalk's own), as the stretch along the road it covers.
function signsOn(derived: Derived, road: string) {
	const scene = new Drawing(derived.place, derived.roadsById);
	scene.build();
	const path = derived.roadsById.get(road)!.path;
	const along = (p: Pt) => project(path, p).s;
	return [
		...scene.place.junctions.flatMap((j) => scene.node(j.id)?.signs ?? []),
		...(scene.road(road)?.signs ?? [])
	]
		.filter((sign) => 'lanes' in sign && sign.lanes[0].road === road)
		.flatMap((sign) =>
			sign.kind === 'stop'
				? [[along(sign.a) - STOP_LINE / 2, along(sign.a) + STOP_LINE / 2]]
				: sign.kind === 'yield'
					? [
							[sign.a, offsetPoint(sign.a, sign.toward, YIELD_HEIGHT)]
								.map(along)
								.sort((a, b) => a - b)
						]
					: []
		);
}

// Whether no sign lies on any of the crosswalks' bands.
const clearOf = (crosswalks: { along: number; depth: number }[], signs: number[][]) =>
	crosswalks.every((cw) =>
		signs.every(
			([lo, hi]) => hi <= cw.along - cw.depth / 2 + 1e-6 || lo >= cw.along + cw.depth / 2 - 1e-6
		)
	);

test('a junction’s crossing widened as far as it goes on a short link leaves both junctions’ signs clear of it', () => {
	const graph = liveShape(
		JSON.parse(readFileSync('static/examples/neighbourhood.json', 'utf8')).graph
	);
	const builder = new Network();
	// A 17 m and a 22 m link between two junctions, the crossing's edge away
	// from its own junction dragged out until it stops.
	for (const key of ['node-15|segment-79|end|l0,l3', 'node-100|segment-169|end|l0,l3']) {
		const node = graph.nodes.get(key.split('|')[0])!;
		const saved = node.junction;
		let derived = builder.update(graph);
		const cw = drawnCrosswalks(derived).find((c) => c.key === key)!;
		const side = cw.crossing!.end === 'end' ? -1 : 1;
		const { along, depth } = sizeTo(derived, cw, side, side * 1000, 2);
		placeCrosswalk(graph, derived, cw, along, depth);
		derived = builder.update(graph);
		const drawn = drawnCrosswalks(derived).filter((c) => c.road === cw.road);
		expect(drawn.find((c) => c.key === key)!.depth).toBeGreaterThan(10);
		expect(clearOf(drawn, signsOn(derived, cw.road))).toBe(true);
		node.junction = saved;
	}
});

test('no approach’s arrows lie on a crosswalk in the neighbourhood example', () => {
	const graph: GraphData = JSON.parse(
		readFileSync('static/examples/neighbourhood.json', 'utf8')
	).graph;
	const { derived, scene } = buildModel(graph);
	const bands = drawnCrosswalks(derived).map((cw) => [toPath(cw.corners)]);
	const arrows = scene.place.junctions.flatMap((j) =>
		(scene.node(j.id)?.signs ?? []).flatMap((s) => (s.kind === 'arrow' ? [s.at] : []))
	);
	expect(arrows.length).toBeGreaterThan(150);
	expect(arrows.filter((p) => bands.some((band) => inside(band, p)))).toEqual([]);
});

test('a drag never pushes a crosswalk back past where it is, sizes it past 12 m, or stores an edit where it stays', () => {
	// A crosswalk laid 1 m from its street's end, nearer than its room.
	const data = street();
	nodeOf(data, 'cw').crosswalk = { road: 'street', t: 0.025 };
	const graph = liveShape(data);
	const derived = new Network().update(graph);
	const cw = drawnCrosswalks(derived).find((c) => c.key === 'cw')!;
	expect(slideTo(derived, cw, -100)).toBeCloseTo(cw.along);
	expect(slideTo(derived, cw, 40)).toBeCloseTo(40);
	expect(sizeTo(derived, cw, 1, 100, 2).depth).toBe(12);
	const before = JSON.stringify(graph.toJSON());
	placeCrosswalk(graph, derived, cw, slideTo(derived, cw, -100));
	expect(JSON.stringify(graph.toJSON())).toBe(before);
});

test('a crosswalk slid toward another stops a sign’s room short of it: no stop line or give-way teeth lie on a crosswalk', () => {
	// The handles scene's T junction j, its east arm `je` with a crossing
	// 2 m out (or switched off) and the same sign as a crosswalk point 20 m
	// out, or one over that crossing.
	const moves = [
		['point', 'junction', 20, true],
		['point', 'junction', 20, false],
		['junction', 'point', 20, true],
		['point', 'end', 20, true],
		['point', 'away', 2, true]
	] as const;
	for (const control of ['stop', 'yield'] as const)
		for (const [from, toward, start, kept] of moves) {
			const data = readScene('handles');
			const j = nodeOf(data, 'j');
			const crossings = j.junction!.crossings!.map((c) =>
				c.road === 'je' ? { ...c, on: kept } : c
			);
			j.junction = { ...j.junction, crossings, control: { 'je:start': control } };
			data.nodes.push({
				id: 'cw',
				x: 90,
				y: -30,
				crosswalk: { road: 'je', t: start / 30, control }
			});
			const graph = liveShape(data);
			const builder = new Network();
			let derived = builder.update(graph);
			const on = () => drawnCrosswalks(derived).filter((cw) => cw.road === 'je');
			const moved = on().find((cw) => !cw.crossing === (from === 'point'))!;
			const to = { junction: -100, point: 100, end: 1000, away: moved.along + 3.25 }[toward];
			placeCrosswalk(graph, derived, moved, slideTo(derived, moved, to));
			derived = builder.update(graph);
			const drawn = on();
			const point = drawn.find((cw) => !cw.crossing)!;
			const length = derived.spans.get('je')!.length;
			if (toward === 'end') expect(point.along).toBeCloseTo(length - SIGN_ROOM - point.depth / 2);
			else if (toward !== 'away' && kept) {
				expect(drawn).toHaveLength(2);
				expect(Math.abs(drawn[0].along - drawn[1].along)).toBeCloseTo(
					(drawn[0].depth + drawn[1].depth) / 2 + SIGN_ROOM
				);
			}
			const signs = signsOn(derived, 'je');
			expect(signs.length).toBeGreaterThan(1);
			expect(clearOf(drawn, signs)).toBe(true);
		}
});

test('a junction’s edits, its crossings and attached roads’ sides, stay with it when a road there is split or joined', () => {
	const data = readScene('handles');
	// The east arm's crossing, and the arm as if attached at an edge.
	const j = nodeOf(data, 'j');
	j.junction = { ...j.junction, sides: { je: { road: 'jw', side: 'right' } } };
	const graph = liveShape(data);
	const edits = (road: string) => {
		const junction = graph.nodes.get('j')!.junction!;
		const crossing = junction.crossings!.find((c) => c.road === road && c.end === 'start');
		return { on: crossing?.on, side: junction.sides?.[road] };
	};
	const cut = graph.createNode(85, -30);
	const halves = splitSegment(graph, null, graph.segments.get('je')!, 0.5, cut.id)!;
	expect(edits(halves.left.id)).toEqual({ on: true, side: { road: 'jw', side: 'right' } });
	expect(edits('je')).toEqual({ on: undefined, side: undefined });
	const joined = join(graph, null, joinPlan(graph, cut.id)!);
	expect(edits(joined.id)).toEqual({ on: true, side: { road: 'jw', side: 'right' } });
});

test('sliding a crosswalk along its street redraws the street, not the junctions at its ends', () => {
	const graph = liveShape(
		JSON.parse(readFileSync('static/examples/neighbourhood.json', 'utf8')).graph
	);
	const point = graph.nodes.get('node-29')!;
	const { startNodeId, endNodeId } = graph.segments.get(point.crosswalk!.road)!;
	const draw = editorDrawing();
	const before = draw(graph);
	const street = before.road(point.crosswalk!.road);
	const ends = [startNodeId, endNodeId].map((id) => before.node(id));
	expect(ends.every(Boolean)).toBe(true);
	graph.anchors.set(point, { crosswalk: { ...point.crosswalk!, t: point.crosswalk!.t + 0.01 } });
	const after = draw(graph);
	expect(after.road(point.crosswalk!.road)).not.toBe(street);
	expect(after.node(startNodeId)).toBe(ends[0]);
	expect(after.node(endNodeId)).toBe(ends[1]);
});

// The same in the editor's live graph, edited as the editor edits it.
const make = (g: Graph, x: number, y: number, xx: number, yy: number, kind = 'street') =>
	g.createSegment(g.createNode(x, y).id, g.createNode(xx, yy).id, createLanesFrom(kind));
const drawn = (g: Graph) => {
	const derived = new Network().update(g);
	const scene = new Drawing(derived.place, derived.roadsById);
	scene.build();
	return { derived, scene };
};
const gap = (p: Pt, q: Pt) => Math.hypot(p.x - q.x, p.y - q.y);
const points = (g: Graph) => [...g.nodes.values()].filter((n) => n.crosswalk);
const joinedEnds = (g: Graph) => [...g.nodes.values()].filter((n) => n.joined);
// The graph's index of what is attached where (core/anchors.ts) names just
// what its nodes name.
function expectIndexed(g: Graph) {
	const scan = new Map<string, string[]>();
	for (const n of g.nodes.values())
		for (const id of hostsOf(n)) scan.set(id, [...(scan.get(id) ?? []), n.id].sort());
	const index = g.anchors.hosts().map((id): [string, string[]] => [
		id,
		g.anchors
			.on(id)
			.map((n) => n.id)
			.sort()
	]);
	expect(new Map(index)).toEqual(scan);
}

test('a crosswalk is where its stripes are drawn: its band, its ring, its joined ends and their joints', () => {
	const split = new Graph();
	const street = make(split, -50, 0, 50, 0);
	resolveCrossings(split, null, [make(split, 0, -35, 0, 35, 'path')]);
	// Cut where it stands: on the half beyond, drawn at the first place with room.
	splitSegment(split, null, street, 0.5, split.createNode(0, 0).id);
	const curved = new Graph();
	const bent = make(curved, -30, 0, 30, 0);
	setControlPoint(bent, -22, 54);
	Object.assign(bent, { offsetStart: -4, offsetEnd: 10 });
	addCrosswalk(curved, bent, 0.35);
	// A lane of an odd width on a bend, and a deep crosswalk under a wide path.
	const odd = liveShape(readScene('handles'));
	const tight = odd.segments.get('curve')!;
	Object.assign(tight, { offsetStart: 0, offsetEnd: 0 });
	odd.editSections([tight], (lanes) => (lanes[1].width = 3));
	const wide = make(odd, -65, -20, -65, 40, 'path');
	odd.editSections([wide], (lanes) => (lanes[0].width = 10));
	resolveCrossings(odd, null, [wide]);
	for (const g of [split, curved, odd]) {
		const { scene, derived } = drawn(g);
		const cw = points(g)[0];
		const crossing = scene.road(cw.crosswalk!.road)!.crossings.find((c) => c.node === cw.id)!;
		const [left, right] = crossing.line;
		// Its band, outlined and picked as drawn, is square at its middle, its
		// ends on the band's edges and its stripes within it, round a bend too.
		const [band] = crossing.body;
		const mid = (p: Pt, q: Pt) => ({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 });
		expect(band).toHaveLength(4);
		expect(gap(mid(band[0], band[3]), left) + gap(mid(band[1], band[2]), right)).toBeLessThan(1e-9);
		const stripes = runOf(crossing, 'zebra');
		expect(stripes.length).toBeGreaterThan(0);
		const outline = drawnCrosswalks(derived).find((c) => c.key === cw.id)!.corners;
		// To the hundredth of a square metre: the clip rounds every point to
		// the millimetre (SCALE in road-model/clip.ts), round some fifty stripes.
		expect(sum(intersect(stripes, [toPath(outline)]))).toBeCloseTo(sum(stripes), 2);
		const lines = scene.road(cw.crosswalk!.road)!.markings.flatMap((m) => m.line);
		expect(lines.filter((p) => inside(offset([toPath(band)], -0.01), p))).toEqual([]);
		const at = crosswalkAt(g, derived, cw)!;
		expect(gap(at.left, left) + gap(at.right, right)).toBeLessThan(1e-9);
		expect(
			gap(nodePoint(g, cw), { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 })
		).toBeLessThan(1e-9);
		for (const end of joinedEnds(g)) {
			const path = g.segments.get(end.connectedSegments[0])!;
			const landing = derived.roadsById.get(path.id)!.landings![
				path.startNodeId === end.id ? 'start' : 'end'
			]!;
			expect(landing.at).toBeCloseTo(at.along);
			expect(landing.road).toBe(cw.crosswalk!.road);
			const joint = drawnEnd(scene, g.toJSON(), end.id);
			expect(gap(joint, end.joined!.side === 'left' ? left : right)).toBeLessThan(1e-9);
		}
	}
	expect(joinedEnds(split)).toHaveLength(2);
});

test('splitting or joining roads keeps each crosswalk nearest where it stood, its ends on their sides', () => {
	// Asked for 4 m from a junction, drawn where there is room; the street
	// cut between the two leaves it there, on the far piece.
	const near = new Graph();
	const long = make(near, -50, 0, 50, 0);
	for (const y of [-35, 35])
		near.createSegment(long.startNodeId, near.createNode(-50, y).id, createLanesFrom('street'));
	resolveCrossings(near, null, [make(near, -46, -22, -46, 22, 'path')]);
	// And a path off the south sidewalk halfway along, on the far piece too.
	const off = make(near, 0, 4.5, 0, 30, 'path');
	near.anchors.set(near.nodes.get(off.startNodeId)!, {
		joined: { road: long.id, t: 0.5, side: 'right' }
	});
	const built = drawn(near).derived;
	const seen = crosswalkAt(near, built, points(near)[0])!.point;
	splitSegment(near, built, long, 0.06, near.createNode(-44, 0).id);
	const { scene, derived } = drawn(near);
	expect(gap(crosswalkAt(near, derived, points(near)[0])!.point, seen)).toBeLessThan(0.05);
	expect(joinedEnds(near)).toHaveLength(3);
	const end = near.nodes.get(off.startNodeId)!;
	expect(gap(end, { x: 0, y: 4.5 })).toBeLessThan(0.05);
	const piece = (end.joined as { road: string }).road;
	expect(offSidewalk(scene, piece, end, end.joined!.side)).toBeLessThan(0.05);
	// Drawn head to head, so the merged road runs against one of them.
	const g = new Graph();
	const [a, b, c] = [g.createNode(-50, 0), g.createNode(0, 0), g.createNode(50, 0)];
	const back = g.createSegment(b.id, a.id, reverseLanes(createLanesFrom('street')));
	g.createSegment(b.id, c.id, createLanesFrom('street'));
	resolveCrossings(g, null, [make(g, -20, -35, -20, 35, 'path')]);
	const by = make(g, -35, -4.5, -35, -30, 'path');
	g.anchors.set(g.nodes.get(by.startNodeId)!, { joined: { road: back.id, t: 0.7, side: 'right' } });
	const shown = drawn(g).derived;
	const before = joinedEnds(g).map((n) => ({ x: n.x, y: n.y }));
	join(g, shown, joinPlan(g, b.id)!);
	drawn(g);
	joinedEnds(g).forEach((n, i) => expect(gap(n, before[i])).toBeLessThan(0.05));
	// Round a bend, the merged road bowed through where the node stood.
	const bend = new Graph();
	const [p, q, r] = [bend.createNode(-80, 0), bend.createNode(0, 0), bend.createNode(25, 30)];
	const cw = addCrosswalk(bend, bend.createSegment(p.id, q.id, createLanesFrom('street')), 0.55);
	bend.createSegment(q.id, r.id, createLanesFrom('street'));
	const bent = drawn(bend).derived;
	const stood = crosswalkAt(bend, bent, cw)!.point;
	const merged = join(bend, bent, joinPlan(bend, q.id)!);
	const rebuilt = drawn(bend).derived;
	const nearest = closestOnRoad(bend, merged, stood.x, stood.y).distance;
	expect(gap(crosswalkAt(bend, rebuilt, cw)!.point, stood)).toBeCloseTo(nearest, 1);
	for (const graph of [near, g, bend]) expectIndexed(graph);
});

test('splitting a street folded back on itself keeps a joined path on its side', () => {
	// Its control point behind its start: the line doubles back, so the
	// point nearest the crosswalk, or its stored place, can lie on the other
	// branch from where it is drawn.
	for (const [control, t, at] of [
		[-40, 0.55, 0.85],
		[-3, 0.02, 0.65]
	] as const) {
		const g = new Graph();
		const street = make(g, 0, 0, at === 0.85 ? 30 : 60, 0);
		setControlPoint(street, control, 0);
		const cw = addCrosswalk(g, street, t);
		const path = make(g, 0, 0, 0, 30, 'path');
		const end = g.nodes.get(path.startNodeId)!;
		g.anchors.set(end, { joined: { crosswalk: cw.id, side: 'right' } });
		const builder = new Network();
		const built = builder.update(g);
		const side = Math.sign(end.y);
		splitSegment(g, built, street, at, g.createNode(0, 0).id);
		builder.update(g);
		expect(Math.sign(end.y), `control ${control}`).toBe(side);
	}
	// A street bent hard back past its start after its crosswalk was drawn,
	// cut on the bend where the road passes near the crosswalk again.
	const g = new Graph();
	const street = make(g, 0, 0, 100, 0);
	const cw = addCrosswalk(g, street, closestOnRoad(g, street, 40.5, 0).t);
	const end = g.nodes.get(make(g, 40.5, 5.5, 40.5, 25, 'path').startNodeId)!;
	g.anchors.set(end, { joined: { crosswalk: cw.id, side: 'right' } });
	const builder = new Network();
	builder.update(g);
	setControlPoint(street, -200, 1);
	const built = builder.update(g);
	const side = Math.sign(end.y);
	const pointer = roadAt(g, street, 0.22)!.point;
	const t = closestOnRoad(g, street, pointer.x, pointer.y).t;
	const on = roadAt(g, street, t)!.point;
	splitSegment(g, built, street, t, g.createNode(on.x, on.y).id);
	builder.update(g);
	expect(Math.sign(end.y), 'bent back past its start').toBe(side);
});

test('a street dragged onto two side streets keeps its crosswalk where it was drawn', () => {
	// Cut twice in one go, the second cut reads where the first left it.
	const g = new Graph();
	const street = make(g, -60, -10, 60, -10);
	const cw = addCrosswalk(g, street, 0.5);
	make(g, 12, 5, 12, 50);
	make(g, 0, 2, 0, 47);
	for (const [side, y] of [
		['left', -15.5],
		['right', -4.5]
	] as const) {
		const end = make(g, 0, y, 0, y + (side === 'left' ? -12 : 12), 'path');
		g.anchors.set(g.nodes.get(end.startNodeId)!, { joined: { crosswalk: cw.id, side } });
	}
	const builder = new Network();
	builder.update(g);
	for (const id of [street.startNodeId, street.endNodeId, cw.id]) g.nodes.get(id)!.y += 10;
	const moved = builder.update(g);
	expect(resolveCrossings(g, moved, [street]).length).toBeGreaterThan(1);
	const derived = builder.update(g);
	const at = crosswalkAt(g, derived, cw)!.point;
	// Between the two side streets, where it was drawn, its joined ends with
	// it, not past the first.
	for (const p of [at, ...joinedEnds(g)]) {
		expect(p.x).toBeGreaterThan(0);
		expect(p.x).toBeLessThan(12);
	}
	expectIndexed(g);
});

test('two crosswalks keep the order a reload gives them, slid or joined onto one road', () => {
	// The first's band owns the ground two overlapping bands share.
	const order = (scene: Drawing, road: string) => scene.road(road)!.crossings.map((c) => c.node);
	const g = new Graph();
	const street = make(g, -20, 0, 20, 0, 'avenue');
	setControlPoint(street, 0, 45);
	const first = addCrosswalk(g, street, 0.32);
	addCrosswalk(g, street, 0.54);
	const draw = editorDrawing();
	draw(g);
	g.anchors.set(first, { crosswalk: { ...first.crosswalk!, t: 0.51 } });
	expect(order(draw(g), street.id)).toEqual(order(buildModel(g.toJSON()).scene, street.id));
	// Two pieces, the later one's crosswalk added first, joined into one.
	const h = new Graph();
	const [a, b, c] = [-40, 0, 40].map((x) => h.createNode(x, 0));
	const west = h.createSegment(a.id, b.id, createLanesFrom('avenue'));
	const east = h.createSegment(b.id, c.id, createLanesFrom('avenue'));
	addCrosswalk(h, east, 0.01);
	const later = addCrosswalk(h, west, 0.99);
	const joined = editorDrawing();
	joined(h);
	const merged = join(h, null, joinPlan(h, b.id)!);
	h.anchors.set(later, { crosswalk: { ...later.crosswalk!, t: 0.52 } });
	setControlPoint(merged, 0, 48);
	expect(order(joined(h), merged.id)).toEqual(order(buildModel(h.toJSON()).scene, merged.id));
});

// How far p lies from the nearest of the lines.
const offLines = (p: Pt, lines: Pt[][]) =>
	Math.min(
		...lines.flatMap((l) =>
			l.slice(1).map((q, i) => {
				const [a, dx, dy] = [l[i], q.x - l[i].x, q.y - l[i].y];
				const f = Math.max(
					0,
					Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1))
				);
				return gap(p, { x: a.x + dx * f, y: a.y + dy * f });
			})
		)
	);

// Every number of a and b within a millimetre of each other.
function close(a: unknown, b: unknown, path = ''): string[] {
	if (typeof a === 'number' && typeof b === 'number')
		return Math.abs(a - b) < 1e-3 ? [] : [`${path}: ${a} ≠ ${b}`];
	if (!a || !b || typeof a !== 'object' || typeof b !== 'object')
		return a === b ? [] : [`${path}: ${a} ≠ ${b}`];
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	return [...keys].flatMap((k) =>
		close((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`)
	);
}

test('a footpath across two ramps just past their split changes no junction, nor its roads but in its band', () => {
	const g = new Graph();
	g.fromJSON(RAMPS);
	const before = drawn(g);
	resolveCrossings(g, before.derived, [make(g, -15, -44, 15, -44, 'path')]);
	const after = drawn(g);
	expect(
		points(g)
			.map((p) => p.crosswalk!.road)
			.sort()
	).toEqual(['entry-ramp-n-a', 'exit-ramp-n']);
	// What each junction draws (its ends carry the roads' models, crossings and all).
	const look = (d: NodeDescription) => ({ ...d, ends: undefined });
	for (const j of before.derived.place.junctions) {
		const [was, now] = [before.scene.node(j.id)!, after.scene.node(j.id)!];
		expect([j.id, close(look(now), look(was))]).toEqual([j.id, []]);
	}
	for (const road of before.derived.place.roads) {
		const [was, now] = [before.scene.road(road.id)!, after.scene.road(road.id)!];
		const look = ({ cut, surfaces, edges }: typeof was) => ({ cut, surfaces, edges });
		expect([road.id, close(look(now), look(was))]).toEqual([road.id, []]);
		// Its lines lie where they lay, all of them but within the band (and
		// the crumbs of line it leaves, too short to paint, MIN_PIECE).
		const band = after.derived.place.roads.find((r) => r.id === road.id)!.crossings ?? [];
		const lines = (d: typeof was) => d.markings.map((m) => m.line);
		for (const p of lines(now).flat()) expect(offLines(p, lines(was))).toBeLessThan(1e-3);
		for (const m of was.markings)
			m.line.forEach((p, i) => {
				if (band.every((c) => Math.abs(m.along[i] - c.at) > CROSSING_DEPTH / 2 + MIN_PIECE))
					expect(offLines(p, lines(now))).toBeLessThan(1e-3);
			});
	}
});

test('on a one-way road a crosswalk’s control parts the lines only on the side traffic comes from', () => {
	const lanes = [1, 2, 3].flatMap(() => createLanesFrom('lane'));
	const { road } = zebra(street('yield', lanes));
	// Forward traffic comes from the west: its lines stop at the teeth, 3.5 m
	// short; past the crossing they run on up to its edge, 1.5 m beyond.
	expect(road.signs?.map((s) => s.kind)).toEqual(['yield']);
	const ends = road.markings.flatMap((m) => [m.line[0].x, m.line.at(-1)!.x]);
	expect(Math.max(...ends.filter((x) => x < 0))).toBeCloseTo(-3.5, 1);
	expect(Math.min(...ends.filter((x) => x > 0))).toBeCloseTo(1.5, 1);
});

test('a path is laid only outside the roads it crosses, and a path cut nowhere whatever its length', () => {
	// A 14 m sidewalk on the north: the roadway runs from 2.5 m to 9.5 m south.
	const g = new Graph();
	const street = make(g, -50, 0, 50, 0);
	g.editSections([street], (lanes) => (lanes[0].width = 14));
	resolveCrossings(g, null, [make(g, 0, -1, 0, 25, 'path')]);
	expect(points(g)).toHaveLength(1);
	// Sidewalk to sidewalk across an avenue (12 m either side of its line):
	// just the crosswalk; from a sidewalk out to open ground, the piece outside.
	const h = new Graph();
	make(h, -50, 0, 50, 0, 'avenue');
	expect(resolveCrossings(h, null, [make(h, 0, -8.5, 0, 8.5, 'path')])).toEqual([]);
	expect(points(h)).toHaveLength(1);
	expect([...h.segments.values()].filter((s) => !carries(s.lanes))).toEqual([]);
	const [piece] = resolveCrossings(h, null, [make(h, 20, -8.5, 20, 30, 'path')]);
	expect(roadAt(h, h.segments.get(piece)!, 1)!.point.y).toBe(30);
	// From open ground to a highway's far edge, where a drawn end snaps (on
	// its roadway, half the path's width in): the crosswalk and the near piece.
	const k = new Graph();
	make(k, -50, 0, 50, 0, 'highway');
	expect(resolveCrossings(k, null, [make(k, 0, -35, 0, 11, 'path')])).toHaveLength(1);
	expect(points(k)).toHaveLength(1);
	// Across a built stem 6.5 m from its T-junction, where there is no room:
	// one crosswalk, drawn where there is.
	const t = new Graph();
	const stem = make(t, 0, 0, 100, 0);
	for (const y of [-50, 50])
		t.createSegment(stem.startNodeId, t.createNode(0, y).id, createLanesFrom('street'));
	const built = drawn(t).derived;
	resolveCrossings(t, built, [make(t, 6.5, -25, 6.5, 25, 'path')]);
	expect(points(t)).toHaveLength(1);
	// 1.5 m of path on open ground is laid as drawn.
	const short = make(g, 30, 30, 31.5, 30, 'path');
	expect(resolveCrossings(g, null, [short])).toEqual([short.id]);
	expect(g.segments.has(short.id)).toBe(true);
});

test('a footpath end joins a car road only with the pointer over it, zoomed out too', () => {
	// A One-way lane, 3.5 m across, zoomed out so far that the road picker
	// reaches ten metres either side.
	const g = new Graph();
	const lane = make(g, -50, 0, 50, 0, 'lane');
	const editor = {
		graph: g,
		roadRenderer: { derived: null },
		nodeRingRadius: () => 14,
		sceneManager: { worldPerPixel: () => 500 / 720 }
	} as never;
	const joinAt = (x: number, y: number) => footJoinAt(editor, x, y, 2)?.join;
	expect(joinAt(0, 1)).toEqual({ road: lane.id, t: 0.5, side: 'right' });
	expect(joinAt(51, -1)).toEqual({ road: lane.id, t: 1, side: 'left' });
	// 7 m beside it and 8 m past its end: open ground.
	expect(joinAt(0, 7)).toBeUndefined();
	expect(joinAt(58, 0.75)).toBeUndefined();
});

test('a change of kind takes the crosswalks with it', () => {
	// The street made a path: its crosswalk goes, the path ends freed where they lay.
	const g = new Graph();
	const street = make(g, -50, 0, 50, 0);
	resolveCrossings(g, null, [make(g, 0, -35, 0, 35, 'path')]);
	const by = make(g, 20, 4.5, 20, 30, 'path');
	g.anchors.set(g.nodes.get(by.startNodeId)!, {
		joined: { road: street.id, t: 0.7, side: 'right' }
	});
	drawn(g);
	const lay = joinedEnds(g).map((n) => ({ x: n.x, y: n.y }));
	expect(lay).toHaveLength(3);
	g.editSections([street], createLanesFrom('path'));
	expect(points(g)).toEqual([]);
	expect(joinedEnds(g)).toEqual([]);
	expectIndexed(g);
	for (const p of lay) expect([...g.nodes.values()].some((n) => gap(n, p) < 1e-9)).toBe(true);
	// A joined path made a street keeps no join: it stays put as the street moves.
	const h = new Graph();
	const road = make(h, -50, 0, 50, 0);
	const path = h.segments.get(resolveCrossings(h, null, [make(h, 0, -35, 0, 35, 'path')])[0])!;
	h.editSections([path], createLanesFrom('street'));
	const end = h.nodes.get(path.endNodeId)!;
	expect(end.joined).toBeUndefined();
	expectIndexed(h);
	Object.assign(road, { offsetStart: 5, offsetEnd: 5 });
	expect(roadAt(h, path, 1)!.point).toMatchObject({ x: end.x, y: end.y });
	// A street started from a lone path end joined to a sidewalk frees it.
	const lone = h.createNode(20, 4.5);
	h.anchors.set(lone, { joined: { road: road.id, t: 0.7, side: 'right' } });
	h.createSegment(lone.id, h.createNode(20, 40).id, createLanesFrom('street'));
	expect(lone.joined).toBeUndefined();
	expectIndexed(h);
});

test('a build stores a crosswalk and its joined ends where they are drawn', () => {
	const g = new Graph();
	const street = make(g, -50, 0, 50, 0);
	resolveCrossings(g, null, [make(g, 0, -35, 0, 35, 'path')]);
	const cw = points(g)[0];
	g.anchors.set(cw, { crosswalk: { ...cw.crosswalk!, t: 0.8 } });
	Object.assign(street, { offsetStart: 8, offsetEnd: 8 });
	const { derived } = drawn(g);
	const at = crosswalkAt(g, derived, cw)!;
	expect(gap(cw, at.point)).toBeLessThan(1e-9);
	expect(joinedEnds(g)).toHaveLength(2);
	for (const end of joinedEnds(g)) expect(gap(end, at[end.joined!.side])).toBeLessThan(1e-9);
});

test('crosswalks stored at the same place keep their own depths and joined ends', () => {
	const g = new Graph();
	const street = make(g, 0, 0, 100, 0);
	const deep = addCrosswalk(g, street, 0.01);
	const shallow = addCrosswalk(g, street, 0.01);
	const path = make(g, 1, -5, 1, -30, 'path');
	g.editSections([path], (lanes) => (lanes[0].width = 6));
	const end = g.nodes.get(path.startNodeId)!;
	g.anchors.set(end, { joined: { crosswalk: deep.id, side: 'left' } });

	const derived = new Network().update(g);
	expect(crosswalkAt(g, derived, deep)!.depth).toBe(6);
	expect(crosswalkAt(g, derived, shallow)!.depth).toBe(CROSSING_DEPTH);
	expect(deep.x).toBeCloseTo(3.5);
	expect(shallow.x).toBeCloseTo(2);
	expect(end.x).toBeCloseTo(deep.x);
});

test('a footpath edit rebuilds no car road, and a street edit no footpath whose ends stay put', () => {
	const g = new Graph();
	const street = make(g, -50, 0, 50, 0);
	const far = make(g, 60, 40, 160, 40);
	resolveCrossings(g, null, [make(g, 0, -35, 0, 35, 'path')]);
	const loose = make(g, -40, 30, -20, 50, 'path');
	const builder = new Network();
	const road = (d: Derived, id: string) => d.place.roads.find((r) => r.id === id);
	const paths = (d: Derived) =>
		d.place.roads.filter((r) => r.lanes.every((l) => l.role !== 'vehicle'));
	const before = builder.update(g);
	g.nodes.get(loose.endNodeId)!.x += 3;
	const footEdit = builder.update(g);
	for (const id of [street.id, far.id]) expect(road(footEdit, id)).toBe(road(before, id)!);
	for (const [id, junction] of before.junctions) expect(footEdit.junctions.get(id)).toBe(junction);
	g.nodes.get(far.endNodeId)!.x += 3;
	const carEdit = builder.update(g);
	expect(road(carEdit, far.id)).not.toBe(road(footEdit, far.id));
	expect(paths(carEdit)).toHaveLength(3);
	paths(carEdit).forEach((r, i) => expect(r).toBe(paths(footEdit)[i]));
});

test('a wide path drawn near a road’s end beside a crosswalk joins it rather than laying its band over it', () => {
	// A stem off a T-junction, with a 3 m crosswalk drawn 6.75 m from its
	// built end. A 6 m path drawn 1 m from that end is drawn with its middle
	// 3.5 m in, the room its depth needs, its band reaching the crosswalk's;
	// at the standard room, 2 m in, the two would just clear each other.
	const g = new Graph();
	const stem = make(g, 0, 0, 100, 0);
	for (const y of [-50, 50])
		g.createSegment(stem.startNodeId, g.createNode(0, y).id, createLanesFrom('street'));
	const { d0 } = drawn(g).derived.spans.get(stem.id)!;
	const cw = addCrosswalk(g, stem, (d0 + 6.75) / 100);
	const { derived } = drawn(g);
	const path = make(g, d0 + 1, -25, d0 + 1, 25, 'path');
	g.editSections([path], (lanes) => (lanes[0].width = 6));
	resolveCrossings(g, derived, [path]);
	expect(points(g)).toEqual([cw]);
	expect(joinedEnds(g).map((n) => n.joined)).toEqual([
		{ crosswalk: cw.id, side: 'left' },
		{ crosswalk: cw.id, side: 'right' }
	]);
});

test('a hand-edited city loses its references to streets that are gone or are footpaths', () => {
	const data = street();
	data.nodes.push(
		{ id: 'gone', x: 0, y: 40, crosswalk: { road: 'nowhere', t: 0.5 } },
		{ id: 'on-path', x: 0, y: -20, crosswalk: { road: 'north', t: 0.5 } },
		{ id: 'e1', x: 30, y: 4.5, joined: { road: 'nowhere', t: 0.8, side: 'right' } },
		{ id: 'e2', x: 30, y: 40, joined: { road: 'south', t: 0.5, side: 'left' } },
		{ id: 'e3', x: 40, y: 40, joined: { crosswalk: 'n', side: 'left' } }
	);
	const g = new Graph();
	g.fromJSON(data);
	expect(points(g).map((n) => n.id)).toEqual(['cw']);
	expect(joinedEnds(g).map((n) => n.id)).toEqual(['pn', 'ps']);
	expectIndexed(g);
});

test('a pasted street shows its crosswalk where the original is drawn', () => {
	// A crosswalk asked for a metre from where a street meets a crossing
	// street, or ends on an avenue's edge, is drawn further back. Copied with
	// its street alone, the copy shows it at the same spot 200 m south.
	const street = createLanesFrom('street');
	const avenue = createLanesFrom('avenue');
	const tee: GraphData = {
		nodes: [
			{ id: 'a', x: -60, y: 0 },
			{ id: 'b', x: 60, y: 0 },
			{ id: 'n', x: 60, y: -40 },
			{ id: 's', x: 60, y: 40 },
			{ id: 'cw', x: 59, y: 0, crosswalk: { road: 'street', t: 59 / 60 } }
		],
		segments: [
			{ id: 'street', startNodeId: 'a', endNodeId: 'b', lanes: street },
			{ id: 'north', startNodeId: 'b', endNodeId: 'n', lanes: street },
			{ id: 'south', startNodeId: 'b', endNodeId: 's', lanes: street }
		]
	};
	const side: GraphData = {
		nodes: [
			{ id: 'n', x: 0, y: -100 },
			{ id: 'a', x: 0, y: 0 },
			{ id: 's', x: 0, y: 100 },
			{ id: 'b', x: 100, y: 0 },
			{ id: 'cw', x: 1, y: 0, crosswalk: { road: 'street', t: 0.01 } }
		],
		segments: [
			{ id: 'north', startNodeId: 'n', endNodeId: 'a', lanes: avenue },
			{ id: 'south', startNodeId: 'a', endNodeId: 's', lanes: avenue },
			{ id: 'street', startNodeId: 'a', endNodeId: 'b', lanes: street }
		]
	};
	side.nodes[1].junction = { sides: { street: { road: 'north', side: 'right' } } };
	for (const data of [tee, side]) {
		const g = liveShape(data);
		const builder = new Network();
		builder.update(g);
		const original = g.nodes.get('cw')!;
		expect(gap(original, nodeOf(data, 'cw'))).toBeGreaterThan(2);
		const { nodeIds } = layPaste(
			g,
			{
				kind: 'segments',
				nodes: ['a', 'b', 'cw'].map((id) => nodeData(g.nodes.get(id)!)),
				segments: [segmentData(g.segments.get('street')!)]
			},
			{ translation: { dx: 0, dy: 200 }, snap: null }
		);
		builder.update(g);
		const copy = g.nodes.get(nodeIds.get('cw')!)!;
		expect(gap(copy, { x: original.x, y: original.y + 200 })).toBeLessThan(0.01);
	}
});

test('a copied path end pasted onto a loose path node joins that node to the copied crosswalk', () => {
	const g = new Graph();
	const data = street();
	g.fromJSON(data);
	const loose = make(g, 100, -5.5, 100, -30, 'path');
	const copied = (ids: string[], list: { id: string }[]) => list.filter((x) => ids.includes(x.id));
	const { nodeIds } = layPaste(
		g,
		{
			kind: 'segments',
			nodes: copied(['a', 'b', 'cw', 'pn', 'n'], data.nodes) as GraphData['nodes'],
			segments: copied(['street', 'north'], data.segments) as GraphData['segments']
		},
		{
			translation: { dx: 100, dy: 0 },
			snap: { clipboardNodeId: 'pn', existingNodeId: loose.startNodeId }
		}
	);
	const cw = g.nodes.get(nodeIds.get('cw')!)!;
	expect(cw.crosswalk?.road).not.toBe('street');
	expect(g.nodes.get(loose.startNodeId)!.joined).toEqual({ crosswalk: cw.id, side: 'left' });
	expectIndexed(g);
});
