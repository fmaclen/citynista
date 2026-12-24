import { nodeData, segmentData } from './core/graph';
import { nodeHeight } from './core/elevation';
import type { Editor } from './editor.svelte';
import { pastePictures } from './pictures';
import type { JunctionData, NodeData, PictureData, SegmentData } from './core/types';
import { mapJunction } from './core/junction-data';
import { flowAt } from './core/lane-types';
import { kindOf } from './road-model/connect';
import { outOf } from './core/attach';

export interface SegmentClipboard {
	kind: 'segments';
	nodes: NodeData[];
	segments: SegmentData[];
}

// Junction references use angular arm order and outward-facing lane slots.
interface NodeClipboard {
	kind: 'node';
	arms: string[];
	junction: JunctionData;
}

interface PictureClipboard {
	kind: 'pictures';
	pictures: PictureData[];
}

export type Clipboard = SegmentClipboard | NodeClipboard | PictureClipboard;

export function copySelection(editor: Editor): Clipboard | null {
	if (editor.selectedSegments.size > 0) return copySegments(editor);
	if (editor.selectedNodes.size === 1) return copyNodeConnections(editor);
	const pictures = editor.pickedPictures;
	return pictures.length ? { kind: 'pictures', pictures } : null;
}

export function copySegments(editor: Editor): SegmentClipboard | null {
	const { graph } = editor;
	const nodes = new Map<string, NodeData>();
	const segments: SegmentData[] = [];
	for (const id of editor.selectedSegments) {
		const segment = graph.segments.get(id);
		const ends = segment && [segment.startNodeId, segment.endNodeId].map((n) => graph.nodes.get(n));
		if (!segment || !ends?.[0] || !ends[1]) continue;
		for (const node of ends) {
			if (!node || nodes.has(node.id)) continue;
			// A copied path may be pasted without its host.
			nodes.set(node.id, nodeData({ ...node, height: nodeHeight(graph, node) }));
		}
		segments.push(segmentData(segment));
	}
	for (const segment of segments)
		for (const node of graph.anchors.on(segment.id))
			if (node.crosswalk) nodes.set(node.id, nodeData(node));
	return segments.length ? { kind: 'segments', nodes: [...nodes.values()], segments } : null;
}

// A node's roads in order of the angle they leave it at (straight toward
// the far node where a curve's control point sits on the node).
function sortedArms(editor: Editor, nodeId: string) {
	const { graph } = editor;
	const node = graph.nodes.get(nodeId);
	const arms: { segmentId: string; angle: number }[] = [];
	for (const segmentId of node?.connectedSegments ?? []) {
		const segment = graph.segments.get(segmentId);
		const far =
			segment &&
			graph.nodes.get(segment.startNodeId === nodeId ? segment.endNodeId : segment.startNodeId);
		if (!node || !segment || !far) continue;
		const out = outOf(graph, segment, nodeId) ?? { x: far.x - node.x, y: far.y - node.y };
		arms.push({ segmentId, angle: Math.atan2(out.y, out.x) });
	}
	return arms.sort((a, b) => a.angle - b.angle).map((a) => a.segmentId);
}

// Read every arm looking out from the intersection. Reversing how a road
// was drawn then changes neither its lane slots nor its traffic pattern.
function armSlots(editor: Editor, nodeId: string) {
	return sortedArms(editor, nodeId).map((id) => {
		const road = editor.graph.segments.get(id)!;
		const end: 'start' | 'end' = road.startNodeId === nodeId ? 'start' : 'end';
		const lanes = end === 'start' ? road.lanes : [...road.lanes].reverse();
		const pattern = lanes.map((l) => kindOf(l) + ':' + flowAt(l, end)).join();
		return { road: id, end, lanes, pattern } as const;
	});
}

function copyNodeConnections(editor: Editor): NodeClipboard | null {
	const node = editor.graph.nodes.get([...editor.selectedNodes][0]);
	if (!node?.junction) return null;
	const arms = armSlots(editor, node.id);
	const junction = mapJunction(
		node.junction,
		(road, end) => {
			const index = arms.findIndex((a) => a.road === road);
			return index < 0 ? null : { road: String(index), end };
		},
		(road, lane) => {
			const index = arms.find((a) => a.road === road)?.lanes.findIndex((l) => l.id === lane) ?? -1;
			return index < 0 ? null : String(index);
		}
	);
	return junction ? { kind: 'node', arms: arms.map((a) => a.pattern), junction } : null;
}

export function paste(editor: Editor, clipboard: Clipboard) {
	if (clipboard.kind === 'pictures')
		return pastePictures(editor, clipboard.pictures, editor.pointed());
	if (clipboard.kind === 'node') {
		if (editor.selectedNodes.size === 1 && editor.selectedSegments.size === 0) {
			pasteNodeConnections(editor, clipboard);
		}
		return;
	}
	// Pasting onto (only) the roads just copied means "make a floating copy".
	const copiedIds = clipboard.segments.map((segment) => segment.id);
	if ([...editor.selectedSegments].some((id) => !copiedIds.includes(id))) {
		pasteLanes(editor, clipboard);
		return;
	}
	editor.startPlacement(clipboard);
}

function pasteLanes(editor: Editor, clipboard: SegmentClipboard) {
	const source = clipboard.segments[0];
	if (!source) return;
	editor.editSelectedLanes((lanes) => {
		// Keep references to the destination lanes wherever the slots survive.
		lanes.splice(source.lanes.length);
		for (const [i, lane] of source.lanes.entries()) {
			const old = lanes[i];
			if (!old) lanes.push({ ...lane });
			else {
				delete old.leftPaint;
				delete old.rightPaint;
				Object.assign(old, lane, { id: old.id });
			}
		}
	});
}

function pasteNodeConnections(editor: Editor, clipboard: NodeClipboard) {
	const node = editor.graph.nodes.get([...editor.selectedNodes][0]);
	if (!node) return;
	const arms = armSlots(editor, node.id);
	if (
		arms.length !== clipboard.arms.length ||
		arms.some((arm, i) => arm.pattern !== clipboard.arms[i])
	)
		return;
	node.junction = mapJunction(
		clipboard.junction,
		(road) => arms[Number(road)] ?? null,
		(road, lane) => arms[Number(road)]?.lanes[Number(lane)]?.id ?? null
	);
	editor.rebuildRoads();
	editor.graph.save();
}
