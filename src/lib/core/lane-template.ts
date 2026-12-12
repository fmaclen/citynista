import type { Brush, Lane, LaneMaterial, LanePaint, LaneRole, LaneTemplate } from './types';
import { MATERIAL_COLOR, laneSpans, modeOf, carries, type Mode } from './lane-types';

export function laneSwatchColor(lane: { role: LaneRole; material: LaneMaterial }) {
	return MATERIAL_COLOR[lane.material];
}

const LANE_TEMPLATES: LaneTemplate[] = [
	{
		id: 'street',
		name: 'Street',
		lanes: [
			{ role: 'pedestrian', material: 'concrete', width: 2, direction: 'bidirectional' },
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'backward' },
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'forward' },
			{ role: 'pedestrian', material: 'concrete', width: 2, direction: 'bidirectional' }
		]
	},
	{
		id: 'avenue',
		name: 'Avenue',
		lanes: [
			{ role: 'pedestrian', material: 'concrete', width: 3, direction: 'bidirectional' },
			{ role: 'buffer', material: 'grass', width: 1, direction: 'bidirectional' },
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'backward' },
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'backward' },
			{
				role: 'buffer',
				material: 'concrete',
				width: 2,
				direction: 'bidirectional'
			},
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'forward' },
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'forward' },
			{ role: 'buffer', material: 'grass', width: 1, direction: 'bidirectional' },
			{ role: 'pedestrian', material: 'concrete', width: 3, direction: 'bidirectional' }
		]
	},
	{
		id: 'highway',
		name: 'Highway',
		lanes: [
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'backward' },
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'backward' },
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'backward' },
			{
				role: 'buffer',
				material: 'concrete',
				width: 3,
				direction: 'bidirectional'
			},
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'forward' },
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'forward' },
			{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'forward' }
		]
	},
	{
		id: 'path',
		name: 'Path',
		lanes: [{ role: 'pedestrian', material: 'concrete', width: 2, direction: 'bidirectional' }]
	},
	{
		id: 'lane',
		name: 'One-way lane',
		lanes: [{ role: 'vehicle', material: 'asphalt', width: 3.5, direction: 'forward' }]
	}
];

export function cloneLanes(lanes: Lane[]): Lane[] {
	return lanes.map((lane) => ({ ...lane }));
}

export function createLanesFrom(templateId: string): Lane[] {
	const template = LANE_TEMPLATES.find((t) => t.id === templateId) ?? LANE_TEMPLATES[0];
	return cloneLanes(template.lanes);
}

export const HOTBAR_SIZE = 9;

export function defaultHotbar(): (Brush | null)[] {
	const slots: (Brush | null)[] = Array(HOTBAR_SIZE).fill(null);
	LANE_TEMPLATES.forEach((template, i) => {
		if (i < HOTBAR_SIZE) slots[i] = { name: template.name, lanes: cloneLanes(template.lanes) };
	});
	return slots;
}

export function getTotalWidth(lanes: Lane[]): number {
	return lanes.reduce((sum, lane) => sum + lane.width, 0);
}

// All offsets are measured from the middle of the full section, including
// sidewalks and buffers. Only immutable graph profiles can be reused.
function layout(lanes: Lane[]) {
	const half = getTotalWidth(lanes) / 2;
	const outer = { lo: -half, hi: half };
	const spans = laneSpans(lanes, -half);
	const primary: Mode | null = carries(lanes)
		? 'vehicle'
		: carries(lanes, 'pedestrian')
			? 'pedestrian'
			: null;
	const tracks = spans.flatMap(({ lane, left, right }, i) =>
		primary && modeOf(lane) === primary
			? [
					{
						id: lane.id ?? String(i),
						lo: left,
						hi: right,
						way: lane.direction
					}
				]
			: []
	);
	const kerb = tracks.length ? { lo: tracks[0].lo, hi: tracks.at(-1)!.hi } : outer;
	return { outer, kerb, tracks, primary, spans };
}

const layouts = new WeakMap<Lane[], ReturnType<typeof layout>>();
export function laneLayout(lanes: Lane[]) {
	if (!Object.isFrozen(lanes)) return layout(lanes);
	let result = layouts.get(lanes);
	if (!result) {
		result = layout(lanes);
		layouts.set(lanes, result);
	}
	return result;
}

export function oneWay(lanes: Lane[]) {
	const vehicles = lanes.filter((lane) => lane.role === 'vehicle');
	const dir = vehicles[0]?.direction;
	if (dir === 'bidirectional' || !vehicles.every((lane) => lane.direction === dir)) return null;
	return dir ?? null;
}

// Boundary i is just before lane i, with one more after the last lane.
// Keep a curb's paint on the roadway, so replacing a sidewalk keeps it.
export function paintable(lane?: Lane) {
	return lane?.role === 'vehicle' || (lane?.role === 'buffer' && lane.material === 'asphalt');
}

export function setBoundaryPaint(lanes: Lane[], i: number, paint?: LanePaint) {
	const left = lanes[i - 1];
	const right = lanes[i];
	if (left) delete left.rightPaint;
	if (right) delete right.leftPaint;
	if (!paint) return;
	if (paintable(right)) right.leftPaint = paint;
	else if (paintable(left)) left.rightPaint = paint;
}

export function serializeLanes(lanes: Lane[]): string {
	const section = lanes
		.map((lane) => `${lane.role}:${lane.material}:${lane.width}:${lane.direction}`)
		.join(',');
	if (!lanes.some((l) => l.leftPaint || l.rightPaint)) return section;
	const paint = lanes.map((l, i) => l.leftPaint ?? lanes[i - 1]?.rightPaint);
	paint.push(lanes.at(-1)?.rightPaint);
	return `${section}|${paint.join(',')}`;
}

export function reverseLanes(lanes: Lane[]): Lane[] {
	return lanes
		.slice()
		.reverse()
		.map(({ leftPaint, rightPaint, ...lane }, i, reversed) => ({
			...lane,
			// A reorder can bring two painted edges together. Keep the
			// same visible line (the original right lane's) after the flip.
			...(rightPaint && !reversed[i - 1]?.leftPaint && { leftPaint: rightPaint }),
			...(leftPaint && { rightPaint: leftPaint }),
			direction:
				lane.direction === 'forward'
					? 'backward'
					: lane.direction === 'backward'
						? 'forward'
						: lane.direction
		}));
}
