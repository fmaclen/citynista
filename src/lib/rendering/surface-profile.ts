import { heightAlong, nodeHeight } from '../core/elevation';
import type { Graph, Segment } from '../core/graph';
import { projectAlong } from '../geometry/alignment';
import type { NodeDescription, RoadDescription } from '../road-model/description';

export interface SurfaceProfile {
	key: string;
	height(x: number, z: number): number;
	along?: (distance: number) => number;
	approach?: (id: string) => SurfaceProfile;
}

export function roadProfile(
	graph: Graph,
	segment: Segment,
	{ path }: RoadDescription
): SurfaceProfile {
	const grade = heightAlong(graph, segment);
	const along = (d: number) => grade(path.from + d);
	return { key: grade.key, along, height: (x, y) => along(projectAlong(path, { x, y })) };
}

// Each approach owns the part of its original alignment inside the junction.
// Use the same curve on both sides of the cut, including the bridge parapet.
export function junctionProfile(
	graph: Graph,
	node: NodeDescription,
	level: number
): SurfaceProfile | undefined {
	const sloped = node.ends.some(({ ref }) => {
		const segment = graph.segments.get(ref.road)!;
		const far = graph.nodes.get(ref.end === 'start' ? segment.endNodeId : segment.startNodeId)!;
		return nodeHeight(graph, far) !== level;
	});
	if (!sloped) return;
	const arms = node.ends.map(({ ref, road, frame, key }) => {
		const { curve, from, length } = road.path;
		const start = ref.end === 'start';
		const cut = start ? from : from + length;
		const landing = node.cuts.get(key)?.landing ?? 0;
		const path = {
			curve,
			from: start ? 0 : cut - landing,
			length: (start ? cut : curve.length - cut) + landing
		};
		const grade = heightAlong(graph, graph.segments.get(ref.road)!);
		return { grade, path, frame, start, cut, landing, road };
	});
	return {
		key: arms.map((a) => a.grade.key).join('|'),
		// The junction owns the stop bars and arrows, but the road beneath
		// each sign determines its height beyond the junction mouth.
		approach(id) {
			const { road, grade } = arms.find((a) => a.road.id === id)!;
			const { path } = road;
			return { key: grade.key, height: (x, y) => grade(path.from + projectAlong(path, { x, y })) };
		},
		height(x, y) {
			let weight = 0,
				sum = 0;
			for (const { frame, path, grade, start, cut, landing } of arms) {
				const toCut = (frame.p.x - x) * frame.out.x + (frame.p.y - y) * frame.out.y;
				const d = projectAlong(path, { x, y });
				const reach = start ? d : path.length - d;
				if (reach <= 0) continue;
				// At a bend the inner edges can project onto both arms.
				// Blend inside the turn and honour each mouth exactly.
				if (landing && toCut < 0) return grade(path.from + d);
				if (Math.abs(toCut) < 0.001) return grade(cut);
				const w = reach / (toCut * toCut);
				weight += w;
				sum += w * grade(path.from + d);
			}
			return weight ? sum / weight : level;
		}
	};
}

// Clipped paving and long paint lines may span a whole vertical curve in
// one triangle. Split only the edges that miss the surface by more than 4 mm.
// `from` collects which triangle each one laid came from.
export function followGrade(tris: number[], surface: SurfaceProfile, from?: number[]) {
	type Point = { x: number; y: number; h: number };
	const out: number[] = [];
	// Neighbouring triangles share vertices and midpoints. Project each one
	// onto the alignment just once while building this batch.
	const samples = new Map<number, Map<number, Point>>();
	function point(x: number, y: number) {
		let column = samples.get(x);
		if (!column) samples.set(x, (column = new Map()));
		let p = column.get(y);
		if (!p) column.set(y, (p = { x, y, h: surface.height(x, y) }));
		return p;
	}
	const middle = (a: Point, b: Point) => point((a.x + b.x) / 2, (a.y + b.y) / 2);
	const error = (a: Point, b: Point, m: Point) => Math.abs(m.h - (a.h + b.h) / 2);
	function lay(a: Point, b: Point, c: Point, depth: number) {
		if (depth < 12) {
			const ab = middle(a, b),
				bc = middle(b, c),
				ca = middle(c, a);
			const da = error(a, b, ab),
				db = error(b, c, bc),
				dc = error(c, a, ca);
			const max = Math.max(da, db, dc);
			if (max > 0.004) {
				const [p, q, r, m] =
					max === da ? [a, b, c, ab] : max === db ? [b, c, a, bc] : [c, a, b, ca];
				lay(p, m, r, depth + 1);
				lay(m, q, r, depth + 1);
				return;
			}
		}
		out.push(a.x, a.h, a.y, b.x, b.h, b.y, c.x, c.h, c.y);
		from?.push(source);
	}
	let source = 0;
	for (let i = 0; i < tris.length; i += 6) {
		source = i / 6;
		lay(
			point(tris[i], tris[i + 1]),
			point(tris[i + 2], tris[i + 3]),
			point(tris[i + 4], tris[i + 5]),
			0
		);
	}
	return out;
}
