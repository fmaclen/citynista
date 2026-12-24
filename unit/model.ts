import { readFileSync } from 'node:fs';
import { attachShift } from '../src/lib/core/attach';
import { Graph } from '../src/lib/core/graph';
import { Network } from '../src/lib/core/place';
import type { GraphData } from '../src/lib/core/types';
import { crossSection, frameAt, offsetPoint } from '../src/lib/road-model/geometry';
import type { Road } from '../src/lib/road-model/model';
import { Drawing } from '../src/lib/road-model/drawing';

export function readScene(name: string): GraphData {
	return JSON.parse(readFileSync(`e2e/scenes/${name}.json`, 'utf8'));
}

export const nodeOf = (graph: GraphData, id: string) => graph.nodes.find((n) => n.id === id)!;
export const segmentOf = (graph: GraphData, id: string) => graph.segments.find((s) => s.id === id)!;

export function example(name: string): GraphData {
	return JSON.parse(readFileSync(`static/examples/${name}.json`, 'utf8')).graph;
}

export const neighbourhood = () => example('neighbourhood');

// Nine neighbourhoods side by side: about 3,000 roads. At half their size, the
// junctions crowd each other as they do in a real town.
export function largeTown(): GraphData {
	const block = JSON.stringify(neighbourhood());
	const town: GraphData = { nodes: [], segments: [] };
	for (let i = 0; i < 9; i++) {
		const [dx, dy] = [750 * (i % 3), 750 * Math.floor(i / 3)];
		const { nodes, segments }: GraphData = JSON.parse(
			block.replace(/(node|segment)-(\d+)/g, (_, kind, n) => `${kind}-${1000 * i + Number(n)}`)
		);
		for (const node of nodes) town.nodes.push({ ...node, x: node.x / 2 + dx, y: node.y / 2 + dy });
		for (const segment of segments) {
			if (segment.controlX !== undefined) segment.controlX = segment.controlX / 2 + dx;
			if (segment.controlY !== undefined) segment.controlY = segment.controlY / 2 + dy;
			town.segments.push(segment);
		}
	}
	return town;
}

export function liveShape(data: GraphData) {
	const graph = new Graph();
	graph.fromJSON(data);
	return graph;
}

export function buildModel(graph: GraphData | Graph) {
	const derived = new Network().update(graph instanceof Graph ? graph : liveShape(graph));
	const scene = new Drawing(derived.place, derived.roadsById);
	scene.build();
	return { derived, scene };
}

// Reuse both caches across edits to catch stale geometry during drags.
export function editorDrawing(builder = new Network()) {
	let scene: Drawing | null = null;
	return (graph: Graph) => {
		const derived = builder.update(graph);
		scene ??= new Drawing(derived.place, derived.roadsById);
		scene.place = derived.place;
		scene.roadsById = derived.roadsById;
		scene.build();
		return scene;
	};
}

export function pieces(scene: Drawing) {
	const out = new Map<string, unknown>();
	for (const r of scene.place.roads) out.set(`road:${r.id}`, scene.road(r.id));
	for (const j of scene.place.junctions) {
		const node = scene.node(j.id);
		out.set(`junction:${j.id}`, {
			ends: j.ends,
			description: node && { ...node, ends: node.ends.map((e) => ({ ...e, road: undefined })) }
		});
	}
	return out;
}

export function attachedEnd(data: GraphData, segmentId: string, nodeId: string) {
	const graph = liveShape(data);
	const node = graph.nodes.get(nodeId)!;
	const shift = attachShift(graph, graph.segments.get(segmentId)!, nodeId);
	return { x: node.x + shift.x, y: node.y + shift.y };
}

export function drawnCentre(road: Road, f: number) {
	const { path } = road;
	const d = path.length * f;
	const frame = frameAt(path, d);
	const spans = crossSection(road, d);
	return offsetPoint(frame.p, frame.n, (spans[0].left + spans.at(-1)!.right) / 2);
}

export function drawnEnd(scene: Drawing, graph: GraphData, node: string) {
	const road = graph.segments.find((s) => s.startNodeId === node || s.endNodeId === node)!;
	return drawnCentre(scene.roadsById.get(road.id)!, road.startNodeId === node ? 0 : 1);
}
