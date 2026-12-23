import * as THREE from 'three';
import { Earcut } from 'three/src/extras/Earcut.js';
import { bounds, overlaps, type Box } from '../geometry/bounds';
import type { Building } from '../core/types';
import type { Drawing } from '../road-model/drawing';
import type { Pt } from '../road-model/model';
import { chance as chanceAt } from './chance';
import { grain } from './materials';
import { takeTiles } from './unfolding';

// The nearest spot on the edge of a street, if there is one.
export type Street = (p: Pt) => Pt | null;

const TILE = 400;
const CELL = 40;

const EAVES = 0.6;
const FASCIA = 0.2;
const PARAPET = 0.5;
const COPING = 0.3;
// Walls closer together than this become one, so a small jog in the plan
// doesn't put a sliver of roof on the house.
const JOG = 1.4;
// The share of a plan its rectangles may get wrong before it gets a flat roof.
const MISFIT = 0.12;
// Walls this close belong to one building, as far as the eye can tell.
const PARTY = 0.4;
// How far the soft shadow at the foot of a wall spreads.
const CONTACT = 1.7;
const CONTACT_SHADE = 0.42;
// Room for the bank beside a raised road.
const BANK_ROOM = 9;

const ROOFS = [
	'#c79d8a',
	'#b58876',
	'#9d8780',
	'#8b7976',
	'#6f6664',
	'#a69a8d',
	'#8f949a',
	'#a9a8a3',
	'#74787e',
	'#bfae9a',
	'#d8d3c8'
];
const WALLS = [
	'#ece7dc',
	'#e9e2d2',
	'#f0ede6',
	'#dfd3bd',
	'#d9cbb2',
	'#dcdcd6',
	'#cfd3d2',
	'#e8d3bd',
	'#d6dccb',
	'#cbd6da'
];
const TRIM = '#efece4';
const DECK = ['#cfcdc6', '#dad8d1', '#bfbeb8'];
const UNIT = '#c3c5c5';
const DRIVES = ['#c9c5ba', '#bdb8ad', '#d2b6a4', '#aeb0b1'];
// A garage door, and the drive that leads to it.
const GARAGE = { at: 3.6, wide: 5, wall: 11, least: 5.6 };
const DRIVE = { long: 42, short: 2 };
const SHRUBS = { apart: 1.35, out: 0.75, end: 0.7, door: 1.4, share: 0.8 };
const SHADE = '#2a2d25';

// What the shader draws on a face.
const enum Skin {
	Plain,
	House,
	Block,
	Tiles,
	Deck
}

const middleOf = ({ x0, y0, x1, y1 }: Box): Pt => ({ x: (x0 + x1) / 2, y: (y0 + y1) / 2 });

const chance = ({ x, y }: Pt, salt: number) =>
	chanceAt(Math.round(x * 10), Math.round(y * 10), salt);

const moved = (p: Pt, by: Pt, far: number) => ({ x: p.x + by.x * far, y: p.y + by.y * far });
// From a plan's own frame to the map, given the way the plan faces.
const turned = ({ x, y }: Pt, along: Pt) => ({
	x: x * along.x - y * along.y,
	y: x * along.y + y * along.x
});

const signedArea = (ring: Pt[]) =>
	ring.reduce((sum, p, i) => {
		const q = ring[(i + 1) % ring.length];
		return sum + (p.x * q.y - q.x * p.y) / 2;
	}, 0);

// The plan without repeated or needless corners, wound so that every edge has
// the outside at (-dy, dx).
function cleaned(b: Building): Pt[] {
	const ring: Pt[] = [];
	for (let i = 2; i < b.length; i += 2) ring.push({ x: b[i], y: b[i + 1] });
	for (let i = 0, sound = 0; sound < ring.length && ring.length > 2; ) {
		const n = ring.length;
		const [a, p, c] = [ring[(i + n - 1) % n], ring[i % n], ring[(i + 1) % n]];
		const long = Math.hypot(c.x - a.x, c.y - a.y);
		const off = Math.abs((c.x - a.x) * (p.y - a.y) - (c.y - a.y) * (p.x - a.x));
		if (Math.hypot(p.x - a.x, p.y - a.y) < 0.05 || off <= 0.12 * long) {
			ring.splice(i % n, 1);
			sound = 0;
		} else {
			i++;
			sound++;
		}
	}
	return signedArea(ring) > 0 ? ring.reverse() : ring;
}

function within(ring: Pt[], { x, y }: Pt) {
	let is = false;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		const [a, b] = [ring[i], ring[j]];
		if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) is = !is;
	}
	return is;
}

function crosses(a: Pt, b: Pt, c: Pt, d: Pt) {
	const side = (p: Pt, q: Pt, r: Pt) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
	return side(a, b, c) > 0 !== side(a, b, d) > 0 && side(c, d, a) > 0 !== side(c, d, b) > 0;
}

const meet = (a: Pt[], b: Pt[]) =>
	within(a, b[0]) ||
	within(b, a[0]) ||
	a.some((p, i) => b.some((q, j) => crosses(p, a[(i + 1) % a.length], q, b[(j + 1) % b.length])));

const gapTo = (ring: Pt[], p: Pt) =>
	ring.reduce((least, a, i) => {
		const b = ring[(i + 1) % ring.length];
		const [dx, dy] = [b.x - a.x, b.y - a.y];
		const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy);
		const f = Math.max(0, Math.min(1, t));
		return Math.min(least, Math.hypot(a.x + dx * f - p.x, a.y + dy * f - p.y));
	}, Infinity);

// Whether two buildings stand wall to wall.
const adjoin = (a: Pt[], b: Pt[]) =>
	[...a.filter((p) => gapTo(b, p) < PARTY), ...b.filter((p) => gapTo(a, p) < PARTY)].length > 1;

// One stretch of outside wall. `outA` and `outB` run along the mitres at its
// ends, a metre out from the wall.
interface Edge {
	a: Pt;
	b: Pt;
	n: Pt;
	outA: Pt;
	outB: Pt;
}

export interface Plan {
	// The way the house faces.
	along: Pt;
	// Overlapping rectangles in the plan's own frame. A hip roof on each makes
	// the roof of the whole.
	rects: Box[];
	edges: Edge[];
}

// The part of a ring between two lines across x, or across y.
function slab(ring: Pt[], axis: 'x' | 'y', lo: number, hi: number) {
	const cut = (pts: Pt[], keep: (v: number) => number) => {
		const out: Pt[] = [];
		for (let i = 0; i < pts.length; i++) {
			const p = pts[i],
				q = pts[(i + 1) % pts.length];
			const s = keep(p[axis]),
				t = keep(q[axis]);
			if (s >= 0) out.push(p);
			if (s >= 0 !== t >= 0) {
				const f = s / (s - t);
				out.push({ x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f });
			}
		}
		return out;
	};
	return cut(
		cut(ring, (v) => v - lo),
		(v) => hi - v
	);
}

// The lines the walls stand on, with near neighbours drawn together.
function wallLines(ring: Pt[], axis: 'x' | 'y') {
	const other = axis === 'x' ? 'y' : 'x';
	const walls = ring
		.map((p, i) => {
			const q = ring[(i + 1) % ring.length];
			const long = Math.abs(q[other] - p[other]);
			return { at: (p[axis] + q[axis]) / 2, long, lean: Math.abs(q[axis] - p[axis]) };
		})
		.filter(({ long, lean }) => lean < 0.25 * long)
		.sort((a, b) => a.at - b.at);
	const lines: { at: number; long: number }[] = [];
	for (const { at, long } of walls) {
		const last = lines.at(-1);
		if (last && at - last.at < JOG) {
			last.at = (last.at * last.long + at * long) / (last.long + long);
			last.long += long;
		} else lines.push({ at, long });
	}
	return lines.map((line) => line.at);
}

// Every rectangle of filled cells that can't grow, as [i0, j0, i1, j1].
function largest(filled: boolean[][], nx: number, ny: number) {
	const found: [number, number, number, number][] = [];
	const whole = (i0: number, i1: number, j: number) => {
		if (j < 0 || j >= ny) return false;
		for (let i = i0; i < i1; i++) if (!filled[j][i]) return false;
		return true;
	};
	for (let j0 = 0; j0 < ny; j0++) {
		const open = [...filled[j0]];
		for (let j1 = j0 + 1; j1 <= ny; j1++) {
			for (let i = 0; i < nx; i++) open[i] &&= filled[j1 - 1][i];
			for (let i0 = 0; i0 < nx; i0++) {
				if (!open[i0]) continue;
				let i1 = i0;
				while (open[i1]) i1++;
				if (!whole(i0, i1, j0 - 1) && !whole(i0, i1, j1)) found.push([i0, j0, i1, j1]);
				i0 = i1;
			}
		}
	}
	return found;
}

// Reads a plan as rectangles at right angles, or gives up on it.
export function fitPlan(ring: Pt[]): Plan | null {
	// Turning four times over brings all four walls of a rectangle into line.
	let [c4, s4] = [0, 0];
	for (const [i, p] of ring.entries()) {
		const q = ring[(i + 1) % ring.length];
		const turn = 4 * Math.atan2(q.y - p.y, q.x - p.x);
		const long = Math.hypot(q.x - p.x, q.y - p.y);
		c4 += long * Math.cos(turn);
		s4 += long * Math.sin(turn);
	}
	const angle = Math.atan2(s4, c4) / 4;
	const along = { x: Math.cos(angle), y: Math.sin(angle) };
	const local = ring.map((p) => turned(p, { x: along.x, y: -along.y }));
	const xs = wallLines(local, 'x'),
		ys = wallLines(local, 'y');
	const [nx, ny] = [xs.length - 1, ys.length - 1];
	if (nx < 1 || ny < 1) return null;

	const whole = Math.abs(signedArea(local));
	let [wrong, seen] = [0, 0];
	const filled = ys.slice(1).map((y1, j) => {
		const row = slab(local, 'y', ys[j], y1);
		return xs.slice(1).map((x1, i) => {
			const cell = (x1 - xs[i]) * (y1 - ys[j]);
			const covered = Math.abs(signedArea(slab(row, 'x', xs[i], x1)));
			seen += covered;
			const is = covered > cell / 2;
			wrong += is ? cell - covered : covered;
			return is;
		});
	});
	if (wrong + whole - seen > MISFIT * whole) return null;

	const edges: Edge[] = [];
	// Runs of cells with nothing beyond them, one row at a time, then one column.
	for (const upright of [false, true]) {
		const [across, deep, u, v] = upright ? [ny, nx, ys, xs] : [nx, ny, xs, ys];
		const at = (i: number, j: number) => !!(upright ? filled[i]?.[j] : filled[j]?.[i]);
		for (let j = 0; j < deep; j++)
			for (const side of [-1, 1])
				for (let i = 0; i < across; i++) {
					const bare = (k: number) => at(k, j) && !at(k, j + side);
					if (!bare(i)) continue;
					const from = i;
					while (bare(i + 1)) i++;
					// The wall turns outward where the cells carry on, and in where they stop.
					const [before, after] = [at(from - 1, j) ? 1 : -1, at(i + 1, j) ? -1 : 1];
					const line = v[side < 0 ? j : j + 1];
					const point = (p: number, q: number) =>
						turned(upright ? { x: q, y: p } : { x: p, y: q }, along);
					const ends = [
						{ p: point(u[from], line), out: point(before, side) },
						{ p: point(u[i + 1], line), out: point(after, side) }
					];
					if (side < 0 !== upright) ends.reverse();
					const [a, b] = ends;
					edges.push({ a: a.p, b: b.p, n: point(0, side), outA: a.out, outB: b.out });
				}
	}
	const rects = largest(filled, nx, ny).map(([i0, j0, i1, j1]) => ({
		x0: xs[i0],
		y0: ys[j0],
		x1: xs[i1],
		y1: ys[j1]
	}));
	return { along, rects, edges };
}

function edgesOf(ring: Pt[]): Edge[] {
	const normals = ring.map((p, i) => {
		const q = ring[(i + 1) % ring.length];
		const long = Math.hypot(q.x - p.x, q.y - p.y);
		return { x: (p.y - q.y) / long, y: (q.x - p.x) / long };
	});
	const mitres = ring.map((_, i) => {
		const n = normals[(i + ring.length - 1) % ring.length],
			m = normals[i];
		const spread = Math.max(0.5, 1 + n.x * m.x + n.y * m.y);
		return { x: (n.x + m.x) / spread, y: (n.y + m.y) / spread };
	});
	return ring.map((a, i) => {
		const j = (i + 1) % ring.length;
		return { a, b: ring[j], n: normals[i], outA: mitres[i], outB: mitres[j] };
	});
}

const channels = new Map<string, [number, number, number]>();
function rgb(colour: string) {
	let known = channels.get(colour);
	if (!known) {
		const { r, g, b } = new THREE.Color(colour);
		channels.set(colour, (known = [r * 255, g * 255, b * 255]));
	}
	return known;
}

// The buffers of one mesh while it is being built.
class Mould {
	count = 0;
	index: number[] = [];
	private position = new Float32Array(1024 * 3);
	// Four of each, though a normal needs three, so every corner starts on a word.
	private normal = new Int8Array(1024 * 4);
	private color = new Uint8Array(1024 * 4);
	private detail = new Int16Array(1024 * 4);
	private skin: number[] = [];
	private facing = { x: 0, y: 0, z: 0 };

	// What the next faces look like. `shade` lightens or darkens the colour.
	paint(colour: string, shade: number, skin: number) {
		const [r, g, b] = rgb(colour);
		this.skin = [
			Math.min(255, r * shade),
			Math.min(255, g * shade),
			Math.min(255, b * shade),
			skin
		];
	}

	face(x: number, y: number, z: number) {
		this.facing = { x: x * 127, y: y * 127, z: z * 127 };
	}

	// The shader reads four lengths off each corner, in centimetres.
	corner({ x, y }: Pt, height: number, p = 0, q = 0, r = 0, s = 0) {
		if (this.count * 4 === this.color.length) this.grow();
		const i = 3 * this.count,
			k = 4 * this.count++;
		const { position, normal, color, detail, facing, skin } = this;
		position[i] = x;
		position[i + 1] = height;
		position[i + 2] = y;
		normal[k] = facing.x;
		normal[k + 1] = facing.y;
		normal[k + 2] = facing.z;
		color[k] = skin[0];
		color[k + 1] = skin[1];
		color[k + 2] = skin[2];
		color[k + 3] = skin[3];
		detail[k] = p * 100;
		detail[k + 1] = q * 100;
		detail[k + 2] = r * 100;
		detail[k + 3] = s;
	}

	private grow() {
		const twice = <T extends Float32Array | Int8Array | Uint8Array | Int16Array>(from: T) => {
			const to = new (from.constructor as new (length: number) => T)(2 * from.length);
			to.set(from);
			return to;
		};
		this.position = twice(this.position);
		this.normal = twice(this.normal);
		this.color = twice(this.color);
		this.detail = twice(this.detail);
	}

	// Closes the last four corners into a face, or the last three.
	quad() {
		const k = this.count - 4;
		this.index.push(k, k + 1, k + 2, k, k + 2, k + 3);
	}

	triangle() {
		const k = this.count - 3;
		this.index.push(k, k + 1, k + 2);
	}

	upright(a: Pt, b: Pt, n: Pt, low: number, high: number, seed = 0) {
		const long = Math.hypot(b.x - a.x, b.y - a.y);
		this.face(n.x, 0, n.y);
		this.corner(a, low, 0, high, long, seed);
		this.corner(b, low, long, high, long, seed);
		this.corner(b, high, long, high, long, seed);
		this.corner(a, high, 0, high, long, seed);
		this.quad();
	}

	flat(a: Pt, b: Pt, c: Pt, d: Pt, height: number) {
		this.face(0, 1, 0);
		for (const p of [a, b, c, d]) this.corner(p, height);
		this.quad();
	}

	geometry() {
		const geometry = new THREE.BufferGeometry();
		const add = (name: string, from: THREE.TypedArray, size: number, unit = false) =>
			geometry.setAttribute(
				name,
				new THREE.BufferAttribute(from.slice(0, this.count * size), size, unit)
			);
		add('position', this.position, 3);
		add('normal', this.normal, 4, true);
		add('color', this.color, 4, true);
		add('detail', this.detail, 4);
		return geometry.setIndex(this.index);
	}
}

// Darkens the ground at the foot of the walls, fading out from them.
function contact(out: Mould, edges: Edge[]) {
	const [dark, clear] = [CONTACT_SHADE * 255, 0];
	for (const { a, b, outA, outB } of edges) {
		out.paint(SHADE, 1, dark);
		out.corner(b, 0.03);
		out.corner(a, 0.03);
		out.paint(SHADE, 1, clear);
		out.corner(moved(a, outA, CONTACT), 0.03);
		out.corner(moved(b, outB, CONTACT), 0.03);
		out.quad();
	}
}

const pick = <T>(list: T[], share: number) => list[Math.floor(share * list.length)];

const longOf = ({ a, b }: Edge) => Math.hypot(b.x - a.x, b.y - a.y);

// The wall with the door and the garage: the one that best faces the street,
// or the longest where there is none.
function frontOf(edges: Edge[], at: Pt, street?: Street) {
	const to = street?.(at);
	const far = to && Math.hypot(to.x - at.x, to.y - at.y);
	const score = (edge: Edge) =>
		to && far
			? ((edge.n.x * (to.x - at.x) + edge.n.y * (to.y - at.y)) / far) * Math.min(longOf(edge), 12)
			: longOf(edge);
	return edges.reduce((best, edge) => (score(edge) > score(best) ? edge : best));
}

function wallSeed(front: Edge, at: Pt) {
	return (edge: Edge, k: number) =>
		Math.floor(chance(at, 20 + k) * 1000) + (edge === front ? 1000 : 0);
}

// The drive from the garage to the street, unless the way there is odd.
function driveOf(front: Edge, seed: number, street?: Street) {
	const long = longOf(front);
	if (!street || long < GARAGE.least) return null;
	const t = { x: (front.b.x - front.a.x) / long, y: (front.b.y - front.a.y) / long };
	const along = long > GARAGE.wall ? GARAGE.at : long / 2;
	const door = moved(front.a, t, seed % 1000 > 500 ? long - along : along);
	const curb = street(door);
	if (!curb) return null;
	const far = Math.hypot(curb.x - door.x, curb.y - door.y);
	const way = { x: (curb.x - door.x) / far, y: (curb.y - door.y) / far };
	const straight = way.x * front.n.x + way.y * front.n.y;
	if (far < DRIVE.short || far > DRIVE.long || straight < 0.75) return null;
	const half = GARAGE.wide / 2;
	const side = { x: -way.y, y: way.x };
	const hand = side.x * t.x + side.y * t.y < 0 ? -1 : 1;
	const ring = [
		moved(door, t, -half),
		moved(door, t, half),
		moved(curb, side, hand * half),
		moved(curb, side, -hand * half)
	];
	// Wound to face the sky.
	return signedArea(ring) > 0 ? ring.reverse() : ring;
}

// Where a front wall's garage ends and its bays begin. The first has the door.
const BAYS = { from: 6.6, end: 0.8, wide: 3.1 };

function doorOf(long: number) {
	const room = long - BAYS.from - BAYS.end;
	return BAYS.from + room / Math.max(1, Math.floor(room / BAYS.wide)) / 2;
}

// Shrubs under the windows that face the street.
function bedsOf(front: Edge, edges: Edge[], seed: number, at: Pt): Pt[] {
	if (chance(at, 7) > SHRUBS.share) return [];
	return edges.flatMap((edge) => {
		const { a, b, n } = edge;
		if (n.x * front.n.x + n.y * front.n.y < 0.9) return [];
		const long = longOf(edge);
		// A short front is all garage.
		if (edge === front && long <= GARAGE.wall) return [];
		const from = edge === front ? doorOf(long) + SHRUBS.door : SHRUBS.end;
		const count = Math.floor((long - from - SHRUBS.end) / SHRUBS.apart) + 1;
		const t = { x: (b.x - a.x) / long, y: (b.y - a.y) / long };
		return Array.from({ length: Math.max(0, count) }, (_, i) => {
			const along = from + i * SHRUBS.apart;
			const mirrored = edge === front && seed % 1000 > 500;
			return moved(moved(a, t, mirrored ? long - along : along), n, SHRUBS.out);
		});
	});
}

const cornersOf = ({ x0, y0, x1, y1 }: Box, along: Pt) =>
	[
		{ x: x0, y: y1 },
		{ x: x1, y: y1 },
		{ x: x1, y: y0 },
		{ x: x0, y: y0 }
	].map((p) => turned(p, along));

function house(
	out: Mould,
	{ along, rects, edges }: Plan,
	eaves: number,
	at: Pt,
	kin: Pt,
	street?: Street,
	clear: (drive: Pt[]) => boolean = () => true
) {
	const small = Math.max(...rects.map((r) => Math.min(r.x1 - r.x0, r.y1 - r.y0)));
	const over = Math.min(EAVES, 0.12 * small);
	const pitch = 0.37 + 0.09 * chance(kin, 1);
	const tone = 0.92 + 0.16 * chance(kin, 2);

	out.paint(pick(WALLS, chance(kin, 3)), 0.96 + 0.06 * chance(kin, 4), Skin.House);
	const front = frontOf(edges, at, street);
	const seed = wallSeed(front, at);
	for (const [k, edge] of edges.entries())
		out.upright(edge.a, edge.b, edge.n, 0, eaves, small > 5 ? seed(edge, k) : -1);
	const way = small > 5 ? driveOf(front, seed(front, edges.indexOf(front)), street) : null;
	const drive = way && clear(way) ? way : null;
	if (drive) {
		out.paint(pick(DRIVES, chance(at, 6)), 1, Skin.Deck);
		out.flat(drive[0], drive[1], drive[2], drive[3], 0.05);
	}
	out.paint(TRIM, 1, Skin.Plain);
	for (const { a, b, n, outA, outB } of edges)
		out.upright(moved(a, outA, over), moved(b, outB, over), n, eaves - FASCIA, eaves + 0.02);

	out.paint(pick(ROOFS, chance(kin, 5)), tone, Skin.Tiles);
	const up = 1 / Math.hypot(1, pitch);
	for (const r of rects) {
		const ring = cornersOf(
			{ x0: r.x0 - over, y0: r.y0 - over, x1: r.x1 + over, y1: r.y1 + over },
			along
		);
		const run = Math.min(r.x1 - r.x0, r.y1 - r.y0) / 2 + over;
		for (let i = 0; i < 4; i++) {
			const [a, b] = [ring[i], ring[(i + 1) % 4]];
			const long = Math.hypot(b.x - a.x, b.y - a.y);
			const t = { x: (b.x - a.x) / long, y: (b.y - a.y) / long };
			const top = (s: number) => moved(moved(a, t, s), { x: t.y, y: -t.x }, run);
			const ridge = eaves + run * pitch;
			out.face(-t.y * pitch * up, up, t.x * pitch * up);
			out.corner(a, eaves, 0, 0, long, run * 100);
			out.corner(b, eaves, long, 0, long, run * 100);
			out.corner(top(long - run), ridge, long - run, run, long, run * 100);
			if (long - 2 * run > 0.01) {
				out.corner(top(run), ridge, run, run, long, run * 100);
				out.quad();
			} else out.triangle();
		}
		// The underside casts the roof's shadow, so its slopes never shade themselves.
		out.face(0, -1, 0);
		for (const p of ring.reverse()) out.corner(p, eaves - FASCIA);
		out.quad();
	}
	const beds = small > 5 ? bedsOf(front, edges, seed(front, edges.indexOf(front)), at) : [];
	return { edges, drive, beds };
}

// A flat roof behind a parapet, with a few units standing on a larger one.
function block(out: Mould, ring: Pt[], plan: Plan | null, tall: number, home: boolean, at: Pt) {
	const edges = edgesOf(ring);
	const top = tall + PARAPET;
	const wall = pick(WALLS, chance(at, 3));
	const seed = wallSeed(frontOf(edges, at), at);
	out.paint(wall, 0.96 + 0.06 * chance(at, 4), home ? Skin.House : Skin.Block);
	for (const [k, edge] of edges.entries())
		out.upright(edge.a, edge.b, edge.n, 0, top, seed(edge, k));
	out.paint(TRIM, 1, Skin.Plain);
	for (const { a, b, n, outA, outB } of edges) {
		const [c, d] = [moved(b, outB, -COPING), moved(a, outA, -COPING)];
		out.flat(a, b, c, d, top);
		out.upright(c, d, { x: -n.x, y: -n.y }, tall, top);
	}
	out.paint(pick(DECK, chance(at, 5)), 1, Skin.Deck);
	const inner = edges.map(({ a, outA }) => moved(a, outA, -COPING));
	out.face(0, 1, 0);
	const first = out.count;
	for (const p of inner) out.corner(p, tall);
	const flat = inner.flatMap(({ x, y }) => [x, y]);
	const triangles = Earcut.triangulate(flat, []);
	for (let i = 0; i < triangles.length; i += 3)
		out.index.push(first + triangles[i], first + triangles[i + 2], first + triangles[i + 1]);
	if (!home && plan) units(out, plan, tall, at);
	return { edges, drive: null, beds: [] };
}

function units(out: Mould, { along, rects }: Plan, tall: number, at: Pt) {
	const room = rects.reduce((best, r) =>
		(r.x1 - r.x0) * (r.y1 - r.y0) > (best.x1 - best.x0) * (best.y1 - best.y0) ? r : best
	);
	const [wide, deep] = [room.x1 - room.x0 - 8, room.y1 - room.y0 - 8];
	if (wide < 4 || deep < 3) return;
	const count = Math.min(6, 1 + Math.floor((wide * deep) / 350));
	for (let k = 0; k < count; k++) {
		const [w, d] = [1.1 + 0.9 * chance(at, 40 + k), 0.8 + 0.5 * chance(at, 50 + k)];
		const x = room.x0 + 4 + (wide * (k + 0.2 + 0.6 * chance(at, 60 + k))) / count,
			y = room.y0 + 4 + deep * (0.25 + 0.5 * chance(at, 70 + k));
		const box = cornersOf({ x0: x - w, y0: y - d, x1: x + w, y1: y + d }, along);
		const high = tall + 1.1 + 0.7 * chance(at, 80 + k);
		out.paint(UNIT, 0.92 + 0.12 * chance(at, 90 + k), Skin.Plain);
		for (const { a, b, n } of edgesOf(box)) out.upright(a, b, n, tall, high);
		out.flat(box[0], box[1], box[2], box[3], high);
	}
}

const VERTEX = `
	attribute vec4 color;
	attribute vec4 detail;
	varying vec4 skin;
	varying vec4 place;
	varying vec3 standing;`;

const FRAGMENT = `
	varying vec4 skin;
	varying vec4 place;
	varying vec3 standing;
	uniform sampler2D grain;

	// The share of a pixel \`wide\` across that lies between a and b. Edges stay
	// smooth, and what is thinner than a pixel fades instead of flickering.
	float between(float at, float wide, float a, float b) {
		return clamp((min(b, at + 0.5 * wide) - max(a, at - 0.5 * wide)) / wide, 0.0, 1.0);
	}
	float window(vec2 at, vec2 wide, float reach, float low, float high) {
		return between(at.x, wide.x, -reach, reach) * between(at.y, wide.y, low, high);
	}
	float pick(vec2 at) { return fract(sin(dot(at, vec2(127.1, 311.7))) * 43758.5453); }

	vec3 tiles(vec3 colour, vec2 at, vec2 wide, float eave, float run) {
		vec2 course = vec2(0.3, 0.38);
		vec2 seen = 1.0 - smoothstep(0.3, 0.75, wide / course);
		float lap = fract(at.y / course.y);
		colour *= 1.0 + seen.y * (0.2 * (lap - 0.5) - 0.22 * smoothstep(0.8, 1.0, lap));
		colour *= 1.0 + seen.x * 0.13 * cos(6.2832 * at.x / course.x);
		colour *= 1.0 + 0.34 * (texture2D(grain, at / course / 256.0).g - 0.5);
		colour *= 1.0 + 0.3 * (texture2D(grain, standing.xz / 43.0).r - 0.5);
		float hip = min(min(at.x - at.y, eave - at.x - at.y) * 0.7071, run - at.y);
		float cap = between(hip, max(wide.x, wide.y), -0.16, 0.16);
		return colour * (1.0 + 0.2 * cap);
	}

	vec3 facade(vec3 colour, vec2 at, vec2 wide, float high, float along, float seed, bool home) {
		vec3 glass = vec3(0.075, 0.1, 0.12), frame = vec3(0.8, 0.79, 0.75);
		float front = step(1000.0, seed);
		seed = mod(seed, 1000.0);
		if (seed > 500.0) at.x = along - at.x;
		float storey = home ? 3.0 : 3.8;
		float storeys = max(1.0, floor(high / storey + 0.35));
		storey = high / storeys;
		float level = clamp(floor(at.y / storey), 0.0, storeys - 1.0);
		float rise = at.y - level * storey;

		float left = 0.8;
		if (home && front > 0.5 && along > ${GARAGE.least.toFixed(1)} && level < 0.5) {
			// A short front is all garage.
			bool roomy = along > ${GARAGE.wall.toFixed(1)};
			left = roomy ? ${BAYS.from.toFixed(1)} : along;
			float groove = 1.0 - smoothstep(0.1, 0.3, wide.y);
			vec3 panel = frame * (1.08 - 0.3 * groove * step(0.86, fract(rise / 0.56)));
			colour = mix(colour, panel, window(vec2(at.x - (roomy ? ${GARAGE.at.toFixed(1)} : 0.5 * along), rise), wide, 2.45, 0.0, 2.3));
		}
		float room = along - left - ${BAYS.end.toFixed(1)};
		float bays = max(floor(room / (home ? ${BAYS.wide.toFixed(1)} : 3.4)), step(1.5, room));
		if (bays > 0.5) {
			float bay = room / bays;
			float k = floor((at.x - left) / bay);
			float real = step(0.0, k) * step(k, bays - 1.0);
			float centre = at.x - left - (k + 0.5) * bay;
			float luck = pick(vec2(seed + 7.0 * k, home ? level + 3.0 : 3.0));
			float reach, low = 0.8, top = 2.2;
			if (home) {
				reach = luck < 0.14 ? 0.0 : luck < 0.5 ? 0.7 : 1.15;
				if (level < 0.5 && luck > 0.84) low = 0.06;
				if (level < 0.5 && front > 0.5 && k == 0.0) {
					reach = 0.55;
					low = 0.0;
					glass = mix(vec3(0.16, 0.09, 0.06), vec3(0.2, 0.24, 0.26), step(500.0, seed));
				}
			} else {
				reach = luck < 0.1 ? 0.0 : 0.41 * bay;
				low = level < 0.5 ? 0.35 : 0.85;
				top = storey - (level < 0.5 ? 0.75 : 0.9);
			}
			reach = min(reach, 0.42 * bay);
			vec2 local = vec2(centre, rise);
			float hole = window(local, wide, reach, low, top) * real;
			float pane = window(local, wide, reach - 0.08, low + 0.08, top - 0.08) * real;
			float bar = low > 0.0 ? between(centre, wide.x, -0.03, 0.03) : 0.0;
			glass *= mix(0.6, 1.5, clamp((top - rise) / (top - low), 0.0, 1.0));
			vec3 sharp = mix(mix(colour, frame, hole), glass, pane * (1.0 - bar));
			float share = (home ? 0.17 : 0.36) * between(at.x, wide.x, left, along - ${BAYS.end.toFixed(1)});
			colour = mix(sharp, mix(colour, glass, share), smoothstep(0.45, 1.1, max(wide.x, wide.y)));
		}
		if (!home) colour *= 1.0 - 0.2 * between(rise, wide.y, -0.06, 0.06) * step(0.5, level);
		return colour;
	}`;

const PAINT = `
	{
		vec2 wide = max(fwidth(place.xy), vec2(0.004));
		float tall = max(fwidth(standing.y), 0.004);
		float kind = floor(skin.a * 255.0 + 0.5);
		vec3 colour = skin.rgb;
		if (kind == ${Skin.Tiles}.0) {
			colour = tiles(colour, place.xy, wide, place.z, place.w * 0.01);
		} else if (kind == ${Skin.Deck}.0) {
			colour *= 1.0 + 0.22 * (texture2D(grain, standing.xz / 37.0).r - 0.5)
				+ 0.08 * (texture2D(grain, standing.xz / 21.0).g - 0.5);
		} else if (kind > 0.5) {
			bool home = kind == ${Skin.House}.0;
			if (place.w >= 0.0)
				colour = facade(
					colour, vec2(place.x, standing.y), vec2(wide.x, tall),
					place.y, place.z, floor(place.w + 0.5), home
				);
			colour *= mix(0.72, 1.0, smoothstep(0.0, 1.1, standing.y));
			if (home) colour *= mix(0.74, 1.0, smoothstep(0.0, 0.9, place.y - standing.y));
		}
		diffuseColor.rgb = colour;
	}`;

function material() {
	const made = new THREE.MeshLambertMaterial();
	made.onBeforeCompile = (shader) => {
		shader.uniforms.grain = { value: grain() };
		shader.vertexShader = shader.vertexShader
			.replace('#include <common>', `#include <common>${VERTEX}`)
			.replace(
				'#include <logdepthbuf_vertex>',
				// Two roofs in one plane both draw the slope they share. The one with
				// the longer eave is in front, so the other's hips stay hidden.
				`#include <logdepthbuf_vertex>
				skin = color;
				place = vec4(detail.xyz * 0.01, detail.w);
				standing = position;
				#ifdef USE_LOGARITHMIC_DEPTH_BUFFER
				if (abs(color.a * 255.0 - ${Skin.Tiles}.0) < 0.5) vFragDepth -= 0.002 * place.z;
				#endif`
			);
		shader.fragmentShader = shader.fragmentShader
			.replace('#include <common>', `#include <common>${FRAGMENT}`)
			.replace('#include <color_fragment>', PAINT);
	};
	return made;
}

// A building's triangles in the buffers of its tile.
interface Range {
	index: THREE.BufferAttribute;
	start: number;
	count: number;
	// Its triangles, kept here while it is hidden.
	hidden?: THREE.TypedArray;
}

interface Standing {
	ring: Pt[];
	box: Box;
	ranges: Range[];
	// How many roads run through it.
	struck: number;
}

interface Plot {
	building: Building;
	one: Standing;
}

export class BuildingRenderer {
	private walls = material();
	private contact = new THREE.MeshBasicMaterial({
		vertexColors: true,
		transparent: true,
		depthWrite: false
	});
	readonly group = new THREE.Group();
	private buildings: Building[] | undefined;
	private cells = new Map<number, Standing[]>();
	// Where shrubs stand along the fronts of the houses.
	readonly beds: Pt[] = [];
	private drives = new Map<number, { ring: Pt[]; box: Box }[]>();
	private roads = new Map<string, { description: object; struck: Standing[] }>();

	constructor(scene: THREE.Scene) {
		this.group.name = 'buildings';
		scene.add(this.group);
	}

	// The buildings still to raise, by tile.
	private waiting = new Map<string, Plot[]>();
	private kinOf = (one: Standing) => one;
	private street: Street | undefined;

	// Built when a city opens. With `street`, houses face it and get a drive,
	// unless the map has one for them already. With a `view`, only those near it
	// are raised at once.
	update(buildings: Building[], street?: Street, view?: Pt) {
		if (buildings === this.buildings) return;
		this.empty();
		this.buildings = buildings;
		this.street = street;
		const plots = buildings.flatMap((building) => {
			const ring = cleaned(building);
			if (ring.length < 3) return [];
			const one: Standing = { ring, box: bounds(ring), ranges: [], struck: 0 };
			this.file(one, this.cells);
			return [{ building, one }];
		});
		this.kinOf = this.families(plots.map(({ one }) => one));
		for (const plot of plots) {
			const at = middleOf(plot.one.box);
			const key = `${Math.floor(at.x / TILE)},${Math.floor(at.y / TILE)}`;
			const tile = this.waiting.get(key);
			if (tile) tile.push(plot);
			else this.waiting.set(key, [plot]);
		}
		this.raise(view);
	}

	// Raises more of them. True while some are left.
	raise(view?: Pt) {
		return takeTiles(this.waiting, TILE, view, (key) => this.build(this.waiting.get(key)!));
	}

	private build(plots: Plot[]) {
		const moulds = [new Mould(), new Mould()];
		const [walls, ground] = moulds;
		const standing: { one: Standing; from: number[] }[] = [];
		for (const { building, one } of plots) {
			const { ring, box } = one;
			const at = middleOf(box);
			const from = [walls.index.length, ground.index.length];
			const [kind, eaves] = building;
			const plan = fitPlan(ring);
			const home = kind !== 1;
			const kin = middleOf(this.kinOf(one).box);
			const { edges, drive, beds } =
				home && plan
					? house(
							walls,
							plan,
							eaves,
							at,
							kin,
							this.street,
							(drive) => kind !== 2 && this.clear(drive, one)
						)
					: block(walls, ring, plan, eaves, home, at);
			contact(ground, edges);
			this.beds.push(...beds);
			if (drive) this.file({ ring: drive, box: bounds(drive) }, this.drives);
			standing.push({ one, from });
		}
		for (const [k, mould] of moulds.entries()) {
			const mesh = new THREE.Mesh(mould.geometry(), k ? this.contact : this.walls);
			mesh.castShadow = mesh.receiveShadow = !k;
			// Scenery. The pointer reaches the road behind it.
			mesh.raycast = () => {};
			this.group.add(mesh);
			const index = mesh.geometry.index!;
			for (const [i, { one, from }] of standing.entries()) {
				const end = standing[i + 1]?.from[k] ?? index.count;
				one.ranges.push({ index, start: from[k], count: end - from[k] });
			}
		}
		for (const { one } of standing) if (one.struck) this.show(one, false);
	}

	// Finds the first of the buildings that one stands wall to wall with.
	private families(all: Standing[]) {
		const lead = new Map<Standing, Standing>();
		const first = (one: Standing) => {
			while (lead.has(one)) one = lead.get(one)!;
			return one;
		};
		for (const one of all)
			this.eachCell(one.box, (cell) => {
				for (const other of this.cells.get(cell)!) {
					if (other === one || !overlaps(one.box, other.box, PARTY)) continue;
					const [a, b] = [first(one), first(other)];
					if (a !== b && adjoin(one.ring, other.ring)) lead.set(b, a);
				}
			});
		return first;
	}

	// Whether a drive keeps off the others, and off every building but its own.
	private clear(drive: Pt[], own: Standing) {
		const box = bounds(drive);
		let is = true;
		this.eachCell(box, (cell) => {
			const others = [...(this.cells.get(cell) ?? []), ...(this.drives.get(cell) ?? [])];
			is &&= !others.some((o) => o !== own && overlaps(box, o.box) && meet(drive, o.ring));
		});
		return is;
	}

	// Takes away the buildings the roads now run through, and puts back the ones
	// they no longer do.
	makeWay(drawing: Drawing) {
		const seen = new Set<string>();
		const visit = (id: string, description: object | undefined, paved: () => Pt[][]) => {
			if (!description) return;
			seen.add(id);
			const known = this.roads.get(id);
			if (known?.description === description) return;
			this.strike(id, description, paved());
		};
		for (const [id, road] of drawing.roadsById) {
			const drawn = drawing.road(id);
			visit(id, drawn, () => {
				const room = road.elevated || road.sloped ? BANK_ROOM : 0;
				const [left, right] = [drawn!.edges[0], drawn!.edges.at(-1)!];
				const wide = left.map((p, i) => {
					const q = right[i];
					const far = room / (Math.hypot(p.x - q.x, p.y - q.y) || 1);
					const by = { x: (p.x - q.x) * far, y: (p.y - q.y) * far };
					return [moved(p, by, 1), moved(q, by, -1)];
				});
				return wide.slice(1).map(([p, q], i) => [wide[i][0], wide[i][1], q, p]);
			});
		}
		for (const { id } of drawing.place.junctions) {
			const drawn = drawing.node(id);
			visit(`node:${id}`, drawn, () => drawn!.outline.rings);
		}
		for (const id of [...this.roads.keys()]) if (!seen.has(id)) this.strike(id);
	}

	private strike(id: string, description?: object, paved: Pt[][] = []) {
		const now = new Set<Standing>();
		for (const ring of paved) {
			const box = bounds(ring);
			this.eachCell(box, (cell) => {
				for (const one of this.cells.get(cell) ?? [])
					if (!now.has(one) && overlaps(box, one.box) && meet(ring, one.ring)) now.add(one);
			});
		}
		for (const one of now) if (one.struck++ === 0) this.show(one, false);
		for (const one of this.roads.get(id)?.struck ?? [])
			if (--one.struck === 0) this.show(one, true);
		if (description) this.roads.set(id, { description, struck: [...now] });
		else this.roads.delete(id);
	}

	private show({ ranges }: Standing, shown: boolean) {
		for (const range of ranges) {
			const { index, start, count } = range;
			if (shown) index.array.set(range.hidden!, start);
			else {
				range.hidden = index.array.slice(start, start + count);
				index.array.fill(0, start, start + count);
			}
			index.addUpdateRange(start, count);
			index.needsUpdate = true;
		}
	}

	private file<T extends { box: Box }>(one: T, cells: Map<number, T[]>) {
		this.eachCell(one.box, (cell) => {
			const list = cells.get(cell);
			if (list) list.push(one);
			else cells.set(cell, [one]);
		});
	}

	// Whether a building or its drive lies within `margin` of a spot.
	covers(p: Pt, margin: number) {
		const box = { x0: p.x - margin, y0: p.y - margin, x1: p.x + margin, y1: p.y + margin };
		let is = false;
		this.eachCell(box, (cell) => {
			const standing = (this.cells.get(cell) ?? []).filter((one) => !one.struck);
			for (const { ring, box: around } of [...standing, ...(this.drives.get(cell) ?? [])]) {
				if (is) return;
				if (!overlaps(around, box)) continue;
				is = within(ring, p) || gapTo(ring, p) < margin;
			}
		});
		return is;
	}

	private eachCell(b: Box, visit: (key: number) => void) {
		for (let i = Math.floor(b.x0 / CELL); i <= Math.floor(b.x1 / CELL); i++)
			for (let j = Math.floor(b.y0 / CELL); j <= Math.floor(b.y1 / CELL); j++) visit(i * 65536 + j);
	}

	private empty() {
		for (const mesh of this.group.children as THREE.Mesh[]) mesh.geometry.dispose();
		this.group.clear();
		this.cells.clear();
		this.drives.clear();
		this.beds.length = 0;
		this.roads.clear();
		this.waiting.clear();
		this.buildings = undefined;
	}

	destroy() {
		this.empty();
		this.group.removeFromParent();
		this.walls.dispose();
		this.contact.dispose();
	}
}
