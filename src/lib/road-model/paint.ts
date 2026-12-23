import { mix, quad } from './geometry';
import type { Pt } from './model';

export const LINE = 0.15;
const DASH = 3;
const PERIOD = 9;
// A line extended across other traffic is dotted instead: 2 ft in every 6.
const DOT = 0.6;
const DOT_PERIOD = 1.8;
export type Dashes = boolean | 'dotted';

// A piece of line shorter than this is a crumb and is not painted; crossings
// that leave less than this of the road between them leave no line there.
export const MIN_PIECE = 1;

export function paintLine(
	pts: Pt[],
	along: number[],
	dashed: Dashes,
	out: Pt[][],
	rhythm: [number, number] = [along[0], along[along.length - 1]]
) {
	// Half a gap at each end keeps the rhythm across seams. Clipped pieces inherit the original phase.
	const [a0, a1] = rhythm;
	const [lo, hi] = [along[0], along[along.length - 1]];
	const [dash, spacing] = dashed === 'dotted' ? [DOT, DOT_PERIOD] : [DASH, PERIOD];
	const count = Math.round((a1 - a0) / spacing) || (a1 - a0 >= dash + 1 ? 1 : 0);
	if (dashed && count <= 0) return;
	const period = dashed ? (a1 - a0) / count : 0;
	for (let i = 1; i < pts.length; i++) {
		const a = pts[i - 1];
		const b = pts[i];
		if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-6) continue;
		if (!dashed) {
			out.push(quad(a, b, LINE / 2));
			continue;
		}
		// Each dash sits inside one period. Only visit periods along this segment.
		const s0 = along[i - 1],
			s1 = along[i];
		const first = Math.max(0, Math.floor((s0 - a0) / period));
		const last = Math.min(count - 1, Math.floor((s1 - a0) / period));
		for (let k = first; k <= last; k++) {
			const mid = a0 + (k + 0.5) * period;
			const d0 = Math.max(lo, mid - dash / 2),
				d1 = Math.min(hi, mid + dash / 2);
			if (d1 - d0 < Math.min(MIN_PIECE, dash / 2) - 1e-6) continue;
			const p0 = Math.max(s0, d0),
				p1 = Math.min(s1, d1);
			if (p1 > p0 + 1e-3)
				out.push(
					quad(mix(a, b, (p0 - s0) / (s1 - s0)), mix(a, b, (p1 - s0) / (s1 - s0)), LINE / 2)
				);
		}
	}
}

export const STOP_LINE = 0.6;
export const YIELD_BASE = 0.6;
export const YIELD_HEIGHT = 0.9;
export const YIELD_GAP = 0.3;
