import * as THREE from 'three';
import { Earcut } from 'three/src/extras/Earcut.js';
import type { Scenery } from '../core/types';
import { bounds } from '../geometry/bounds';
import {
	area,
	fromPath,
	inside,
	offset,
	subtract,
	toPath,
	union,
	type Paths
} from '../road-model/clip';
import { offsetPoint } from '../road-model/geometry';
import type { Pt } from '../road-model/model';
import { Region } from './land';
import { finish, strokeOf, Surface } from './materials';
import { paintPitch } from './pitches';
import { PAVED, SCENE } from './road-palette';

// Paving comes cut to these squares, so no piece reaches far out of view.
export const TILE = 800;
export const STALL = { wide: 2.7, deep: 5.3 };
const STALL_LINE = 0.12;
// How far the ground takes to turn from paving into grass, and into a wood.
const EDGE = 0.35;
const WOOD_EDGE = 6;
const COPING = 0.35;
const POOL_WALL = 1.1;
// The painted ground goes down first, in this order. Roads follow and cover it.
const enum Order {
	Woods = -70,
	Paving = -60,
	Marks = -50
}

export const ringOf = (flat: number[]): Pt[] =>
	Array.from({ length: flat.length / 2 }, (_, i) => ({ x: flat[2 * i], y: flat[2 * i + 1] }));

// The ground a row of stalls takes up.
export function stallRing(row: number[]): Pt[] {
	const [a, b] = ringOf(row);
	const long = Math.hypot(b.x - a.x, b.y - a.y);
	const out = { x: -(b.y - a.y) / long, y: (b.x - a.x) / long };
	return [a, b, offsetPoint(b, out, STALL.deep), offsetPoint(a, out, STALL.deep)];
}

function stallLines(row: number[]): [Pt, Pt][] {
	const [a, b, c, d] = stallRing(row);
	const count = Math.round(Math.hypot(b.x - a.x, b.y - a.y) / STALL.wide);
	const at = (p: Pt, q: Pt, f: number) => ({ x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f });
	return Array.from({ length: count + 1 }, (_, i) => [at(a, b, i / count), at(d, c, i / count)]);
}

// Each outline with the holes that lie in it.
export function shapesOf(paths: Paths): Pt[][][] {
	const holes = paths.filter((path) => area(path) < 0).map(fromPath);
	return paths
		.filter((path) => area(path) > 0)
		.map((path) => [fromPath(path), ...holes.filter((hole) => inside([path], hole[0]))]);
}

const isSeam = (a: Pt, b: Pt) =>
	(a.x === b.x && a.x % TILE === 0) || (a.y === b.y && a.y % TILE === 0);

const channels = new Map<string, number[]>();
function rgb(colour: string) {
	let known = channels.get(colour);
	if (!known) {
		const { r, g, b } = new THREE.Color(colour);
		channels.set(colour, (known = [r * 255, g * 255, b * 255]));
	}
	return known;
}

// One mesh of flat shapes, each laid over those before it.
class Sheet {
	private position: number[] = [];
	private color: number[] = [];
	private surface: number[] = [];
	private index: number[] = [];
	// The first corner of each line, with what all four carry.
	private strokes: [number, number[]][] = [];

	private corner({ x, y }: Pt, colour: number[], alpha: number, surface: Surface) {
		this.position.push(x, 0, y);
		this.color.push(colour[0], colour[1], colour[2], alpha * 255);
		return this.surface.push(surface) - 1;
	}

	// A shape with its holes, fading out over `soft` metres beyond its edge.
	fill(rings: Pt[][], colour: string, surface: Surface, soft: number) {
		const paint = rgb(colour);
		const flat = rings.flat().flatMap(({ x, y }) => [x, y]);
		let count = 0;
		const holes = rings.map((ring) => (count += ring.length)).slice(0, -1);
		const first = this.surface.length;
		for (const ring of rings) for (const p of ring) this.corner(p, paint, 1, surface);
		for (const i of Earcut.triangulate(flat, holes)) this.index.push(first + i);
		if (soft)
			for (const [i, ring] of rings.entries()) this.band(ring, i ? -soft : soft, colour, surface);
	}

	// A strip along a ring, `reach` metres outward, or inward if that is negative.
	band(ring: Pt[], reach: number, colour: string, surface: Surface, from = 1, to = 0) {
		const paint = rgb(colour);
		const n = ring.length;
		const side = Math.sign(
			ring.reduce((sum, p, i) => {
				const q = ring[(i + 1) % n];
				return sum + p.x * q.y - q.x * p.y;
			}, 0)
		);
		const normals = ring.map((p, i) => {
			const q = ring[(i + 1) % n];
			const long = Math.hypot(q.x - p.x, q.y - p.y) || 1;
			return { x: (side * (q.y - p.y)) / long, y: (-side * (q.x - p.x)) / long };
		});
		const seam = ring.map((p, i) => isSeam(p, ring[(i + 1) % n]));
		const pairs = ring.map((p, i) => {
			const before = (i + n - 1) % n;
			// Run straight out at a seam, so the next tile's strip meets this one's.
			const [a, b] = [normals[seam[before] ? i : before], normals[seam[i] ? before : i]];
			const spread = Math.max(0.5, 1 + a.x * b.x + a.y * b.y);
			const far = offsetPoint(p, { x: a.x + b.x, y: a.y + b.y }, reach / spread);
			return [this.corner(p, paint, from, surface), this.corner(far, paint, to, surface)];
		});
		for (let i = 0; i < n; i++) {
			if (seam[i]) continue;
			const [[a, b], [d, c]] = [pairs[i], pairs[(i + 1) % n]];
			this.index.push(a, b, c, a, c, d);
		}
	}

	line(a: Pt, b: Pt, width: number) {
		const long = Math.hypot(b.x - a.x, b.y - a.y);
		if (!long) return;
		const n = { x: (-(b.y - a.y) * width) / (2 * long), y: ((b.x - a.x) * width) / (2 * long) };
		const paint = rgb(PAVED.line);
		const ring = [
			offsetPoint(a, n, 1),
			offsetPoint(b, n, 1),
			offsetPoint(b, n, -1),
			offsetPoint(a, n, -1)
		];
		const [i] = ring.map((p) => this.corner(p, paint, 0.85, Surface.Line));
		this.strokes.push([i, strokeOf(ring)]);
		this.index.push(i, i + 1, i + 2, i, i + 2, i + 3);
	}

	geometry() {
		const geometry = new THREE.BufferGeometry();
		geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.position, 3));
		geometry.setAttribute('color', new THREE.Uint8BufferAttribute(this.color, 4, true));
		geometry.setAttribute('surface', new THREE.Uint8BufferAttribute(this.surface, 1));
		if (this.strokes.length) {
			const strokes = new Float32Array(this.position.length);
			for (const [i, stroke] of this.strokes)
				for (let k = 0; k < 4; k++) strokes.set(stroke, 3 * (i + k));
			geometry.setAttribute('stroke', new THREE.BufferAttribute(strokes, 3));
		}
		return geometry.setIndex(this.index);
	}
}

// Car parks, drives, pools and courts: fixed scenery painted onto the ground.
export class PavingRenderer {
	readonly group = new THREE.Group();
	private paved: Region[] = [];
	// Drawn over the ground without asking or changing its depth, so the paint
	// never flickers against it or stands in front of anything.
	private material = finish(
		new THREE.MeshLambertMaterial({
			vertexColors: true,
			side: THREE.DoubleSide,
			flatShading: true,
			blending: THREE.CustomBlending,
			depthWrite: false,
			depthFunc: THREE.AlwaysDepth
		}),
		'mixed'
	);

	constructor(scene: THREE.Scene) {
		this.group.name = 'paving';
		scene.add(this.group);
	}

	update(scenery: Scenery | null) {
		this.empty();
		if (!scenery) return;
		const { parks, paving, stalls, pools, pitches } = scenery;
		const woods = new Sheet();
		for (const { wooded, rings } of parks) {
			if (!wooded) continue;
			const [outside, ...holes] = rings.map(toPath);
			for (const shape of shapesOf(offset(subtract([outside], holes), -WOOD_EDGE)))
				woods.fill(shape, SCENE.woods, Surface.Grass, WOOD_EDGE);
		}
		this.mesh(woods, Order.Woods);

		const [ground, marks] = [new Map<string, Sheet>(), new Map<string, Sheet>()];
		const at = (sheets: Map<string, Sheet>, { x, y }: Pt) => {
			const key = `${Math.floor(x / TILE)},${Math.floor(y / TILE)}`;
			let sheet = sheets.get(key);
			if (!sheet) sheets.set(key, (sheet = new Sheet()));
			return sheet;
		};
		const middle = (ring: Pt[]) => {
			const { x0, y0, x1, y1 } = bounds(ring);
			return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
		};
		for (const [pieces, colour, surface] of [
			[paving.concrete, PAVED.concrete, Surface.Concrete],
			[paving.asphalt, PAVED.lot, Surface.Asphalt]
		] as const) {
			const rings = pieces.map((piece) => piece.map(ringOf));
			for (const piece of rings) at(ground, middle(piece[0])).fill(piece, colour, surface, EDGE);
			this.paved.push(new Region(rings.flat()));
		}
		for (const row of stalls)
			for (const [a, b] of stallLines(row)) at(marks, a).line(a, b, STALL_LINE);
		const painted = pitches.map(paintPitch);
		for (const { areas } of painted)
			for (const { ring, colour, surface, soft } of areas)
				at(marks, middle(ring)).fill([ring], colour, surface, soft);
		for (const { lines } of painted)
			for (const { points, width } of lines)
				for (let i = 1; i < points.length; i++)
					at(marks, points[0]).line(points[i - 1], points[i], width);
		for (const ring of pools.map(ringOf)) {
			const sheet = at(marks, middle(ring));
			sheet.fill([ring], PAVED.pool, Surface.Water, 0);
			sheet.band(ring, -POOL_WALL, PAVED.deep, Surface.Water);
			sheet.band(ring, COPING, PAVED.coping, Surface.Concrete, 1, 1);
		}
		const courts = union(painted.map(({ areas }) => toPath(areas[0].ring)));
		this.paved.push(new Region(courts.map(fromPath)));
		for (const sheet of ground.values()) this.mesh(sheet, Order.Paving);
		for (const sheet of marks.values()) this.mesh(sheet, Order.Marks);
	}

	// Whether a spot is paved, or part of a pitch.
	covers = (p: Pt) => this.paved.some((region) => region.has(p));

	private mesh(sheet: Sheet, order: Order) {
		const mesh = new THREE.Mesh(sheet.geometry(), this.material);
		mesh.renderOrder = order;
		mesh.receiveShadow = true;
		// Scenery. The pointer reaches the road behind it.
		mesh.raycast = () => {};
		this.group.add(mesh);
	}

	private empty() {
		for (const mesh of this.group.children as THREE.Mesh[]) mesh.geometry.dispose();
		this.group.clear();
		this.paved = [];
	}

	destroy() {
		this.empty();
		this.group.removeFromParent();
		this.material.dispose();
	}
}
