import { Earcut } from 'three/src/extras/Earcut.js';
import { arrowOutline } from '../road-model/arrows';
import type { Description, Ribbon, Ring, Sign, Surface } from '../road-model/description';
import { dot, offsetPoint, quad } from '../road-model/geometry';
import type { Pt } from '../road-model/model';
import {
	LINE,
	paintLine,
	STOP_LINE,
	YIELD_BASE,
	YIELD_GAP,
	YIELD_HEIGHT
} from '../road-model/paint';
import { strokeOf } from './materials';
import { COLOURS } from './road-palette';

export const LAYERS = [
	'pavement',
	'asphalt',
	'dirt',
	'grass',
	'concrete',
	'bars',
	'refuge',
	'zebra',
	'white',
	'yellow'
] as const;
export type Layer = (typeof LAYERS)[number];

// How far sidewalks, verges and medians stand above the roadway.
export const CURB = 0.18;
const CURB_WIDTH = 0.18;
// Everything on the roadway paints first, then the faces of the curbs, then
// the tops of the slabs, which nothing on the roadway can cover from above.
export const SLAB_LEVEL = LAYERS.length + 1;

const raised = ({ role, material }: Surface) =>
	role === 'walk'
		? material !== 'dirt'
		: role !== 'lane' && role !== 'paving' && (material === 'grass' || material === 'concrete');

export function layerOf(s: Surface): Layer {
	if (s.role === 'paving') return 'asphalt';
	if (s.material === 'concrete')
		return s.role === 'walk' || s.role === 'lane' ? 'pavement' : 'concrete';
	return s.material;
}

// Within a layer, colours in this order, bottom first: where two of them
// share ground (a node paved in concrete lapping a road's asphalt), the order
// decides, never which was drawn first.
const RANK = [
	COLOURS.asphalt,
	COLOURS.concrete,
	COLOURS.dirt,
	COLOURS.grass,
	COLOURS.curb,
	COLOURS.white,
	COLOURS.yellow
];

export interface Batch {
	layer: Layer;
	colour: string;
	level: number;
	tris: number[];
	// For each triangle of a painted layer, the line it belongs to, or zeros.
	strokes?: number[];
	raised: boolean;
	approach?: string;
}

function fill(ring: Pt[], out: number[]) {
	const coords: number[] = [];
	for (const p of ring) {
		const n = coords.length;
		if (n && p.x === coords[n - 2] && p.y === coords[n - 1]) continue;
		coords.push(p.x, p.y);
	}
	for (const i of Earcut.triangulate(coords, [])) out.push(coords[2 * i], coords[2 * i + 1]);
}

function strip({ left, right }: Ribbon, out: number[]) {
	for (let i = 1; i < left.length; i++) {
		const [a, b, c, d] = [left[i - 1], right[i - 1], right[i], left[i]];
		out.push(a.x, a.y, b.x, b.y, c.x, c.y, a.x, a.y, c.x, c.y, d.x, d.y);
	}
}

export function signShapes(sign: Sign): Pt[][] {
	if (sign.kind === 'arrow') {
		const side = { x: -sign.dir.y, y: sign.dir.x };
		return [
			arrowOutline(new Set(sign.moves)).map((q) =>
				offsetPoint(offsetPoint(sign.at, side, q.x * sign.scale), sign.dir, q.y * sign.scale)
			)
		];
	}
	if (sign.kind !== 'yield')
		return [quad(sign.a, sign.b, (sign.kind === 'stop' ? STOP_LINE : LINE) / 2)];
	const { a, b, toward } = sign;
	const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
	const u = { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
	// The length is read back off two points: a row that fits exactly can
	// come back a hair short of it.
	const n = Math.floor((length + YIELD_GAP) / (YIELD_BASE + YIELD_GAP) + 1e-6);
	const first = (length - n * (YIELD_BASE + YIELD_GAP) + YIELD_GAP) / 2;
	return Array.from({ length: n }, (_, i) => {
		const x = first + i * (YIELD_BASE + YIELD_GAP);
		const apex = offsetPoint(a, u, x + YIELD_BASE / 2);
		return [
			offsetPoint(a, u, x),
			offsetPoint(a, u, x + YIELD_BASE),
			offsetPoint(apex, toward, YIELD_HEIGHT)
		];
	});
}

type Arrow = Extract<Sign, { kind: 'arrow' }>;

export function paintOf(d: Description, drawSign?: (sign: Sign) => void) {
	const white: Pt[][] = [];
	const yellow: Pt[][] = [];
	for (const m of d.markings)
		paintLine(m.line, m.along, m.dashed, m.colour === 'white' ? white : yellow, m.rhythm);
	for (const sign of d.signs ?? []) {
		if (drawSign) drawSign(sign);
		else white.push(...signShapes(sign));
	}
	return [
		{ colour: 'white' as const, rings: white },
		{ colour: 'yellow' as const, rings: yellow }
	];
}

// Arrow outlines are shared. Triangulate each once in lane coordinates.
const arrows = new WeakMap<Pt[], number[]>();

function drawArrow(sign: Arrow, out: number[]) {
	const outline = arrowOutline(new Set(sign.moves));
	let tris = arrows.get(outline);
	if (!tris) {
		tris = [];
		fill(outline, tris);
		arrows.set(outline, tris);
	}
	const { at, dir, scale } = sign;
	for (let i = 0; i < tris.length; i += 2) {
		const x = tris[i] * scale,
			y = tris[i + 1] * scale;
		out.push(at.x - dir.y * x + dir.x * y, at.y + dir.x * x + dir.y * y);
	}
}

// The cuts where a road meets its junctions. The slab carries on across them.
function cutsOf(d: Description) {
	if ('outline' in d) return d.outline.mouths.map(({ line, out }) => ({ p: line[0], out }));
	const last = d.edges[0]?.length - 1;
	return [
		[0, 1],
		[last, last - 1]
	].flatMap(([end, next]) => {
		const [p, q] = [d.edges[0]?.[end], d.edges[0]?.[next]];
		const across = d.edges.at(-1)?.[end];
		if (!p || !q || !across) return [];
		const [x, y] = [across.y - p.y, p.x - across.x];
		const width = Math.hypot(x, y) || 1;
		return [{ p, out: { x: x / width, y: y / width } }];
	});
}

// One stretch of a raised slab's outline, with the inside of its curb.
export interface SlabEdge {
	a: Pt;
	b: Pt;
	inA: Pt;
	inB: Pt;
	grass: boolean;
}

export function slabEdges(d: Description) {
	const cuts = cutsOf(d);
	const edges: SlabEdge[] = [];
	const add = (ring: Pt[], grass: boolean) => {
		const pts = ring.filter((p, i) => {
			const q = ring[(i + 1) % ring.length];
			return p.x !== q.x || p.y !== q.y;
		});
		if (pts.length < 3) return;
		const side = Math.sign(
			pts.reduce((sum, p, i) => {
				const q = pts[(i + 1) % pts.length];
				return sum + p.x * q.y - q.x * p.y;
			}, 0)
		);
		const normals = pts.map((p, i) => {
			const q = pts[(i + 1) % pts.length];
			const length = Math.hypot(q.x - p.x, q.y - p.y);
			return { x: (-side * (q.y - p.y)) / length, y: (side * (q.x - p.x)) / length };
		});
		const open = pts.map((a, i) =>
			cuts.some(({ p, out }) =>
				[a, pts[(i + 1) % pts.length]].every(
					(q) => Math.abs((q.x - p.x) * out.x + (q.y - p.y) * out.y) < 0.005
				)
			)
		);
		// Mitre the curb round the slab's corners, but run it straight out at a
		// cut so it meets the next piece's.
		const inner = pts.map((p, i) => {
			const before = (i + pts.length - 1) % pts.length;
			const n = normals[open[before] ? i : before],
				m = normals[open[i] ? before : i];
			const spread = Math.max(0.5, 1 + dot(n, m));
			return offsetPoint(p, { x: n.x + m.x, y: n.y + m.y }, CURB_WIDTH / spread);
		});
		for (let i = 0; i < pts.length; i++) {
			const j = (i + 1) % pts.length;
			if (!open[i]) edges.push({ a: pts[i], b: pts[j], inA: inner[i], inB: inner[j], grass });
		}
	};
	for (const s of d.surfaces) {
		if (!raised(s)) continue;
		const grass = s.material === 'grass';
		if ('left' in s.shape) add([...s.shape.left, ...[...s.shape.right].reverse()], grass);
		else for (const ring of s.shape) add(ring, grass);
	}
	return edges;
}

// With `slabs`, the surfaces above the roadway come apart from those on it.
export function trianglesOf(
	d: Description,
	separateApproaches = false,
	slabs?: SlabEdge[]
): Batch[] {
	const batches = new Map<string, Batch>();
	const batchOf = (layer: Layer, colour: string, approach?: string, up = false) => {
		const key = `${layer}|${colour}|${approach ?? ''}|${up}`;
		let b = batches.get(key);
		if (!b) {
			const level =
				LAYERS.indexOf(layer) + RANK.indexOf(colour) / RANK.length + (up ? SLAB_LEVEL : 0);
			batches.set(key, (b = { layer, colour, level, tris: [], raised: up, approach }));
		}
		return b;
	};
	const into = (...where: Parameters<typeof batchOf>) => batchOf(...where).tris;
	const rings = (rings: Ring[], out: number[]) => rings.forEach((r) => fill(r, out));

	for (const s of d.surfaces) {
		const out = into(layerOf(s), COLOURS[s.material], undefined, !!slabs && raised(s));
		if ('left' in s.shape) strip(s.shape, out);
		else rings(s.shape, out);
		if (s.bars) rings(s.bars.rings, into('bars', COLOURS[s.bars.colour]));
	}
	for (const c of d.crossings)
		for (const run of c.runs)
			rings(
				run.rings,
				run.kind === 'zebra'
					? into('zebra', COLOURS.white)
					: into('refuge', COLOURS.concrete, undefined, !!slabs)
			);
	// A light edge round the grass, where the curb shows from above.
	for (const { a, b, inA, inB, grass } of slabs ?? [])
		if (grass)
			into('concrete', COLOURS.curb, undefined, true).push(
				...[a, b, inB, a, inB, inA].flatMap(({ x, y }) => [x, y])
			);
	const paint = (rings: Ring[], { tris, strokes = [] }: Batch) => {
		for (const ring of rings) {
			const [a, b, c, fourth] = ring;
			tris.push(a.x, a.y, b.x, b.y, c.x, c.y);
			if (!fourth) {
				strokes.push(0, 0, 0);
				continue;
			}
			tris.push(a.x, a.y, c.x, c.y, fourth.x, fourth.y);
			const stroke = strokeOf(ring);
			strokes.push(...stroke, ...stroke);
		}
	};
	const painted = (...where: Parameters<typeof batchOf>) => {
		const batch = batchOf(...where);
		batch.strokes ??= [];
		return batch;
	};
	const signs = (sign: Sign) => {
		const lane = 'lane' in sign ? sign.lane : sign.lanes[0];
		const out = painted('white', COLOURS.white, separateApproaches ? lane.road : undefined);
		if (sign.kind === 'arrow') {
			drawArrow(sign, out.tris);
			while (out.strokes!.length < out.tris.length / 2) out.strokes!.push(0);
		} else paint(signShapes(sign), out);
	};
	for (const p of paintOf(d, signs)) paint(p.rings, painted(p.colour, COLOURS[p.colour]));
	return [...batches.values()].filter((b) => b.tris.length > 0);
}
