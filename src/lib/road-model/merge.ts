// Merge only for drawing. The original junctions must return when pulled apart.

import { bounds, overlaps, type Box } from '../geometry/bounds';
import { intersect, offset, toPath, union, type Paths } from './clip';
import { connectionKey, cornerConnections, priorityPairs } from './defaults';
import { type EndInfo, endsOf } from './ends';
import { dot, offsetPoint } from './geometry';
import { outlineOf } from './outline';
import {
	endKey,
	isTravel,
	laneKey,
	type Connection,
	type EndRef,
	type Junction,
	type LaneRef,
	type Road
} from './model';

const MERGE_GAP = 2.5;
const SEARCH = 30;
// Nodes where a road only carries on draw as one when this close.
const SPECK = 1;
// Two roads may still lap this much where they part.
const PARTED = 0.5;
// The longest road that can be left inside a merged junction.
const INSIDE = 10;

// The road between two junctions, through every node where it only carries on.
// Their reach covers all of it outside `drawn`, and leaves `left` metres.
export interface Stretch {
	roads: string[];
	nodes: string[];
	drawn: [number, number];
	left: number;
	// Something lies between the two however close they come: an island, say.
	apart: boolean;
}

export function effectiveJunctions(
	stretches: Iterable<Stretch>,
	junctions: Map<string, Junction>,
	roadsById: Map<string, Road>,
	memo: (road: string, a: Junction, b: Junction, test: () => boolean) => boolean
) {
	const hidden = new Set<string>();
	const parent = new Map<string, string>();
	const find = (id: string): string => {
		const next = parent.get(id);
		return next === undefined ? id : find(next);
	};
	const outlines = new Map<string, { expanded: () => Paths; box: Box }>();
	const outline = (j: Junction) => {
		let o = outlines.get(j.id);
		if (!o) {
			const pts = outlineOf(endsOf(j, roadsById)).polygon;
			// A union can only shrink the box. Clip and expand only after two
			// boxes overlap, once per junction even when it has several neighbours.
			let grown: Paths | undefined;
			const expanded = () => (grown ??= offset(union([toPath(pts)]), MERGE_GAP / 2));
			o = { expanded, box: bounds(pts) };
			outlines.set(j.id, o);
		}
		return o;
	};
	const near = (a: Junction, b: Junction) =>
		overlaps(outline(a).box, outline(b).box, MERGE_GAP + 0.02);
	for (const { roads, nodes, drawn, left, apart } of stretches) {
		const a = junctions.get(nodes[0]);
		const b = junctions.get(nodes[nodes.length - 1]);
		const one =
			a &&
			b &&
			a !== b &&
			!(apart && islandBetween(a, b, roads, roadsById)) &&
			left < SEARCH &&
			(left < MERGE_GAP ||
				memo(
					roads[0],
					a,
					b,
					() => near(a, b) && intersect(outline(a).expanded(), outline(b).expanded()).length > 0
				));
		roads.forEach((road, i) => {
			const ends = [nodes[i], nodes[i + 1]].map((id) => junctions.get(id));
			if (ends[0] === ends[1] || ends.includes(undefined)) return;
			const covered = i < drawn[0] || i >= drawn[1];
			const speck =
				roadsById.get(road)!.path.length < SPECK && ends.every((j) => j!.ends.length === 2);
			if (!one && !covered && !speck) return;
			hidden.add(road);
			const [from, to] = ends.map((j) => find(j!.id));
			if (from !== to) parent.set(from, to);
		});
	}
	// A road left between two parts of one junction lies inside it.
	for (const { roads, nodes, drawn, left } of stretches) {
		if (left >= INSIDE || nodes.some((id) => !junctions.has(id))) continue;
		if (nodes[0] === nodes[nodes.length - 1] || find(nodes[0]) !== find(nodes[nodes.length - 1]))
			continue;
		for (let i = drawn[0]; i < drawn[1]; i++) hidden.add(roads[i]);
		for (const id of nodes) if (find(id) !== find(nodes[0])) parent.set(find(id), find(nodes[0]));
	}
	if (!hidden.size)
		return {
			junctions: Array.from(junctions.values(), (j) => ({ ...j, members: [j.id] })),
			hidden
		};
	const groups = new Map<string, Junction[]>();
	for (const j of junctions.values()) {
		const root = find(j.id);
		const group = groups.get(root);
		if (group) group.push(j);
		else groups.set(root, [j]);
	}
	const out: (Junction & { members: string[] })[] = [];
	for (const members of groups.values()) {
		const ids = members.map((m) => m.id);
		out.push({
			...(members.length === 1 ? members[0] : merged(members, hidden, roadsById)),
			members: ids
		});
	}
	return { junctions: out, hidden };
}

// Roads leaning toward the one between two junctions shut in an island if they
// do so from the same side of it and have parted from it by where they start.
function islandBetween(a: Junction, b: Junction, roads: string[], roadsById: Map<string, Road>) {
	const parted = (j: Junction, road: string, ahead: 1 | -1) => {
		const ends = endsOf(j, roadsById);
		const own = ends.find((e) => e.ref.road === road);
		if (!own?.roadway) return [];
		const { out } = own.frame;
		const side = { x: -out.y, y: out.x };
		const middle = ({ frame, roadway }: EndInfo) =>
			offsetPoint(frame.p, frame.n, (roadway!.lo + roadway!.hi) / 2);
		const half = ({ roadway }: EndInfo) => (roadway!.hi - roadway!.lo) / 2;
		const from = middle(own);
		return ends.flatMap((e) => {
			const lean = dot(e.frame.out, out);
			if (e === own || !e.roadway || lean <= 0.2) return [];
			const at = middle(e);
			const off = dot({ x: at.x - from.x, y: at.y - from.y }, side);
			const apart = Math.abs(off) > half(own) + half(e) * lean - PARTED;
			return apart ? [Math.sign(off) * ahead] : [];
		});
	};
	const to = parted(b, roads[roads.length - 1], -1);
	return parted(a, roads[0], 1).some((side) => to.includes(side));
}

function merged(members: Junction[], hidden: Set<string>, roadsById: Map<string, Road>): Junction {
	const ends = members.flatMap((j) => j.ends).filter((e) => !hidden.has(e.road));
	const all = members.flatMap((j) => j.connections);
	const kept = all.filter((c) => !hidden.has(c.from.road) && !hidden.has(c.to.road));
	// Index every way out of a hidden lane by the end where it was entered.
	// A sidewalk or buffer can be followed in either direction.
	const entries: Connection[] = [];
	const exits = new Map<string, LaneRef[]>();
	const link = (from: LaneRef, to: LaneRef) => {
		if (!hidden.has(from.road)) {
			entries.push({ from, to });
			return;
		}
		const key = laneKey({ ...from, end: from.end === 'start' ? 'end' : 'start' });
		const next = exits.get(key) ?? [];
		next.push(to);
		exits.set(key, next);
	};
	for (const { from, to } of all) {
		if (!hidden.has(from.road) && !hidden.has(to.road)) continue;
		link(from, to);
		const lane = roadsById.get(from.road)?.lanes.find((l) => l.id === from.lane);
		if (lane && !isTravel(lane)) link(to, from);
	}
	// A merged junction can contain forks and loops. Follow every branch,
	// visiting each lane end at most once per entry.
	const chained: Connection[] = [];
	for (const { from, to } of entries) {
		const visited = new Set<string>();
		const pending = [to];
		for (const at of pending) {
			const key = laneKey(at);
			if (visited.has(key)) continue;
			visited.add(key);
			if (hidden.has(at.road)) pending.push(...(exits.get(key) ?? []));
			else if (key !== laneKey(from)) chained.push({ from, to: at });
		}
	}
	const seen = new Set(kept.map(connectionKey));
	const unique = chained.filter((c) => {
		const key = connectionKey(c);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	const j: Junction = {
		id: members.map((m) => m.id).join('+'),
		ends,
		connections: [...kept, ...unique],
		priority: [],
		control: Object.assign({}, ...members.map((m) => m.control))
	};
	// A sign follows its road out through each node where that only carries on.
	const passes = members.filter((m) => m.ends.length === 2).map((m) => m.ends);
	for (const { at, from } of follow(ends, passes, hidden))
		if (j.control[at]) j.control[from] = j.control[at];
	const mouths = endsOf(j, roadsById);
	if (mouths.length > 2) {
		// Recompute the perimeter, but only for movements that survived the edits.
		const corners = new Map(cornerConnections(mouths).map((c) => [connectionKey(c), c]));
		j.connections = j.connections.map(
			(c) => corners.get(connectionKey(c)) ?? { from: c.from, to: c.to }
		);
	}
	// A road that goes first at each node it passes goes first through them all.
	const first = members.flatMap(({ ends, priority }) =>
		priority.map((pair) => pair.map((key) => ends.find((e) => endKey(e) === key)!))
	);
	const through = follow(ends, [...passes, ...first], hidden);
	j.priority = through.flatMap(({ from, to }) => (to && from < to ? [[from, to]] : []));
	if (!j.priority.length) j.priority = priorityPairs(mouths, j.connections);
	return j;
}

// Follow each road in through hidden ones, by the pairs of ends that carry on
// into each other: `at` is where it stops, and `to` the end it leaves by.
function follow(ends: EndRef[], pairs: EndRef[][], hidden: Set<string>) {
	const across = new Map<string, EndRef>();
	for (const [a, b] of pairs) across.set(endKey(a), b).set(endKey(b), a);
	return ends.map((end) => {
		const from = endKey(end);
		let at = from;
		let to = across.get(at);
		for (let i = 0; to && hidden.has(to.road) && i < hidden.size; i++) {
			at = endKey({ road: to.road, end: to.end === 'start' ? 'end' : 'start' });
			to = across.get(at);
		}
		return { from, at, to: to && !hidden.has(to.road) ? endKey(to) : undefined };
	});
}
