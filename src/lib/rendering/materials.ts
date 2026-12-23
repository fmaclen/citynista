import * as THREE from 'three';
import type { Pt } from '../road-model/model';
import { COLOURS } from './road-palette';

export type Finish = 'grass' | 'asphalt' | 'concrete' | 'dirt' | 'water' | 'paint' | 'mixed';

// What a mesh with the mixed finish can say each of its corners is made of.
export const enum Surface {
	Grass,
	Asphalt,
	Concrete,
	Dirt,
	Water,
	Line
}

// Towards the sun, from the side so curbs, banks and trees all show a lit
// and a shaded face at the opening view.
export const SUN = new THREE.Vector3(-0.62, 0.86, 0.28).normalize();

const GRAIN = 256;

// Tiling value noise, one kind to a channel so a surface needs a single look:
// red drifts over a whole tile, blue clumps, and green changes every texel.
function grainTexture() {
	let seed = 7;
	const random = () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 2 ** 32;
	};
	const smooth = (t: number) => t * t * (3 - 2 * t);
	const noise = (octaves: [cells: number, weight: number][]) => {
		const sum = new Float32Array(GRAIN * GRAIN);
		for (const [cells, weight] of octaves) {
			const lattice = Array.from({ length: cells * cells }, random);
			const at = (x: number, y: number) => lattice[(y % cells) * cells + (x % cells)];
			for (let i = 0; i < sum.length; i++) {
				const x = ((i % GRAIN) * cells) / GRAIN,
					y = (Math.floor(i / GRAIN) * cells) / GRAIN;
				const [x0, y0] = [Math.floor(x), Math.floor(y)];
				const [fx, fy] = [smooth(x - x0), smooth(y - y0)];
				const top = at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx;
				const bottom = at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx;
				sum[i] += weight * (top * (1 - fy) + bottom * fy);
			}
		}
		return sum;
	};
	const drift = noise([
		[8, 0.5],
		[16, 0.3],
		[32, 0.2]
	]);
	const clumps = noise([
		[20, 0.5],
		[44, 0.5]
	]);
	const data = new Uint8Array(GRAIN * GRAIN * 4);
	for (let i = 0; i < drift.length; i++)
		data.set([drift[i] * 255, random() * 255, clumps[i] * 255, 255], i * 4);
	const texture = new THREE.DataTexture(data, GRAIN, GRAIN);
	texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
	texture.minFilter = THREE.LinearMipmapLinearFilter;
	texture.magFilter = THREE.LinearFilter;
	texture.generateMipmaps = true;
	texture.needsUpdate = true;
	return texture;
}

let texture: THREE.Texture | undefined;
export const grain = () => (texture ??= grainTexture());

// Everything is textured from its place in the world, so a verge, a bank and
// the open ground carry the same grass without sharing a mesh.
const SHADE: Record<Exclude<Finish, 'mixed'>, string> = {
	grass: `
		float broad = grainAt(640.0).r - 0.5;
		vec4 near = grainAt(47.0);
		diffuseColor.rgb *= 1.0 + 0.3 * broad + 0.3 * (near.b - 0.5) + 0.14 * (near.g - 0.5);
		diffuseColor.r *= 1.0 + 0.26 * broad + 0.18 * (near.b - 0.5);`,
	asphalt: `
		vec4 near = grainAt(31.0);
		diffuseColor.rgb *= 1.0 + 0.18 * (near.r - 0.5) + 0.12 * (near.g - 0.5);`,
	concrete: `
		vec4 near = grainAt(27.0);
		diffuseColor.rgb *= 1.0 + 0.12 * (near.r - 0.5) + 0.07 * (near.g - 0.5);`,
	dirt: `
		vec4 near = grainAt(29.0);
		diffuseColor.rgb *= 1.0 + 0.3 * (near.b - 0.5) + 0.12 * (near.g - 0.5);`,
	water: `
		diffuseColor.rgb *= 1.0 + 0.16 * (grainAt(330.0).r - 0.5);`,
	// Arrows and other small shapes sink into the road before they turn to noise.
	paint: `
		if (!isStroke()) {
			vec2 footprint = fwidth(worldAt);
			diffuseColor.rgb = mix(diffuseColor.rgb, road, 0.8 * smoothstep(0.3, 1.5, max(footprint.x, footprint.y)));
		} else diffuseColor.a *= strokeShare();`
};

// The angle one pixel of the view takes up, for lines to know their width by.
export const pixel = { value: 0.001 };

// What the corners of a painted line carry: how far a spot is from the middle
// of the line, in halves of its width, is x * stroke.x + z * stroke.y + stroke.z.
export function strokeOf([a, , , d]: Pt[]): [number, number, number] {
	const n = { x: (a.x - d.x) / 2, y: (a.y - d.y) / 2 };
	const square = n.x * n.x + n.y * n.y || 1;
	const [x, y] = [n.x / square, n.y / square];
	return [x, y, -(x * (a.x + d.x) + y * (a.y + d.y)) / 2];
}

// A line thinner than a pixel breaks into dots. Draw it wide enough to touch
// every pixel it runs through, and give each only its share of the paint.
const STROKE = {
	vertex: `
		off = 0.0;
		float tight = length(stroke.xy);
		if (tight > 0.0) {
			vec3 eye = cameraPosition - (modelMatrix * vec4(transformed, 1.0)).xyz;
			float far = length(eye);
			float pixels = tight * pixel * far;
			off = dot(stroke.xy, transformed.xz) + stroke.z;
			// Too faint to see. Fold it away.
			float wide = pixels > 40.0 ? 0.0 : 1.0 + pixels * far / max(abs(eye.y), 0.1 * far);
			transformed.xz += stroke.xy * (off * (wide - 1.0) / (tight * tight));
			off *= wide;
		}`,
	fragment: `
		bool isStroke() { return fwidth(off) > 0.0; }
		float strokeShare() {
			float reach = 1.0 / length(vec2(dFdx(off), dFdy(off)));
			float at = abs(off) * reach;
			return clamp(min(at + 0.5, reach) - max(at - 0.5, -reach), 0.0, 1.0);
		}`
};

const MIXED = `
	${(['grass', 'asphalt', 'concrete', 'dirt', 'water'] as const)
		.map((look, i) => `if (skin < ${i}.5) {${SHADE[look]}} else`)
		.join(' ')} diffuseColor.a *= strokeShare();
	`;

const road = new THREE.Color(COLOURS.asphalt);

export function finish<M extends THREE.Material>(material: M, look: Finish): M {
	const mixed = look === 'mixed';
	const strokes = mixed || look === 'paint';
	material.customProgramCacheKey = () => look;
	material.onBeforeCompile = (shader) => {
		shader.uniforms.grain = { value: grain() };
		shader.uniforms.road = { value: road };
		shader.uniforms.pixel = pixel;
		shader.vertexShader = shader.vertexShader
			.replace(
				'#include <common>',
				`#include <common>
				varying vec2 worldAt;
				${mixed ? 'attribute float surface;\nvarying float skin;' : ''}
				${strokes ? 'attribute vec3 stroke;\nuniform float pixel;\nvarying float off;' : ''}`
			)
			.replace('#include <begin_vertex>', `#include <begin_vertex>${strokes ? STROKE.vertex : ''}`)
			// Flat pieces carry no normals. Shadows still need to know which way is up.
			.replace(
				'#include <beginnormal_vertex>',
				`#include <beginnormal_vertex>
				if (dot(objectNormal, objectNormal) < 0.1) objectNormal = vec3(0.0, 1.0, 0.0);`
			)
			.replace(
				'#include <project_vertex>',
				`#include <project_vertex>
				worldAt = (modelMatrix * vec4(transformed, 1.0)).xz;
				${mixed ? 'skin = surface;' : ''}`
			);
		shader.fragmentShader = shader.fragmentShader
			.replace(
				'#include <common>',
				`#include <common>
				varying vec2 worldAt;
				${mixed ? 'varying float skin;' : ''}
				${strokes ? `varying float off;${STROKE.fragment}` : ''}
				uniform sampler2D grain;
				uniform vec3 road;
				vec4 grainAt(float metres) { return texture2D(grain, worldAt / metres); }`
			)
			.replace(
				'#include <color_fragment>',
				`#include <color_fragment>${mixed ? MIXED : SHADE[look]}`
			);
	};
	return material;
}
