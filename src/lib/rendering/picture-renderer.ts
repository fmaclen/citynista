import * as THREE from 'three';
import { cornersOf, heightOf } from '../core/pictures';
import { unshelve } from '../core/shelf';
import type { PictureData } from '../core/types';
import type { Pt } from '../road-model/model';
import {
	DANGER_COLOR,
	HANDLE_FILL,
	HANDLE_OUTLINE_COLOR,
	HANDLE_OUTLINE_PX,
	HANDLE_STATE_COLOR,
	HOVER_COLOR,
	SELECT_COLOR,
	type HandleState
} from './editor-palette';
import { GuideRenderer, type FrameHooks } from './guide-renderer';

// Painted after the ground and its paving, before any road.
const UNDER = -45;
const FRAME_ORDER = 5;
// What is drawn over a picture lies flat on it. Any higher and a tilted view
// would show it beside the spot it marks.
const ON_PICTURE = 0;
const FRAME_PX = 2;
const MARKER_ORDER = 8;
export const CORNER_PX = 10;
const CROSS_PX = 15;
const MISSING = 0x9ca3af;

export type PictureTone = 'hover' | 'selected' | 'danger';
const TONE: Record<PictureTone, number> = {
	hover: HOVER_COLOR,
	selected: SELECT_COLOR,
	danger: DANGER_COLOR
};

type Shown = THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;

// White shapes with a dark edge that face the screen and keep their size there,
// whatever the camera does.
function marker(...shapes: [wide: number, tall: number][]) {
	const group = new THREE.Group();
	group.visible = false;
	for (const [i, edge] of [HANDLE_OUTLINE_PX, 0].entries())
		for (const [wide, tall] of shapes) {
			const color = i ? HANDLE_FILL : HANDLE_OUTLINE_COLOR;
			const flat = { sizeAttenuation: false, depthTest: false, depthWrite: false };
			const sprite = new THREE.Sprite(
				new THREE.SpriteMaterial({ color, ...flat, fog: false, toneMapped: false })
			);
			sprite.renderOrder = MARKER_ORDER + i;
			sprite.userData = { wide: wide + 2 * edge, tall: tall + 2 * edge };
			group.add(sprite);
		}
	return group;
}

// Pictures laid on the ground to draw over.
export class PictureRenderer {
	private group = new THREE.Group();
	private frames = new THREE.Group();
	private square = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
	private shown = new Map<string, Shown>();
	private framed: [PictureData, PictureTone][] = [];
	private corners = Array.from({ length: 4 }, () => marker([CORNER_PX, CORNER_PX]));
	private crosses = Array.from({ length: 2 }, () => marker([CROSS_PX, 1], [1, CROSS_PX]));
	private line: GuideRenderer;
	private wpp = 0;

	constructor(
		scene: THREE.Scene,
		beforeFrame: FrameHooks,
		private invalidate: () => void,
		pixelAngle: () => number
	) {
		this.group.name = 'pictures';
		const markers = [...this.corners, ...this.crosses];
		scene.add(this.group, this.frames, ...markers);
		this.line = new GuideRenderer(scene, beforeFrame, undefined, undefined, ON_PICTURE);
		beforeFrame.add((wpp) => {
			const size = pixelAngle();
			for (const { scale, userData } of markers.flatMap((marker) => marker.children))
				scale.set(userData.wide * size, userData.tall * size, 1);
			if (!this.framed.length || wpp === this.wpp) return;
			this.wpp = wpp;
			this.drawFrames();
		});
	}

	// `held` is the one that shows its corners to pull.
	update(
		pictures: Iterable<PictureData>,
		tones: Map<string, PictureTone>,
		held: PictureData | null
	) {
		const gone = new Set(this.shown.keys());
		this.framed = [];
		let above = 0;
		for (const p of pictures) {
			gone.delete(p.id);
			const mesh = this.shown.get(p.id) ?? this.lay(p);
			mesh.position.set(p.x, 0, p.y);
			mesh.scale.set(p.width, 1, heightOf(p));
			mesh.rotation.y = -THREE.MathUtils.degToRad(p.angle ?? 0);
			mesh.renderOrder = (p.over ? 0 : UNDER) + above++ / 1000;
			const { material } = mesh;
			material.opacity = p.opacity;
			if (material.transparent !== !!p.over) {
				material.transparent = !!p.over;
				material.needsUpdate = true;
			}
			const tone = tones.get(p.id);
			if (tone) this.framed.push([p, tone]);
		}
		for (const id of gone) this.takeUp(id);
		this.drawFrames();
		this.mark(this.corners, held ? cornersOf(held) : []);
	}

	// The line along something being measured, with a cross on each end.
	measure(line: Pt[]) {
		this.mark(this.crosses, line);
		this.line.show(line.length === 2 ? [line] : []);
	}

	private mark(markers: THREE.Group[], at: Pt[]) {
		for (const [i, marker] of markers.entries()) {
			marker.visible = i < at.length;
			if (at[i]) marker.position.set(at[i].x, ON_PICTURE, at[i].y);
		}
	}

	light(index: number | null, state: HandleState = 'hover') {
		for (const [i, { children }] of this.corners.entries())
			(children[1] as THREE.Sprite).material.color.set(
				HANDLE_STATE_COLOR[i === index ? state : 'rest']
			);
	}

	private lay({ id, image }: PictureData) {
		const mesh: Shown = new THREE.Mesh(
			this.square,
			// Blending without the transparent flag keeps it in paint order with the roads.
			new THREE.MeshBasicMaterial({
				blending: THREE.CustomBlending,
				depthTest: false,
				depthWrite: false,
				toneMapped: false
			})
		);
		mesh.raycast = () => {};
		mesh.visible = false;
		this.shown.set(id, mesh);
		this.group.add(mesh);
		void read(image).then((texture) => {
			if (this.shown.get(id) !== mesh) return texture?.dispose();
			// Its image was left behind in another browser. Show where it lies.
			if (!texture) mesh.material.color.set(MISSING);
			mesh.material.map = texture;
			mesh.material.needsUpdate = true;
			mesh.visible = true;
			this.invalidate();
		});
		return mesh;
	}

	private takeUp(id: string) {
		const mesh = this.shown.get(id)!;
		this.shown.delete(id);
		mesh.removeFromParent();
		mesh.material.map?.dispose();
		mesh.material.dispose();
	}

	private drawFrames() {
		for (const mesh of this.frames.children as THREE.Mesh[]) {
			mesh.geometry.dispose();
			(mesh.material as THREE.Material).dispose();
		}
		this.frames.clear();
		for (const [p, tone] of this.framed) {
			const inner = cornersOf(p);
			const outer = cornersOf(p, FRAME_PX * this.wpp);
			const geometry = new THREE.BufferGeometry();
			geometry.setAttribute(
				'position',
				new THREE.Float32BufferAttribute(
					[...outer, ...inner].flatMap(({ x, y }) => [x, ON_PICTURE, y]),
					3
				)
			);
			geometry.setIndex(
				[0, 1, 2, 3].flatMap((i) => {
					const next = (i + 1) % 4;
					return [i, next, 4 + next, i, 4 + next, 4 + i];
				})
			);
			const frame = new THREE.Mesh(
				geometry,
				new THREE.MeshBasicMaterial({
					color: TONE[tone],
					side: THREE.DoubleSide,
					transparent: true,
					depthTest: false,
					depthWrite: false
				})
			);
			frame.renderOrder = FRAME_ORDER;
			this.frames.add(frame);
		}
	}

	destroy() {
		for (const id of [...this.shown.keys()]) this.takeUp(id);
		this.framed = [];
		this.drawFrames();
		this.group.removeFromParent();
		this.frames.removeFromParent();
		this.square.dispose();
		this.line.dispose();
		for (const marker of [...this.corners, ...this.crosses]) {
			marker.removeFromParent();
			for (const sprite of marker.children as THREE.Sprite[]) sprite.material.dispose();
		}
	}
}

async function read(key: string) {
	const image = await unshelve<Blob>(key);
	if (!image) return null;
	const url = URL.createObjectURL(image);
	try {
		const texture = await new THREE.TextureLoader().loadAsync(url);
		texture.colorSpace = THREE.SRGBColorSpace;
		texture.anisotropy = 8;
		return texture;
	} catch {
		return null;
	} finally {
		URL.revokeObjectURL(url);
	}
}
