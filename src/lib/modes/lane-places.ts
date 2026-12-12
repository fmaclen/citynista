import { laneLayout, oneWay } from '../core/lane-template';
import type { Lane } from '../core/types';

export interface LanePlace {
	at: number;
	fit: 'lo' | 'hi' | 'between' | 'whole';
	lanes: { id: string; lo: number; hi: number; way: Lane['direction'] }[];
	// The way those lanes run as their road is drawn; null for both ways.
	flow: 'forward' | 'backward' | null;
}

const parted = (lanes: { lo: number; hi: number }[]) =>
	lanes.some((l, i) => i > 0 && Math.abs(l.lo - lanes[i - 1].hi) > 1e-6);

const flowOf = (ways: string[]) => {
	const set = new Set(ways.filter((w) => w !== 'bidirectional'));
	return set.size === 1 ? ([...set][0] as 'forward' | 'backward') : null;
};

export function endPlaces(host: Lane[], brush: Lane[], sameWay: boolean) {
	const { tracks: there, kerb: roadway, primary } = laneLayout(host);
	if (primary !== laneLayout(brush).primary) return [];
	const { tracks: own, kerb: b } = laneLayout(brush);
	// Lane edge to lane edge: a road with a median between its own lanes fits
	// no run of lanes.
	if (parted(own)) return [];
	const drawn = own.map((l) => l.way);
	const mine = sameWay
		? drawn
		: drawn.reverse().map((w) => (w === 'forward' ? 'backward' : w === 'backward' ? 'forward' : w));
	const n = mine.length;
	const turns = oneWay(brush) !== null;

	const half = (b.hi - b.lo) / 2;
	const places: LanePlace[] = [];
	for (let k = 0; n > 0 && k + n <= there.length; k++) {
		const run = there.slice(k, k + n);
		// Never over a median between two of them.
		if (parted(run)) continue;
		const ways = run.map((l) => l.way);
		const agree = turns
			? new Set(ways.filter((w) => w !== 'bidirectional')).size <= 1
			: ways.every((w, i) => w === mine[i] || w === 'bidirectional' || mine[i] === 'bidirectional');
		if (!agree) continue;
		const first = k === 0;
		const last = k + n === there.length;
		const fit = first && last ? 'whole' : first ? 'lo' : last ? 'hi' : 'between';
		places.push({
			// At an edge the two roadways' edges meet, as an attached side sits.
			at:
				fit === 'lo'
					? roadway.lo + half
					: fit === 'hi'
						? roadway.hi - half
						: (run[0].lo + run[n - 1].hi) / 2,
			fit,
			lanes: run,
			flow: flowOf(ways)
		});
	}
	return places;
}

export function sidePlaces(host: Lane[], brush: Lane[]): LanePlace[] {
	const { tracks: there, kerb: roadway, primary } = laneLayout(host);
	if (primary !== laneLayout(brush).primary) return [];
	if (!there.length) return [];
	const b = laneLayout(brush).kerb;
	const half = (b.hi - b.lo) / 2;
	const place = (fit: 'lo' | 'hi', lane: (typeof there)[number]) => ({
		at: fit === 'lo' ? roadway.lo - half : roadway.hi + half,
		fit,
		lanes: [lane],
		flow: flowOf([lane.way])
	});
	return [place('lo', there[0]), place('hi', there[there.length - 1])];
}

export function placeAt(places: LanePlace[], across: number) {
	const off = (p: LanePlace) =>
		Math.max(p.lanes[0].lo - across, across - p.lanes[p.lanes.length - 1].hi, 0);
	const middle = (p: LanePlace) => Math.abs(p.at - across);
	return places.reduce<LanePlace | null>(
		(best, p) =>
			!best || off(p) < off(best) || (off(p) === off(best) && middle(p) < middle(best)) ? p : best,
		null
	);
}
