import * as THREE from 'three';
import type { Pt } from '../road-model/model';
import { DANGER_COLOR, HOVER_COLOR, RING_THICKNESS_PX, SELECT_COLOR } from './editor-palette';
import type { FrameHooks } from './guide-renderer';
import { NODE_Y_OFFSET, type NodeTone } from './node-renderer';

// A rectangle's corners, `g` further out all round.
const grown = (r: Pt[], g: number) =>
	r.map((p, i) => {
		const out = [r[(i + 3) % 4], r[(i + 1) % 4]].map((q) => {
			const l = Math.hypot(p.x - q.x, p.y - q.y) || 1;
			return { x: ((p.x - q.x) / l) * g, y: ((p.y - q.y) / l) * g };
		});
		return { x: p.x + out[0].x + out[1].x, y: p.y + out[0].y + out[1].y };
	});

// A crosswalk's outline (`inner`, its four corners in order round it): a
// node ring's stroke at `wpp` world units per pixel, just outside it, on the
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

const TONES: Record<NodeTone, number> = {
	hover: HOVER_COLOR,
	selected: SELECT_COLOR,
	danger: DANGER_COLOR
};

// The crosswalk under the pointer and the one selected, each outlined round
// its stripes (DrawnCrosswalk's `corners`) in a node ring's tones and
// stroke. The stroke is a fixed width on screen, so a shown outline is laid
// out again before any frame drawn at a new zoom.
export class CrosswalkRenderer {
	private outlines = (['hover', 'selected'] as const).map((slot, order) => {
		const mesh = new THREE.Mesh(
			new THREE.BufferGeometry(),
			new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.9, side: THREE.DoubleSide })
		);
		mesh.position.y = NODE_Y_OFFSET;
		mesh.renderOrder = order;
		mesh.visible = false;
		return {
			slot,
			mesh,
			corners: null as Pt[] | null,
			key: null as string | null,
			tone: slot as NodeTone
		};
	});
	private wpp = 0;

	constructor(scene: THREE.Scene, beforeFrame: FrameHooks) {
		for (const { mesh } of this.outlines) scene.add(mesh);
		beforeFrame.add((wpp) => {
			if (wpp === this.wpp) return;
			this.wpp = wpp;
			for (const o of this.outlines) this.layOut(o);
		});
	}

	// What is outlined, by crosswalk key, for ?model scripts.
	get shown() {
		return this.outlines.flatMap((o) => (o.key ? [{ key: o.key, tone: o.tone }] : []));
	}

	// Outlines a crosswalk (`key`, round `corners`) as hovered, in `tone`, or
	// as selected; null for none.
	show(slot: 'hover' | 'selected', cw: { key: string; corners: Pt[] } | null, tone?: NodeTone) {
		const o = this.outlines.find((x) => x.slot === slot)!;
		o.key = cw?.key ?? null;
		o.corners = cw?.corners ?? null;
		o.tone = tone ?? slot;
		(o.mesh.material as THREE.MeshBasicMaterial).color.setHex(TONES[o.tone]);
		this.layOut(o);
	}

	private layOut(o: (typeof this.outlines)[number]) {
		o.mesh.visible = !!o.corners;
		if (!o.corners) return;
		o.mesh.geometry.dispose();
		o.mesh.geometry = bandOutline(o.corners, this.wpp);
	}
}
