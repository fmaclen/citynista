import { createLanesFrom } from '../src/lib/core/lane-template';
import type { GraphData } from '../src/lib/core/types';

// The north arm of a roundabout: a two-way approach from the north splitting
// at split-n into two one-way ramps attached side by side at its edges.
export const RAMPS: GraphData = {
	nodes: [
		{ id: 'far-n', x: 0, y: -110 },
		{
			id: 'split-n',
			x: 0,
			y: -50,
			junction: {
				sides: {
					'entry-ramp-n-a': { road: 'approach-n', side: 'left' },
					'exit-ramp-n': { road: 'approach-n', side: 'right' }
				}
			}
		},
		{ id: 'entry-mid-n', x: -5.3, y: -20.41 },
		{ id: 'entry-n', x: -8.82, y: -12.14 },
		{ id: 'exit-n', x: 8.82, y: -12.14 }
	],
	segments: [
		...(
			[
				['approach-n', 'far-n', 'split-n', null, 3.5],
				['entry-ramp-n-a', 'split-n', 'entry-mid-n', [-1.5, -32.23], 4],
				['entry-ramp-n-b', 'entry-mid-n', 'entry-n', [-6.78, -15.83], 4],
				['exit-ramp-n', 'exit-n', 'split-n', [1.5, -25.35], 4]
			] as const
		).map(([id, from, to, control, width]) => ({
			id,
			startNodeId: from,
			endNodeId: to,
			...(control && { controlX: control[0], controlY: control[1] }),
			lanes:
				id === 'approach-n'
					? [
							{ ...createLanesFrom('lane')[0], width, direction: 'backward' as const },
							{ ...createLanesFrom('lane')[0], width }
						]
					: [{ ...createLanesFrom('lane')[0], width }]
		}))
	]
};
