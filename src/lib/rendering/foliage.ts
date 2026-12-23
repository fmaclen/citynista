import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { SCENE } from './road-palette';

// Lamps are set out along a street the way its trees are, so they share the works.
export const SPECIES = ['oak', 'street', 'palm', 'shrub', 'lamp'] as const;
export type Species = (typeof SPECIES)[number];
export type Foliage = Record<Species, { near: THREE.BufferGeometry; far: THREE.BufferGeometry }>;

function numbers(seed: number) {
	return () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 2 ** 32;
	};
}

const SIZE = 256;

// Two painted cards side by side: a spray of leaves and a palm frond. Grey, so
// each tree brings its own green.
function leafTexture() {
	const data = new Uint8Array(SIZE * 2 * SIZE * 4);
	// Bleed a mid tone under the cut-out edges, or they mip to dark fringes.
	for (let i = 0; i < data.length; i += 4) data.set([176, 176, 176, 0], i);
	const random = numbers(11);
	const leaf = (
		card: number,
		x: number,
		y: number,
		angle: number,
		long: number,
		wide: number,
		tone: number
	) => {
		const [c, s] = [Math.cos(angle), Math.sin(angle)];
		for (let py = Math.floor(y - long); py <= y + long; py++)
			for (let px = Math.floor(x - long); px <= x + long; px++) {
				if (px < 1 || py < 1 || px >= SIZE - 1 || py >= SIZE - 1) continue;
				const u = ((px - x) * c + (py - y) * s) / long;
				const v = (-(px - x) * s + (py - y) * c) / wide;
				// Pointed at both ends, with a lighter rib.
				if (Math.abs(v) > 1 - u * u) continue;
				const shade = Math.min(255, tone * (Math.abs(v) < 0.12 ? 1.12 : 1 - 0.1 * v));
				data.set([shade, shade, shade, 255], 4 * (py * SIZE * 2 + card * SIZE + px));
			}
	};
	for (let i = 0; i < 230; i++) {
		const angle = random() * Math.PI * 2;
		const reach = 108 * Math.sqrt(random());
		const [x, y] = [128 + Math.cos(angle) * reach, 128 + Math.sin(angle) * reach];
		// Later leaves lie on top, so paint from shade to light.
		const tone = 120 + (120 * i) / 230 + 14 * random();
		leaf(0, x, y, angle + 1.4 * (random() - 0.5), 13 + 7 * random(), 5.5 + 2.5 * random(), tone);
	}
	for (let i = 0; i < 46; i++) {
		const t = i / 45;
		const x = 8 + 232 * t;
		const long = 14 + 50 * Math.sin(Math.PI * (0.12 + 0.84 * t));
		for (const side of [-1, 1]) {
			const angle = side * (1.15 - 0.6 * t);
			const [dx, dy] = [Math.cos(angle) * long, Math.sin(angle) * long];
			leaf(1, x + dx, 128 + dy, angle, long, 3.6, 170 + 60 * random());
		}
	}
	leaf(1, 122, 128, 0, 122, 3, 235);
	const texture = new THREE.DataTexture(data, SIZE * 2, SIZE);
	texture.colorSpace = THREE.SRGBColorSpace;
	texture.minFilter = THREE.LinearMipmapLinearFilter;
	texture.magFilter = THREE.LinearFilter;
	texture.generateMipmaps = true;
	texture.needsUpdate = true;
	return texture;
}

export function foliageMaterial() {
	const material = new THREE.MeshLambertMaterial({
		map: leafTexture(),
		vertexColors: true,
		side: THREE.DoubleSide,
		alphaTest: 0.5,
		alphaToCoverage: true
	});
	material.onBeforeCompile = (shader) => {
		shader.fragmentShader = shader.fragmentShader
			// Averaging a cut-out down thins it. Give small crowns their leaves back.
			.replace(
				'#include <map_fragment>',
				`#include <map_fragment>
				vec2 texel = fwidth(vMapUv) * vec2(${2 * SIZE}.0, ${SIZE}.0);
				diffuseColor.a *= 1.0 + 0.35 * max(0.0, log2(max(texel.x, texel.y)));`
			)
			// Both faces of a card belong to the same round crown.
			.replace(
				'#include <normal_fragment_begin>',
				'#include <normal_fragment_begin>\nnormal = normalize(vNormal);'
			);
	};
	return material;
}

const tint = (hex: string) => new THREE.Color(hex);

class Builder {
	private positions: number[] = [];
	private normals: number[] = [];
	private colours: number[] = [];
	private uvs: number[] = [];

	vertex(p: THREE.Vector3, n: THREE.Vector3, c: THREE.Color, light: number, u: number, v: number) {
		this.positions.push(p.x, p.y, p.z);
		this.normals.push(n.x, n.y, n.z);
		this.colours.push(c.r * light, c.g * light, c.b * light);
		this.uvs.push(u, v);
	}

	build() {
		const geometry = new THREE.BufferGeometry();
		const set = (name: string, list: number[], size: number) =>
			geometry.setAttribute(name, new THREE.Float32BufferAttribute(list, size));
		set('position', this.positions, 3);
		set('normal', this.normals, 3);
		set('color', this.colours, 3);
		set('uv', this.uvs, 2);
		return geometry;
	}
}

interface Lobe {
	at: [number, number, number];
	radius: [number, number, number];
}

// Leaf sprays laid over a few rounded lobes and lit as one soft crown.
function crown(lobes: Lobe[], cards: number, size: number, seed: number, colour: string) {
	const random = numbers(seed);
	const out = new Builder();
	const green = tint(colour);
	const low = Math.min(...lobes.map(({ at, radius }) => at[1] - radius[1]));
	const high = Math.max(...lobes.map(({ at, radius }) => at[1] + radius[1]));
	const middle = new THREE.Vector3(0, low + (high - low) * 0.35, 0);
	const [right, up, facing] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
	const area = lobes.map(({ radius }) => radius[0] * radius[1]);
	const whole = area.reduce((a, b) => a + b);
	for (const [k, { at, radius }] of lobes.entries()) {
		const count = Math.round((cards * area[k]) / whole);
		for (let i = 0; i < count; i++) {
			// Spiral down from the top of the lobe, stopping short of its underside.
			const y = 1 - (1.55 * (i + 0.5)) / count;
			const ring = Math.sqrt(1 - y * y);
			const turn = i * 2.39996 + random() * 0.6;
			const out3 = new THREE.Vector3(Math.cos(turn) * ring, y, Math.sin(turn) * ring);
			const inset = 0.7 + 0.22 * random();
			const centre = new THREE.Vector3(...at).add(
				out3
					.clone()
					.multiply(new THREE.Vector3(...radius))
					.multiplyScalar(inset)
			);
			facing
				.copy(out3)
				.add(new THREE.Vector3(random() - 0.5, random() - 0.3, random() - 0.5).multiplyScalar(0.9))
				.normalize();
			right.set(facing.z, 0, -facing.x);
			if (right.lengthSq() < 1e-4) right.set(1, 0, 0);
			right.normalize().applyAxisAngle(facing, random() * Math.PI * 2);
			up.crossVectors(facing, right);
			const half = (size * (0.8 + 0.4 * random())) / 2;
			const tone = 0.92 + 0.16 * random();
			for (const [u, v] of [
				[0, 0],
				[1, 0],
				[1, 1],
				[0, 0],
				[1, 1],
				[0, 1]
			]) {
				const p = centre
					.clone()
					.addScaledVector(right, (2 * u - 1) * half)
					.addScaledVector(up, (2 * v - 1) * half);
				const normal = p.clone().sub(middle).normalize();
				normal.y += 0.35;
				normal.normalize();
				// Leaves deep under the crown see less of the sky.
				const lit = 0.7 + 0.4 * THREE.MathUtils.smoothstep(p.y, low, high);
				out.vertex(p, normal, green, lit * tone, u / 2, v);
			}
		}
	}
	return out.build();
}

// Something solid behind the leaves, so daylight doesn't show through the middle.
function heart({ at, radius }: Lobe, colour: string) {
	const ball = new THREE.IcosahedronGeometry(0.66, 1);
	ball.scale(...radius).translate(...at);
	return solid(ball, tint(colour), 0.55);
}

function solid(geometry: THREE.BufferGeometry, colour: THREE.Color, light = 1) {
	const flat = geometry.index ? geometry.toNonIndexed() : geometry;
	const count = flat.getAttribute('position').count;
	const colours = new Float32Array(count * 3);
	const uvs = new Float32Array(count * 2);
	for (let i = 0; i < count; i++) {
		// The middle of a leaf, where the card is opaque.
		uvs.set([0.25, 0.5], i * 2);
		colours.set([colour.r * light, colour.g * light, colour.b * light], i * 3);
	}
	flat.setAttribute('color', new THREE.BufferAttribute(colours, 3));
	flat.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
	return flat;
}

function limb(from: THREE.Vector3, to: THREE.Vector3, base: number, tip: number, sides = 7) {
	const length = from.distanceTo(to);
	const geometry = new THREE.CylinderGeometry(tip, base, length, sides, 1, true);
	geometry.translate(0, length / 2, 0);
	geometry.applyQuaternion(
		new THREE.Quaternion().setFromUnitVectors(
			new THREE.Vector3(0, 1, 0),
			to.clone().sub(from).normalize()
		)
	);
	geometry.translate(from.x, from.y, from.z);
	return solid(geometry, tint(SCENE.trunk), 1.25);
}

const at = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

function broadleaf(lobes: Lobe[], height: number, girth: number, cards: number, size: number) {
	const fork = at(0, height * 0.34, 0);
	return {
		near: mergeGeometries([
			limb(at(0, 0, 0), fork, girth, girth * 0.7),
			...lobes.map((lobe) => limb(fork, at(...lobe.at), girth * 0.6, girth * 0.2, 5)),
			...lobes.map((lobe) => heart(lobe, SCENE.canopy)),
			crown(lobes, cards, size, 5, SCENE.canopy)
		])!,
		far: crown(lobes, Math.round(cards / 5), size * 1.75, 9, SCENE.canopy)
	};
}

function palm() {
	const height = 8.4;
	const fronds = (count: number, steps: number) => {
		const out = new Builder();
		const random = numbers(3);
		const green = tint(SCENE.palm);
		for (let i = 0; i < count; i++) {
			const turn = (i / count) * Math.PI * 2 + 0.4 * random();
			const rise = 0.95 - 1.25 * ((i * 0.382) % 1);
			const [c, s] = [Math.cos(turn), Math.sin(turn)];
			const rib = (t: number) => {
				const along = 3.3 * t;
				return at(c * along, height + rise * along - 0.24 * along * along, s * along);
			};
			const across = at(-s, 0, c);
			for (let k = 0; k < steps; k++) {
				const [t0, t1] = [k / steps, (k + 1) / steps];
				const [p, q] = [rib(t0), rib(t1)];
				const corner = (point: THREE.Vector3, t: number, side: number) => {
					// The leaflets hang a little either side of the rib.
					const v = point.clone().addScaledVector(across, side * 0.95);
					v.y -= 0.22;
					const normal = at(c * 0.45, 1, s * 0.45).addScaledVector(across, side * 0.35);
					out.vertex(v, normal.normalize(), green, 0.75 + 0.3 * t, 0.5 + t / 2, 0.5 + side / 2);
				};
				for (const side of [-1, 1]) {
					const middle = (point: THREE.Vector3, t: number) =>
						out.vertex(
							point,
							at(c * 0.3, 1, s * 0.3).normalize(),
							green,
							0.8 + 0.3 * t,
							0.5 + t / 2,
							0.5
						);
					middle(p, t0);
					corner(p, t0, side);
					corner(q, t1, side);
					middle(p, t0);
					corner(q, t1, side);
					middle(q, t1);
				}
			}
		}
		return out.build();
	};
	return {
		near: mergeGeometries([limb(at(0, 0, 0), at(0, height, 0), 0.24, 0.15, 8), fronds(13, 3)])!,
		far: fronds(7, 1)
	};
}

function shrub() {
	const lobes: Lobe[] = [
		{ at: [-0.25, 0.42, 0.1], radius: [0.62, 0.5, 0.58] },
		{ at: [0.35, 0.36, -0.1], radius: [0.5, 0.42, 0.5] }
	];
	return {
		near: mergeGeometries([
			...lobes.map((lobe) => heart(lobe, SCENE.shrub)),
			crown(lobes, 16, 0.62, 13, SCENE.shrub)
		])!,
		far: crown(lobes, 5, 1.05, 17, SCENE.shrub)
	};
}

// Leans out over the roadway, towards -z.
function lamp() {
	const steel = tint('#9aa1a3');
	const pole = (sides: number) => [
		solid(new THREE.CylinderGeometry(0.06, 0.1, 7.6, sides, 1, true).translate(0, 3.8, 0), steel),
		solid(
			new THREE.CylinderGeometry(0.045, 0.055, 1.9, sides, 1, true)
				.rotateX(Math.PI / 2 - 0.12)
				.translate(0, 7.65, -0.9),
			steel
		)
	];
	const head = solid(
		new THREE.BoxGeometry(0.26, 0.1, 0.62).translate(0, 7.72, -1.95),
		tint('#e9e7dc')
	);
	return {
		near: mergeGeometries([...pole(8), head])!,
		far: mergeGeometries([...pole(3), head])!
	};
}

export function foliage(): Foliage {
	return {
		oak: broadleaf(
			[
				{ at: [0, 6.6, 0], radius: [3.4, 2.3, 3.3] },
				{ at: [2.4, 5.5, 1], radius: [2.5, 1.7, 2.4] },
				{ at: [-1.9, 5.7, 1.6], radius: [2.4, 1.7, 2.4] },
				{ at: [-0.6, 5.4, -2.3], radius: [2.6, 1.7, 2.3] }
			],
			8.8,
			0.42,
			70,
			2.5
		),
		street: broadleaf(
			[
				{ at: [0, 4.9, 0], radius: [2.1, 2.1, 2.1] },
				{ at: [0.7, 3.9, 0.5], radius: [1.7, 1.3, 1.7] },
				{ at: [-0.7, 4, -0.5], radius: [1.7, 1.3, 1.7] }
			],
			6.6,
			0.2,
			48,
			1.75
		),
		palm: palm(),
		shrub: shrub(),
		lamp: lamp()
	};
}
