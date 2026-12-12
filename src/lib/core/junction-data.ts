import type { JunctionData, JunctionLaneRef } from './types';

type End = 'start' | 'end';

// A missing road or lane drops only the edits that reference it.
export function mapJunction(
	data: JunctionData,
	end: (road: string, end: End) => { road: string; end: End } | null,
	lane: (road: string, lane: string) => string | null = (_road, id) => id
): JunctionData | undefined {
	const ref = (r: JunctionLaneRef) => {
		const e = end(r.road, r.end);
		const l = e ? lane(r.road, r.lane) : null;
		return e && l ? { road: e.road, end: e.end, lane: l } : null;
	};
	const pairs = (list: JunctionData['added']) =>
		(list ?? []).flatMap((c) => {
			const from = ref(c.from);
			const to = ref(c.to);
			return from && to ? [{ from, to }] : [];
		});
	const crossings = (data.crossings ?? []).flatMap((c) => {
		const e = end(c.road, c.end);
		const lanes = c.lanes.map((id) => lane(c.road, id));
		if (!e || !lanes[0] || !lanes[1]) return [];
		return [{ ...c, road: e.road, end: e.end, lanes: [lanes[0], lanes[1]] as [string, string] }];
	});
	const control: NonNullable<JunctionData['control']> = {};
	for (const [key, value] of Object.entries(data.control ?? {})) {
		const [road, at] = key.split(':') as [string, End];
		const e = end(road, at);
		if (e) control[`${e.road}:${e.end}`] = value;
	}
	const out: JunctionData = {};
	const added = pairs(data.added);
	const removed = pairs(data.removed);
	if (added.length) out.added = added;
	if (removed.length) out.removed = removed;
	if (crossings.length) out.crossings = crossings;
	if (Object.keys(control).length) out.control = control;
	const mapped = (road: string) => end(road, 'start') ?? end(road, 'end');
	const setbacks: Record<string, number> = {};
	for (const [road, value] of Object.entries(data.setbacks ?? {})) {
		const e = mapped(road);
		if (e) setbacks[e.road] = value;
	}
	if (Object.keys(setbacks).length) out.setbacks = setbacks;
	const sides: NonNullable<JunctionData['sides']> = {};
	for (const [road, side] of Object.entries(data.sides ?? {})) {
		const e = mapped(road);
		const host = mapped(side.road);
		if (e && host) sides[e.road] = { road: host.road, side: side.side };
	}
	if (Object.keys(sides).length) out.sides = sides;
	return Object.keys(out).length ? out : undefined;
}

// During a split or join, rehome reads both the old and new roads. Keep
// both attached so neither counts as a host for the other. Removing the
// old road from the node drops its entry.
export function replacingRoads(...args: Parameters<typeof mapJunction>) {
	const mapped = mapJunction(...args);
	if (mapped?.sides) mapped.sides = { ...args[0].sides, ...mapped.sides };
	return mapped;
}
