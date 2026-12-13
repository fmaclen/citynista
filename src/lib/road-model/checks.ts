import { bounds, extend, overlaps, type Box } from '../geometry/bounds';
import { layerOf, paintOf } from '../rendering/road-meshes';
import {
	area,
	close,
	fromPath,
	inside,
	intersect,
	offset,
	subtract,
	toPath,
	union,
	type Path,
	type Paths
} from './clip';
import type { Description, LanePath, Ribbon, Surface } from './description';
import {
	crossesItself,
	folded,
	offsetPoint,
	projectAlong,
	segmentsCross,
	signedArea
} from './geometry';
import { type Place, type Pt, isRoadway } from './model';
import type { Drawing } from './drawing';

const sum = (paths: Paths) => paths.reduce((s, p) => s + area(p), 0);
const TOL = 0.05;
const GROWN = 0.01;
const MOUTH_PROBE = 0.3;

// Keep holes with their outer ring. Distant blocks can be offset independently,
// avoiding a citywide sort of every sidewalk corner at each step.
function offsetBlocks(paths: Paths, ...steps: number[]) {
	const pad = steps.reduce((sum, d) => sum + 2 * Math.abs(d) + 0.002, 0);
	const groups: { box: Box; paths: Paths }[] = [];
	for (const path of paths) {
		const box = bounds(fromPath(path));
		const group = [path];
		for (let i = groups.length - 1; i >= 0; i--) {
			if (!overlaps(box, groups[i].box, pad)) continue;
			extend(box, groups[i].box);
			group.push(...groups[i].paths);
			groups.splice(i, 1);
		}
		groups.push({ box, paths: group });
	}
	return groups.flatMap((group) => steps.reduce(offset, group.paths));
}

export function check(scene: Drawing): string[] {
	scene.build();
	const { roads, junctions } = scene.place;
	if (!roads.some((r) => r.elevated && !r.sloped) || !roads.some((r) => !r.elevated))
		return checkLevel(scene, scene.place);

	// A plan view superimposes the deck on the street below. Check ramps
	// on both levels so an overlap at either landing is still visible.
	return [false, true].flatMap((elevated) =>
		checkLevel(scene, {
			roads: roads.filter((r) => r.sloped || !!r.elevated === elevated),
			junctions: junctions.filter((j) => {
				const flat = j.ends.map((e) => scene.roadsById.get(e.road)!).find((r) => !r.sloped);
				return !flat || !!flat.elevated === elevated;
			})
		})
	);
}

function checkLevel(scene: Drawing, place: Place): string[] {
	const out: string[] = [];
	const roads = place.roads.map((r) => ({ id: r.id, d: scene.road(r.id)! }));
	const nodes = place.junctions.map((j) => ({ id: j.id, d: scene.node(j.id)! }));
	const all: { id: string; d: Description }[] = [...roads, ...nodes];

	// A ribbon's outline covers what its quads do: none is turned over.
	const shapeOf = (s: Surface): Paths =>
		'left' in s.shape
			? [toPath([...s.shape.left, ...[...s.shape.right].reverse()])]
			: s.shape.map(toPath);
	const pick = (keep: (s: Surface) => boolean) =>
		union(all.flatMap(({ d }) => d.surfaces.filter(keep).flatMap(shapeOf)));
	const surface = pick((s) => s.role === 'lane' || s.role === 'paving');
	const raised = pick(
		(s) => (s.role === 'verge' || s.role === 'median') && s.material !== 'asphalt'
	);
	const pavement = pick((s) => s.role === 'walk');
	const paving = all.flatMap(({ d }) =>
		d.crossings.flatMap((c) =>
			c.runs.filter((r) => r.kind !== 'zebra').flatMap((r) => r.rings.map(toPath))
		)
	);
	const sidewalks = paving.length ? union([...pavement, ...paving]) : pavement;

	// Merge adjacent paint quads locally before Clipper sorts the entire city's edges.
	const paintBy = all.map(({ id, d }) => ({
		id,
		paths: union([
			...paintOf(d).flatMap((p) => p.rings.map(toPath)),
			...d.surfaces.flatMap((s) => (s.bars?.rings ?? []).map(toPath))
		])
	}));
	const lines = union(paintBy.flatMap((p) => p.paths));
	const stray = (rule: string, bad: Paths) => {
		if (sum(bad) <= TOL) return;
		for (const { id, paths } of paintBy) {
			const on = sum(intersect(paths, bad));
			if (on > 1e-4) out.push(`${rule}: ${id} ${on.toFixed(2)} m²`);
		}
	};
	stray('paint outside the roads and outlines', subtract(lines, offset(surface, 0.02 - GROWN)));
	stray('paint on grass or concrete', intersect(lines, offset(raised, -0.02 - GROWN)));
	stray('paint on sidewalk', intersect(lines, offsetBlocks(sidewalks, -0.02 - GROWN)));

	for (const { id, d } of nodes) {
		const bars = d.surfaces.flatMap((s) => (s.bars?.rings ?? []).map(toPath));
		if (!bars.length) continue;
		const cars = d.paths.filter((p) => p.kind === 'drive').map(bandOf);
		const on = sum(intersect(union(bars), offset(union(cars), -0.02 - GROWN)));
		if (on > TOL) out.push(`hatch bars on a car path: ${id} ${on.toFixed(2)} m²`);
	}

	const walkOver = sum(intersect(offsetBlocks(sidewalks, -0.02 - 2 * GROWN), surface));
	if (walkOver > TOL) out.push(`sidewalk over asphalt: ${walkOver.toFixed(2)} m²`);

	// Inset vehicle paths slightly so a shared edge does not count as a missing crossing.
	const bodies = union(all.flatMap(({ d }) => d.crossings.flatMap((c) => c.body.map(toPath))));
	const crossed = offset(bodies, TOL);
	for (const { id, d } of nodes) {
		const walks = d.paths.filter((p) => p.kind === 'walk');
		const cars = d.paths.filter((p) => p.kind === 'drive').map(bandOf);
		if (!walks.length || !cars.length) continue;
		const driven = offset(union(cars), -TOL);
		const bare = walks
			.flatMap((p) =>
				p.line.flatMap((q, k) => {
					if (!k) return [q];
					const a = p.line[k - 1];
					const n = Math.max(1, Math.ceil(Math.hypot(q.x - a.x, q.y - a.y) / 0.25));
					return Array.from({ length: n }, (_, i) => ({
						x: a.x + ((q.x - a.x) * (i + 1)) / n,
						y: a.y + ((q.y - a.y) * (i + 1)) / n
					}));
				})
			)
			.find((q) => inside(driven, q) && !inside(crossed, q));
		if (bare)
			out.push(
				`car lanes across a sidewalk with no crossing: ${id} (${bare.x.toFixed(1)}, ${bare.y.toFixed(1)})`
			);
	}

	const marks = all.flatMap(({ id, d }) => d.markings.map((m) => ({ m, who: id })));
	// Lines whose boxes are apart can't cross; on a whole city that skips
	// nearly every pair.
	const boxes = marks.map(({ m }) => bounds(m.line));
	for (let i = 0; i < marks.length; i++) {
		for (let k = i + 1; k < marks.length; k++) {
			if (!overlaps(boxes[i], boxes[k])) continue;
			const p = marks[i].m.line;
			const q = marks[k].m.line;
			let hit = false;
			for (let a = 1; a < p.length && !hit; a++) {
				for (let b = 1; b < q.length && !hit; b++) {
					if (segmentsCross(p[a - 1], p[a], q[b - 1], q[b])) hit = true;
				}
			}
			if (hit) out.push(`lines cross: ${marks[i].who} and ${marks[k].who}`);
		}
	}

	const covered = union([...surface, ...raised, ...pavement]).map((path) => ({
		path,
		box: bounds(fromPath(path))
	}));
	for (const { id, d } of nodes) {
		for (const m of d.outline.mouths) {
			const mouth = bounds(m.line);
			const local = covered
				.filter(({ box }) => overlaps(mouth, box, MOUTH_PROBE + 0.001))
				.map(({ path }) => path);
			for (let k = 1; k < m.line.length; k++) {
				const a = m.line[k - 1];
				const b = m.line[k];
				// Steps along a carriageway's side run along the road: skip them.
				const dx = b.x - a.x;
				const dy = b.y - a.y;
				if (Math.abs(dx * m.out.x + dy * m.out.y) > 0.5 * Math.hypot(dx, dy)) continue;
				for (let f = 0.1; f <= 0.91; f += 0.2) {
					const p = { x: a.x + dx * f, y: a.y + dy * f };
					for (const s of [-MOUTH_PROBE, MOUTH_PROBE]) {
						const q = offsetPoint(p, m.out, s);
						if (!inside(local, q))
							out.push(`hole at ${id} ${m.end} (${q.x.toFixed(1)}, ${q.y.toFixed(1)})`);
					}
				}
			}
		}
	}

	for (const { id, d } of nodes) {
		const own = new Set(
			d.surfaces
				.flatMap((s) => ('left' in s.shape ? [...s.shape.left, ...s.shape.right] : s.shape.flat()))
				.map((p) => `${p.x},${p.y}`)
		);
		const edges = d.surfaces.flatMap((s) =>
			'left' in s.shape
				? [s.shape.left, s.shape.right, [s.shape.left[0], s.shape.right[0]]]
				: s.shape.map((ring) => [...ring, ring[0]])
		);
		const onEdge = (p: Pt) => edges.some((line) => offLine(p, line) < 0.002);
		for (const m of d.outline.mouths) {
			const end = d.ends.find((e) => e.key === m.end);
			const road = end && scene.road(end.ref.road);
			if (!end || !road) continue;
			const k = end.ref.end === 'start' ? 0 : road.along.length - 1;
			for (const p of road.edges.map((edge) => edge[k]))
				if (offLine(p, m.line) < 0.05 && onEdge(p) && !own.has(`${p.x},${p.y}`))
					out.push(`seam open: ${id} ${m.end} (${p.x.toFixed(2)}, ${p.y.toFixed(2)})`);
		}
	}

	for (const j of place.junctions) {
		const d = scene.node(j.id)!;
		const own = (role: string) =>
			new Set(
				d.surfaces
					.filter((s) => s.role === role)
					.flatMap((s) =>
						'left' in s.shape ? [...s.shape.left, ...s.shape.right] : s.shape.flat()
					)
					.map((p) => `${p.x},${p.y}`)
			);
		const mine = { walk: own('walk'), verge: own('verge') };
		for (const ref of j.connections.flatMap((c) => (c.corner ? [c.from, c.to] : []))) {
			const road = scene.road(ref.road);
			const k = road?.lanes.findIndex((l) => l.lane.id === ref.lane) ?? -1;
			if (!road || k < 0) continue;
			const i = ref.end === 'start' ? 0 : road.along.length - 1;
			const lanes = road.lanes.map((l) => l.lane);
			const toCurb = lanes.slice(k + 1).some(isRoadway) ? 1 : -1;
			const lane = (m: number, role: 'walk' | 'verge') =>
				[road.edges[m][i], road.edges[m + 1][i]].map((p) => ({ p, role }));
			const points = lane(k, 'walk');
			for (let m = k + toCurb; lanes[m] && !isRoadway(lanes[m]); m += toCurb)
				if (road.surfaces.some((s) => s.role === 'verge' && s.lane?.lane === lanes[m].id))
					points.push(...lane(m, 'verge'));
			for (const { p, role } of points)
				if (!mine[role].has(`${p.x},${p.y}`))
					out.push(
						`${role} seam open: ${j.id} ${ref.road}:${ref.end} (${p.x.toFixed(2)}, ${p.y.toFixed(2)})`
					);
		}
	}

	// Narrow seams disappear in a raster comparison. Closing the ground
	// exposes them as long slivers, distinct from fillets and grid noise.
	const footprint = (d: Description) => [
		...d.surfaces.flatMap(shapeOf),
		...d.crossings.flatMap((c) => c.runs.flatMap((run) => run.rings.map(toPath)))
	];
	for (const { id, d } of nodes) {
		const near = footprint(d);
		const roadsHere = d.ends.flatMap((e) => {
			const road = scene.road(e.ref.road);
			return road ? footprint(road) : [];
		});
		const whole = union([...near, ...roadsHere]);
		if (near.length) {
			const { x0, x1, y0, y1 } = bounds(near.flatMap(fromPath));
			const box = (grow: number) => [
				toPath([
					{ x: x0 - grow, y: y0 - grow },
					{ x: x1 + grow, y: y0 - grow },
					{ x: x1 + grow, y: y1 + grow },
					{ x: x0 - grow, y: y1 + grow }
				])
			];
			const ground = intersect(whole, box(1));
			const filled = subtract(intersect(close(ground, CRACK), box(0.9)), offset(ground, 0.002));
			for (const ring of filled) {
				const pts = fromPath(ring);
				const half = perimeter(ring) / 2;
				if (half >= 0.5 && Math.abs(area(ring)) / half <= 0.03)
					out.push(
						`crack at ${id} (${pts[0].x.toFixed(1)}, ${pts[0].y.toFixed(1)}) ${half.toFixed(1)} m long`
					);
			}
		}
		if (!d.outline.rings.length) continue;
		const bare = subtract(d.outline.rings.map(toPath), whole);
		for (const ring of bare) {
			if (area(ring) <= 0) continue;
			const a = bare
				.filter((hole) => area(hole) < 0 && inside([ring], fromPath(hole)[0]))
				.reduce((left, hole) => left + area(hole), area(ring));
			const half = perimeter(ring) / 2;
			if (half >= 0.5 && a / half >= 0.003) {
				const p = fromPath(ring)[0];
				out.push(
					`crack inside ${id} (${p.x.toFixed(1)}, ${p.y.toFixed(1)}) ${half.toFixed(1)} m long`
				);
			}
		}
	}

	// Measure visible corners after filtering sub-8 cm seams. Ignore cuts made by crossing edges.
	const walks = subtract(sidewalks, surface);
	const beside = offset(bodies, 0.1);
	for (const ring of offsetBlocks(walks, 0.04, -0.08, 0.04)) {
		// A speck too small to see isn't a spike.
		if (Math.abs(area(ring)) < 0.05) continue;
		const tip = spike(ring, (p) => !inside(beside, p));
		if (tip) out.push(`sidewalk spike at (${tip.x.toFixed(1)}, ${tip.y.toFixed(1)})`);
	}

	for (const { id, d } of roads) {
		d.crossings.forEach((c, k) => {
			const rings = union(c.body.map(toPath));
			if (rings.length === 0) return;
			const sign = Math.sign(
				area(rings.reduce((a, b) => (Math.abs(area(b)) > Math.abs(area(a)) ? b : a)))
			);
			const holes = rings.filter((r) => Math.sign(area(r)) !== sign && Math.abs(area(r)) > 0.05);
			const pieces = rings.filter((r) => Math.sign(area(r)) === sign && Math.abs(area(r)) > 0.05);
			if (holes.length) out.push(`crossing with a hole: ${id} #${k}`);
			if (pieces.length > 1) out.push(`crossing split: ${id} #${k}`);
		});
	}

	for (const { id, d } of roads) {
		const length = d.path.length;
		const near = (s: number) =>
			s <= d.cut.start.paint + LINE_END || s >= length - d.cut.end.paint - LINE_END;
		const crossed = (s: number) =>
			d.crossings.some((c) => {
				const along = c.body.flat().map((q) => projectAlong(d.path, q));
				return s >= Math.min(...along) - LINE_END && s <= Math.max(...along) + LINE_END;
			}) ||
			(d.signs ?? []).some(
				(g) => 'a' in g && Math.abs(projectAlong(d.path, g.a) - s) < 0.5 + LINE_END
			);
		for (const m of d.markings) {
			// A line closed round a median with a nose at either end has none.
			const [first, last] = [m.line[0], m.line[m.line.length - 1]];
			if (first && Math.hypot(first.x - last.x, first.y - last.y) < 1e-6) continue;
			for (const k of [0, m.line.length - 1]) {
				const p = m.line[k];
				if (!p) continue;
				const s = m.along[k];
				if (!near(s) && !crossed(s))
					out.push(
						`line ends mid-road: ${id} at ${s.toFixed(1)} m (${p.x.toFixed(1)}, ${p.y.toFixed(1)})`
					);
			}
		}
	}

	for (const { id, d } of all) {
		const rings = [
			...d.surfaces.flatMap((s) => [
				...('left' in s.shape ? [] : s.shape),
				...(s.bars?.rings ?? [])
			]),
			...d.crossings.flatMap((c) => [...c.body, ...c.runs.flatMap((r) => r.rings)]),
			...('outline' in d ? d.outline.rings : [])
		];
		if (rings.some((r) => signedArea(r) <= 0 || crossesItself(r, true)))
			out.push(`ring not simple: ${id}`);
		for (const s of d.surfaces)
			if ('left' in s.shape && folded(s.shape)) out.push(`ribbon inverted: ${id}`);
		for (const p of d.faults)
			out.push(`ring left with a hole: ${id} at (${p.x.toFixed(1)}, ${p.y.toFixed(1)})`);
	}

	// Overlapping surfaces on one layer flicker with draw order. Allow
	// clipping tolerance between pieces, but none inside a single mesh.
	const kindOf = (s: Surface) => `${s.role}|${s.material}`;
	const named = (a: string, b: string) => (a === b ? a : [a, b].sort().join(' and '));
	const twice = (rings: Pt[][]) => {
		const paths = rings.map(toPath);
		return sum(paths) - sum(union(paths));
	};
	const trianglesOf = ({ left, right }: Ribbon) =>
		left.slice(1).flatMap((_, k) => [
			[left[k], left[k + 1], right[k + 1]],
			[left[k], right[k + 1], right[k]]
		]);
	const grounds = all.map(({ id, d }) => {
		for (const s of d.surfaces)
			if (twice('left' in s.shape ? trianglesOf(s.shape) : s.shape) > TOL)
				out.push(`double cover: ${id} ${kindOf(s)} within one surface`);
		if (twice(d.crossings.flatMap((c) => c.runs.flatMap((r) => r.rings))) > TOL)
			out.push(`double cover: ${id} crossings`);
		const layers = new Map(
			[...Map.groupBy(d.surfaces, layerOf)].map(([layer, same]) => [
				layer,
				same.map((s) => ({ kind: kindOf(s), shape: offset(shapeOf(s), -0.02 - GROWN) }))
			])
		);
		for (const shapes of layers.values())
			for (let i = 0; i < shapes.length; i++)
				for (let k = i + 1; k < shapes.length; k++)
					if (sum(intersect(shapes[i].shape, shapes[k].shape)) > TOL)
						out.push(`double cover: ${id} ${named(shapes[i].kind, shapes[k].kind)}`);
		const pts = d.surfaces.flatMap((s) =>
			'left' in s.shape ? [...s.shape.left, ...s.shape.right] : s.shape.flat()
		);
		return {
			id,
			node: 'outline' in d,
			roads: 'outline' in d ? new Set(d.ends.map((e) => e.ref.road)) : null,
			layers,
			...bounds(pts)
		};
	});
	for (let i = 0; i < grounds.length; i++) {
		for (let k = i + 1; k < grounds.length; k++) {
			const [u, v] = [grounds[i], grounds[k]];
			const [node, road] = u.node ? [u, v] : [v, u];
			const between = u.node !== v.node;
			if (between && !node.roads?.has(road.id)) continue;
			if (!overlaps(u, v)) continue;
			for (const [layer, shapes] of u.layers) {
				const theirs = v.layers.get(layer) ?? [];
				for (const ka of new Set(shapes.map((s) => s.kind)))
					for (const kb of new Set(theirs.map((s) => s.kind))) {
						const shared = sum(
							intersect(
								shapes.filter((s) => s.kind === ka).flatMap((s) => s.shape),
								theirs.filter((s) => s.kind === kb).flatMap((s) => s.shape)
							)
						);
						if (shared > TOL)
							out.push(
								`double cover: ${u.id} and ${v.id} ${named(ka, kb)} ${shared.toFixed(2)} m²`
							);
					}
			}
		}
	}
	return out;
}

const SPIKE = (30 * Math.PI) / 180;
const LINE_END = 0.75;
const CRACK = 0.05;

function perimeter(ring: Path) {
	const pts = fromPath(ring);
	return pts.reduce((s, p, i) => {
		const q = pts[i ? i - 1 : pts.length - 1];
		return s + Math.hypot(p.x - q.x, p.y - q.y);
	}, 0);
}

function bandOf({ line, widths }: LanePath): Path {
	const side = (sign: number) =>
		line.map((p, i) => {
			const a = line[Math.max(0, i - 1)];
			const b = line[Math.min(line.length - 1, i + 1)];
			const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
			return offsetPoint(p, { x: -(b.y - a.y) / l, y: (b.x - a.x) / l }, (sign * widths[i]) / 2);
		});
	return toPath([...side(1), ...side(-1).reverse()]);
}

function offLine(p: Pt, line: Pt[]) {
	let best = Infinity;
	for (let i = 1; i < line.length; i++) {
		const [a, b] = [line[i - 1], line[i]];
		const [dx, dy] = [b.x - a.x, b.y - a.y];
		const f = Math.max(
			0,
			Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1))
		);
		best = Math.min(best, Math.hypot(a.x + dx * f - p.x, a.y + dy * f - p.y));
	}
	return best;
}

function spike(ring: Path, counts: (p: Pt) => boolean) {
	const pts = fromPath(ring);
	const n = pts.length;
	if (n < 3) return null;
	const orient = Math.sign(area(ring));
	const away = (i: number, step: number) => {
		let run = 0;
		let k = i;
		for (let guard = 0; guard < n; guard++) {
			const next = (k + step + n) % n;
			run += Math.hypot(pts[next].x - pts[k].x, pts[next].y - pts[k].y);
			k = next;
			if (run >= 0.3) return pts[k];
		}
		return pts[k];
	};
	for (let i = 0; i < n; i++) {
		const p = pts[i];
		const a = away(i, -1);
		const b = away(i, 1);
		const u = { x: a.x - p.x, y: a.y - p.y };
		const v = { x: b.x - p.x, y: b.y - p.y };
		const lu = Math.hypot(u.x, u.y);
		const lv = Math.hypot(v.x, v.y);
		if (lu < 0.2 || lv < 0.2) continue;
		const angle = Math.acos(Math.max(-1, Math.min(1, (u.x * v.x + u.y * v.y) / (lu * lv))));
		// Convex for the ring's own winding: the turn from (p - a) to (b - p).
		const turn = (p.x - a.x) * (b.y - p.y) - (p.y - a.y) * (b.x - p.x);
		if (angle < SPIKE && Math.sign(turn) === orient && counts(p)) return p;
	}
	return null;
}
