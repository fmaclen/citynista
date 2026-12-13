import * as THREE from 'three';

const EDITOR_LINE_OPACITY = 0.95;

const BEAD_DIAMETER = 0.5;
const BEAD_SPACING = 0.95;
const BEAD_SEGMENTS = 10;
const BEAD_VERTICES = BEAD_SEGMENTS + 2;
const BEAD_INDICES = BEAD_SEGMENTS * 3;

// Unit-circle offsets reused to stamp every bead.
const UNIT_CIRCLE = Array.from({ length: BEAD_SEGMENTS + 1 }, (_, k) => {
	const a = (k / BEAD_SEGMENTS) * Math.PI * 2;
	return { c: Math.cos(a), s: Math.sin(a) };
});

// Reuse the GPU buffers while a drag changes positions but leaves the topology alone.
export function editPositions(
	geometry: THREE.BufferGeometry,
	count: number,
	indices: () => number[]
) {
	let positions = geometry.getAttribute('position');
	if (positions?.count !== count) {
		if (positions) geometry.dispose();
		positions = new THREE.BufferAttribute(new Float32Array(count * 3), 3);
		geometry.setAttribute('position', positions);
		geometry.setIndex(indices());
	}
	positions.needsUpdate = true;
	geometry.boundingSphere = null;
	return positions;
}

export function editorLineGeometry(
	points: { x: number; y: number }[],
	y: number,
	geometry = new THREE.BufferGeometry(),
	heights?: number[]
): THREE.BufferGeometry {
	const centers: number[] = [];
	const r = BEAD_DIAMETER / 2;
	let acc = 0;
	let next = BEAD_SPACING / 2;
	for (let i = 0; i < points.length - 1; i++) {
		const a = points[i];
		const b = points[i + 1];
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const len = Math.hypot(dx, dy);
		if (len < 1e-6) continue;
		while (next <= acc + len) {
			const t = (next - acc) / len;
			centers.push(
				a.x + dx * t,
				a.y + dy * t,
				heights ? y + heights[i] + (heights[i + 1] - heights[i]) * t : y
			);
			next += BEAD_SPACING;
		}
		acc += len;
	}
	const count = (centers.length / 3) * BEAD_VERTICES;
	const positions = editPositions(geometry, count, () => {
		const indices: number[] = [];
		for (let i = 0; i < count; i += BEAD_VERTICES)
			for (let k = 1; k <= BEAD_SEGMENTS; k++) indices.push(i, i + k, i + k + 1);
		return indices;
	});
	let vertex = 0;
	for (let i = 0; i < centers.length; i += 3) {
		const x = centers[i],
			z = centers[i + 1],
			level = centers[i + 2];
		positions.setXYZ(vertex++, x, level, z);
		for (const { c, s } of UNIT_CIRCLE) positions.setXYZ(vertex++, x + c * r, level, z + s * r);
	}
	return geometry;
}

// Each bead starts with its center vertex. Clip whole beads at the two
// rings by changing only the draw range as the screen scale changes.
export function trimEditorLine(
	geometry: THREE.BufferGeometry,
	points: { x: number; y: number }[],
	radius: number
) {
	const vertices = geometry.getAttribute('position');
	const inside = (i: number, p: { x: number; y: number }) => {
		const v = i * BEAD_VERTICES;
		return Math.hypot(vertices.getX(v) - p.x, vertices.getZ(v) - p.y) < radius + BEAD_DIAMETER / 2;
	};
	let start = 0,
		end = vertices.count / BEAD_VERTICES;
	while (start < end && inside(start, points[0])) start++;
	while (end > start && inside(end - 1, points.at(-1)!)) end--;
	geometry.setDrawRange(start * BEAD_INDICES, (end - start) * BEAD_INDICES);
}

export function createEditorLineMaterial(color: number, opacity = EDITOR_LINE_OPACITY) {
	return new THREE.MeshBasicMaterial({
		color,
		transparent: true,
		opacity,
		side: THREE.DoubleSide,
		depthTest: false,
		depthWrite: false
	});
}
