import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { NodeDescription } from '../road-model/description';
import type { Drawing } from '../road-model/drawing';
import { dist, dot, neg, offsetPoint } from '../road-model/geometry';
import type { Pt } from '../road-model/model';

// From the roadway to the middle of a post.
const BESIDE = 1;
const ARM = 5.9;
// Past this many metres to a pixel a post is thinner than anything can show.
const SMALLEST = 0.45;

const STEEL = '#8f9698';
const KINDS = ['stop', 'yield', 'mast', 'arm', 'go', 'wait'] as const;
type Kind = (typeof KINDS)[number];

interface Post {
	kind: Kind;
	at: Pt;
	// The way the traffic it speaks to is heading.
	heading: Pt;
	long?: number;
}

function part(geometry: THREE.BufferGeometry, colour: string) {
	const flat = geometry.index ? geometry.toNonIndexed() : geometry;
	flat.deleteAttribute('uv');
	const { r, g, b } = new THREE.Color(colour);
	const count = flat.getAttribute('position').count;
	const colours = new Float32Array(count * 3);
	for (let i = 0; i < count; i++) colours.set([r, g, b], i * 3);
	return flat.setAttribute('color', new THREE.BufferAttribute(colours, 3));
}

const post = (radius: number, tall: number) =>
	part(
		new THREE.CylinderGeometry(radius * 0.8, radius, tall, 8, 1, true).translate(0, tall / 2, 0),
		STEEL
	);

// A plate facing traffic that heads towards -z.
const plate = (
	radius: number,
	sides: number,
	turn: number,
	high: number,
	z: number,
	colour: string
) => part(new THREE.CircleGeometry(radius, sides, turn).translate(0, high, z), colour);

function lights(lit: 0 | 2) {
	const colours = [
		['#ff4a3a', '#4a1b17'],
		['#ffc23a', '#4a3a17'],
		['#3dffa0', '#17452f']
	];
	return mergeGeometries([
		part(new THREE.BoxGeometry(0.36, 1.05, 0.24).translate(0, ARM - 0.35, 0), '#2b2f30'),
		...colours.map(([on, off], i) =>
			plate(0.125, 16, 0, ARM - 0.03 - 0.32 * i, 0.125, i === lit ? on : off)
		)
	])!;
}

function shapes(): Record<Kind, THREE.BufferGeometry> {
	const eighth = Math.PI / 8;
	return {
		stop: mergeGeometries([
			post(0.045, 2.5),
			plate(0.42, 8, eighth, 2.3, 0.06, '#f4f2ea'),
			plate(0.375, 8, eighth, 2.3, 0.065, '#c22f2a'),
			part(new THREE.PlaneGeometry(0.46, 0.13).translate(0, 2.3, 0.07), '#f4f2ea'),
			part(
				new THREE.CircleGeometry(0.42, 8, eighth).rotateY(Math.PI).translate(0, 2.3, 0.05),
				STEEL
			)
		])!,
		yield: mergeGeometries([
			post(0.045, 2.5),
			plate(0.5, 3, -Math.PI / 2, 2.35, 0.06, '#c22f2a'),
			plate(0.27, 3, -Math.PI / 2, 2.35, 0.065, '#f4f2ea'),
			part(
				new THREE.CircleGeometry(0.5, 3, Math.PI / 2)
					.rotateY(Math.PI)
					.rotateZ(Math.PI)
					.translate(0, 2.35, 0.05),
				STEEL
			)
		])!,
		mast: post(0.13, ARM + 0.4),
		// A metre long, reaching out to the left. Stretched to span its lanes.
		arm: part(
			new THREE.CylinderGeometry(0.06, 0.09, 1, 8, 1, true)
				.rotateZ(Math.PI / 2)
				.translate(-0.5, ARM + 0.2, 0),
			STEEL
		),
		go: lights(2),
		wait: lights(0)
	};
}

// Signs stand on the right of the traffic they speak to, at its line. Lights
// hang over the far side of the junction, where a waiting driver looks.
export function postsOf(node: NodeDescription): Post[] {
	const posts: Post[] = [];
	const signalled = node.approaches.filter(({ control }) => control === 'signal');
	const first = node.ends.find((end) => end.key === signalled[0]?.end)?.frame.out;
	for (const { end: key, control } of node.approaches) {
		if (control === 'none') continue;
		const end = node.ends.find((e) => e.key === key)!;
		const heading = neg(end.frame.out);
		const right = { x: -heading.y, y: heading.x };
		const incoming = end.lanes.filter((lane) => lane.flow === 'in');
		if (!incoming.length) continue;
		const across = (p: Pt) => dot(p, right);
		const line = node.signs.find(
			(sign) =>
				(sign.kind === 'stop' || sign.kind === 'yield') &&
				sign.lanes.some((lane) => `${lane.road}:${lane.end}` === key)
		);
		const at =
			line && line.kind !== 'end' && line.kind !== 'arrow'
				? [line.a, line.b]
				: incoming.map((l) => l.point);
		const curb = at.reduce((a, b) => (across(b) > across(a) ? b : a));
		if (control !== 'signal') {
			posts.push({ kind: control, at: offsetPoint(curb, right, BESIDE), heading });
			continue;
		}
		const facing = node.ends
			.filter((e) => e !== end && dot(e.frame.out, heading) > 0.8)
			.sort((a, b) => dot(b.frame.out, heading) - dot(a.frame.out, heading))[0];
		// Level with the approach's own curb, but over on the far side.
		const reach = facing
			? dot({ x: facing.frame.p.x - curb.x, y: facing.frame.p.y - curb.y }, heading)
			: 0;
		const over = (p: Pt) => offsetPoint(p, heading, Math.max(0, reach));
		const sides = facing
			? facing.lanes.flatMap(({ left, right: r }) =>
					[left, r].map((o) => across(offsetPoint(facing.frame.p, facing.frame.n, o)))
				)
			: [];
		const out = Math.max(BESIDE, ...sides.map((s) => s - across(curb) + 0.6));
		const foot = offsetPoint(over(curb), right, Math.min(out, 9));
		const middles = incoming.map((lane) => over(lane.point));
		const farthest = middles.reduce((a, b) => (across(b) < across(a) ? b : a));
		posts.push({ kind: 'mast', at: foot, heading });
		posts.push({ kind: 'arm', at: foot, heading, long: across(foot) - across(farthest) + 0.4 });
		const kind = Math.abs(dot(heading, first!)) > 0.7 ? 'go' : 'wait';
		for (const middle of middles) {
			const along = dot({ x: foot.x - middle.x, y: foot.y - middle.y }, heading);
			posts.push({ kind, at: offsetPoint(middle, heading, along), heading });
		}
	}
	// Two arms of one street can want the same post.
	return posts.filter(
		(p, i) => !posts.slice(0, i).some((q) => q.kind === p.kind && dist(p.at, q.at) < 0.8)
	);
}

export class SignRenderer {
	readonly group = new THREE.Group();
	private geometry = shapes();
	private material = new THREE.MeshLambertMaterial({ vertexColors: true });
	private known = new Map<string, { node: NodeDescription; posts: Post[] }>();
	private meshes = new Map<Kind, THREE.InstancedMesh>();

	constructor(scene: THREE.Scene) {
		scene.add(this.group);
	}

	update(drawing: Drawing) {
		const next: typeof this.known = new Map();
		let changed = false;
		for (const { id } of drawing.place.junctions) {
			const node = drawing.node(id);
			// Signs on a bridge would have to climb with it. They stay on the ground.
			if (!node || node.ends.some((end) => end.road.elevated || end.road.sloped)) continue;
			let entry = this.known.get(id);
			if (entry?.node !== node) {
				entry = { node, posts: postsOf(node) };
				changed = true;
			}
			next.set(id, entry);
		}
		changed ||= next.size !== this.known.size;
		this.known = next;
		if (changed) this.place();
	}

	detail(worldPerPixel: number) {
		for (const mesh of this.meshes.values()) mesh.visible = worldPerPixel < SMALLEST;
	}

	private place() {
		const posts = [...this.known.values()].flatMap((entry) => entry.posts);
		const matrix = new THREE.Matrix4();
		for (const kind of KINDS) {
			const list = posts.filter((p) => p.kind === kind);
			let mesh = this.meshes.get(kind);
			if (!mesh || mesh.instanceMatrix.count < list.length) {
				mesh?.removeFromParent();
				mesh?.dispose();
				if (!list.length) continue;
				const room = Math.ceil(list.length * 1.5);
				mesh = new THREE.InstancedMesh(this.geometry[kind], this.material, room);
				mesh.castShadow = mesh.receiveShadow = true;
				mesh.raycast = () => {};
				this.meshes.set(kind, mesh);
				this.group.add(mesh);
			}
			for (const [i, { at, heading, long = 1 }] of list.entries()) {
				matrix.makeRotationY(Math.atan2(-heading.x, -heading.y));
				matrix.scale(new THREE.Vector3(long, 1, 1)).setPosition(at.x, 0, at.y);
				mesh.setMatrixAt(i, matrix);
			}
			mesh.count = list.length;
			mesh.instanceMatrix.needsUpdate = true;
			mesh.computeBoundingSphere();
		}
	}

	destroy() {
		this.group.removeFromParent();
		for (const mesh of this.meshes.values()) mesh.dispose();
		for (const geometry of Object.values(this.geometry)) geometry.dispose();
		this.material.dispose();
	}
}
