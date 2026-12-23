import type { Lane, LaneMaterial } from './types';

// Matte, like a painted site model, so the markings and the editor's own
// colours stay the brightest things on the map.
export const MATERIAL_COLOR: Record<LaneMaterial, string> = {
	asphalt: '#5b5e63',
	concrete: '#cbcbc6',
	grass: '#93ac7c',
	dirt: '#b39a76'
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

export function laneSpans<T extends Lane>(lanes: readonly T[], left = 0) {
	return lanes.map((lane) => ({ lane, left, right: (left += lane.width) }));
}
