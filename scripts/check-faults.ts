// Count the drawing faults in an example, and list where they gather.
//
//   bun scripts/check-faults.ts palmetto-bay
import { readFileSync } from 'node:fs';
import { Graph } from '../src/lib/core/graph';
import { Network } from '../src/lib/core/place';
import { check } from '../src/lib/road-model/checks';
import { Drawing } from '../src/lib/road-model/drawing';

const [id] = process.argv.slice(2);
const graph = new Graph();
graph.fromJSON(JSON.parse(readFileSync(`static/examples/${id}.json`, 'utf8')).graph);
const { place, roadsById } = new Network().update(graph);
const faults = check(new Drawing(place, roadsById));

console.log(`${faults.length} faults`);
const kinds = Map.groupBy(faults, (fault) =>
	fault.startsWith('double cover') ? 'double cover' : fault.split(/ (?:at|inside|over) |:/)[0]
);
for (const [kind, list] of [...kinds].sort((a, b) => b[1].length - a[1].length))
	console.log(`  ${list.length} ${kind}`);

// A fault names a point, or the road or junction it is on.
const places = faults.flatMap((fault) => {
	const point = fault.match(/\((-?[\d.]+), (-?[\d.]+)\)/);
	const name = fault.match(/(?:node|segment)-\d+/)?.[0] ?? '';
	const p = point
		? { x: Number(point[1]), y: Number(point[2]) }
		: graph.nodes.get(graph.segments.get(name)?.startNodeId ?? name);
	return p ? [{ ...p, fault }] : [];
});
const spots = Map.groupBy(places, (p) => `${Math.round(p.x / 60)},${Math.round(p.y / 60)}`);
console.log('the ten worst places:');
for (const [, list] of [...spots].sort((a, b) => b[1].length - a[1].length).slice(0, 10)) {
	const { x, y } = list[0];
	console.log(
		`  ${list.length} ?example=${id}&cam=${x.toFixed(0)},${y.toFixed(0)},4 ${list[0].fault}`
	);
}
