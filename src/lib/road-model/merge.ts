// Close junctions merge. A road between two junctions that is shorter than
// MERGE_GAP, or whose junctions come within MERGE_GAP of touching, is too
// short to exist: its two junctions draw as one, with the road's lanes chained
// through, and the road itself isn't drawn. Pulled apart, they are two again.
// Nothing is stored; the stored junctions stay as they are.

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

// Each junction as drawn lists the nodes it covers (`members`). `memo` keeps
// a road's touching test while its two junctions stay the same.
export function effectiveJunctions(
	roads: Road[],
	junctions: Junction[],
	roadsById: Map<string, Road>,
	memo: (road: string, a: Junction, b: Junction, test: () => boolean) => boolean
) {
	const hidden = new Set<string>();
	if (roads.every((r) => r.path.length >= SEARCH))
		return { junctions: junctions.map((j) => ({ ...j, members: [j.id] })), hidden };
	const parent = new Map<string, string>(junctions.map((j) => [j.id, j.id]));
	const find = (id: string): string => (parent.get(id) === id ? id : find(parent.get(id)!));
	const owners = new Map<string, Junction>();
	for (const j of junctions) for (const e of j.ends) owners.set(`${e.road}:${e.end}`, j);
	const owner = (road: string, end: 'start' | 'end') => owners.get(`${road}:${end}`);
	// Outlines, to tell whether two junctions joined by a short road nearly
	// touch; worked out only for junctions that have one. Each keeps its box
	// grown by as much as the outline is (a round-join offset stays inside
	// it), so two whose boxes miss are told apart without growing either.
	const outlines = new Map<string, { expanded: () => Paths; box: number[] }>();
	const outline = (j: Junction) => {
		let o = outlines.get(j.id);
		if (!o) {
			const pts = outlineOf(endsOf(j, roadsById)).polygon;
			// A union can only shrink the box. Clip and expand only after two
			// boxes overlap, once per junction even when it has several neighbours.
			let grown: Paths | undefined;
			const expanded = () => (grown ??= offset(union([toPath(pts)]), MERGE_GAP / 2));
			const r = MERGE_GAP / 2 + 0.01;
			const [xs, ys] = [pts.map((p) => p.x), pts.map((p) => p.y)];
			const box = [
				Math.min(...xs) - r,
				Math.max(...xs) + r,
				Math.min(...ys) - r,
				Math.max(...ys) + r
			];
			o = { expanded, box };
			outlines.set(j.id, o);
		}
		return o;
	};
	const near = (a: Junction, b: Junction) => {
		const [p, q] = [outline(a).box, outline(b).box];
		return p[0] <= q[1] && q[0] <= p[1] && p[2] <= q[3] && q[2] <= p[3];
	};
	for (const road of roads) {
		const a = owner(road.id, 'start');
		const b = owner(road.id, 'end');
		if (!a || !b || a === b) continue;
		const length = roadsById.get(road.id)?.path.length ?? Infinity;
		const touching =
			length >= MERGE_GAP &&
			length < SEARCH &&
			memo(
				road.id,
				a,
				b,
				() => near(a, b) && intersect(outline(a).expanded(), outline(b).expanded()).length > 0
			);
		if (length >= MERGE_GAP && !touching) continue;

		hidden.add(road.id);
		parent.set(find(a.id), find(b.id));
	}
	const groups = new Map<string, Junction[]>();
	for (const j of junctions) {
		const root = find(j.id);
		groups.set(root, [...(groups.get(root) ?? []), j]);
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
	// A sidewalk carried across from both sides is one connection.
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
