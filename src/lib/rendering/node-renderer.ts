import { nodeHeight } from '../core/elevation';
import * as THREE from 'three';
import type { Graph } from '../core/graph';
import { loose } from '../core/anchors';
import { nodePoint } from '../core/road-line';
import {
	HOVER_COLOR,
	SELECT_COLOR,
	DANGER_COLOR,
	NODE_RING_PX,
	RING_THICKNESS_PX
} from './editor-palette';
import {
	DEAD_END_BADGE,
	disposeHandleObject,
	handleObject,
	type ScreenSized
} from './handle-shapes';
import type { FrameHooks } from './guide-renderer';

const NODE_OPACITY = 0.9;
const LOOSE_ORDER = 2;
// A badge is modelled on the ground plane; this stands it up to face +z.
const STAND_UP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

export type NodeTone = 'hover' | 'selected' | 'danger';
const NODE_SEGMENTS = 48;

export function nodeRingGeometry() {
	return new THREE.RingGeometry(NODE_RING_PX - RING_THICKNESS_PX, NODE_RING_PX, NODE_SEGMENTS);
}

// Above every road layer so hover/selection rings are never hidden under the
// road.
export const NODE_Y_OFFSET = 0.4;

export class NodeRenderer {
	private scene: THREE.Scene;
	private screenSized: ScreenSized;
	private geometry = nodeRingGeometry();
	private rings = new Map<string, { mesh: THREE.Mesh; tone: NodeTone }>();
	private materials = {
		hover: ringMaterial(HOVER_COLOR),
		selected: ringMaterial(SELECT_COLOR),
		danger: ringMaterial(DANGER_COLOR)
	};
	private markers = new Map<string, THREE.Object3D>();
	// The way every badge faces, kept to the camera's before each frame.
	private facing = new THREE.Quaternion();
	private turn = new THREE.Quaternion();

	constructor(
		scene: THREE.Scene,
		screenSized: ScreenSized,
		beforeFrame: FrameHooks,
		camera: THREE.Camera
	) {
		this.scene = scene;
		this.screenSized = screenSized;
		beforeFrame.add(() => {
			const facing = this.turn.copy(camera.quaternion).multiply(STAND_UP);
			if (!facing.equals(this.facing)) {
				this.facing.copy(facing);
				for (const badge of this.markers.values()) badge.quaternion.copy(facing);
			}
		});
	}

	get shown() {
		return [...this.rings].map(([id, { tone }]) => ({ id, tone }));
	}

	get loose() {
		return [...this.markers.keys()];
	}

	update(graph: Graph, building: boolean) {
		for (const [id, { mesh }] of this.rings) {
			const node = graph.nodes.get(id);
			if (!node) this.removeNode(id);
			else {
				const p = nodePoint(graph, node);
				mesh.position.set(p.x, NODE_Y_OFFSET + nodeHeight(graph, node), p.y);
			}
		}
		for (const [id, marker] of this.markers) {
			const node = graph.nodes.get(id);
			if (!building || !node || !loose(graph, node)) this.unmark(id, marker);
		}
		if (!building) return;
		for (const node of graph.nodes.values()) {
			if (!loose(graph, node)) continue;
			const p = nodePoint(graph, node);
			const marker = this.markers.get(node.id);
			if (marker) marker.position.set(p.x, NODE_Y_OFFSET + nodeHeight(graph, node), p.y);
			else {
				const badge = handleObject(
					DEAD_END_BADGE,
					p,
					{ x: 1, y: 0 },
					NODE_Y_OFFSET + nodeHeight(graph, node),
					LOOSE_ORDER
				);
				badge.quaternion.copy(this.facing);
				this.scene.add(badge);
				this.screenSized.set(badge, Infinity);
				this.markers.set(node.id, badge);
			}
		}
	}

	private unmark(nodeId: string, marker: THREE.Object3D) {
		this.scene.remove(marker);
		this.screenSized.delete(marker);
		disposeHandleObject(marker);
		this.markers.delete(nodeId);
	}

	removeNode(id: string) {
		const ring = this.rings.get(id);
		if (!ring) return;
		this.scene.remove(ring.mesh);
		this.screenSized.delete(ring.mesh);
		this.rings.delete(id);
	}

	setRevealed(graph: Graph, tones: ReadonlyMap<string, NodeTone>) {
		for (const id of this.rings.keys()) if (!tones.has(id)) this.removeNode(id);
		for (const [id, tone] of tones) {
			const ring = this.rings.get(id);
			if (ring) {
				ring.tone = tone;
				ring.mesh.material = this.materials[tone];
				continue;
			}
			const node = graph.nodes.get(id);
			if (!node) continue;
			const p = nodePoint(graph, node);
			const mesh = new THREE.Mesh(this.geometry, this.materials[tone]);
			mesh.rotation.x = -Math.PI / 2;
			mesh.position.set(p.x, NODE_Y_OFFSET + nodeHeight(graph, node), p.y);
			this.scene.add(mesh);
			this.screenSized.set(mesh, Infinity);
			this.rings.set(id, { mesh, tone });
		}
	}

	dispose() {
		for (const id of this.rings.keys()) this.removeNode(id);
		for (const [id, marker] of this.markers) this.unmark(id, marker);
		this.geometry.dispose();
		for (const material of Object.values(this.materials)) material.dispose();
	}
}

function ringMaterial(color: number) {
	return new THREE.MeshBasicMaterial({
		color,
		transparent: true,
		opacity: NODE_OPACITY,
		side: THREE.DoubleSide
	});
}
