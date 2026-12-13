// Merge only for drawing. The original junctions must return when pulled apart.

import { bounds, overlaps, type Box } from '../geometry/bounds';
import { intersect, offset, toPath, union, type Paths } from './clip';
import { connectionKey, cornerConnections, priorityPairs } from './defaults';
import { endsOf } from './ends';
import { outlineOf } from './outline';
import {
	isTravel,
	laneKey,
	type Connection,
	type Junction,
	type LaneRef,
	type Road
} from './model';

const MERGE_GAP = 2.5;
const SEARCH = 30;

export function effectiveJunctions(
	segments: ReadonlyMap<string, { startNodeId: string; endNodeId: string }>,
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
	for (const road of roadsById.values()) {
		if (road.path.length >= SEARCH) continue;
		const segment = segments.get(road.id)!;
		const a = junctions.get(segment.startNodeId);
		const b = junctions.get(segment.endNodeId);
		if (!a || !b || a === b) continue;
		if (
			road.path.length >= MERGE_GAP &&
			!memo(
				road.id,
				a,
				b,
				() => near(a, b) && intersect(outline(a).expanded(), outline(b).expanded()).length > 0
			)
		)
			continue;
		hidden.add(road.id);
		const from = find(a.id),
			to = find(b.id);
		if (from !== to) parent.set(from, to);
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
	const mouths = endsOf(j, roadsById);
	if (mouths.length > 2) {
		// Recompute the perimeter, but only for movements that survived the edits.
		const corners = new Map(cornerConnections(mouths).map((c) => [connectionKey(c), c]));
		j.connections = j.connections.map(
			(c) => corners.get(connectionKey(c)) ?? { from: c.from, to: c.to }
		);
	}
	j.priority = priorityPairs(mouths, j.connections);
	return j;
}
