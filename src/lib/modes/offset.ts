// The lateral offset handle: with one road selected, a handle sits on the
// road as it shows, a quarter of the way along. Dragging it across slides
// the road sideways, parallel to where it was. Each end goes its own way:
// - at a dead end, or a node of two roads carrying the same lanes (a plain
//   bend or continuation), the node itself moves (as if the road were
//   dragged there, so the road carrying on bends to follow) and that end's
//   shift folds into it, leaving 0. A resized curve can keep its original
//   axis at dead ends to align an entire edge;
// - at a node of two roads whose lanes differ (a taper), a junction of
//   three or more, or one attaching roads at an edge, the node stays and
//   that end keeps a shift (`offsetStart`/`offsetEnd`), so the other roads
//   stay where they are and the lanes line up across the node as shifted.
// A kept shift is held so the road still meets what is there. At a taper
// one road's roadway (between the outer edges of its car lanes) stays
// within the other's, so the narrower road's lanes run on into lanes of the
// wider. At a junction the node stays within the road's roadway, so the
// road still opens onto its junction; past that the road's mouth slides off
// the node, the junction outline breaks up and the crossing pass would join
// the road to its neighbour beside the junction. A road without car lanes (a
// footpath) only has to reach the side of the roads it meets, so it slides
// further: its whole width stays within the widest of them there, sidewalks
// included (or the node within its own width, if that reaches further). The
// drag stops where the first end reaches its limit, so the road stays
// parallel; a shift already past it may come back but not grow.
// Shift aligns the center with lane centers and edges, restores either
// pre-resize edge, or matches lanes where a road continues through a junction.

import type { Editor } from '../editor.svelte';
import type { Segment } from '../core/segment.svelte';
import { segmentEnds } from '../core/attach';
import { carriesOn } from '../core/place';
import { controlFrame, toFrame } from '../core/segment-curve';
import { offsetAt, roadAt, shownAt, shownLine, type Pt } from '../core/road-line';

export interface OffsetHandle {
	segmentId: string;
	// Where the handle shows, and the road's right normal there.
	point: Pt;
	normal: Pt;
}

type EndName = 'start' | 'end';

interface EndAtStart {
	end: EndName;
	nodeId: string;
	// Whether the node moves with the road (a dead end or a plain bend).
	free: boolean;
	// The other road where only two meet with different lanes (a taper).
	taper: { segment: Segment; end: EndName } | null;
	node: Pt;
	shift: number;
	// The shifts it may take (a kept shift's; unbounded for a free end).
	range: { lo: number; hi: number };
	// The drawn line there: its point, its right normal, and the way it
	// heads into the road (toward the control point).
	at: Pt;
	n: Pt;
	into: Pt;
}

export interface OffsetDrag {
	segmentId: string;
	grab: Pt;
	normal: Pt;
	ends: EndAtStart[];
	control: Pt | null;
	// Other roads' control points at a moving node, kept in their own frame
	// (along and across from their start to their end) so they bend with it.
	frames: Map<string, { u: number; v: number }>;
	// How far the drag may go either way, every kept end in its range.
	limit: { lo: number; hi: number };
	// Shifts of the drag worth snapping to.
	alignments: number[];
	laneStops: number[];
	origin: { width: number; by: number };
	by: number;
	pointer: Pt;
}

// Where along the line the handle sits (the curvature handle has the middle).
const AT = 0.25;
// A kept end's shift grows by 1 / cos of how far its road turned, so the
// road stays parallel; never by more than this.
const MAX_STRETCH = 2;

export function offsetHandle(editor: Editor): OffsetHandle | null {
	if (editor.selectedSegments.size !== 1 || editor.selectedNodes.size > 0) return null;
	const segment = editor.graph.segments.get([...editor.selectedSegments][0]);
	const at = segment && roadAt(editor.graph, segment, AT);
	if (!segment || !at) return null;
	return { segmentId: segment.id, point: at.point, normal: at.normal };
}

// A segment's outer edges, kerbs and car lanes, across it from its own
// centre.
function edges(segment: Segment) {
	const total = segment.totalWidth;
	let x = -total / 2;
	let lo = Infinity;
	let hi = -Infinity;
	const lanes: { lo: number; hi: number }[] = [];
	for (const lane of segment.lanes) {
		if (lane.role === 'vehicle') {
			lo = Math.min(lo, x);
			hi = Math.max(hi, x + lane.width);
			lanes.push({ lo: x, hi: x + lane.width });
		}
		x += lane.width;
	}
	const outer = { lo: -total / 2, hi: total / 2 };
	return { outer, kerb: lo <= hi ? { lo, hi } : outer, lanes };
}

// Reads the other road's edges across this one at their node: shifted by its
// own shift there, and flipped when the two are drawn opposite ways through
// the node (both start or both end there).
function acrossAt(end: EndName, other: Segment, otherEnd: EndName) {
	const sign = end === otherEnd ? -1 : 1;
	const shift = offsetAt(other, otherEnd);
	return (x: number) => (x + shift) * sign;
}

// The shifts a taper end may take: its roadway stays within the other road's
// there, or theirs within its own when it is the wider.
function taperRange(segment: Segment, end: EndName, other: Segment, otherEnd: EndName) {
	const at = acrossAt(end, other, otherEnd);
	const theirs = edges(other).kerb;
	const [lo, hi] = [at(theirs.lo), at(theirs.hi)].sort((p, q) => p - q);
	const mine = edges(segment).kerb;
	const a = lo - mine.lo;
	const b = hi - mine.hi;
	return { lo: Math.min(a, b), hi: Math.max(a, b) };
}

// The shifts a junction end may take. A road with car lanes keeps the node
// (at 0 across the road) within its roadway, its kerbs at lo + shift and
// hi + shift. A road without any keeps its whole width within the widest
// road it meets there, sidewalks included, or at least the node within its
// own width.
function junctionRange(editor: Editor, segment: Segment, nodeId: string) {
	const { outer, kerb, lanes } = edges(segment);
	if (lanes.length) return { lo: -kerb.hi, hi: -kerb.lo };
	let widest = 0;
	for (const id of editor.graph.nodes.get(nodeId)?.connectedSegments ?? []) {
		const other = id !== segment.id && editor.graph.segments.get(id);
		if (other) widest = Math.max(widest, edges(other).outer.hi);
	}
	const reach = Math.max(outer.hi, widest - outer.hi);
	return { lo: -reach, hi: reach };
}

// Shifts worth snapping one kept end to: centred, and those that line
// this road's kerb or outer edge up with the same edge of a road carrying on
// from it there, on either side.
function snapTargets(editor: Editor, segment: Segment, end: EndAtStart) {
	const targets = [0];
	const mine = edges(segment);
	const node = editor.graph.nodes.get(end.nodeId);
	if (!node) return targets;
	for (const id of node.connectedSegments) {
		if (id === segment.id) continue;
		const other = editor.graph.segments.get(id);
		const there = other && roadAt(editor.graph, other, other.startNodeId === node.id ? 0 : 1);
		if (!other || !there) continue;
		// Only roads carrying on from this one line up with it.
		const dot = end.n.x * there.normal.x + end.n.y * there.normal.y;
		if (Math.abs(dot) < 0.9) continue;
		const theirs = edges(other);
		const shift = offsetAt(other, other.startNodeId === node.id ? 'start' : 'end');
		// Their edges across this road, nearest-side first.
		const across = (lo: number, hi: number) => {
			const a = (lo + shift) * dot;
			const b = (hi + shift) * dot;
			return { lo: Math.min(a, b), hi: Math.max(a, b) };
		};
		for (const key of ['outer', 'kerb'] as const) {
			const e = across(theirs[key].lo, theirs[key].hi);
			targets.push(e.lo - mine[key].lo, e.hi - mine[key].hi);
		}
		for (const lane of theirs.lanes) {
			const { lo, hi } = across(lane.lo, lane.hi);
			for (const own of mine.lanes) {
				targets.push(lo - own.lo, hi - own.hi, (lo + hi - own.lo - own.hi) / 2);
			}
		}
		if (end.taper?.segment !== other) continue;
		const at = acrossAt(end.end, other, end.taper.end);
		for (const lane of theirs.lanes) {
			const [lo, hi] = [at(lane.lo), at(lane.hi)].sort((p, q) => p - q);
			targets.push(lo - mine.kerb.lo, hi - mine.kerb.hi);
		}
	}
	return targets;
}

// What a road's end meets at its node: nothing else or a road carrying the
// same lanes on (the node moves with the road), a road with other lanes (a
// taper), or a junction of three or more or one attaching roads at an edge.
function endAt(editor: Editor, segment: Segment, end: EndName) {
	const node = editor.graph.nodes.get(end === 'start' ? segment.startNodeId : segment.endNodeId);
	const sides = Object.keys(node?.junction?.sides ?? {}).length;
	if (!node || sides || node.connectedSegments.length > 2) return { free: false, taper: null };
	const otherId = node.connectedSegments.find((id) => id !== segment.id);
	const other = otherId ? editor.graph.segments.get(otherId) : undefined;
	if (!other) return { free: true, taper: null };
	const otherEnd: EndName = other.startNodeId === node.id ? 'start' : 'end';
	if (carriesOn(segment, end, other, otherEnd)) return { free: true, taper: null };
	return { free: false, taper: { segment: other, end: otherEnd } };
}

// Takes hold of the handle: what the road and its ends were at the start, so
// every pointer move is measured from there.
export function beginOffsetDrag(
	editor: Editor,
	handle: OffsetHandle,
	x: number,
	y: number
): OffsetDrag | null {
	const segment = editor.graph.segments.get(handle.segmentId);
	const drawn = segment && segmentEnds(editor.graph, segment);
	if (!segment || !drawn || segment.startNodeId === segment.endNodeId) return null;
	const origin = editor.offsetOrigin ?? { width: segment.totalWidth, by: 0 };
	const growth = (segment.totalWidth - origin.width) / 2;
	const control = segment.hasControlPoint ? { x: segment.controlX!, y: segment.controlY! } : null;
	const c = control ?? { x: (drawn.a.x + drawn.b.x) / 2, y: (drawn.a.y + drawn.b.y) / 2 };
	const ends: EndAtStart[] = [];
	for (const end of ['start', 'end'] as const) {
		const nodeId = end === 'start' ? segment.startNodeId : segment.endNodeId;
		const node = editor.graph.nodes.get(nodeId);
		if (!node) return null;
		const at = end === 'start' ? drawn.a : drawn.b;
		const frame = shownAt(segment, drawn.a, drawn.b, end === 'start' ? 0 : 1);
		const l = Math.hypot(c.x - at.x, c.y - at.y) || 1;
		const { free, taper } = endAt(editor, segment, end);
		const shift = offsetAt(segment, end);
		const range = free
			? { lo: -Infinity, hi: Infinity }
			: taper
				? taperRange(segment, end, taper.segment, taper.end)
				: junctionRange(editor, segment, nodeId);
		ends.push({
			end,
			nodeId,
			// Refitting a quadratic through shifted ends misses the original
			// edge between them. Keep the axis and shift the whole section.
			free: free && !(control && growth !== 0 && node.connectedSegments.length === 1),
			taper,
			node: { x: node.x, y: node.y },
			shift,
			range: { lo: Math.min(range.lo, shift), hi: Math.max(range.hi, shift) },
			at,
			n: frame.normal,
			into: { x: (c.x - at.x) / l, y: (c.y - at.y) / l }
		});
	}
	const frames = new Map<string, { u: number; v: number }>();
	for (const end of ends) {
		if (!end.free) continue;
		for (const id of editor.graph.nodes.get(end.nodeId)?.connectedSegments ?? []) {
			const other = id !== segment.id && editor.graph.segments.get(id);
			const frame = other && controlFrame(editor.graph, other);
			if (frame) frames.set(id, frame);
		}
	}
	const limit = {
		lo: Math.max(...ends.map((e) => e.range.lo - e.shift)),
		hi: Math.min(...ends.map((e) => e.range.hi - e.shift))
	};
	const targets = [0, -origin.by, growth - origin.by, -growth - origin.by];
	for (const e of ends) {
		if (e.free) continue;
		for (const t of snapTargets(editor, segment, e)) targets.push(t - e.shift);
	}
	// Every strip contributes, including buffers and sidewalks on a free road.
	let edge = -segment.totalWidth / 2;
	const stops = [edge];
	for (const lane of segment.lanes) {
		stops.push(edge + lane.width / 2);
		edge += lane.width;
		stops.push(edge);
	}
	const reachable = (values: number[]) => [
		...new Set(values.filter((by) => by >= limit.lo - 1e-9 && by <= limit.hi + 1e-9))
	];
	// Freeze both edges once. Redrawing the moving road must not move these guides.
	const line = shownLine(segment, drawn.a, drawn.b, segment.hasControlPoint ? undefined : 1);
	const sides = [-origin.width / 2, origin.width / 2].map((side) =>
		line.map(({ x, y, normal }) => ({
			x: x + normal.x * (side - origin.by),
			y: y + normal.y * (side - origin.by)
		}))
	);
	// At a junction the dotted guide turns across this same strip.
	const outline = [...sides];
	for (const end of ends) {
		if (editor.graph.nodes.get(end.nodeId)?.connectedSegments.length === 1)
			outline.push(sides.map((side) => side.at(end.end === 'start' ? 0 : -1)!));
	}
	editor.selectionRenderer.showOffsetOutline(segment.id, outline);
	return {
		segmentId: segment.id,
		grab: { x, y },
		normal: handle.normal,
		ends,
		control,
		frames,
		limit,
		origin,
		by: 0,
		pointer: { x, y },
		alignments: reachable(targets),
		laneStops: reachable(stops)
	};
}

// Where two lines (a point and a direction each) cross, if they do.
function meet(p: Pt, d: Pt, q: Pt, e: Pt) {
	const det = d.x * e.y - d.y * e.x;
	if (Math.abs(det) < 1e-6) return null;
	const s = ((q.x - p.x) * e.y - (q.y - p.y) * e.x) / det;
	return { x: p.x + d.x * s, y: p.y + d.y * s };
}

// Moves the road `by` metres to the right of where it was when the drag
// began.
function shiftRoad(editor: Editor, drag: OffsetDrag, by: number) {
	const segment = editor.graph.segments.get(drag.segmentId);
	if (!segment) return;
	// How far each end's drawn point moves across its road.
	const across = drag.ends.map((e) => (e.free && by !== 0 ? e.shift + by : 0));
	for (const [i, e] of drag.ends.entries()) {
		const node = editor.graph.nodes.get(e.nodeId);
		if (!node || !e.free) continue;
		node.x = e.node.x + e.n.x * across[i];
		node.y = e.node.y + e.n.y * across[i];
	}
	// The curve keeps the way it heads out of each end: its control point
	// goes where those two lines, each moved with its end, now cross.
	if (drag.control && across.every((d) => d === 0))
		segment.setControlPoint(drag.control.x, drag.control.y);
	else if (drag.control) {
		const [a, b] = drag.ends.map((e, i) => ({
			x: e.at.x + e.n.x * across[i],
			y: e.at.y + e.n.y * across[i]
		}));
		const c = meet(a, drag.ends[0].into, b, drag.ends[1].into) ?? {
			x: drag.control.x + (a.x - drag.ends[0].at.x + (b.x - drag.ends[1].at.x)) / 2,
			y: drag.control.y + (a.y - drag.ends[0].at.y + (b.y - drag.ends[1].at.y)) / 2
		};
		segment.setControlPoint(c.x, c.y);
	}
	for (const [id, frame] of drag.frames) {
		const other = editor.graph.segments.get(id);
		if (other) toFrame(editor.graph, other, frame);
	}
	// A kept end keeps its shift, grown by the drag; where the road turned
	// (its far end moved and it is straight) it grows a little more, so the
	// road still shows parallel to where it was. That growth is held to the
	// end's range too.
	const drawn = segmentEnds(editor.graph, segment);
	for (const e of drag.ends) {
		let shift = by === 0 ? e.shift : 0;
		if (!e.free && by !== 0) {
			const now = drawn && shownAt(segment, drawn.a, drawn.b, e.end === 'start' ? 0 : 1);
			const cos = now ? now.normal.x * e.n.x + now.normal.y * e.n.y : 1;
			const grown = (e.shift + by) / Math.max(1 / MAX_STRETCH, cos);
			shift = Math.max(e.range.lo, Math.min(e.range.hi, grown));
		}
		if (e.end === 'start') segment.offsetStart = shift;
		else segment.offsetEnd = shift;
	}
}

// Follows the pointer: the road moves across by how far the pointer has
// moved across it since the drag began (to a tenth of a metre), or, with
// Shift, by the nearest snap; never past the drag's limit.
export function dragOffset(editor: Editor, drag: OffsetDrag, x: number, y: number, snap: boolean) {
	drag.pointer = { x, y };
	const raw = (x - drag.grab.x) * drag.normal.x + (y - drag.grab.y) * drag.normal.y;
	let by = Math.round(raw * 10) / 10;
	if (snap) {
		const distance = (t: number) => Math.abs(t - raw);
		const closest = (values: number[]) =>
			values.reduce((best, t) => (distance(t) < distance(best) ? t : best), Infinity);
		const alignment = closest(drag.alignments);
		const lane = closest(drag.laneStops);
		// Within one pixel of the midpoint, favor a continuing lane or the
		// old edge. An exact hit on a local stop still wins at any zoom.
		const bias = Math.min(2 * distance(lane), 2 * editor.sceneManager.worldPerPixel());
		by = distance(alignment) <= distance(lane) + bias ? alignment : lane;
	}
	const next = Math.max(drag.limit.lo, Math.min(drag.limit.hi, by));
	if (drag.by === next) return false;
	drag.by = next;
	shiftRoad(editor, drag, next);
	return true;
}
