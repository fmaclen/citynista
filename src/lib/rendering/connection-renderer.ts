import * as THREE from 'three';
import type { LaneConnection } from '../core/lane-connections';
import { sameLaneRef } from '../core/lane-connections';
import type { LaneRef } from '../core/types';
import { editorLineGeometry, createEditorLineMaterial } from './editor-line';
import {
	DANGER_COLOR,
	HANDLE_FILL,
	HOVER_COLOR,
	LANE_DOT_MAX_RADIUS,
	LANE_DOT_PX,
	VALID_COLOR,
	type HandleState
} from './editor-palette';
import {
	disposeHandleObject,
	dotShape,
	handleObject,
	setHandleState,
	type ScreenSized
} from './handle-shapes';

// Lane connectors drawn above everything in connector mode: every allowed
// movement is a beaded editor line (see editor-line.ts), plus a dot at each lane
// mouth — a filled disc where traffic enters the node (drag from here), a hollow
// ring where it leaves (a passive target). Both are handles (see
// handle-shapes.ts), sized on screen up to LANE_DOT_MAX_RADIUS. The hovered
// dot and its movements turn the hover colour, as does a movement whose own
// line is hovered; while dragging, the dot under the cursor turns green on a
// valid exit, red on an invalid one.
export const CONNECTION_Y = 0.3;
const DOT_Y = 0.31;
const RING_INNER = 0.55;
const HOVER_SCALE = 1.35;
const ARC_SAMPLES = 30;
const ARC_ORDER = 4;
const RUBBER_ORDER = 5;
const DOT_ORDER = 9;

type RubberState = 'neutral' | 'valid' | 'invalid';
type Point = { x: number; y: number };

function cubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
	const u = 1 - t;
	return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

// A movement's line, sampled: it leaves and arrives along its lanes.
function arcCurve(c: LaneConnection) {
	const reach = Math.hypot(c.toPoint.x - c.fromPoint.x, c.toPoint.y - c.fromPoint.y) * 0.4;
	const c1x = c.fromPoint.x + c.fromDir.x * reach;
	const c1y = c.fromPoint.y + c.fromDir.y * reach;
	const c2x = c.toPoint.x - c.toDir.x * reach;
	const c2y = c.toPoint.y - c.toDir.y * reach;
	const curve: Point[] = [];
	for (let i = 0; i <= ARC_SAMPLES; i++) {
		const t = i / ARC_SAMPLES;
		curve.push({
			x: cubic(c.fromPoint.x, c1x, c2x, c.toPoint.x, t),
			y: cubic(c.fromPoint.y, c1y, c2y, c.toPoint.y, t)
		});
	}
	return curve;
}

// How far a point is from the stretch of line between a and b.
function distanceToStretch(p: Point, a: Point, b: Point) {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const along = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1);
	const t = Math.min(1, Math.max(0, along));
	return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t);
}

export class ConnectionRenderer {
	private scene: THREE.Scene;
	private dotGroup: THREE.Group | null = null;
	private arcGroup: THREE.Group | null = null;
	private rubber: THREE.Mesh | null = null;
	private screenSized: ScreenSized;
	// Each dot: its screen-sized group, which grows on hover and is tinted
	// for its state.
	private dots: { ref: LaneRef; group: THREE.Group }[] = [];
	private arcs: { connection: LaneConnection; curve: Point[]; mesh: THREE.Mesh }[] = [];
	private hoveredRef: LaneRef | null = null;
	private hoveredMovement: LaneConnection | null = null;
	private dragTargetRef: LaneRef | null = null;
	private dragValid = false;
	private inactiveMaterial = createEditorLineMaterial(DANGER_COLOR);
	private activeMaterial = createEditorLineMaterial(HANDLE_FILL);
	private highlightArcMaterial = createEditorLineMaterial(HOVER_COLOR);
	private rubberMaterial = createEditorLineMaterial(HANDLE_FILL);

	constructor(scene: THREE.Scene, screenSized: ScreenSized) {
		this.scene = scene;
		this.screenSized = screenSized;
	}

	show(
		connections: LaneConnection[],
		endpoints: { ref: LaneRef; point: Point; flow: 'in' | 'out' | 'both' }[]
	) {
		this.clear();
		if (connections.length === 0 && endpoints.length === 0) return;

		const arcGroup = new THREE.Group();
		for (const c of connections) {
			const curve = arcCurve(c);
			const mesh = new THREE.Mesh(
				editorLineGeometry(curve, CONNECTION_Y),
				c.inactive ? this.inactiveMaterial : this.activeMaterial
			);
			mesh.renderOrder = ARC_ORDER;
			arcGroup.add(mesh);
			this.arcs.push({ connection: c, curve, mesh });
		}
		this.scene.add(arcGroup);
		this.arcGroup = arcGroup;

		const dotGroup = new THREE.Group();
		for (const endpoint of endpoints) {
			// Filled disc = incoming or either way (drag from here), hollow ring =
			// outgoing.
			const shape = dotShape(LANE_DOT_PX, endpoint.flow !== 'out' ? 0 : LANE_DOT_PX * RING_INNER);
			const group = handleObject(shape, endpoint.point, { x: 1, y: 0 }, DOT_Y, DOT_ORDER);
			this.screenSized.set(group, LANE_DOT_MAX_RADIUS / LANE_DOT_PX);
			dotGroup.add(group);
			this.dots.push({ ref: endpoint.ref, group });
		}
		this.scene.add(dotGroup);
		this.dotGroup = dotGroup;
		this.applyDotStates();
	}

	// Highlight the dot under the cursor (hover tint, enlarged), or the
	// movement whose line is under it; pass null to clear. Used when not
	// dragging.
	setHovered(ref: LaneRef | null, movement: LaneConnection | null = null) {
		this.hoveredRef = ref;
		this.hoveredMovement = movement;
		this.dragTargetRef = null;
		this.applyDotStates();
		this.applyArcStates();
	}

	// The movement whose line passes nearest the cursor on screen, within
	// `reach` pixels of it. The cursor comes as where it lies on the lines'
	// level (`at`, CONNECTION_Y above the ground), with the pixels to its
	// right and below it: at a tilt a pixel covers more ground up the screen
	// than across it, so every distance is counted in those two steps. None
	// where the cursor is over the sky, and the steps come to nothing.
	movementNear(at: Point, right: Point, down: Point, reach: number) {
		const across = { x: right.x - at.x, y: right.y - at.y };
		const along = { x: down.x - at.x, y: down.y - at.y };
		const area = across.x * along.y - across.y * along.x;
		if (Math.abs(area) < 1e-12) return null;
		const cursor = { x: 0, y: 0 };
		const onScreen = (p: Point) => {
			const dx = p.x - at.x;
			const dy = p.y - at.y;
			return {
				x: (dx * along.y - dy * along.x) / area,
				y: (dy * across.x - dx * across.y) / area
			};
		};
		let best: LaneConnection | null = null;
		let bestDistance = reach;
		for (const arc of this.arcs) {
			const curve = arc.curve.map(onScreen);
			for (let i = 1; i < curve.length; i++) {
				const distance = distanceToStretch(cursor, curve[i - 1], curve[i]);
				if (distance < bestDistance) {
					bestDistance = distance;
					best = arc.connection;
				}
			}
		}
		return best;
	}

	// The movements drawn lit, each by the lanes it runs between, for ?model
	// scripts.
	get lit() {
		return this.arcs
			.filter((arc) => arc.mesh.material === this.highlightArcMaterial)
			.map(({ connection: c }) => ({ from: c.from, to: c.to }));
	}

	// A movement lights while its own line is hovered, or a dot it starts or
	// ends at.
	private applyArcStates() {
		for (const { connection: c, mesh } of this.arcs) {
			const lit =
				c === this.hoveredMovement ||
				(this.hoveredRef !== null &&
					(sameLaneRef(c.from, this.hoveredRef) || sameLaneRef(c.to, this.hoveredRef)));
			mesh.material = lit
				? this.highlightArcMaterial
				: c.inactive
					? this.inactiveMaterial
					: this.activeMaterial;
		}
	}

	// While dragging from `sourceRef`, mark the dot under the cursor green (valid
	// exit) or red (invalid).
	setDragFeedback(sourceRef: LaneRef, targetRef: LaneRef | null, valid: boolean) {
		this.hoveredRef = sourceRef;
		this.dragTargetRef = targetRef;
		this.dragValid = valid;
		this.applyDotStates();
	}

	private applyDotStates() {
		for (const dot of this.dots) {
			let state: HandleState = 'rest';
			let scale = 1;
			if (this.dragTargetRef && sameLaneRef(dot.ref, this.dragTargetRef)) {
				state = this.dragValid ? 'valid' : 'danger';
				scale = HOVER_SCALE;
			} else if (this.hoveredRef && sameLaneRef(dot.ref, this.hoveredRef)) {
				state = 'hover';
				scale = HOVER_SCALE;
			}
			setHandleState(dot.group, state);
			for (const mesh of dot.group.children) mesh.scale.setScalar(scale);
		}
	}

	showRubberBand(from: Point, to: Point, state: RubberState = 'neutral') {
		this.hideRubberBand();
		this.rubberMaterial.color.setHex(
			state === 'valid' ? VALID_COLOR : state === 'invalid' ? DANGER_COLOR : HANDLE_FILL
		);
		const mesh = new THREE.Mesh(editorLineGeometry([from, to], DOT_Y), this.rubberMaterial);
		mesh.renderOrder = RUBBER_ORDER;
		this.scene.add(mesh);
		this.rubber = mesh;
	}

	hideRubberBand() {
		if (!this.rubber) return;
		this.rubber.geometry.dispose();
		this.scene.remove(this.rubber);
		this.rubber = null;
	}

	clear() {
		this.hideRubberBand();
		for (const dot of this.dots) this.screenSized.delete(dot.group);
		this.dots = [];
		this.arcs = [];
		this.hoveredRef = null;
		this.hoveredMovement = null;
		this.dragTargetRef = null;
		for (const g of [this.dotGroup, this.arcGroup]) {
			if (!g) continue;
			disposeHandleObject(g);
			this.scene.remove(g);
		}
		this.dotGroup = null;
		this.arcGroup = null;
	}

	dispose() {
		this.clear();
		this.inactiveMaterial.dispose();
		this.activeMaterial.dispose();
		this.highlightArcMaterial.dispose();
		this.rubberMaterial.dispose();
	}
}
