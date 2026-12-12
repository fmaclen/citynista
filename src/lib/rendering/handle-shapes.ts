import type { Pt } from '../road-model/model';
import * as THREE from 'three';
import {
	DANGER_COLOR,
	HANDLE_FILL,
	HANDLE_HIT_SLACK_PX,
	HANDLE_OUTLINE_COLOR,
	HANDLE_OUTLINE_PX,
	HANDLE_STATE_COLOR,
	SIGN_BLUE,
	type HandleState
} from './editor-palette';

export type ScreenSized = Map<THREE.Object3D, number>;

// The render loop reads this every frame, outside Svelte reactivity.
export function screenSizedMap(): ScreenSized {
	return new Map();
}

type Piece = Pt[];

export interface HandleShape {
	along: number;
	across: number;
	fill: Piece[];
	detail?: Piece[];
	paint?: { color: number; pieces: Piece[] }[];
}

const CORNER_PX = 1.5;
const HEAD_TIP_DEG = 60;
const HEAD_LENGTH_PX = 10;
const STEM_PX = 4;
const HEAD_HALF_WIDTH = HEAD_LENGTH_PX * Math.tan(((HEAD_TIP_DEG / 2) * Math.PI) / 180);
const STEM_INTO_HEAD = HEAD_LENGTH_PX * 0.4;
const CORNER_STEPS = 4;

// A convex piece with every corner turned into an arc of `r` (less where an
// edge is too short for it).
// Pieces come out wound one way, so the panel's SVG fills their overlaps.
function rounded(corners: Piece, r = CORNER_PX): Piece {
	const n = corners.length;
	let area = 0;
	for (let i = 0; i < n; i++) {
		const a = corners[i];
		const b = corners[(i + 1) % n];
		area += a.x * b.y - b.x * a.y;
	}
	const piece = area < 0 ? [...corners].reverse() : corners;
	const out: Piece = [];
	for (let i = 0; i < n; i++) {
		const p = piece[i];
		const prev = piece[(i + n - 1) % n];
		const next = piece[(i + 1) % n];
		const l1 = Math.hypot(prev.x - p.x, prev.y - p.y);
		const l2 = Math.hypot(next.x - p.x, next.y - p.y);
		const u1 = { x: (prev.x - p.x) / l1, y: (prev.y - p.y) / l1 };
		const u2 = { x: (next.x - p.x) / l2, y: (next.y - p.y) / l2 };
		const half = Math.acos(Math.max(-1, Math.min(1, u1.x * u2.x + u1.y * u2.y))) / 2;
		// Where the arc leaves each edge, at most a little under half of it.
		const d = Math.min(r / Math.tan(half), 0.45 * Math.min(l1, l2));
		const radius = d * Math.tan(half);
		const bx = u1.x + u2.x;
		const by = u1.y + u2.y;
		const bl = Math.hypot(bx, by) || 1;
		const toCentre = radius / Math.sin(half);
		const c = { x: p.x + (bx / bl) * toCentre, y: p.y + (by / bl) * toCentre };
		const a0 = Math.atan2(p.y + u1.y * d - c.y, p.x + u1.x * d - c.x);
		const a1 = Math.atan2(p.y + u2.y * d - c.y, p.x + u2.x * d - c.x);
		let sweep = a1 - a0;
		if (sweep > Math.PI) sweep -= 2 * Math.PI;
		if (sweep < -Math.PI) sweep += 2 * Math.PI;
		for (let k = 0; k <= CORNER_STEPS; k++) {
			const a = a0 + (sweep * k) / CORNER_STEPS;
			out.push({ x: c.x + Math.cos(a) * radius, y: c.y + Math.sin(a) * radius });
		}
	}
	return out;
}

const rect = (x0: number, y0: number, x1: number, y1: number): Piece =>
	rounded([
		{ x: x0, y: y0 },
		{ x: x1, y: y0 },
		{ x: x1, y: y1 },
		{ x: x0, y: y1 }
	]);

function head(base: number, sign = 1): Piece {
	const tip = base + sign * HEAD_LENGTH_PX;
	return rounded([
		{ x: tip, y: 0 },
		{ x: base, y: -sign * HEAD_HALF_WIDTH },
		{ x: base, y: sign * HEAD_HALF_WIDTH }
	]);
}

const stem = (x0: number, x1: number) => rect(x0, -STEM_PX / 2, x1, STEM_PX / 2);

function arrow(half: number): HandleShape {
	const base = half - HEAD_LENGTH_PX;
	return {
		along: half,
		across: HEAD_HALF_WIDTH,
		fill: [stem(-half, base + STEM_INTO_HEAD), head(base)]
	};
}

function doubleArrow(half: number): HandleShape {
	const base = half - HEAD_LENGTH_PX;
	return {
		along: half,
		across: HEAD_HALF_WIDTH,
		fill: [stem(-base - STEM_INTO_HEAD, base + STEM_INTO_HEAD), head(base), head(-base, -1)]
	};
}

function square(half: number): HandleShape {
	return { along: half, across: half, fill: [rect(-half, -half, half, half)] };
}

const ZEBRA_STRIPES = 4;
const FRAME_PX = 2.5;
const STRIPE_INSET_PX = 1.5;

function crossingBar(along: number, across: number, on: boolean): HandleShape {
	const bar = rect(-along, -across, along, across);
	if (!on) {
		const t = FRAME_PX;
		return {
			along,
			across,
			fill: [bar],
			detail: [rect(-along + t, -across + t, along - t, across - t)]
		};
	}
	const pitch = (2 * along) / ZEBRA_STRIPES;
	const detail = Array.from({ length: ZEBRA_STRIPES }, (_, k) => {
		const mid = -along + (k + 0.5) * pitch;
		return rect(
			mid - pitch / 4,
			-across + STRIPE_INSET_PX,
			mid + pitch / 4,
			across - STRIPE_INSET_PX
		);
	});
	return { along, across, fill: [bar], detail };
}

function roundedSquare(half: number, r: number) {
	const corners = [
		{ x: -half, y: -half },
		{ x: half, y: -half },
		{ x: half, y: half },
		{ x: -half, y: half }
	];
	return rounded(corners, r);
}

const SIGN_BORDER_PX = 1.5;

function deadEndBadge(half: number): HandleShape {
	const face = half - SIGN_BORDER_PX;
	return {
		along: half,
		across: half,
		fill: [roundedSquare(half, half / 3)],
		paint: [
			{ color: SIGN_BLUE, pieces: [roundedSquare(face, half / 3 - SIGN_BORDER_PX)] },
			{ color: HANDLE_FILL, pieces: [rect(-face * 0.17, -face * 0.4, face * 0.17, face * 0.78)] },
			{ color: DANGER_COLOR, pieces: [rect(-face * 0.62, -face * 0.72, face * 0.62, -face * 0.3)] }
		]
	};
}

export const CURVE_HANDLE = square(7);
export const OFFSET_HANDLE = doubleArrow(15);
export const TAPER_HANDLE = arrow(10);
export const DIRECTION_HANDLE = arrow(10);
export const CROSSING_HANDLE = crossingBar(14, 6, true);
export const CROSSING_OFF_HANDLE = crossingBar(14, 6, false);
export const DEAD_END_BADGE = deadEndBadge(11);

const DOT_SEGMENTS = 20;

export function dotShape(radius: number, inner = 0): HandleShape {
	const at = (r: number, k: number) => {
		const angle = (k / DOT_SEGMENTS) * Math.PI * 2;
		return { x: Math.cos(angle) * r, y: Math.sin(angle) * r };
	};
	const fill =
		inner <= 0
			? [Array.from({ length: DOT_SEGMENTS }, (_, k) => at(radius, k))]
			: Array.from({ length: DOT_SEGMENTS }, (_, k) => [
					at(inner, k),
					at(radius, k),
					at(radius, k + 1),
					at(inner, k + 1)
				]);
	return { along: radius, across: radius, fill };
}

function handleMaterial(color: number) {
	return new THREE.MeshBasicMaterial({
		color,
		transparent: true,
		side: THREE.DoubleSide,
		depthTest: false,
		depthWrite: false
	});
}

let materials: { outline: THREE.Material; fill: Record<HandleState, THREE.Material> } | null = null;
function shared() {
	materials ??= {
		outline: handleMaterial(HANDLE_OUTLINE_COLOR),
		fill: {
			rest: handleMaterial(HANDLE_STATE_COLOR.rest),
			hover: handleMaterial(HANDLE_STATE_COLOR.hover),
			active: handleMaterial(HANDLE_STATE_COLOR.active),
			valid: handleMaterial(HANDLE_STATE_COLOR.valid),
			danger: handleMaterial(HANDLE_STATE_COLOR.danger)
		}
	};
	return materials;
}

const paints = new Map<number, THREE.Material>();
function painted(color: number) {
	const material = paints.get(color) ?? handleMaterial(color);
	paints.set(color, material);
	return material;
}

function grow(piece: Piece, by: number): Piece {
	const n = piece.length;
	let area = 0;
	for (let i = 0; i < n; i++) {
		const a = piece[i];
		const b = piece[(i + 1) % n];
		area += a.x * b.y - b.x * a.y;
	}
	const side = area > 0 ? 1 : -1;
	const normal = (a: Pt, b: Pt) => {
		const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
		return { x: (side * (b.y - a.y)) / l, y: (side * -(b.x - a.x)) / l };
	};
	return piece.map((p, i) => {
		const n1 = normal(piece[(i + n - 1) % n], p);
		const n2 = normal(p, piece[(i + 1) % n]);
		const k = by / (1 + n1.x * n2.x + n1.y * n2.y);
		return { x: p.x + (n1.x + n2.x) * k, y: p.y + (n1.y + n2.y) * k };
	});
}

function piecesGeometry(pieces: Piece[]) {
	const positions: number[] = [];
	for (const piece of pieces) {
		for (let i = 1; i < piece.length - 1; i++) {
			for (const p of [piece[0], piece[i], piece[i + 1]]) positions.push(p.x, 0, p.y);
		}
	}
	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
	return geometry;
}

export function handleObject(
	shape: HandleShape,
	at: Pt,
	dir: Pt,
	y: number,
	order: number,
	state: HandleState = 'rest'
) {
	const { outline, fill } = shared();
	const group = new THREE.Group();
	const edge = new THREE.Mesh(
		piecesGeometry(shape.fill.map((p) => grow(p, HANDLE_OUTLINE_PX))),
		outline
	);
	edge.renderOrder = order;
	const body = new THREE.Mesh(piecesGeometry(shape.fill), fill[state]);
	body.renderOrder = order + 1;
	group.add(edge, body);
	if (shape.detail) {
		const detail = new THREE.Mesh(piecesGeometry(shape.detail), outline);
		detail.renderOrder = order + 2;
		group.add(detail);
	}
	for (const [i, { color, pieces }] of (shape.paint ?? []).entries()) {
		const paint = new THREE.Mesh(piecesGeometry(pieces), painted(color));
		paint.renderOrder = order + 3 + i;
		group.add(paint);
	}
	group.position.set(at.x, y, at.y);
	group.rotation.y = Math.atan2(-dir.y, dir.x);
	return group;
}

export function setHandleState(object: THREE.Object3D, state: HandleState) {
	const body = object.children[1];
	if (body instanceof THREE.Mesh) body.material = shared().fill[state];
}

export function disposeHandleObject(object: THREE.Object3D) {
	object.traverse((o) => {
		if (o instanceof THREE.Mesh) o.geometry.dispose();
	});
}

export function hitsHandle(
	shape: HandleShape,
	at: Pt,
	dir: Pt,
	x: number,
	y: number,
	scale: number
) {
	const dx = x - at.x;
	const dy = y - at.y;
	const u = (dx * dir.x + dy * dir.y) / scale;
	const v = (-dx * dir.y + dy * dir.x) / scale;
	return (
		Math.abs(u) <= shape.along + HANDLE_HIT_SLACK_PX &&
		Math.abs(v) <= shape.across + HANDLE_HIT_SLACK_PX
	);
}
