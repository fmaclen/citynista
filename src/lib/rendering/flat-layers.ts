import * as THREE from 'three';

export interface Part {
	material: THREE.Material;
	order: number;
	y: number;
	positions: Float32Array;
	// Three for each corner: the painted line it belongs to (materials.ts).
	strokes?: Float32Array;
}

interface Slot {
	geometry: number;
	reserved: number;
}

// One layer of the flat map, drawn in a single call however many streets it holds.
class Layer {
	readonly mesh: THREE.BatchedMesh;
	private slots = new Map<string, Slot>();
	private scratch = new THREE.BufferGeometry();

	constructor({ material, order, y }: Part) {
		this.mesh = new THREE.BatchedMesh(256, 1 << 15, 0, material);
		// Each street is culled on its own.
		this.mesh.frustumCulled = false;
		this.mesh.sortObjects = false;
		this.mesh.receiveShadow = true;
		this.mesh.renderOrder = order;
		this.mesh.position.y = y;
	}

	set(piece: string, { positions, strokes }: Part) {
		const count = positions.length / 3;
		this.scratch.setAttribute('position', new THREE.BufferAttribute(positions, 3));
		if (strokes) this.scratch.setAttribute('stroke', new THREE.BufferAttribute(strokes, 3));
		const slot = this.slots.get(piece);
		if (slot && count <= slot.reserved) {
			this.mesh.setGeometryAt(slot.geometry, this.scratch);
			return;
		}
		this.remove(piece);
		// Leave room to grow, so a street being dragged seldom has to move.
		const reserved = Math.ceil((count * 1.5) / 3) * 3;
		if (this.mesh.unusedVertexCount < reserved) this.mesh.optimize();
		if (this.mesh.unusedVertexCount < reserved) {
			const size = this.mesh.geometry.getAttribute('position')?.count ?? 0;
			this.mesh.setGeometrySize(2 * size + reserved, 0);
		}
		if (this.slots.size >= this.mesh.maxInstanceCount)
			this.mesh.setInstanceCount(2 * this.mesh.maxInstanceCount);
		const geometry = this.mesh.addGeometry(this.scratch, reserved);
		this.mesh.addInstance(geometry);
		this.slots.set(piece, { geometry, reserved });
	}

	remove(piece: string) {
		const slot = this.slots.get(piece);
		if (!slot) return;
		this.mesh.deleteGeometry(slot.geometry);
		this.slots.delete(piece);
	}

	dispose() {
		this.mesh.removeFromParent();
		this.mesh.dispose();
	}
}

export class FlatLayers {
	private layers = new Map<string, Layer>();
	private pieces = new Map<string, Set<Layer>>();

	constructor(private parent: THREE.Object3D) {}

	set(piece: string, parts: Part[]) {
		const used = new Set<Layer>();
		for (const part of parts) {
			if (!part.positions.length) continue;
			const key = `${part.material.uuid}|${part.order}`;
			let layer = this.layers.get(key);
			if (!layer) {
				this.layers.set(key, (layer = new Layer(part)));
				this.parent.add(layer.mesh);
			}
			layer.set(piece, part);
			used.add(layer);
		}
		for (const layer of this.pieces.get(piece) ?? []) if (!used.has(layer)) layer.remove(piece);
		if (used.size) this.pieces.set(piece, used);
		else this.pieces.delete(piece);
	}

	clear() {
		for (const layer of this.layers.values()) layer.dispose();
		this.layers.clear();
		this.pieces.clear();
	}
}
