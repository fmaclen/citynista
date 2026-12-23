import * as THREE from 'three';
import { Earcut } from 'three/src/extras/Earcut.js';
import { CLEARANCE, nodeHeight } from '../core/elevation';
import type { Graph, Segment } from '../core/graph';
import { nearest, station } from '../geometry/alignment';
import { bounds, type Box } from '../geometry/bounds';
import { nearby } from '../modes/draw-index';
import { area, fromPath, inset, toPath, union } from '../road-model/clip';
import { densify, nearEnd } from '../road-model/corners';
import type { Description, NodeDescription, RoadDescription } from '../road-model/description';
import type { Drawing, Preview } from '../road-model/drawing';
import { dist, dot, mix, offsetPoint, frameAt, neg } from '../road-model/geometry';
import type { Pt, Road } from '../road-model/model';
import { finish, SUN } from './materials';
import { COLOURS } from './road-palette';
import { followGrade, type SurfaceProfile } from './surface-profile';

const PAVING = 0.07;
const DEPTH = 0.85;
const BANK = 1.5;
const RAIL = 0.72;
const SPAN = 28;
// From the middle of a pier to the nearest traffic.
const PIER_ROOM = 1.4;
const threshold = CLEARANCE + PAVING;

type Rim = { edge: Pt; inside: Pt };
type BankEnd = { edge: Pt; foot: Pt };
type Vertex = [number, number, number];
const at = (p: Pt, h: number): Vertex => [p.x, h, p.y];
type Clearance = (p: Pt, bank?: true | Pt) => number;

function bankFoot(edge: Pt, out: Pt, h: number, clearance: Clearance) {
	const run = BANK * Math.max(0, h - PAVING);
	return offsetPoint(edge, out, Math.min(run, clearance(edge, out)));
}

// Shadows are looked up a little way out along each face's normal. Faces here
// are wound either way, so point them all at the sun they are shaded from.
function sunward(geometry: THREE.BufferGeometry) {
	geometry.computeVertexNormals();
	const normals = geometry.getAttribute('normal');
	const n = new THREE.Vector3();
	for (let i = 0; i < normals.count; i++) {
		n.fromBufferAttribute(normals, i);
		if (n.dot(SUN) < 0) normals.setXYZ(i, -n.x, -n.y, -n.z);
	}
}

class Structure {
	concrete: number[] = [];
	grass: number[] = [];
	slopes: number[] = [];

	quad(a: Vertex, b: Vertex, c: Vertex, d: Vertex) {
		this.concrete.push(...a, ...b, ...c, ...a, ...c, ...d);
	}

	// Banks are lit by the way they face, not strip by strip, so one that is
	// squeezed in beside another road still reads as a single slope.
	bank(a: Pt, h: number, b: Pt, k: number, footB: Pt, footA: Pt, outA: Pt, outB = outA) {
		const slope = ({ x, y }: Pt): Vertex => {
			const length = Math.hypot(x, y, BANK) || 1;
			return [x / length, BANK / length, y / length];
		};
		const p = [at(a, h), slope(outA)],
			q = [at(b, k), slope(outB)],
			r = [at(footB, 0), slope(outB)],
			s = [at(footA, 0), slope(outA)];
		for (const [one, two, three] of [
			[p, q, r],
			[p, r, s]
		]) {
			// Wind every face upwards, or it is lit from below.
			const [u, v, w] = [one[0], two[0], three[0]];
			const up = (v[2] - u[2]) * (w[0] - u[0]) - (v[0] - u[0]) * (w[2] - u[2]);
			for (const [vertex, normal] of up < 0 ? [one, three, two] : [one, two, three]) {
				this.grass.push(...vertex);
				this.slopes.push(...normal);
			}
		}
	}

	bridgeEdge(a: Rim, b: Rim, h: number, k: number) {
		this.wall(a.edge, b.edge, h, k);
		const u = h + RAIL,
			v = k + RAIL;
		this.quad(at(a.edge, h), at(b.edge, k), at(b.edge, v), at(a.edge, u));
		this.quad(at(a.inside, h), at(b.inside, k), at(b.inside, v), at(a.inside, u));
		this.quad(at(a.edge, u), at(b.edge, v), at(b.inside, v), at(a.inside, u));
	}

	railEnd(a: Rim, h: number) {
		this.quad(at(a.edge, h), at(a.inside, h), at(a.inside, h + RAIL), at(a.edge, h + RAIL));
	}

	abutment(a: BankEnd, b: BankEnd, h: number) {
		if (h <= PAVING) return;
		// Stop at the underside of the slab. Only the two exposed wings
		// reach the road surface, so the wall can't show through the deck.
		const top = Math.max(0, h - DEPTH);
		this.quad(at(a.foot, 0), at(b.foot, 0), at(b.edge, top), at(a.edge, top));
		for (const { edge, foot } of [a, b]) {
			this.concrete.push(...at(foot, 0), ...at(edge, top), ...at(edge, h));
		}
	}

	wall(a: Pt, b: Pt, h: number, k: number) {
		this.quad(at(a, h), at(b, k), at(b, k - DEPTH), at(a, h - DEPTH));
	}
}

function junction(
	model: Structure,
	node: NodeDescription,
	level: number,
	clearance: Clearance,
	profile?: SurfaceProfile
) {
	const onBridge = level >= CLEARANCE;
	const height = ({ x, y }: Pt) => PAVING + (profile?.height(x, y) ?? level);
	// The asphalt outline can stop at the curb. Carry sidewalks and verges too.
	const paths = node.surfaces.flatMap(({ shape }) =>
		'left' in shape
			? [toPath([...shape.left, ...shape.right.slice().reverse()])]
			: shape.map(toPath)
	);
	// Where a crosswalk continues over an approach, carry the structure
	// through the landing. Its outside edge is the only place for a wall.
	const mouths = node.ends.map((end) => {
		const depth = node.cuts.get(end.key)?.landing;
		if (!depth) return end.frame;
		paths.push(...nearEnd(end, depth, () => true));
		const path = end.road.path;
		const start = end.ref.end === 'start';
		const frame = frameAt(path, start ? depth : path.length - depth);
		return { p: frame.p, n: frame.n, out: start ? frame.t : neg(frame.t) };
	});
	// Millimetre rounding leaves tiny slits between paving and sidewalks.
	// Seal them before extruding so they cannot become fences inside a lane.
	const outside = inset(inset(union(paths), -0.004), 0.004);
	for (const path of outside) {
		if (area(path) <= 0) continue;
		const outline = fromPath(path);
		const ring = profile ? densify([...outline, outline[0]], 2).slice(0, -1) : outline;
		const edges = ring.map((a, i) => {
			const b = ring[(i + 1) % ring.length];
			const mouth = mouths.find((frame) => {
				const onCut = (p: Pt) => Math.abs(dot(frame.out, p) - dot(frame.out, frame.p)) < 0.003;
				return onCut(a) && onCut(b);
			});
			const len = dist(a, b) || 1;
			return { mouth, out: { x: (b.y - a.y) / len, y: (a.x - b.x) / len } };
		});
		const rims = ring.map((edge, i) => {
			const before = edges[(i + ring.length - 1) % ring.length],
				after = edges[i];
			const mouth = before.mouth ?? after.mouth;
			let out = mix(before.out, after.out, 0.5);
			if (mouth) {
				const side = before.mouth ? after.out : before.out;
				out = dot(side, mouth.n) < 0 ? neg(mouth.n) : mouth.n;
			} else {
				// Mitre the rail so its inner face has a constant width through corners.
				const scale = Math.max(0.5, dot(out, out));
				out = { x: out.x / scale, y: out.y / scale };
			}
			const h = height(edge);
			const foot = h <= threshold ? bankFoot(edge, out, h, clearance) : edge;
			return { edge, h, foot, out, inside: offsetPoint(edge, out, -0.24) };
		});
		// Leave the space under a raised intersection open to the road below.
		const open = onBridge && mouths.length > 2;
		const cuts: { point: BankEnd; entering: boolean }[] = [];
		for (const [i, a] of rims.entries()) {
			if (edges[i].mouth) continue;
			const b = rims[(i + 1) % ring.length];
			const low = a.h < threshold,
				nextLow = b.h < threshold;
			if (open || (!low && !nextLow)) {
				model.bridgeEdge(a, b, a.h, b.h);
				continue;
			}
			let start = a,
				end = b;
			if (low !== nextLow) {
				const f = (threshold - a.h) / (b.h - a.h);
				const edge = mix(a.edge, b.edge, f);
				const out = mix(a.out, b.out, f);
				const cut = {
					edge,
					out,
					foot: bankFoot(edge, out, threshold, clearance),
					h: threshold,
					inside: mix(a.inside, b.inside, f)
				};
				if (low) {
					end = cut;
					model.bridgeEdge(cut, b, threshold, b.h);
				} else {
					start = cut;
					model.bridgeEdge(a, cut, a.h, threshold);
				}
				model.railEnd(cut, threshold);
				cuts.push({ point: cut, entering: nextLow });
			}
			model.bank(start.edge, start.h, end.edge, end.h, end.foot, start.foot, start.out, end.out);
		}
		// Connect the two sides of each approach where its fill ends.
		for (const [i, cut] of cuts.entries()) {
			if (cut.entering === onBridge)
				model.abutment(cut.point, cuts[(i + 1) % cuts.length].point, threshold);
		}
		if (!onBridge && !rims.some((rim) => rim.h >= threshold)) continue;
		const indices = Earcut.triangulate(
			outline.flatMap(({ x, y }) => [x, y]),
			[]
		);
		const tris = profile
			? followGrade(
					indices.flatMap((i) => [outline[i].x, outline[i].y]),
					profile
				)
			: indices.flatMap((i) => at(outline[i], level));
		for (let i = 0; i < tris.length; i += 3) {
			const p = { x: tris[i], y: tris[i + 2] },
				h = tris[i + 1] + PAVING;
			model.concrete.push(...at(p, h - DEPTH));
		}
	}
}

function section(left: Pt, right: Pt, h: number, clearance: Clearance) {
	const width = dist(left, right) || 1;
	const n = { x: (right.x - left.x) / width, y: (right.y - left.y) / width };
	const centre = mix(left, right, 0.5);
	const side = (dir: number) => {
		const edge = dir === -1 ? left : right;
		const foot = h <= threshold ? bankFoot(edge, dir === -1 ? neg(n) : n, h, clearance) : edge;
		const inside = offsetPoint(edge, n, -dir * Math.min(0.24, width / 10));
		return { edge, foot, inside };
	};
	return { centre, width, h, n, sides: [side(-1), side(1)] };
}

type Section = ReturnType<typeof section>;

function pier(model: Structure, s: Section) {
	const { centre, n, h, width } = s;
	const along = { x: n.y, y: -n.x };
	const ring = (w: number, l: number, y: number) =>
		[
			[-1, -1],
			[-1, 1],
			[1, 1],
			[1, -1]
		].map(([x, z]) => at(offsetPoint(offsetPoint(centre, n, w * x), along, l * z), y));
	const stem = Math.min(width * 0.18, 2);
	const bottom = ring(stem, 0.78, 0);
	const shoulder = ring(stem, 0.78, h - DEPTH - 0.95);
	const head = ring(width * 0.39, 1, h - DEPTH - 0.32);
	const top = ring(width * 0.39, 1, h - DEPTH + 0.08);
	for (let i = 0; i < 4; i++) {
		const j = (i + 1) % 4;
		model.quad(bottom[i], bottom[j], shoulder[j], shoulder[i]);
		model.quad(shoulder[i], shoulder[j], head[j], head[i]);
		model.quad(head[i], head[j], top[j], top[i]);
	}
}

type EndSupport = 'free' | 'junction' | 'bridge';
function roadBed(
	model: Structure,
	road: RoadDescription,
	elevation: (d: number) => number,
	atStart: EndSupport,
	atEnd: EndSupport,
	clearance: Clearance
) {
	const { edges, along, path } = road;
	if (!edges.length || !path.length) return;
	const left = edges[0],
		right = edges.at(-1)!;
	const sample = (d: number, k: number) => {
		const f = (d - along[k - 1]) / (along[k] - along[k - 1]);
		return section(
			mix(left[k - 1], left[k], f),
			mix(right[k - 1], right[k], f),
			PAVING + elevation(d),
			clearance
		);
	};
	const transition = (s: Section) => {
		model.abutment(s.sides[0], s.sides[1], s.h);
		for (const side of s.sides) model.railEnd(side, s.h);
	};
	const finish = (s: Section, kind: EndSupport, fill: boolean) => {
		if (kind === 'free') {
			const [a, b] = s.sides;
			if (fill) {
				if (s.h > PAVING) model.bank(a.edge, s.h, b.edge, s.h, b.foot, a.foot, { x: 0, y: 0 });
			} else {
				model.wall(a.edge, b.edge, s.h, s.h);
				for (const side of s.sides) model.railEnd(side, s.h);
			}
		} else if (fill && (kind === 'bridge' || s.h >= threshold)) transition(s);
	};
	const from = road.cut.start.landing ?? 0;
	const to = path.length - (road.cut.end.landing ?? 0);
	if (to <= from) return;
	const first = along.findIndex((d) => d > from);
	const start = sample(from, first);
	const reachesDeck =
		atStart === 'bridge' ||
		atEnd === 'bridge' ||
		Math.max(start.h, PAVING + elevation(path.length)) >= threshold;
	let filled: boolean | undefined;
	const span = (a: Section, b: Section) => {
		const h = a.h,
			t = b.h;
		const fill =
			(h + t) / 2 < threshold &&
			(!reachesDeck || clearance(mix(a.centre, b.centre, 0.5), true) > a.width / 2);
		// Close exposed fill only. A junction or the next low span carries
		// the same banks on through a shared mouth.
		if (filled === undefined) finish(a, atStart, fill);
		else if (filled !== fill) transition(a);
		for (const [j, from] of a.sides.entries()) {
			const to = b.sides[j];
			const p = from.edge,
				q = to.edge;
			if (fill) model.bank(p, h, q, t, to.foot, from.foot, j ? a.n : neg(a.n), j ? b.n : neg(b.n));
			else model.bridgeEdge(from, to, h, t);
		}
		if (!fill) {
			const [p, q] = a.sides.map((s) => s.edge),
				[r, s] = b.sides.map((s) => s.edge);
			model.quad(at(p, h - DEPTH), at(q, h - DEPTH), at(s, t - DEPTH), at(r, t - DEPTH));
		}
		filled = fill;
	};
	let prev = start;
	for (let i = first; i < along.length && along[i - 1] < to; i++) {
		const d = Math.min(to, along[i]);
		const here = sample(d, i);
		// Split exactly at the height of the bridge, even when it falls
		// between two rows or lands on the cut at an adjacent junction.
		const f = here.h === prev.h ? 0 : (threshold - prev.h) / (here.h - prev.h);
		if (f > 0 && f < 1) {
			const cut = section(
				mix(prev.sides[0].edge, here.sides[0].edge, f),
				mix(prev.sides[1].edge, here.sides[1].edge, f),
				threshold,
				clearance
			);
			span(prev, cut);
			span(cut, here);
		} else span(prev, here);
		prev = here;
	}
	if (filled !== undefined) finish(prev, atEnd, filled);

	const supportAt = (d: number) => {
		// Keep both ends of the pier cap clear of the abutment.
		if (
			elevation(Math.max(0, d - 1.5)) < CLEARANCE ||
			elevation(Math.min(path.length, d + 1.5)) < CLEARANCE
		)
			return;
		const support = sample(
			d,
			Math.max(
				1,
				along.findIndex((s) => s >= d)
			)
		);
		// Check the entire cap across the deck. A wide cap parallel to a
		// crossing can stand much closer than a circle around it suggests.
		const extent = support.width * 0.39;
		const steps = Math.ceil(extent);
		for (let j = -steps; j <= steps; j++) {
			const p = offsetPoint(support.centre, support.n, (extent * j) / steps);
			if (clearance(p) < PIER_ROOM) return;
		}
		return support;
	};
	// Evenly spaced, each moved along to the nearest free spot if its own is taken.
	const pitch = (to - from) / Math.ceil((to - from) / SPAN);
	for (let spot = from + pitch / 2; spot < to; spot += pitch) {
		let support = supportAt(spot);
		for (let by = 1; !support && by < 0.4 * pitch; by++)
			support = supportAt(spot + by) ?? supportAt(spot - by);
		if (support) pier(model, support);
	}
}

// The room round a spot in the median of a road, or nothing if it isn't in one.
function medianRoom(road: Road, segment: Segment, p: Pt, t: number) {
	const { point, normal } = station(segment, road.path.curve, t);
	const across = dot(p, normal) - dot(point, normal);
	let edge = -segment.totalWidth / 2;
	for (const [i, { role, width }] of segment.lanes.entries()) {
		const inside = role === 'buffer' && i > 0 && i < segment.lanes.length - 1;
		if (inside && across > edge && across < edge + width)
			return Math.min(across - edge, edge + width - across);
		edge += width;
	}
}

function footprint(road: Road, segment: Segment) {
	const { a, b, c } = road.path.curve;
	const pad =
		segment.totalWidth / 2 + Math.max(Math.abs(segment.offsetStart), Math.abs(segment.offsetEnd));
	const box = bounds([a, b, c ?? a]);
	return { x0: box.x0 - pad, y0: box.y0 - pad, x1: box.x1 + pad, y1: box.y1 + pad };
}

function endSupport(arms: number, height: number): EndSupport {
	return arms === 1 ? 'free' : arms > 2 && height >= CLEARANCE ? 'bridge' : 'junction';
}

function clearanceTo(graph: Graph, others: Road[], nodes: string[]): Clearance {
	return (p, bank) => {
		let room = Infinity;
		for (const r of others) {
			const other = graph.segments.get(r.id)!;
			const joinedStart = nodes.includes(other.startNodeId);
			const joinedEnd = nodes.includes(other.endNodeId);
			if (bank && (joinedStart || joinedEnd || (r.elevated && !r.sloped))) continue;
			const hit = nearest(r.path.curve, p.x, p.y, other);
			// A continuing road shares the end face of this structure.
			if ((hit.t === 0 && joinedStart) || (hit.t === 1 && joinedEnd)) continue;
			const gap = hit.distance - other.totalWidth / 2;
			if (bank && bank !== true) {
				// Only the component pointing at the other road consumes clearance.
				// A highway crossing the deck shouldn't pinch the banks alongside it.
				const towards = (dot(hit, bank) - dot(p, bank)) / (hit.distance || 1);
				if (towards > 0) room = Math.min(room, Math.max(0, gap - 0.1) / towards);
			} else room = Math.min(room, (gap < 0 && medianRoom(r, other, p, hit.t)) || gap);
		}
		return room;
	};
}

type Piece = { inputs: unknown[]; meshes: THREE.Mesh[] };

export class SupportRenderer {
	private pieces = new Map<string, Piece>();
	private materials = (['concrete', 'grass'] as const).map((name) =>
		finish(
			new THREE.MeshLambertMaterial({
				name,
				color: COLOURS[name],
				side: THREE.DoubleSide,
				flatShading: name === 'concrete'
			}),
			name
		)
	);

	constructor(private parent: THREE.Group) {}

	update(
		graph: Graph,
		scene: Drawing,
		opacity = 1,
		only?: Preview,
		profiles?: ReadonlyMap<Description, SurfaceProfile>
	) {
		for (const material of this.materials) {
			material.transparent = opacity < 1;
			material.opacity = opacity;
		}
		const live = new Set<string>();
		let search: ReturnType<typeof nearby<Road>> | undefined;
		const neighbours = ({ x0, x1, y0, y1 }: Box, pad = 0) => {
			search ??= nearby(scene.roadsById.values(), (r) => footprint(r, graph.segments.get(r.id)!));
			const buffer = CLEARANCE * BANK + 1 + pad;
			return search((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2 + buffer, (y1 - y0) / 2 + buffer);
		};
		for (const road of scene.place.roads) {
			const drawn = scene.road(road.id);
			if (!drawn) continue;
			const segment = graph.segments.get(road.id)!;
			const a = graph.nodes.get(segment.startNodeId)!,
				b = graph.nodes.get(segment.endNodeId)!;
			const start = nodeHeight(graph, a),
				end = nodeHeight(graph, b);
			const profile = profiles?.get(drawn);
			if (!start && !end && !profile) continue;
			const others = neighbours(footprint(road, segment)).filter((r) => r !== road);
			const id = 'road:' + road.id;
			live.add(id);
			const atStart = endSupport(a.connectedSegments.length, start);
			const atEnd = endSupport(b.connectedSegments.length, end);
			this.place(id, [drawn, start, end, atStart, atEnd, profile?.key, ...others], (model) => {
				roadBed(
					model,
					drawn,
					profile?.along ?? ((d) => start + ((end - start) * d) / drawn.path.length),
					atStart,
					atEnd,
					clearanceTo(graph, others, [a.id, b.id])
				);
			});
		}
		for (const j of scene.place.junctions) {
			if (only && !j.members.some((id) => only.nodes.has(id))) continue;
			const node = graph.nodes.get(j.members[0]);
			const h = node ? nodeHeight(graph, node) : 0;
			const drawn = scene.node(j.id);
			if (!drawn) continue;
			const profile = profiles?.get(drawn);
			if (!h && !profile) continue;
			const id = 'junction:' + j.id;
			live.add(id);
			const pad = Math.max(
				...drawn.ends.map(
					({ frame, key }) =>
						Math.max(Math.abs(frame.spans[0].left), Math.abs(frame.spans.at(-1)!.right)) +
						(drawn.cuts.get(key)?.landing ?? 0)
				)
			);
			const others = neighbours(bounds(drawn.ends.map((end) => end.frame.p)), pad);
			this.place(id, [drawn, h, profile?.key, ...others], (model) =>
				junction(model, drawn, h, clearanceTo(graph, others, j.members), profile)
			);
		}
		for (const key of this.pieces.keys()) if (!live.has(key)) this.remove(key);
	}

	private place(id: string, inputs: unknown[], build: (model: Structure) => void) {
		const existing = this.pieces.get(id);
		if (
			existing &&
			existing.inputs.length === inputs.length &&
			existing.inputs.every((v, i) => v === inputs[i])
		)
			return;
		this.remove(id);
		const model = new Structure();
		build(model);
		const meshes = [];
		for (const material of this.materials) {
			const positions = model[material.name as 'concrete' | 'grass'];
			if (!positions.length) continue;
			const geometry = new THREE.BufferGeometry();
			geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
			if (positions === model.grass)
				geometry.setAttribute('normal', new THREE.Float32BufferAttribute(model.slopes, 3));
			else sunward(geometry);
			const mesh = new THREE.Mesh(geometry, material);
			mesh.receiveShadow = !material.transparent;
			// A bank is already shaded by its slope. Casting too would draw a line
			// at every seam between two of them.
			mesh.castShadow = mesh.receiveShadow && positions !== model.grass;
			this.parent.add(mesh);
			meshes.push(mesh);
		}
		this.pieces.set(id, { inputs, meshes });
	}

	private remove(id: string) {
		for (const mesh of this.pieces.get(id)?.meshes ?? []) {
			mesh.removeFromParent();
			mesh.geometry.dispose();
		}
		this.pieces.delete(id);
	}

	clear() {
		for (const id of this.pieces.keys()) this.remove(id);
	}

	destroy() {
		this.clear();
		for (const material of this.materials) material.dispose();
	}
}
