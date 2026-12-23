import * as THREE from 'three';
import { Earcut } from 'three/src/extras/Earcut.js';
import {
	area,
	fromPath,
	inside,
	offset,
	subtract,
	toPath,
	union,
	type Paths
} from '../road-model/clip';
import type { Pt } from '../road-model/model';
import { finish } from './materials';
import { COLOURS, SCENE } from './road-palette';

// How deep the slab sits below the ground surface, so the world has a solid
// edge once the camera tilts.
const DEPTH = 200;
const WATER_LEVEL = -0.9;
const SHORE = 3;

const square = (size: number): Pt[] => {
	const h = size / 2;
	return [
		{ x: -h, y: -h },
		{ x: h, y: -h },
		{ x: h, y: h },
		{ x: -h, y: h }
	];
};

// The slab of land the city stands on, with the water let into it.
export class Ground {
	private group = new THREE.Group();
	private water: Pt[][][] | undefined;
	private shore: Paths = [];
	private materials = {
		grass: finish(
			new THREE.MeshLambertMaterial({
				color: COLOURS.grass,
				side: THREE.DoubleSide,
				flatShading: true
			}),
			'grass'
		),
		soil: new THREE.MeshLambertMaterial({
			color: SCENE.soil,
			side: THREE.DoubleSide,
			flatShading: true
		}),
		water: finish(new THREE.MeshLambertMaterial({ color: SCENE.water }), 'water')
	};

	constructor(
		scene: THREE.Scene,
		private size: number
	) {
		this.group.name = 'ground';
		scene.add(this.group);
		this.build([]);
	}

	update(water: Pt[][][] | undefined) {
		if (water === this.water) return;
		this.water = water;
		// Islands come back out of the water they stand in.
		const bodies = union(
			(water ?? []).flatMap(([outside, ...islands]) =>
				subtract([toPath(outside)], islands.map(toPath))
			)
		);
		this.shore = offset(bodies, SHORE);
		this.build(bodies);
	}

	wet = (p: Pt) => this.shore.length > 0 && inside(this.shore, p);

	private build(bodies: Paths) {
		this.empty();
		const edge = square(this.size);
		const land: number[] = [];
		const banks: number[] = [];
		const wall = (ring: Pt[], bottom: number) => {
			for (const [i, a] of ring.entries()) {
				const b = ring[(i + 1) % ring.length];
				banks.push(a.x, 0, a.y, b.x, 0, b.y, b.x, bottom, b.y);
				banks.push(a.x, 0, a.y, b.x, bottom, b.y, a.x, bottom, a.y);
			}
		};
		const pieces = subtract([toPath(edge)], bodies);
		const lakes = pieces.filter((path) => area(path) < 0).map(fromPath);
		for (const path of pieces) {
			if (area(path) < 0) continue;
			const rings = [fromPath(path), ...lakes.filter((lake) => inside([path], lake[0]))];
			const flat = rings.flat().flatMap(({ x, y }) => [x, y]);
			let count = 0;
			const holes = rings.map((ring) => (count += ring.length)).slice(0, -1);
			for (const i of Earcut.triangulate(flat, holes)) land.push(flat[2 * i], 0, flat[2 * i + 1]);
		}
		for (const path of bodies) wall(fromPath(path), WATER_LEVEL);
		wall(edge, -DEPTH);

		this.mesh(land, this.materials.grass);
		this.mesh(banks, this.materials.soil);
		if (!bodies.length) return;
		const surface = new THREE.Mesh(
			new THREE.PlaneGeometry(this.size, this.size).rotateX(-Math.PI / 2),
			this.materials.water
		);
		surface.position.y = WATER_LEVEL;
		surface.receiveShadow = true;
		this.group.add(surface);
	}

	private mesh(positions: number[], material: THREE.Material) {
		const geometry = new THREE.BufferGeometry();
		geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
		const mesh = new THREE.Mesh(geometry, material);
		mesh.receiveShadow = true;
		this.group.add(mesh);
	}

	private empty() {
		for (const mesh of this.group.children as THREE.Mesh[]) mesh.geometry.dispose();
		this.group.clear();
	}

	destroy() {
		this.empty();
		this.group.removeFromParent();
		for (const material of Object.values(this.materials)) material.dispose();
	}
}
