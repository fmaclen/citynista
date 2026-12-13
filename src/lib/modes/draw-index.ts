import { extend, type Box } from '../geometry/bounds';
import type { Editor } from '../editor.svelte';
import type { Graph, Segment } from '../core/graph';
import type { Derived } from '../core/place';
import { segmentEnds } from '../core/attach';
import { crosswalkAt, nodePoint, type Pt } from '../core/road-line';
import { drawnCrosswalks } from '../core/crosswalks';

// Keep nearby items in graph order: the first wins exact ties. A box tree
// keeps even a long diagonal road in one leaf, whatever the zoom.
export function nearby<T extends { id: string }>(
	items: Iterable<T>,
	bounds: (item: T) => Box | null
) {
	const entries = [];
	const order = new Map<string, number>();
	for (const item of items) {
		const box = bounds(item);
		order.set(item.id, order.size);
		if (box) entries.push({ ...box, item, order: order.size });
	}
	type Entry = (typeof entries)[number];
	type Search = (overlaps: (b: Box) => boolean, hits: Entry[]) => void;
	const branch = (list: Entry[]): Search => {
		if (list.length <= 8)
			return (overlaps, hits) => {
				for (const entry of list) if (overlaps(entry)) hits.push(entry);
			};
		const box = { ...list[0] };
		for (let i = 1; i < list.length; i++) extend(box, list[i]);
		const middle =
			box.x1 - box.x0 > box.y1 - box.y0 ? (b: Box) => b.x0 + b.x1 : (b: Box) => b.y0 + b.y1;
		list.sort((a, b) => middle(a) - middle(b));
		const half = list.length >> 1;
		const left = branch(list.slice(0, half));
		const right = branch(list.slice(half));
		return (overlaps, hits) => {
			if (!overlaps(box)) return;
			left(overlaps, hits);
			right(overlaps, hits);
		};
	};
	const search = branch(entries);
	const query = (x: number, y: number, radius: number, height = radius) => {
		const hits: Entry[] = [];
		search(
			(b) => b.x0 <= x + radius && b.x1 >= x - radius && b.y0 <= y + height && b.y1 >= y - height,
			hits
		);
		return hits.sort((a, b) => a.order - b.order).map((e) => e.item);
	};
	query.ordered = (ids: Set<string>) => [...ids].sort((a, b) => order.get(a)! - order.get(b)!);
	return query;
}

function box(a: Pt, b = a, c = a, grow = 0) {
	return {
		x0: Math.min(a.x, b.x, c.x) - grow,
		y0: Math.min(a.y, b.y, c.y) - grow,
		x1: Math.max(a.x, b.x, c.x) + grow,
		y1: Math.max(a.y, b.y, c.y) + grow
	};
}

function build(graph: Graph, derived: Derived | null) {
	const nodes = nearby(graph.nodes.values(), (node) => {
		const p = nodePoint(graph, node);
		const at = crosswalkAt(graph, derived, node);
		return box(p, at?.left, at?.right);
	});
	const roadBox = (s: Segment) => {
		const ends = segmentEnds(graph, s);
		if (!ends) return null;
		const { a, b } = ends;
		// The quadratic stays inside its control points' box. The shift
		// interpolates between the two end offsets along a unit normal.
		const control = { x: s.controlX ?? a.x, y: s.controlY ?? a.y };
		return box(
			a,
			b,
			control,
			Math.max(Math.abs(s.offsetStart), Math.abs(s.offsetEnd)) + s.totalWidth / 2
		);
	};
	const segments = nearby(graph.segments.values(), roadBox);
	const drawn = new Set(drawnCrosswalks(derived).map((cw) => cw.node));
	return {
		nodes,
		segments,
		nearRoad(road: Segment) {
			const box = roadBox(road);
			if (!box) return [];
			const w = (box.x1 - box.x0) / 2,
				h = (box.y1 - box.y0) / 2;
			return segments(box.x0 + w, box.y0 + h, w, h);
		},
		drawn,
		nodeCount: graph.nodes.size,
		roadCount: graph.segments.size
	};
}

export type DrawIndex = ReturnType<typeof build>;
const cached = new WeakMap<Derived | Graph, DrawIndex>();

// While snapping is disabled an orphan can be replaced by another without
// any query seeing the node count change. Clear the index on discard.
export function clearDrawIndex(editor: Editor) {
	cached.delete(editor.roadRenderer.derived ?? editor.graph);
}

// Draw previews edit a separate graph. Edits of the live roads replace the
// build, but a first click can add an orphan node between builds.
export function drawIndex(editor: Editor) {
	const {
		graph,
		roadRenderer: { derived }
	} = editor;
	const key = derived ?? graph;
	const prior = cached.get(key);
	if (prior && prior.nodeCount === graph.nodes.size && prior.roadCount === graph.segments.size)
		return prior;
	const index = build(graph, derived);
	cached.set(key, index);
	return index;
}
