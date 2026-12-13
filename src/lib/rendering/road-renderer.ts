import * as THREE from 'three';
import type { Graph } from '../core/graph';
import { Network, type Derived } from '../core/place';
import type { Description } from '../road-model/description';
import { Drawing, type Preview } from '../road-model/drawing';
import { work } from '../road-model/work';
import { LAYERS, trianglesOf } from './road-meshes';

const TINT = 0.7;
const ROAD_Y = 0.07;

export class RoadRenderer {
	private builder = new Network();
	scene: Drawing | null = null;
	derived: Derived | null = null;
	private root = new THREE.Group();
	private pieces = new Map<
		string,
		{ description: Description; group: THREE.Group; overlay?: THREE.Group }
	>();
	private materials = new Map<string, THREE.MeshBasicMaterial>();
	private connections?: ReturnType<typeof connectionStyle>;
	private tinted: number | null = null;

	constructor(
		private three: THREE.Scene,
		private look: { opacity: number; lift: number } = { opacity: 1, lift: 0 }
	) {
		this.root.position.y = look.lift;
		this.three.add(this.root);
	}

	// With `only`, draws just those roads and the junctions at those nodes.
	update(graph: Graph, only?: Preview) {
		const derived = this.builder.update(graph);
		this.derived = derived;
		const scene = (this.scene ??= new Drawing(derived.place, derived.roadsById));
		scene.place = derived.place;
		scene.roadsById = derived.roadsById;
		scene.build(only);

		const live = new Set<string>();
		for (const road of derived.place.roads) {
			const description = scene.road(road.id);
			if (!description) continue;
			live.add(`road:${road.id}`);
			this.place(`road:${road.id}`, description);
		}
		for (const j of derived.place.junctions) {
			const description = scene.node(j.id);
			if (!description || (only && !j.members.some((id) => only.nodes.has(id)))) continue;
			live.add(`junction:${j.id}`);
			this.place(`junction:${j.id}`, description);
		}
		for (const [id, piece] of this.pieces) {
			if (live.has(id)) continue;
			this.dispose(piece.group);
			this.pieces.delete(id);
		}
	}

	tint(colour: number | null) {
		if (colour === this.tinted) return;
		this.tinted = colour;
		for (const [colour, m] of this.materials) m.color.copy(this.colourOf(colour));
	}

	private colourOf(colour: string) {
		const own = new THREE.Color(colour);
		return this.tinted === null ? own : own.lerp(new THREE.Color(this.tinted), TINT);
	}

	holdTaper(nodeId: string | null) {
		this.builder.hold(nodeId);
	}

	taperLimits(nodeId: string) {
		return this.builder.limits.get(nodeId);
	}

	setShowConnections(show: boolean) {
		if (show === !!this.connections) return;
		if (show) {
			this.connections = connectionStyle();
			for (const piece of this.pieces.values())
				piece.overlay = this.drawConnections(piece.group, piece.description);
		} else {
			for (const piece of this.pieces.values()) {
				if (piece.overlay) this.dispose(piece.overlay);
				piece.overlay = undefined;
			}
			for (const resource of Object.values(this.connections!)) resource.dispose();
			this.connections = undefined;
		}
	}

	private place(id: string, description: Description) {
		const existing = this.pieces.get(id);
		if (existing?.description === description) return;
		if (id.startsWith('road:')) work.roads++;
		else if (id.startsWith('junction:')) work.junctions++;
		if (existing?.overlay) this.dispose(existing.overlay);
		const group = existing?.group ?? new THREE.Group();
		const batches = trianglesOf(description);
		while (group.children.length > batches.length) this.dispose(group.children.at(-1)!);
		for (const [i, batch] of batches.entries()) {
			const material = this.material(batch.colour);
			let mesh = group.children[i] as THREE.Mesh;
			if (!mesh) {
				mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
				mesh.position.y = ROAD_Y;
				group.add(mesh);
			}
			mesh.material = material;
			mesh.renderOrder = batch.level - LAYERS.length;
			// Keep the GPU buffer while the number of triangles is unchanged.
			const count = batch.tris.length / 2;
			let position = mesh.geometry.getAttribute('position');
			if (!position || position.count !== count) {
				if (position) {
					mesh.geometry.dispose();
					mesh.geometry = new THREE.BufferGeometry();
				}
				position = new THREE.BufferAttribute(new Float32Array(count * 3), 3);
				mesh.geometry.setAttribute('position', position);
			}
			for (let k = 0; k < count; k++)
				position.setXYZ(k, batch.tris[k * 2], 0, batch.tris[k * 2 + 1]);
			position.needsUpdate = true;
			mesh.geometry.boundingSphere = mesh.geometry.boundingBox = null;
		}
		if (!existing) this.root.add(group);
		const overlay = this.connections && this.drawConnections(group, description);
		this.pieces.set(id, { description, group, overlay });
	}

	private material(colour: string) {
		let m = this.materials.get(colour);
		if (!m) {
			m = new THREE.MeshBasicMaterial({
				color: this.colourOf(colour),
				side: THREE.DoubleSide,
				transparent: this.look.opacity < 1,
				opacity: this.look.opacity,
				depthFunc: THREE.AlwaysDepth
			});
			this.materials.set(colour, m);
		}
		return m;
	}

	private drawConnections(parent: THREE.Group, d: Description) {
		const style = this.connections!;
		const junction = 'paths' in d;
		const lines = junction ? d.paths : d.crossings;
		if (!junction && !lines.length) return;
		const group = new THREE.Group();
		group.renderOrder = 10;
		parent.add(group);
		const y = ROAD_Y + 0.2;
		// A single set of segments per junction, with a fresh dash phase for every route.
		if (lines.length) {
			const positions: number[] = [];
			const distances: number[] = [];
			const indices: number[] = [];
			for (const { line } of lines) {
				let distance = 0;
				for (let i = 0; i < line.length; i++) {
					const k = distances.length;
					const x = Math.fround(line[i].x),
						z = Math.fround(line[i].y);
					if (i) {
						indices.push(k - 1, k);
						distance += Math.hypot(x - positions[3 * k - 3], z - positions[3 * k - 1]);
					}
					positions.push(x, y, z);
					distances.push(distance);
				}
			}
			const geometry = new THREE.BufferGeometry();
			geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
			geometry.setAttribute('lineDistance', new THREE.Float32BufferAttribute(distances, 1));
			geometry.setIndex(indices);
			const segments = new THREE.LineSegments(geometry, junction ? style.path : style.crossing);
			segments.renderOrder = 20;
			group.add(segments);
		}
		if (junction) {
			const lanes = d.ends.flatMap((e) => e.lanes).filter((l) => l.flow !== 'none');
			const dots = lanes.filter((l) => l.flow === 'in');
			const matrix = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
			for (const [points, shape, material, lift, order] of [
				[lanes, style.ring, style.outer, 0, 21],
				[dots, style.dot, style.inner, 0.01, 22]
			] as const) {
				if (!points.length) continue;
				const mesh = new THREE.InstancedMesh(shape, material, points.length);
				points.forEach(({ point }, i) =>
					mesh.setMatrixAt(i, matrix.setPosition(point.x, y + lift, point.y))
				);
				mesh.renderOrder = order;
				group.add(mesh);
			}
		}
		return group;
	}

	private dispose(object: THREE.Object3D) {
		object.traverse((o) => {
			if (o instanceof THREE.InstancedMesh) o.dispose();
			else if (o instanceof THREE.Mesh || o instanceof THREE.Line) o.geometry.dispose();
		});
		object.removeFromParent();
	}

	clear() {
		for (const piece of this.pieces.values()) this.dispose(piece.group);
		this.pieces.clear();
		this.scene = null;
		this.builder = new Network();
	}

	destroy() {
		this.clear();
		for (const m of this.materials.values()) m.dispose();
		this.root.removeFromParent();
		this.setShowConnections(false);
	}
}

function connectionStyle() {
	const base = { depthTest: false, transparent: true };
	const line = (color: number) =>
		new THREE.LineDashedMaterial({ ...base, color, dashSize: 0.8, gapSize: 0.6 });
	return {
		path: line(0x7fd3ff),
		crossing: line(0xffa94d),
		inner: new THREE.MeshBasicMaterial({ ...base, color: 0xffffff }),
		outer: new THREE.MeshBasicMaterial({ ...base, color: 0x111111 }),
		ring: new THREE.CircleGeometry(0.45, 16),
		dot: new THREE.CircleGeometry(0.32, 16)
	};
}
