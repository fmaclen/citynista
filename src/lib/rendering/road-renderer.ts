import * as THREE from 'three';
import { nodeHeight } from '../core/elevation';
import { roadProfile, junctionProfile, followGrade, type SurfaceProfile } from './surface-profile';
import { SupportRenderer } from './road-supports';
import type { Graph } from '../core/graph';
import { Network, type Derived } from '../core/place';
import type { Description } from '../road-model/description';
import { Drawing, type Preview } from '../road-model/drawing';
import { work } from '../road-model/work';
import { densify } from '../road-model/corners';
import { finish, type Finish } from './materials';
import { FlatLayers, type Part } from './flat-layers';
import { CURB, SLAB_LEVEL, slabEdges, trianglesOf, type SlabEdge } from './road-meshes';
import { COLOURS } from './road-palette';

const TINT = 0.7;
const ROAD_Y = 0.07;
// Negative, so the flat map is down before anything that stands on it.
const orderOf = (level: number) => level - 2 * SLAB_LEVEL;

const FINISH: Record<string, Finish> = {
	[COLOURS.asphalt]: 'asphalt',
	[COLOURS.grass]: 'grass',
	[COLOURS.dirt]: 'dirt',
	[COLOURS.concrete]: 'concrete',
	[COLOURS.curb]: 'concrete',
	[COLOURS.white]: 'paint',
	[COLOURS.yellow]: 'paint'
};

// The upright faces between the roadway and the tops of the slabs.
function curbFaces(slabs: SlabEdge[], start: number, profile?: SurfaceProfile) {
	const spans = profile
		? slabs.flatMap(({ a, b }) => {
				const line = densify([a, b], 2);
				return line.slice(1).map((q, i) => ({ a: line[i], b: q }));
			})
		: slabs;
	const top = ROAD_Y + CURB;
	const positions = new Float32Array(spans.length * 18);
	for (const [i, { a, b }] of spans.entries()) {
		const p = profile?.height(a.x, a.y) ?? start,
			q = profile?.height(b.x, b.y) ?? start;
		const corners = [
			[a.x, p, a.y],
			[b.x, q, b.y],
			[b.x, q + top, b.y],
			[a.x, p + top, a.y]
		];
		for (const [k, c] of [0, 1, 2, 0, 2, 3].entries()) positions.set(corners[c], 18 * i + 3 * k);
	}
	return positions;
}

export class RoadRenderer {
	private builder = new Network();
	scene: Drawing | null = null;
	derived: Derived | null = null;
	private root = new THREE.Group();
	private supports = new SupportRenderer(this.root);
	private flat = new FlatLayers(this.root);
	readonly raised = new Set<THREE.Group>();
	private pieces = new Map<
		string,
		{
			description: Description;
			start: number;
			profile?: SurfaceProfile;
			group: THREE.Group;
			overlay?: THREE.Group;
		}
	>();
	private materials = new Map<string, THREE.MeshBasicMaterial | THREE.MeshLambertMaterial>();
	private connections?: ReturnType<typeof connectionStyle>;
	private tinted: number | null = null;
	// What stood on level ground after the last update.
	private standing = new Set<Description>();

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

		const live = new Set<Description>();
		const profiles = new Map<Description, SurfaceProfile>();
		// Most towns lie flat. Only one with a raised node has grades to work out.
		let level = true;
		for (const node of graph.nodes.values()) if (node.height) level = false;
		const heightOf = (id: string) => (level ? 0 : nodeHeight(graph, graph.nodes.get(id)!));
		for (const road of derived.place.roads) {
			const description = scene.road(road.id);
			if (!description) continue;
			live.add(description);
			if (level && this.standing.has(description)) continue;
			const segment = graph.segments.get(road.id)!;
			const start = heightOf(segment.startNodeId);
			const end = heightOf(segment.endNodeId);
			const profile = start === end ? undefined : roadProfile(graph, segment, description);
			if (profile) profiles.set(description, profile);
			this.place(`road:${road.id}`, description, start, profile);
		}
		for (const j of derived.place.junctions) {
			const description = scene.node(j.id);
			if (!description || (only && !j.members.some((id) => only.nodes.has(id)))) continue;
			live.add(description);
			if (level && this.standing.has(description)) continue;
			const height = heightOf(j.members[0]);
			const profile = level ? undefined : junctionProfile(graph, description, height);
			if (profile) profiles.set(description, profile);
			this.place(`junction:${j.id}`, description, height, profile);
		}
		for (const [id, piece] of this.pieces) {
			if (live.has(piece.description)) continue;
			this.raised.delete(piece.group);
			this.flat.set(id, []);
			this.dispose(piece.group);
			this.pieces.delete(id);
		}
		this.standing = level ? live : new Set();
		if (this.raised.size) this.supports.update(graph, scene, this.look.opacity, only, profiles);
		else this.supports.clear();
	}

	tint(colour: number | null) {
		if (colour === this.tinted) return;
		this.tinted = colour;
		for (const m of this.materials.values()) m.color.copy(this.colourOf(m.name));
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
				piece.overlay = this.drawConnections(
					piece.group,
					piece.description,
					piece.start,
					piece.profile
				);
		} else {
			for (const piece of this.pieces.values()) {
				if (piece.overlay) this.dispose(piece.overlay);
				piece.overlay = undefined;
			}
			for (const resource of Object.values(this.connections!)) resource.dispose();
			this.connections = undefined;
		}
	}

	private place(id: string, description: Description, start: number, profile?: SurfaceProfile) {
		const existing = this.pieces.get(id);
		if (
			existing?.description === description &&
			existing.start === start &&
			existing.profile?.key === profile?.key
		)
			return;
		if (id.startsWith('road:')) work.roads++;
		else if (id.startsWith('junction:')) work.junctions++;
		if (existing?.overlay) this.dispose(existing.overlay);
		const group = existing?.group ?? new THREE.Group();
		const raised = !!(start || profile);
		// Finish the flat map in its usual paint order before drawing decks with depth testing.
		group.renderOrder = raised ? 1 : 0;
		if (raised) this.raised.add(group);
		else this.raised.delete(group);

		const parts = this.partsOf(description, start, raised, profile);
		const batched = !raised && this.look.opacity === 1;
		this.flat.set(id, batched ? parts : []);
		this.meshes(group, batched ? [] : parts, raised);
		if (!existing) this.root.add(group);
		const overlay = this.connections && this.drawConnections(group, description, start, profile);
		this.pieces.set(id, { description, start, profile, group, overlay });
	}

	private partsOf(d: Description, start: number, raised: boolean, profile?: SurfaceProfile) {
		const slabs = this.look.opacity < 1 ? undefined : slabEdges(d);
		const parts = trianglesOf(d, !!profile?.approach, slabs).map((batch): Part => {
			const surface = batch.approach ? profile?.approach?.(batch.approach) : profile;
			const { tris } = batch;
			let positions: Float32Array;
			const from: number[] | undefined = surface && batch.strokes && [];
			if (surface) positions = new Float32Array(followGrade(tris, surface, from));
			else {
				positions = new Float32Array((tris.length / 2) * 3);
				for (let i = 0, k = 0; i < tris.length; i += 2) {
					positions[k++] = tris[i];
					positions[k++] = start;
					positions[k++] = tris[i + 1];
				}
			}
			let strokes: Float32Array | undefined;
			if (batch.strokes) {
				strokes = new Float32Array(positions.length);
				for (let i = 0; i < strokes.length; i++) {
					const triangle = Math.floor(i / 9);
					strokes[i] = batch.strokes[3 * (from ? from[triangle] : triangle) + (i % 3)];
				}
			}
			const step = batch.raised ? batch.level - SLAB_LEVEL : batch.level;
			return {
				material: this.material(batch.colour, raised),
				order: orderOf(batch.level),
				y: ROAD_Y + (batch.raised ? CURB : 0) + (raised ? step * 0.003 : 0),
				positions,
				strokes
			};
		});
		if (slabs?.length)
			parts.push({
				material: this.material(COLOURS.curb, true),
				order: orderOf(SLAB_LEVEL - 0.5),
				y: 0,
				positions: curbFaces(slabs, start, profile)
			});
		return parts;
	}

	private meshes(group: THREE.Group, parts: Part[], raised: boolean) {
		while (group.children.length > parts.length) this.dispose(group.children.at(-1)!);
		for (const [i, { material, order, y, positions, strokes }] of parts.entries()) {
			let mesh = group.children[i] as THREE.Mesh | undefined;
			if (!mesh) {
				mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
				group.add(mesh);
			}
			mesh.material = material;
			mesh.position.y = y;
			mesh.renderOrder = order;
			mesh.receiveShadow = this.look.opacity === 1;
			mesh.castShadow = raised && mesh.receiveShadow;
			// Keep the GPU buffers while the number of triangles is unchanged.
			if (mesh.geometry.getAttribute('position')?.array.length !== positions.length) {
				mesh.geometry.dispose();
				mesh.geometry = new THREE.BufferGeometry();
			}
			for (const [name, values] of Object.entries({ position: positions, stroke: strokes })) {
				if (!values) continue;
				const kept = mesh.geometry.getAttribute(name) as THREE.BufferAttribute | undefined;
				if (kept) {
					kept.array.set(values);
					kept.needsUpdate = true;
				} else mesh.geometry.setAttribute(name, new THREE.BufferAttribute(values, 3));
			}
			mesh.geometry.boundingSphere = mesh.geometry.boundingBox = null;
		}
	}

	private material(colour: string, raised: boolean) {
		const key = raised ? colour + '|raised' : colour;
		let m = this.materials.get(key);
		if (!m) {
			const transparent = this.look.opacity < 1;
			const paint = FINISH[colour] === 'paint' && !transparent;
			const look = {
				name: colour,
				color: this.colourOf(colour),
				side: THREE.DoubleSide,
				transparent,
				opacity: this.look.opacity,
				// Lets the edges of lines blend while they still paint in the map's order.
				blending: paint ? THREE.CustomBlending : THREE.NormalBlending,
				// A flat preview tests against the city, but its coplanar layers
				// must paint in order without masking one another in the depth buffer.
				depthWrite: !paint && (raised || !transparent),
				depthFunc: raised || transparent ? THREE.LessEqualDepth : THREE.AlwaysDepth
			};
			m = transparent
				? new THREE.MeshBasicMaterial(look)
				: finish(new THREE.MeshLambertMaterial({ ...look, flatShading: true }), FINISH[colour]);
			this.materials.set(key, m);
		}
		return m;
	}

	private drawConnections(
		parent: THREE.Group,
		d: Description,
		start: number,
		profile?: SurfaceProfile
	) {
		const style = this.connections!;
		const junction = 'paths' in d;
		const lines = junction ? d.paths : d.crossings;
		if (!junction && !lines.length) return;
		const group = new THREE.Group();
		group.renderOrder = 10;
		parent.add(group);
		const y = ROAD_Y + 0.2 + start;
		const surface = profile?.height;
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
					positions.push(x, surface ? ROAD_Y + 0.2 + surface(x, z) : y, z);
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
					mesh.setMatrixAt(
						i,
						matrix.setPosition(
							point.x,
							(surface ? ROAD_Y + 0.2 + surface(point.x, point.y) : y) + lift,
							point.y
						)
					)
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
		this.flat.clear();
		this.raised.clear();
		this.supports.clear();
		this.pieces.clear();
		this.standing.clear();
		this.scene = null;
		this.builder = new Network();
	}

	destroy() {
		this.clear();
		this.supports.destroy();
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
