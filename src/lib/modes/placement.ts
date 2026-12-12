import type { Editor } from '../editor.svelte';
import type { Graph, Segment } from '../core/graph';
import { ENDPOINT_EXCLUSION, resolveCrossings } from '../core/crossings';
import type { Drawn, Pt } from '../core/road-line';
import { drawIndex } from './draw-index';

// A visible endpoint can be displaced from the shared graph node.
export function originAt(node: Pt, visible: Pt, prior?: Pt) {
	const x = visible.x - node.x + (prior?.x ?? 0),
		y = visible.y - node.y + (prior?.y ?? 0);
	return Math.hypot(x, y) > 1e-7 ? { x, y } : undefined;
}

export interface RoadEdit {
	// Control hull and maximum reach of the section, for the preview only.
	points: Pt[];
	reach: number;
	nodes?: string[];
	roads?: string[];
	// A ring has already cut its junctions at the exact angles. A trace
	// stays alongside its host and needs no cuts at all.
	joins?: 'ring' | 'parallel';
	lay(graph: Graph): Segment[];
}

// Copy the roads beneath the whole edit, including the arms of nearby
// junctions. A long street is only expanded at its far end if that end
// depends on another road. Keep crossing and path attachments with it.
export function preparePreview(editor: Editor, scratch: Graph, edit: RoadEdit) {
	const { graph } = editor;
	const index = drawIndex(editor);
	const xs = edit.points.map((p) => p.x),
		ys = edit.points.map((p) => p.y);
	const minX = Math.min(...xs),
		minY = Math.min(...ys);
	const w = (Math.max(...xs) - minX) / 2,
		h = (Math.max(...ys) - minY) / 2;
	const pad = Math.max(edit.reach, ENDPOINT_EXCLUSION);
	const area = [minX + w, minY + h, w + pad, h + pad] as const;
	const nodes = new Set(index.nodes(...area).map((node) => node.id));
	const roads = new Set(index.segments(...area).map((road) => road.id));
	for (const id of edit.nodes ?? []) nodes.add(id);
	for (const id of edit.roads ?? []) roads.add(id);
	for (const id of nodes) {
		const node = graph.nodes.get(id);
		if (!node) continue;
		for (const road of node.connectedSegments) roads.add(road);
		if (node.crosswalk) roads.add(node.crosswalk.road);
		if (node.joined) {
			if ('road' in node.joined) roads.add(node.joined.road);
			else nodes.add(node.joined.crosswalk);
		}
	}
	// Include all approaches to a touched landing so its width and host
	// match the commit, without following every street beyond the edit.
	for (const id of [...roads]) {
		for (const anchor of graph.anchors.on(id)) {
			nodes.add(anchor.id);
			const ends = anchor.crosswalk ? graph.anchors.on(anchor.id) : [anchor];
			for (const end of ends) for (const road of end.connectedSegments) roads.add(road);
		}
	}
	for (const id of roads) {
		const road = graph.segments.get(id);
		if (!road) continue;
		for (const at of [road.startNodeId, road.endNodeId]) {
			nodes.add(at);
			const end = graph.nodes.get(at);
			if (end?.joined) {
				if ('road' in end.joined) roads.add(end.joined.road);
				else {
					nodes.add(end.joined.crosswalk);
					const crossing = graph.nodes.get(end.joined.crosswalk)?.crosswalk;
					if (crossing) roads.add(crossing.road);
				}
			}
			if (end?.junction?.sides?.[id]) for (const host of end.connectedSegments) roads.add(host);
		}
		for (const on of graph.anchors.on(id)) if (on.crosswalk) nodes.add(on.id);
	}
	scratch.copyFrom(graph, index.nodes.ordered(nodes), index.segments.ordered(roads));
}

// Both preview and click run this edit. Read measurements and arrows before
// a crossing subdivides the new road, then draw its actual pieces and joints.
export function applyEdit(
	graph: Graph,
	drawn: Drawn | null,
	edit: RoadEdit,
	inspect?: (roads: Segment[]) => void
) {
	const laid = edit.lay(graph);
	inspect?.(laid);
	const endId = laid[0]?.endNodeId;
	const ends = new Set(laid.flatMap((r) => [r.startNodeId, r.endNodeId]));
	const roads = resolveCrossings(graph, drawn, laid, edit.joins);
	const nodes = new Set<string>();
	for (const id of roads) {
		const road = graph.segments.get(id)!;
		nodes.add(road.startNodeId).add(road.endNodeId);
	}
	const crossings = [...nodes].filter(
		(id) => !ends.has(id) && graph.nodes.get(id)!.connectedSegments.length > 2
	);
	return { roads, nodes: [...nodes], endId, crossings };
}

export function commitEdit(editor: Editor, edit: RoadEdit) {
	const placed = applyEdit(editor.graph, editor.roadRenderer.derived, edit);
	if (placed.crossings.length) editor.clearSelection();
	editor.rebuildRoads();
	editor.graph.save();
	return placed;
}
