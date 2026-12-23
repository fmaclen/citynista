import type { JunctionData } from '../core/types';
import {
	defaultConnections,
	kindOf,
	type Onward,
	sameAlignment,
	sideConnections,
	TURN_TIE,
	courseFrom
} from './connect';
import { perimeter, type EndInfo, linkSides } from './ends';
import { crosses, dot, offsetPoint } from './geometry';
import {
	type Connection,
	laneKey,
	endKey,
	type Control,
	type Junction,
	type EndRef,
	isWalk
} from './model';

export function sameLanes(a: EndInfo, b: EndInfo) {
	if (a.lanes.length !== b.lanes.length) return false;
	const reverse = a.ref.end === b.ref.end;
	return a.lanes.every((l, i) => {
		const r = b.lanes[reverse ? b.lanes.length - i - 1 : i];
		const flow = r.flow === 'in' ? 'out' : r.flow === 'out' ? 'in' : r.flow;
		return (
			l.lane.role === r.lane.role &&
			l.flow === flow &&
			Math.round((l.right - l.left) * 10) === Math.round((r.right - r.left) * 10)
		);
	});
}

export function priorityPairs(ends: EndInfo[], connections: Connection[]): Junction['priority'] {
	const incoming = new Set(ends.flatMap((e) => e.incoming.map((l) => laneKey(l.ref))));
	const linked = new Set(
		connections
			.filter((c) => incoming.has(laneKey(c.from)))
			.map((c) => endKey(c.from) + '|' + endKey(c.to))
	);
	// Prefer the drawn alignment, then matching lanes, then the least turn.
	// Eligible turns are less than 90°, so these three ranks never overlap.
	const candidates: { pair: [EndInfo, EndInfo]; score: number }[] = [];
	for (let i = 0; i < ends.length; i++) {
		for (let j = i + 1; j < ends.length; j++) {
			const a = ends[i],
				b = ends[j];
			if (
				dot(a.frame.out, b.frame.out) < -0.2 &&
				(linked.has(a.key + '|' + b.key) || linked.has(b.key + '|' + a.key))
			) {
				const rank = sameAlignment(a, b) ? 0 : sameLanes(a, b) ? 1 : 2;
				candidates.push({ pair: [a, b], score: rank * Math.PI + Math.abs(courseFrom(a, b)) });
			}
		}
	}
	// Resolve balanced forks from the common approach just as the lanes do.
	// If several forks tie, take the first approach in stable key order.
	const pairs: [EndInfo, EndInfo][] = [];
	let available = candidates.sort((a, b) => a.score - b.score);
	while (available.length) {
		const tied = available.filter((c) => c.score <= available[0].score + TURN_TIE);
		let pair = tied[0].pair;
		if (tied.length > 1) {
			const fork = ends
				.filter((e) => tied.filter((c) => c.pair.includes(e)).length > 1)
				.sort((a, b) => a.key.localeCompare(b.key))[0];
			if (fork) {
				const exits = tied.flatMap(({ pair: [a, b] }) =>
					a === fork ? [b] : b === fork ? [a] : []
				);
				exits.sort(
					(a, b) => courseFrom(fork, a) - courseFrom(fork, b) || a.key.localeCompare(b.key)
				);
				pair = [fork, exits[0]];
			}
		}
		pairs.push(pair);
		available = available.filter((c) => !c.pair.some((e) => pair.includes(e)));
	}
	const far = (e: EndInfo) => offsetPoint(e.frame.p, e.frame.out, 30);
	// Where through roads cross, only a strictly larger one wins.
	return pairs
		.filter(
			([a, b]) =>
				!pairs.some(
					([c, d]) =>
						a !== c &&
						capacity(a) + capacity(b) <= capacity(c) + capacity(d) &&
						crosses(far(a), far(b), far(c), far(d))
				)
		)
		.map(([a, b]) => [a.key, b.key]);
}

// A sidewalk spans intervening mouths without sidewalks as a zebra crossing.
export function cornerConnections(ends: EndInfo[]): Connection[] {
	const walking = perimeter(ends.filter((e) => e.roadway)).filter(
		({ end }) => end.walkLeft || end.walkRight
	);
	if (walking.length < 2) return [];
	const walks: Connection[] = [];
	for (const [i, a] of walking.entries()) {
		const b = walking[(i + 1) % walking.length];
		const from = a.rightLeads ? a.end.walkRight : a.end.walkLeft;
		const to = b.rightLeads ? b.end.walkLeft : b.end.walkRight;
		if (from && to) walks.push({ corner: a.end.key + '~' + b.end.key, from: from.ref, to: to.ref });
	}
	return walks;
}

// A road no longer than this between two junctions is a link inside one
// signalled group: nobody crosses it, they cross the roads beyond.
export const SHORT_LINK = 20;

interface DefaultCrossing extends EndRef {
	lanes: [string, string];
	on: boolean;
}

export function defaultCrossings(junction: Junction, ends: EndInfo[]): DefaultCrossing[] {
	if (ends.filter((e) => e.roadway).length < 3 || junction.sides?.length) return [];
	const through = new Set(junction.priority.flat());
	const out: DefaultCrossing[] = [];
	for (const end of ends) {
		const { walkLeft: a, walkRight: b } = end;
		if (!end.roadway || !a || !b) continue;
		const controlled = (junction.control[end.key] ?? 'none') !== 'none';
		const on = controlled || !through.has(end.key);
		out.push({ ...end.ref, lanes: [a.ref.lane, b.ref.lane], on });
	}
	return out;
}

// A movement has one identity whichever endpoint the editor picked first.
export function connectionKey(c: Connection) {
	const a = laneKey(c.from),
		b = laneKey(c.to);
	return a < b ? a + '|' + b : b + '|' + a;
}

function applyEdits(ends: EndInfo[], defaults: Connection[], edits?: JunctionData) {
	if (!edits?.added?.length && !edits?.removed?.length) return defaults;
	const excluded = new Set(edits.removed?.map(connectionKey));
	const kept = new Map(defaults.map((c) => [connectionKey(c), c]));
	for (const key of excluded) kept.delete(key);
	if (edits.added?.length) {
		const lanes = new Map(ends.flatMap((e) => e.lanes.map((l) => [laneKey(l.ref), l] as const)));
		for (const c of edits.added) {
			const key = connectionKey(c);
			const a = lanes.get(laneKey(c.from)),
				b = lanes.get(laneKey(c.to));
			if (!a || !b || kindOf(a.lane) !== kindOf(b.lane) || kept.has(key) || excluded.has(key))
				continue;
			// A reversal can make a stored turn temporarily impossible. Keep the edit dormant.
			if (a.flow === 'out' || b.flow === 'in' || endKey(a.ref) === endKey(b.ref)) continue;
			kept.set(key, c);
		}
	}
	return [...kept.values()];
}

export const capacity = (e: EndInfo) => e.incoming.length + e.outgoing.length;

function defaultControl(
	ends: EndInfo[],
	through: Set<string>,
	connections: Connection[]
): Record<string, Control> {
	const busy = ends.filter((e) => capacity(e) >= 4).length >= 3;
	const main = ends.filter((e) => through.has(e.key));
	const side = ends.filter((e) => !through.has(e.key));
	const [a, b] = main;
	// A road carrying on unchanged goes first, however wide one that ends at it.
	const unchanged = main.length === 2 && (sameAlignment(a, b) || sameLanes(a, b));
	const leads =
		main.length === 2 &&
		side.every(
			(o) =>
				main.every((m) => capacity(m) >= capacity(o)) ||
				(unchanged && !side.some((p) => dot(o.frame.out, p.frame.out) < -0.7))
		);
	// Joining a one-way road crosses nobody.
	const oneWay = main.some((m) => !m.incoming.length);
	const merges = (end: EndInfo) =>
		!end.outgoing.length ||
		(oneWay && connections.every((c) => endKey(c.from) !== end.key || through.has(endKey(c.to))));
	const shares = (end: EndInfo) => {
		const mine = new Set(
			connections.filter((c) => endKey(c.from) === end.key).map((c) => laneKey(c.to))
		);
		return connections.some((c) => endKey(c.from) !== end.key && mine.has(laneKey(c.to)));
	};
	const control: Record<string, Control> = {};
	for (const e of ends) {
		if (!e.incoming.length) continue;
		if (busy) control[e.key] = 'signal';
		else if (leads && through.has(e.key)) control[e.key] = 'none';
		else if (leads && merges(e)) control[e.key] = shares(e) ? 'yield' : 'none';
		else control[e.key] = 'stop';
	}
	return control;
}

export function solveJunction(
	junction: Junction,
	ends: EndInfo[],
	edits?: JunctionData,
	onward?: Onward
): Junction {
	const sides = linkSides(junction, ends);
	const automatic =
		sides && ends.length > 2
			? sideConnections(sides, junction.anchors)
			: defaultConnections(ends, onward);
	if (!sides) {
		automatic.push(...cornerConnections(ends));
		// A branch without curbs joins its nearest sidewalk, or each of the
		// other open branches when there is no street.
		const sidewalks = ends
			.filter((e) => e.roadway)
			.flatMap((e) => [e.walkLeft, e.walkRight])
			.filter((l) => !!l);
		const branches = ends.filter((e) => !e.roadway);
		for (const [i, branch] of branches.entries()) {
			for (const lane of branch.lanes.filter((l) => isWalk(l.lane))) {
				const distance = (l: typeof lane) =>
					Math.hypot(l.point.x - lane.point.x, l.point.y - lane.point.y);
				const pools = branches
					.slice(i + 1)
					.filter((e) => !sidewalks.length || dot(branch.frame.out, e.frame.out) < -0.7)
					.map((e) => e.lanes.filter((l) => isWalk(l.lane)));
				if (sidewalks.length) pools.push(sidewalks);
				for (const pool of pools) {
					if (!pool.length) continue;
					const nearest = Math.min(...pool.map(distance));
					for (const target of pool)
						if (distance(target) <= nearest + 0.05)
							automatic.push({ from: lane.ref, to: target.ref });
				}
			}
		}
	}
	const connections = applyEdits(ends, automatic, edits);
	const priority = sides ? [] : priorityPairs(ends, connections);
	const attached = (key: string) => !!junction.sides?.includes(key);
	// A road joining at an edge just before another leaves it gives way: its
	// traffic crosses the traffic that leaves.
	const yields = (key: string) => {
		const into = connections.filter((c) => endKey(c.from) === key).map((c) => endKey(c.to));
		return attached(key) && into.some(attached) && !into.every(attached);
	};
	const control: Record<string, Control> = sides
		? Object.fromEntries(
				ends.filter((e) => e.incoming.length).map((e) => [e.key, yields(e.key) ? 'yield' : 'none'])
			)
		: defaultControl(ends, new Set(priority.flat()), connections);
	for (const [key, value] of Object.entries(edits?.control ?? {}))
		if (key in control) control[key] = value;
	return {
		...junction,
		connections,
		control,
		priority
	};
}

export const NARROW = 8;
