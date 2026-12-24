import { Earcut } from 'three/src/extras/Earcut.js';
import { arrowOutline } from '../road-model/arrows';
import type { Description, Ribbon, Ring, Sign, Surface } from '../road-model/description';
import { offsetPoint, quad } from '../road-model/geometry';
import type { Pt } from '../road-model/model';
import {
	LINE,
	paintLine,
	STOP_LINE,
	YIELD_BASE,
	YIELD_GAP,
	YIELD_HEIGHT
} from '../road-model/paint';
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
	COLOURS.white,
	COLOURS.yellow
];

export interface Batch {
	layer: Layer;
	colour: string;
	level: number;
	tris: number[];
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

export function trianglesOf(d: Description, separateApproaches = false): Batch[] {
	const batches = new Map<string, Batch>();
	const into = (layer: Layer, colour: string, approach?: string) => {
		const key = `${layer}|${colour}|${approach ?? ''}`;
		let b = batches.get(key);
		if (!b) {
			const level = LAYERS.indexOf(layer) + RANK.indexOf(colour) / RANK.length;
			batches.set(key, (b = { layer, colour, level, tris: [], approach }));
		}
		return b.tris;
	};
	const rings = (rings: Ring[], out: number[]) => rings.forEach((r) => fill(r, out));

	for (const s of d.surfaces) {
		const out = into(layerOf(s), COLOURS[s.material]);
		if ('left' in s.shape) strip(s.shape, out);
		else rings(s.shape, out);
		if (s.bars) rings(s.bars.rings, into('bars', COLOURS[s.bars.colour]));
	}
	for (const c of d.crossings)
		for (const run of c.runs)
			rings(
				run.rings,
				run.kind === 'zebra' ? into('zebra', COLOURS.white) : into('refuge', COLOURS.concrete)
			);
	const paint = (rings: Ring[], out: number[]) => {
		for (const [a, b, c, fourth] of rings) {
			out.push(a.x, a.y, b.x, b.y, c.x, c.y);
			if (fourth) out.push(a.x, a.y, c.x, c.y, fourth.x, fourth.y);
		}
	};
	const signs = (sign: Sign) => {
		const lane = 'lane' in sign ? sign.lane : sign.lanes[0];
		const out = into('white', COLOURS.white, separateApproaches ? lane.road : undefined);
		if (sign.kind === 'arrow') drawArrow(sign, out);
		else paint(signShapes(sign), out);
	};
	for (const p of paintOf(d, signs)) paint(p.rings, into(p.colour, COLOURS[p.colour]));
	return [...batches.values()].filter((b) => b.tris.length > 0);
}
