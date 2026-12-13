import type { Pt } from '../road-model/model';
import * as THREE from 'three';
import { cubic, dist, offsetPoint } from '../road-model/geometry';
import { sameLaneRef, type LaneConnection } from '../core/lane-connections';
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

export const CONNECTION_Y = 0.3;
const DOT_Y = 0.31;
const RING_INNER = 0.55;
const HOVER_SCALE = 1.35;
const ARC_SAMPLES = 30;
const ARC_ORDER = 4;
const RUBBER_ORDER = 5;
const DOT_ORDER = 9;

type RubberState = 'neutral' | 'valid' | 'invalid';

function arcCurve({ fromPoint, toPoint, fromDir, toDir }: LaneConnection) {
	const reach = dist(fromPoint, toPoint) * 0.4;
	const a = offsetPoint(fromPoint, fromDir, reach);
	const b = offsetPoint(toPoint, toDir, -reach);
	return Array.from({ length: ARC_SAMPLES + 1 }, (_, i) =>
		cubic(fromPoint, a, b, toPoint, i / ARC_SAMPLES)
	);
}

function distanceToStretch(p: Pt, a: Pt, b: Pt) {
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
	private height = 0;
	private rubber: THREE.Mesh | null = null;
	private screenSized: ScreenSized;
	private dots: { ref: LaneRef; group: THREE.Group }[] = [];
	private arcs: { connection: LaneConnection; curve: Pt[]; mesh: THREE.Mesh }[] = [];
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
		endpoints: { ref: LaneRef; point: Pt; flow: 'in' | 'out' | 'both' }[],
		height = 0
	) {
		this.clear();
		this.height = height;
		if (connections.length === 0 && endpoints.length === 0) return;

		const arcGroup = new THREE.Group();
		for (const c of connections) {
			const curve = arcCurve(c);
			const mesh = new THREE.Mesh(
				editorLineGeometry(curve, CONNECTION_Y + height),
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
			const group = handleObject(shape, endpoint.point, { x: 1, y: 0 }, DOT_Y + height, DOT_ORDER);
			this.screenSized.set(group, LANE_DOT_MAX_RADIUS / LANE_DOT_PX);
			dotGroup.add(group);
			this.dots.push({ ref: endpoint.ref, group });
		}
		this.scene.add(dotGroup);
		this.dotGroup = dotGroup;
		this.applyDotStates();
	}

	setHovered(ref: LaneRef | null, movement: LaneConnection | null = null) {
		this.hoveredRef = ref;
		this.hoveredMovement = movement;
		this.dragTargetRef = null;
		this.applyDotStates();
		this.applyArcStates();
	}

	// At a tilt, a vertical pixel spans more ground than a horizontal one. Measure hits in screen space.
	movementNear(at: Pt, right: Pt, down: Pt, reach: number) {
		const across = { x: right.x - at.x, y: right.y - at.y };
		const along = { x: down.x - at.x, y: down.y - at.y };
		const area = across.x * along.y - across.y * along.x;
		if (Math.abs(area) < 1e-12) return null;
		const cursor = { x: 0, y: 0 };
		const onScreen = (p: Pt) => {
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

	get lit() {
		return this.arcs
			.filter((arc) => arc.mesh.material === this.highlightArcMaterial)
			.map(({ connection: c }) => ({ from: c.from, to: c.to }));
	}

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

	showRubberBand(from: Pt, to: Pt, state: RubberState = 'neutral') {
		this.hideRubberBand();
		this.rubberMaterial.color.setHex(
			state === 'valid' ? VALID_COLOR : state === 'invalid' ? DANGER_COLOR : HANDLE_FILL
		);
		const mesh = new THREE.Mesh(
			editorLineGeometry([from, to], DOT_Y + this.height),
			this.rubberMaterial
		);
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
