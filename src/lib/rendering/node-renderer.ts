import * as THREE from 'three';
import type { Node } from '../core/node.svelte';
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

type Pt = { x: number; y: number };

// A rectangle's corners, `g` further out all round.
const grown = (r: Pt[], g: number) =>
	r.map((p, i) => {
		const out = [r[(i + 3) % 4], r[(i + 1) % 4]].map((q) => {
			const l = Math.hypot(p.x - q.x, p.y - q.y) || 1;
			return { x: ((p.x - q.x) / l) * g, y: ((p.y - q.y) / l) * g };
		});
		return { x: p.x + out[0].x + out[1].x, y: p.y + out[0].y + out[1].y };
	});

// Node markers: outline rings of one fixed size on screen (NODE_RING_PX),
// modelled in pixels and scaled to world units per pixel each frame by the
// scene manager. Only revealed rings are registered for that scaling.
// Cyan means hover, yellow means selected — rings revealed as part of a
// selection take the selected tone, rings revealed by hover the hover one.
// A crosswalk point shows no ring where it is drawn: its band (`band`, the
// four corners of its body as drawn) is outlined instead, in the ring's tones
// and stroke, just outside the stripes. The stroke is a fixed width on
// screen, so a shown outline is laid out again before any frame drawn at a
// new zoom.
//
// A loose end (`loose` in core/anchors.ts) carries a badge, the dead-end
// sign, at the ring's centre whether or not its ring shows: the size of a
// handle on screen, turned to face the camera so it reads upright at any
// heading and tilt, painted over the roads and rings and under every handle.
const NODE_OPACITY = 0.9;
const LOOSE_ORDER = 2;
// A badge is modelled on the ground plane; this stands it up to face +z.
const STAND_UP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

export type NodeTone = 'hover' | 'selected' | 'danger';
const NODE_SEGMENTS = 48;

// A node ring in pixel units, for anything that previews one (the draw ghost,
// split and paste markers); register the mesh in `screenSized` to size it.
export function nodeRingGeometry() {
	return new THREE.RingGeometry(NODE_RING_PX - RING_THICKNESS_PX, NODE_RING_PX, NODE_SEGMENTS);
}

// A crosswalk band's outline (`inner`, its four corners in order round it):
// a ring's stroke at `wpp` world units per pixel, just outside it, on the
// ground plane.
export function bandOutline(inner: Pt[], wpp: number) {
	const out = grown(inner, RING_THICKNESS_PX * wpp);
	const positions = [0, 1, 2, 3].flatMap((i) => {
		const j = (i + 1) % 4;
		return [out[i], out[j], inner[j], out[i], inner[j], inner[i]].flatMap((q) => [q.x, 0, q.y]);
	});
	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
	return geometry;
}

// Above every road layer so hover/selection rings are never hidden under the
// road.
export const NODE_Y_OFFSET = 0.4;

export class NodeRenderer {
	private scene: THREE.Scene;
	private screenSized: ScreenSized;
	// Every ring is the same shape, so they share one geometry.
	private geometry = nodeRingGeometry();
	private meshes = new Map<string, THREE.Mesh>();
	private selectedNodes = new Set<string>();
	private hoveredNode: string | null = null;
	private revealed = new Map<string, NodeTone>();
	private bands = new Map<string, Pt[]>();
	private markers = new Map<string, THREE.Object3D>();
	// The way every badge faces, kept to the camera's before each frame.
	private facing = new THREE.Quaternion();
	private turn = new THREE.Quaternion();
	private wpp = 0;

	constructor(
		scene: THREE.Scene,
		screenSized: ScreenSized,
		beforeFrame: FrameHooks,
		camera: THREE.Camera
	) {
		this.scene = scene;
		this.screenSized = screenSized;
		beforeFrame.add((wpp) => {
			const facing = this.turn.copy(camera.quaternion).multiply(STAND_UP);
			if (!facing.equals(this.facing)) {
				this.facing.copy(facing);
				for (const badge of this.markers.values()) badge.quaternion.copy(facing);
			}
			if (wpp === this.wpp) return;
			this.wpp = wpp;
			for (const nodeId of this.bands.keys()) this.outline(nodeId);
		});
	}

	// What each revealed node shows: its tone, and whether as an outline.
	get shown() {
		return [...this.revealed].map(([id, tone]) => ({ id, tone, outline: this.bands.has(id) }));
	}

	// The loose ends shown with a badge.
	get loose() {
		return [...this.markers.keys()];
	}

	private mark(nodeId: string, p: Pt | null) {
		const marker = this.markers.get(nodeId);
		if (!p) {
			if (marker) this.unmark(nodeId, marker);
		} else if (!marker) {
			const badge = handleObject(DEAD_END_BADGE, p, { x: 1, y: 0 }, NODE_Y_OFFSET, LOOSE_ORDER);
			badge.quaternion.copy(this.facing);
			this.scene.add(badge);
			this.screenSized.set(badge, Infinity);
			this.markers.set(nodeId, badge);
		} else {
			marker.position.set(p.x, NODE_Y_OFFSET, p.y);
		}
	}

	private unmark(nodeId: string, marker: THREE.Object3D) {
		this.scene.remove(marker);
		this.screenSized.delete(marker);
		disposeHandleObject(marker);
		this.markers.delete(nodeId);
	}

	private outline(nodeId: string) {
		const mesh = this.meshes.get(nodeId);
		const inner = this.bands.get(nodeId);
		if (!mesh?.visible || !inner) return;
		if (mesh.geometry !== this.geometry) mesh.geometry.dispose();
		mesh.geometry = bandOutline(inner, this.wpp);
	}

	createNode(node: Node) {
		const material = new THREE.MeshBasicMaterial({
			color: HOVER_COLOR,
			transparent: true,
			opacity: NODE_OPACITY,
			side: THREE.DoubleSide
		});
		const mesh = new THREE.Mesh(this.geometry, material);

		mesh.rotation.x = -Math.PI / 2;
		mesh.position.set(node.x, NODE_Y_OFFSET, node.y);
		mesh.userData = { type: 'node', id: node.id };
		mesh.visible = false;

		this.scene.add(mesh);
		this.meshes.set(node.id, mesh);
		this.applyVisibility(node.id);

		return mesh;
	}

	// Where the ring shows (see nodePoint), or the crosswalk's `band`; a node
	// without a ring gets one, and one whose band comes or goes swaps. Its
	// marker follows whether it is `loose`.
	setPosition(node: Node, p: Pt, band: Pt[] | null, loose: boolean) {
		this.mark(node.id, loose ? p : null);
		const mesh = this.meshes.get(node.id) ?? this.createNode(node);
		const had = this.bands.has(node.id);
		if (band) this.bands.set(node.id, band);
		else this.bands.delete(node.id);
		if (!band !== !had) {
			if (mesh.geometry !== this.geometry) mesh.geometry.dispose();
			mesh.geometry = this.geometry;
			mesh.rotation.x = band ? 0 : -Math.PI / 2;
			mesh.scale.setScalar(1);
			this.applyVisibility(node.id);
		}
		if (band) {
			mesh.position.set(0, NODE_Y_OFFSET, 0);
			return this.outline(node.id);
		}
		if (mesh.position.x !== p.x || mesh.position.z !== p.y)
			mesh.position.set(p.x, NODE_Y_OFFSET, p.y);
	}

	// Drops the rings of nodes that are gone.
	keepOnly(nodes: ReadonlyMap<string, unknown>) {
		for (const nodeId of [...this.meshes.keys()]) if (!nodes.has(nodeId)) this.removeNode(nodeId);
	}

	removeNode(nodeId: string) {
		const mesh = this.meshes.get(nodeId);
		if (mesh) {
			this.scene.remove(mesh);
			this.screenSized.delete(mesh);
			(mesh.material as THREE.Material).dispose();
			if (mesh.geometry !== this.geometry) mesh.geometry.dispose();
			this.meshes.delete(nodeId);
		}
		const marker = this.markers.get(nodeId);
		if (marker) this.unmark(nodeId, marker);
		this.selectedNodes.delete(nodeId);
		this.revealed.delete(nodeId);
		this.bands.delete(nodeId);
		if (this.hoveredNode === nodeId) {
			this.hoveredNode = null;
		}
	}

	setSelected(nodeId: string, selected: boolean) {
		if (selected) {
			this.selectedNodes.add(nodeId);
		} else {
			this.selectedNodes.delete(nodeId);
		}
		this.applyStyle(nodeId);
	}

	setHovered(nodeId: string | null) {
		if (this.hoveredNode === nodeId) return;

		const previous = this.hoveredNode;
		this.hoveredNode = nodeId;
		if (previous) this.applyStyle(previous);
		if (nodeId) this.applyStyle(nodeId);
	}

	clearSelection() {
		const cleared = [...this.selectedNodes];
		this.selectedNodes.clear();
		for (const nodeId of cleared) {
			this.applyStyle(nodeId);
		}
	}

	private applyStyle(nodeId: string) {
		const mesh = this.meshes.get(nodeId);
		if (!mesh) return;

		const tone = this.revealed.get(nodeId);
		const selected = this.selectedNodes.has(nodeId) || tone === 'selected';
		const material = mesh.material as THREE.MeshBasicMaterial;
		material.color.setHex(selected ? SELECT_COLOR : tone === 'danger' ? DANGER_COLOR : HOVER_COLOR);
	}

	// Nodes are hidden by default; only revealed ones render — selection
	// endpoints and whatever is under the cursor, toned by why they show.
	setRevealed(tones: ReadonlyMap<string, NodeTone>) {
		for (const nodeId of [...this.revealed.keys()]) {
			if (!tones.has(nodeId)) {
				this.revealed.delete(nodeId);
				this.applyVisibility(nodeId);
			}
		}
		for (const [nodeId, tone] of tones) {
			if (this.revealed.get(nodeId) !== tone) {
				const isNew = !this.revealed.has(nodeId);
				this.revealed.set(nodeId, tone);
				if (isNew) this.applyVisibility(nodeId);
				this.applyStyle(nodeId);
			}
		}
	}

	private applyVisibility(nodeId: string) {
		const mesh = this.meshes.get(nodeId);
		if (!mesh) return;
		mesh.visible = this.revealed.has(nodeId);
		if (mesh.visible && !this.bands.has(nodeId)) this.screenSized.set(mesh, Infinity);
		else this.screenSized.delete(mesh);
		this.outline(nodeId);
	}

	clear() {
		for (const [nodeId] of this.meshes) {
			this.removeNode(nodeId);
		}
	}
}
