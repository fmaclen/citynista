import type { Lane, LaneMaterial } from './types';

// Each lane material's swatch colour in the lane panel and the preset buttons.
export const MATERIAL_COLOR: Record<LaneMaterial, string> = {
	asphalt: '#3D3D3D',
	concrete: '#9A9A94',
	grass: '#52A06B',
	dirt: '#9C7F5A'
};

// Whether a cross-section makes a car road: it has a vehicle lane. Every
// other segment is a footpath, which shares no node with a car road
// (Graph.keepKinds).
export const carries = (lanes: readonly Lane[]) => lanes.some((l) => l.role === 'vehicle');

// The same lane boundaries feed the toolbar, editor, paint and road meshes.
export function laneSpans<T extends Lane>(lanes: readonly T[], left = 0) {
	return lanes.map((lane) => ({ lane, left, right: (left += lane.width) }));
}
