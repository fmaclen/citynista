import { expect, test } from 'bun:test';
import { createLanesFrom } from '../src/lib/core/lane-template';
import type { GraphData, JunctionData, Lane, LanePaint } from '../src/lib/core/types';
import { paintOf } from '../src/lib/rendering/road-meshes';
import { check } from '../src/lib/road-model/checks';
import { inside, intersect, offset, toPath, union } from '../src/lib/road-model/clip';
import type { Marking } from '../src/lib/road-model/description';
import type { Drawing } from '../src/lib/road-model/drawing';
import { segmentsCross } from '../src/lib/road-model/geometry';
import { buildModel, readScene, segmentOf } from './model';

const drive = (direction: 'forward' | 'backward', rightPaint?: LanePaint): Lane => ({
	...createLanesFrom('lane')[0],
	direction,
	...(rightPaint && { rightPaint })
});
const F = (count: number) => Array.from({ length: count }, () => drive('forward'));
const B = (count: number) => Array.from({ length: count }, () => drive('backward'));
const walk = () => createLanesFrom('street')[0];
const median = (): Lane => ({ ...createLanesFrom('highway')[3] });
const street = () => createLanesFrom('street');
const avenue = () => createLanesFrom('avenue');

type Road = [id: string, from: string, to: string, lanes: Lane[], more?: object];
function graphOf(
	nodes: Record<string, [x: number, y: number, junction?: JunctionData]>,
	roads: Road[]
): GraphData {
	return {
		nodes: Object.entries(nodes).map(([id, [x, y, junction]]) => ({ id, x, y, junction })),
		segments: roads.map(([id, startNodeId, endNodeId, lanes, more]) => ({
			id,
			startNodeId,
			endNodeId,
			lanes: lanes.map((l, i) => ({ ...l, id: `l${i}` })),
			...more
		}))
	};
}

const crossing = (ew: [Lane[], Lane[]], ns: [Lane[], Lane[]]) =>
	graphOf({ w: [-90, 0], c: [0, 0], e: [90, 0], n: [0, -90], s: [0, 90] }, [
		['west', 'w', 'c', ew[0]],
		['east', 'c', 'e', ew[1]],
		['north', 'n', 'c', ns[0]],
		['south', 'c', 's', ns[1]]
	]);

function draw(graph: GraphData) {
	const { scene } = buildModel(graph);
	expect(check(scene)).toEqual([]);
	return scene;
}

const all = (scene: Drawing) => [
	...scene.place.roads.map((r) => scene.road(r.id)!),
	...scene.place.junctions.map((j) => scene.node(j.id)!)
];
const paint = (scene: Drawing, colour: 'white' | 'yellow') =>
	offset(
		union(
			all(scene).flatMap((d) =>
				paintOf(d)
					.filter((p) => p.colour === colour)
					.flatMap((p) => p.rings.map(toPath))
			)
		),
		0.05
	);
const dotted = (scene: Drawing, id = 'c') =>
	scene.node(id)!.markings.filter((m) => m.dashed === 'dotted');
const steps = (from: number, to: number, by = 0.5) =>
	Array.from({ length: Math.floor((to - from) / by) + 1 }, (_, i) => from + i * by);
const cross = (a: Marking['line'], b: Marking['line']) =>
	a.some((p, i) => i > 0 && b.some((q, k) => k > 0 && segmentsCross(a[i - 1], p, b[k - 1], q)));

test('a divider set to solid stays solid until the exit lane parts, and an automatic one stays dashed', () => {
	const divider = (style?: LanePaint) => {
		const highway = [...B(3), median(), ...F(3)];
		const scene = draw(
			graphOf(
				{
					w: [-150, 0],
					a: [-40, 0],
					b: [30, 0, { sides: { exit: { road: 'after', side: 'right' } } }],
					e: [150, 0],
					x: [130, 34]
				},
				[
					['before', 'w', 'a', highway],
					[
						'aux',
						'a',
						'b',
						[...B(3), median(), ...F(2), drive('forward', style), ...F(1)],
						{ offsetStart: 1.75, offsetEnd: 1.75 }
					],
					['after', 'b', 'e', highway],
					['exit', 'b', 'x', F(1), { controlX: 70, controlY: 2 }]
				]
			)
		);
		// The divider lies 12 m right of the middle, between the third lane and
		// the exit's, and runs on from the road's own.
		const { path } = scene.road('aux')!;
		const end = path.curve.a.x + path.from + path.length;
		return scene
			.node('b')!
			.markings.filter(
				({ colour, line: [p] }) =>
					colour === 'white' && Math.abs(p.y - 12) < 0.3 && Math.abs(p.x - end) < 0.1
			);
	};
	const [solid] = divider('solid');
	expect(solid.dashed).toBe(false);
	expect(Math.abs(solid.along.at(-1)! - solid.along[0])).toBeGreaterThan(5);
	expect(divider('solid').some((m) => m.dashed)).toBe(false);
	expect(divider().every((m) => m.dashed)).toBe(true);
	expect(divider('none')).toEqual([]);
});

test('the far shoulder line runs on past a side street, even where the median changes', () => {
	const five = [walk(), ...B(2), ...F(3), walk()];
	const divided = [walk(), ...B(2), median(), ...F(2), walk()];
	for (const [west, east, edge] of [
		[street(), street(), 3.3],
		[avenue(), avenue(), 7.8],
		[five, divided, 8.5]
	] as const) {
		const scene = draw(
			graphOf({ w: [-90, 0], c: [0, 0], e: [90, 0], n: [0, -80] }, [
				['west', 'w', 'c', west],
				['east', 'c', 'e', east],
				['side', 'n', 'c', street()]
			])
		);
		const white = paint(scene, 'white');
		const painted = (x: number, side: number) =>
			steps(-0.8, 0.8, 0.1).some((dy) => inside(white, { x, y: side * edge + dy }));
		for (const x of steps(-40, 40)) expect(painted(x, 1), `far side at ${x}`).toBe(true);
		expect(painted(0, -1), 'across the mouth').toBe(false);
	}
});

test('a shoulder line opens where traffic leaves for a ramp or joins from one', () => {
	const highway = [...B(3), median(), ...F(3)];
	for (const [way, x, ramp] of [
		['off', 80, F(2)],
		['off', 80, F(1)],
		['on', -80, F(1)]
	] as const) {
		const ends = way === 'off' ? (['c', 'x'] as const) : (['x', 'c'] as const);
		const scene = draw(
			graphOf({ w: [-110, 0], c: [0, 0], e: [110, 0], x: [x, 45] }, [
				['west', 'w', 'c', highway],
				['east', 'c', 'e', highway],
				['ramp', ...ends, ramp, { controlX: x / 2, controlY: 8 }]
			])
		);
		const node = scene.node('c')!;
		const onto = node.paths.filter((p) => p.from.road === 'ramp' || p.to.road === 'ramp');
		const near = onto.filter((p) => p.line.every((q) => q.y > 1));
		expect(near.length).toBeGreaterThan(0);
		const solid = node.markings.filter((m) => !m.dashed && m.colour === 'white');
		for (const { line } of near) for (const m of solid) expect(cross(line, m.line)).toBe(false);
		// The curb on the other side of the highway keeps its line.
		const white = paint(scene, 'white');
		for (const at of steps(-60, 60)) expect(inside(white, { x: at, y: -11.8 })).toBe(true);
	}
});

test('the line between the lanes of a ring carries on through every entry and exit', () => {
	const R = 24;
	const at = (deg: number, r = R): [number, number] => [
		r * Math.cos((deg * Math.PI) / 180),
		-r * Math.sin((deg * Math.PI) / 180)
	];
	const nodes: Record<string, [number, number]> = {};
	const roads: Road[] = [];
	[0, 90, 180, 270].forEach((deg, i) => {
		nodes[`r${i}`] = at(deg);
		nodes[`o${i}`] = at(deg, 90);
		const [controlX, controlY] = at(deg + 45, R / Math.cos(Math.PI / 4));
		roads.push([`ring${i}`, `r${i}`, `r${(i + 1) % 4}`, F(2), { controlX, controlY }]);
		roads.push([`arm${i}`, `r${i}`, `o${i}`, [...B(2), ...F(2)]]);
	});
	const scene = draw(graphOf(nodes, roads));
	const white = paint(scene, 'white');
	let bare = 0;
	for (const deg of steps(0, 720, 1)) {
		const lit = steps(R - 1.5, R + 3.2, 0.1).some((r) => {
			const [x, y] = at(deg, r);
			return inside(white, { x, y }) && r < R + 2;
		});
		bare = lit ? 0 : bare + (R * Math.PI) / 180;
		// The gap between two of a road's own dashes.
		expect(bare, `at ${deg % 360} degrees`).toBeLessThan(7);
	}
	for (let i = 0; i < 4; i++) expect(dotted(scene, `r${i}`)).toHaveLength(1);
});

test('a junction of two residential streets is left clean', () => {
	const scene = draw(crossing([street(), street()], [street(), street()]));
	expect(scene.node('c')!.markings).toEqual([]);
});

test('lane lines are dotted across an avenue’s junctions, one road only where both are as wide', () => {
	const along = (scene: Drawing) =>
		dotted(scene).map((m) => (Math.abs(m.line[0].x - m.line.at(-1)!.x) > 10 ? 'east' : 'north'));
	const minor = draw(crossing([avenue(), avenue()], [street(), street()]));
	expect(along(minor)).toEqual(['east', 'east']);
	const equal = draw(crossing([avenue(), avenue()], [avenue(), avenue()]));
	expect(new Set(along(equal)).size).toBe(1);
	expect(along(equal)).toHaveLength(2);
});

test('turning lanes at a signalled junction are led round, and no guide touches another line, a crosswalk or a sign', () => {
	const into = [walk(), ...B(2), ...F(4), walk()];
	const out = [walk(), ...B(4), ...F(2), walk()];
	const single = [walk(), ...B(2), ...F(3), walk()];
	const singleOut = [walk(), ...B(3), ...F(2), walk()];
	for (const [toward, away, each] of [
		[into, out, 2],
		[single, singleOut, 1]
	] as const) {
		const scene = draw(crossing([toward, away], [toward, away]));
		const node = scene.node('c')!;
		const guides = dotted(scene);
		// Each left turn's lines start at its approach, side by side.
		for (const { x, y } of [
			{ x: -1, y: 0 },
			{ x: 1, y: 0 },
			{ x: 0, y: -1 },
			{ x: 0, y: 1 }
		]) {
			const turns = guides.filter(({ line }) => {
				const [a, b] = [line[0], line[1]];
				const first = a.x * x + a.y * y > 8;
				return first && Math.abs((b.x - a.x) * y - (b.y - a.y) * x) > 0.002;
			});
			expect(turns.length, `from ${x},${y}`).toBeGreaterThanOrEqual(each);
		}
		const bodies = node.crossings.flatMap((c) => c.body.map(toPath));
		const bars = all(scene).flatMap((d) =>
			(d.signs ?? []).flatMap((s) => (s.kind === 'stop' ? [[s.a, s.b]] : []))
		);
		const painted = node.markings;
		painted.forEach((m, i) => {
			expect(intersect([toPath(m.line)], bodies)).toEqual([]);
			for (const bar of bars) expect(cross(m.line, bar)).toBe(false);
			for (const other of painted.slice(i + 1)) expect(cross(m.line, other.line)).toBe(false);
		});
	}
});

test('no piece of centre line floats in the middle of a Y', () => {
	const { scene } = buildModel(readScene('curved-y'));
	expect(scene.node('j')!.markings.filter((m) => m.colour === 'yellow')).toEqual([]);
});

test('a two-way road dividing round an island takes its double yellow to it, whatever the widths', () => {
	const graph = readScene('compact-roundabout');
	for (const s of graph.segments) {
		if (s.id.endsWith('-leg')) s.lanes[0].width = 4.2;
		if (s.id.endsWith('-arm')) s.lanes.push({ ...walk(), id: 'walk' });
		if (s.id.endsWith('-arm')) s.offsetStart = s.offsetEnd = 1;
	}
	expect(segmentOf(graph, 'n-arm').lanes).toHaveLength(3);
	const scene = draw(graph);
	for (const arm of ['n', 'e', 's', 'w'])
		expect(
			scene.node(`${arm}-fork`)!.markings.filter((m) => m.colour === 'yellow').length
		).toBeGreaterThanOrEqual(2);
});

test('the two carriageways of a road crossed at a slant are one junction', () => {
	const slant = 0.42;
	const scene = draw(
		graphOf(
			{
				w: [-90, 0],
				a: [0, 0],
				b: [18, 0],
				e: [108, 0],
				an: [80 * slant, -80],
				as: [-80 * slant, 80],
				bn: [18 + 80 * slant, -80],
				bs: [18 - 80 * slant, 80]
			},
			[
				['west', 'w', 'a', street()],
				['link', 'a', 'b', street()],
				['east', 'b', 'e', street()],
				['down', 'an', 'a', F(3)],
				['down2', 'a', 'as', F(3)],
				['up', 'bs', 'b', F(3)],
				['up2', 'b', 'bn', F(3)]
			]
		)
	);
	expect(scene.place.junctions).toHaveLength(1);
	expect(dotted(scene, scene.place.junctions[0].id).length).toBeGreaterThanOrEqual(4);
});
