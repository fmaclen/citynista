import type { Road } from './model';
import type { JunctionData } from '../core/types';
import {
	defaultConnections,
	kindOf,
	sameAlignment,
	sideConnections,
	TURN_TIE,
	turnFrom
} from './connect';
import { perimeter, type EndInfo, endsOf, linkSides } from './ends';
import { crosses, dot, offsetPoint } from './geometry';
import {
	type Connection,
	laneKey,
	endKey,
	type Control,
	type Junction,
	type Walkway
} from './model';

// Whether one road end carries on into the other with the same lanes: the
// other's lanes mirrored, with in and out swapped.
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

// Solve right of way from the actual movements, including edits. Signals,
// crossings and through markings all consume the same pairs.
export function priorityPairs(ends: EndInfo[], connections: Connection[]): Junction['priority'] {
	const linked = new Set(connections.map((c) => endKey(c.from) + '|' + endKey(c.to)));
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
				candidates.push({ pair: [a, b], score: rank * Math.PI + Math.abs(turnFrom(a, b)) });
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
				exits.sort((a, b) => turnFrom(fork, a) - turnFrom(fork, b) || a.key.localeCompare(b.key));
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
export function defaultWalkways(ends: EndInfo[]): Walkway[] {
	const walking = perimeter(ends).filter(({ end }) => end.walkLeft || end.walkRight);
	if (walking.length < 2) return [];
	const walks: Walkway[] = [];
	for (const [i, a] of walking.entries()) {
		const b = walking[(i + 1) % walking.length];
		const from = a.rightLeads ? a.end.walkRight : a.end.walkLeft;
		const to = b.rightLeads ? b.end.walkLeft : b.end.walkRight;
		if (from && to) walks.push({ id: a.end.key + '~' + b.end.key, a: from.ref, b: to.ref });
	}
	return walks;
}

// A road no longer than this between two junctions is a link inside one
// signalled group: nobody crosses it, they cross the roads beyond.
export const SHORT_LINK = 20;

interface DefaultCrossing {
	end: EndInfo;
	// The outermost sidewalks either side of the roadway, by lane id.
	lanes: [string, string];
	on: boolean;
}

// The default crossings at a junction of three or more roads: one across
// every road end with sidewalks on both sides of its roadway. It is on where
// that end's traffic is controlled (stop, yield or signal) and across every
// road that isn't the through road; off across a through road nobody stops
// on, and across a short link between two junctions (`shortLink`).
export function defaultCrossings(
	junction: Junction,
	ends: EndInfo[],
	shortLink: (road: string) => boolean
): DefaultCrossing[] {
	if (ends.length < 3 || junction.sides?.length) return [];
	const through = new Set(junction.priority.flat());
	const out: DefaultCrossing[] = [];
	for (const end of ends) {
		const { walkLeft: a, walkRight: b } = end;
		if (!end.roadway || !a || !b) continue;
		const controlled = (junction.control[end.key] ?? 'none') !== 'none';
		const on = !shortLink(end.ref.road) && (controlled || !through.has(end.key));
		out.push({ end, lanes: [a.ref.lane, b.ref.lane], on });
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
		const kinds = new Map(
			ends.flatMap((e) => e.lanes.map((l) => [laneKey(l.ref), kindOf(l.lane)] as const))
		);
		for (const c of edits.added) {
			const key = connectionKey(c);
			const kind = kinds.get(laneKey(c.from));
			if (kind && kind === kinds.get(laneKey(c.to)) && !kept.has(key) && !excluded.has(key))
				kept.set(key, c);
		}
	}
	return [...kept.values()];
}

const capacity = (e: EndInfo) => e.incoming.length + e.outgoing.length;

function defaultControl(
	ends: EndInfo[],
	through: Set<string>,
	connections: Connection[]
): Record<string, Control> {
	const busy = ends.filter((e) => capacity(e) >= 4).length >= 3;
	const main = ends.filter((e) => through.has(e.key));
	const leads =
		main.length === 2 &&
		ends.every((o) => through.has(o.key) || main.every((m) => capacity(m) >= capacity(o)));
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
		else if (leads && !e.outgoing.length) control[e.key] = shares(e) ? 'yield' : 'none';
		else control[e.key] = 'stop';
	}
	return control;
}

export function solveJunction(
	junction: Junction,
	roads: Map<string, Road>,
	edits?: JunctionData
): Junction {
	const ends = endsOf(junction, roads);
	const sides = linkSides(junction, ends);
	const automatic =
		sides && ends.length > 2 ? sideConnections(sides, junction.anchors) : defaultConnections(ends);
	const connections = applyEdits(ends, automatic, edits);
	const priority = sides ? [] : priorityPairs(ends, connections);
	const control = sides
		? Object.fromEntries(
				ends.filter((e) => e.incoming.length).map((e) => [e.key, 'none' as Control])
			)
		: defaultControl(ends, new Set(priority.flat()), connections);
	for (const [key, value] of Object.entries(edits?.control ?? {}))
		if (key in control) control[key] = value;
	return {
		...junction,
		connections,
		control,
		priority,
		walkways: sides ? [] : defaultWalkways(ends)
	};
}

// Maximum curb-to-curb span for a side road that can stop at a through road.
export const NARROW = 8;
