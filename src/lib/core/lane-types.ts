import type { Lane, LaneMaterial } from './types';

// Each lane material's swatch colour in the lane panel and the preset buttons.
export const MATERIAL_COLOR: Record<LaneMaterial, string> = {
	asphalt: '#3D3D3D',
	concrete: '#9A9A94',
	grass: '#52A06B',
	dirt: '#9C7F5A'
};

export type Mode = Exclude<Lane['role'], 'buffer'>;
export const modeOf = (lane: Lane): Mode | null => (lane.role === 'buffer' ? null : lane.role);
export const carries = (lanes: readonly Lane[], mode: Mode = 'vehicle') =>
	lanes.some((lane) => modeOf(lane) === mode);

export function flowAt(lane: Lane, end: 'start' | 'end') {
	if (!modeOf(lane)) return 'none';
	if (lane.direction === 'bidirectional') return 'both';
	return (lane.direction === 'forward') === (end === 'end') ? 'in' : 'out';
}

// The same lane boundaries feed the toolbar, editor, paint and road meshes.
export function laneSpans<T extends Lane>(lanes: readonly T[], left = 0) {
	return lanes.map((lane) => ({ lane, left, right: (left += lane.width) }));
}
