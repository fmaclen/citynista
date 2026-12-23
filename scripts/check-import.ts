// Compare an imported city with the extract it came from.
//
//   bun scripts/check-import.ts extract.json palmetto-bay
//
// Reads the extract afresh, so a road lost by the importer shows up here.
// scripts/check-faults.ts looks at how the same city draws.
import { readFileSync } from 'node:fs';
import { Graph } from '../src/lib/core/graph';
import { Network } from '../src/lib/core/place';
import type { GraphData } from '../src/lib/core/types';
import { curveOf, pointAt } from '../src/lib/geometry/alignment';
import { endsOf } from '../src/lib/road-model/ends';
import { segmentsCross } from '../src/lib/road-model/geometry';
import { laneKey, type Pt } from '../src/lib/road-model/model';
import { dist, toSegment } from './fit-curves';
import { MARGIN, type OsmElement, projection, regionOf, roadWays, townOf } from './import-osm';

const NEAR = 3;
const CELL = 50;

type Line = { a: Pt; b: Pt; name: string; road: string };

function grid(lines: Line[]) {
	const cells = new Map<string, Line[]>();
	for (const line of lines) {
		const { a, b } = line;
		for (
			let x = Math.floor((Math.min(a.x, b.x) - NEAR) / CELL);
			x * CELL <= Math.max(a.x, b.x) + NEAR;
			x++
		)
			for (
				let y = Math.floor((Math.min(a.y, b.y) - NEAR) / CELL);
				y * CELL <= Math.max(a.y, b.y) + NEAR;
				y++
			)
				cells.set(`${x},${y}`, [...(cells.get(`${x},${y}`) ?? []), line]);
	}
	return cells;
}

function off(lines: Line[], cells: Map<string, Line[]>) {
	const far = new Map<string, { metres: number; worst: number; at: Pt }>();
	let worst = 0,
		total = 0;
	for (const { a, b, name } of lines) {
		const n = Math.max(1, Math.ceil(dist(a, b) / 2));
		for (let i = 0; i < n; i++) {
			const f = (i + 0.5) / n;
			const p = { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
			const beside = cells.get(`${Math.floor(p.x / CELL)},${Math.floor(p.y / CELL)}`) ?? [];
			const d = Math.min(CELL, ...beside.map((l) => toSegment(p, l.a, l.b)));
			const length = dist(a, b) / n;
			total += length;
			if (d <= NEAR) worst = Math.max(worst, d);
			else {
				const street = far.get(name) ?? { metres: 0, worst: 0, at: p };
				street.metres += length;
				if (d > street.worst) [street.worst, street.at] = [d, p];
				far.set(name, street);
			}
		}
	}
	return { far, worst, total };
}

const [file, id] = process.argv.slice(2);
const elements: OsmElement[] = JSON.parse(readFileSync(file, 'utf8')).elements;
const data: GraphData = JSON.parse(readFileSync(`static/examples/${id}.json`, 'utf8')).graph;
const project = projection(townOf(elements));
const { inTown, inRegion } = regionOf(townOf(elements), project);

// The mapped roads: what lies in the region and connects to the town.
const points = new Map<number, Pt & { links: Set<number>; inside: boolean }>();
for (const way of roadWays(elements))
	way.nodes.forEach((node, i) => {
		const p = project(way.geometry[i]);
		if (!points.has(node)) points.set(node, { ...p, links: new Set(), inside: inRegion(p) });
		for (const other of [way.nodes[i - 1], way.nodes[i + 1]])
			if (other !== undefined && other !== node) points.get(node)!.links.add(other);
	});
const reached = new Set([...points].filter(([, p]) => inTown(p)).map(([node]) => node));
for (const node of reached)
	for (const other of points.get(node)!.links) if (points.get(other)!.inside) reached.add(other);

const whole: Line[] = [];
const mapped: Line[] = [];
for (const way of roadWays(elements))
	for (let i = 1; i < way.nodes.length; i++) {
		const [a, b] = [points.get(way.nodes[i - 1])!, points.get(way.nodes[i])!];
		const line = { a, b, name: way.tags!.name ?? `way ${way.id}`, road: String(way.id) };
		whole.push(line);
		if (reached.has(way.nodes[i - 1]) && reached.has(way.nodes[i])) mapped.push(line);
	}
const skipped = new Set(
	whole.filter((l) => inRegion(l.a) && inRegion(l.b) && !mapped.includes(l)).map((l) => l.name)
);

const nodes = new Map(data.nodes.map((n) => [n.id, n]));
const built: Line[] = data.segments.flatMap((s) => {
	const curve = curveOf(s, nodes.get(s.startNodeId)!, nodes.get(s.endNodeId)!);
	const steps = curve.c ? 24 : 1;
	return Array.from({ length: steps }, (_, i) => ({
		a: pointAt(curve, i / steps),
		b: pointAt(curve, (i + 1) / steps),
		name: s.id,
		road: s.id
	}));
});

const at = (p: Pt, zoom = 4) => `?example=${id}&cam=${p.x.toFixed(0)},${p.y.toFixed(0)},${zoom}`;
const degree = new Map<string, number>();
for (const s of data.segments)
	for (const node of [s.startNodeId, s.endNodeId]) degree.set(node, (degree.get(node) ?? 0) + 1);
const counts = [...degree.values()];
console.log(`${data.segments.length} segments, ${data.nodes.length} nodes`);
console.log(
	`  ${counts.filter((n) => n > 2).length} junctions, ${counts.filter((n) => n === 1).length} ends, ${counts.filter((n) => n === 2).length} bends or changes of section`
);

console.log(`\n1. Coverage (${NEAR} m)`);
for (const [what, { far, worst, total }] of [
	['mapped roads from the nearest built one', off(mapped, grid(built))],
	['built roads from the nearest mapped one', off(built, grid(whole))]
] as const) {
	console.log(`  ${(total / 1000).toFixed(1)} km of ${what}: within ${worst.toFixed(2)} m`);
	for (const [name, s] of far)
		console.log(
			`    ${name}: ${s.metres.toFixed(0)} m, up to ${s.worst.toFixed(1)} m, ${at(s.at)}`
		);
}
if (skipped.size)
	console.log(
		`  left out, not connected to the town within ${MARGIN} m: ${[...skipped].join(', ')}`
	);

console.log('\n2. Topology');
const key = (p: Pt) => `${Math.round(p.x * 100)},${Math.round(p.y * 100)}`;
const placed = new Map(data.nodes.map((n) => [key(n), degree.get(n.id)!]));
const junctions = [...reached].map((node) => points.get(node)!).filter((p) => p.links.size > 2);
const missing = junctions.filter((p) => placed.get(key(p)) !== p.links.size);
const known = new Set([...points.values()].filter((p) => p.links.size > 2).map(key));
const extra = data.nodes.filter((n) => degree.get(n.id)! > 2 && !known.has(key(n)));
console.log(`  ${junctions.length} mapped junctions, ${missing.length} missing or with other arms`);
for (const p of missing)
	console.log(`    ${p.links.size} arms, ${placed.get(key(p)) ?? 0} built ${at(p)}`);
console.log(`  ${extra.length} built junctions that are not mapped`);
for (const p of extra) console.log(`    ${at(p)}`);
const ends = new Map(data.segments.map((s) => [s.id, [s.startNodeId, s.endNodeId]]));
const crossings = new Map<string, Pt>();
for (const cell of grid(built).values())
	for (const [i, p] of cell.entries())
		for (const q of cell.slice(i + 1)) {
			if (p.road === q.road) continue;
			const shared = ends.get(p.road)!.some((node) => {
				if (!ends.get(q.road)!.includes(node)) return false;
				const n = nodes.get(node)!;
				return (
					[p.a, p.b].some((e) => dist(e, n) < 0.02) && [q.a, q.b].some((e) => dist(e, n) < 0.02)
				);
			});
			if (!shared && segmentsCross(p.a, p.b, q.a, q.b)) crossings.set([p.road, q.road].join(), p.a);
		}
console.log(`  ${crossings.size} crossings without a junction`);
for (const [roads, p] of crossings) console.log(`    ${roads} ${at(p)}`);

const graph = new Graph();
graph.fromJSON(data);
const { place, roadsById } = new Network().update(graph);

console.log('\n3. Lanes with no exit');
let incoming = 0;
const stranded: string[] = [];
for (const junction of place.junctions) {
	const leaving = new Set(junction.connections.map((c) => laneKey(c.from)));
	const lanes = endsOf(junction, roadsById).flatMap((e) => e.incoming);
	incoming += lanes.length;
	const lost = lanes.filter((l) => !leaving.has(laneKey(l.ref)));
	if (lost.length)
		stranded.push(
			`${lost.length} of ${lanes.length} ${at(nodes.get(junction.members[0])!)} ${lost.map((l) => laneKey(l.ref)).join(' ')}`
		);
}
console.log(`  at ${stranded.length} junctions, of ${incoming} incoming lanes`);
for (const line of stranded) console.log(`    ${line}`);
