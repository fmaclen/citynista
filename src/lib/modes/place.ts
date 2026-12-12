import * as THREE from 'three';
import type { Editor } from '../editor.svelte';
import type { SegmentClipboard } from '../clipboard';
import { setControlPoint, Graph } from '../core/graph';
import { commitEdit, originAt, type RoadEdit } from './placement';
import { mapJunction } from '../core/junction-data';
import { remap } from '../core/anchors';
import { closestOnRoad, nodePoint, type Pt } from '../core/road-line';
import { NODE_Y_OFFSET, nodeRingGeometry } from '../rendering/node-renderer';
import { SELECT_COLOR } from '../rendering/editor-palette';
import { roadGhost } from './ghost';
import { endpointAt } from './picking';
import { carries } from '../core/lane-types';

const MARKER_COLOR = SELECT_COLOR;
const MARKER_Y = NODE_Y_OFFSET;

interface Translation {
	dx: number;
	dy: number;
}

interface PlacementSnap {
	clipboardNodeId: string;
	existingNodeId: string;
}

interface Placement {
	translation: Translation;
	snap: PlacementSnap | null;
}

const translatedNode = (node: Pt, translation: Translation) => ({
	x: node.x + translation.dx,
	y: node.y + translation.dy
});

// Lays the copied roads into `graph` where the placement puts them, a copied
// node it snaps onto taking the existing node's place. A copied crosswalk
// lies on its road's copy nearest where its node was copied, the place the
// original is drawn (core/place.ts stores it there), so the copy shows it
// in the same spot. A footpath end joined to a copied crosswalk or road is
// joined to its copy, as is a node it snaps onto that is joined to nothing;
// one joined to what was not copied is laid loose. Returns the new id of
// each copied node and road.
export function layPaste(graph: Graph, clipboard: SegmentClipboard, placement: Placement) {
	const nodeIds = new Map<string, string>();
	const segmentIds = new Map<string, string>();
	const alignments = new Map<string, string>();
	let snappedAt: Pt | undefined;
	for (const snapshot of clipboard.nodes) {
		if (placement.snap?.clipboardNodeId === snapshot.id) {
			nodeIds.set(snapshot.id, placement.snap.existingNodeId);
			snappedAt = translatedNode(snapshot, placement.translation);
			continue;
		}
		const at = translatedNode(snapshot, placement.translation);
		nodeIds.set(snapshot.id, graph.createNode(at.x, at.y).id);
	}
	const origin = (id: string, value?: Pt) =>
		snappedAt && placement.snap?.clipboardNodeId === id
			? originAt(graph.nodes.get(placement.snap.existingNodeId)!, snappedAt, value)
			: value;
	for (const snapshot of clipboard.segments) {
		const startNodeId = nodeIds.get(snapshot.startNodeId);
		const endNodeId = nodeIds.get(snapshot.endNodeId);
		if (!startNodeId || !endNodeId || startNodeId === endNodeId) continue;
		const segment = graph.createSegment(startNodeId, endNodeId, snapshot.lanes);
		segmentIds.set(snapshot.id, segment.id);
		const source = snapshot.alignmentId ?? snapshot.id;
		segment.alignmentId = alignments.get(source) ?? segment.id;
		alignments.set(source, segment.alignmentId);
		segment.startOrigin = origin(snapshot.startNodeId, snapshot.startOrigin);
		segment.endOrigin = origin(snapshot.endNodeId, snapshot.endOrigin);
		segment.offsetStart = snapshot.offsetStart ?? 0;
		segment.offsetEnd = snapshot.offsetEnd ?? 0;
		if (snapshot.controlX !== undefined && snapshot.controlY !== undefined) {
			setControlPoint(
				segment,
				snapshot.controlX + placement.translation.dx,
				snapshot.controlY + placement.translation.dy
			);
		}
	}
	// Each new node keeps its junction edits on the copied roads.
	for (const snapshot of clipboard.nodes) {
		const node = graph.nodes.get(nodeIds.get(snapshot.id) ?? '');
		if (!node || !snapshot.junction || placement.snap?.clipboardNodeId === snapshot.id) continue;
		node.junction = mapJunction(snapshot.junction, (road, end) => {
			const id = segmentIds.get(road);
			return id ? { road: id, end } : null;
		});
	}
	const ids = new Map([...nodeIds, ...segmentIds]);
	for (const copied of clipboard.nodes) {
		const node = graph.nodes.get(nodeIds.get(copied.id) ?? '');
		const { crosswalk, joined } = remap(copied, ids);
		const snapped = placement.snap?.clipboardNodeId === copied.id;
		const road = crosswalk && graph.segments.get(crosswalk.road);
		if (node && crosswalk && road && !snapped)
			graph.anchors.set(node, {
				crosswalk: { ...crosswalk, t: closestOnRoad(graph, road, node.x, node.y).t }
			});
		if (node && joined && !(snapped && node.joined)) graph.anchors.set(node, { joined });
	}
	return { nodeIds, segmentIds };
}

export function setupPlaceMode(editor: Editor) {
	const clipboard = editor.pendingPlacement;
	if (!clipboard) return {};

	const source = new Graph();
	source.fromJSON(clipboard);
	const ends = [...source.nodes.values()]
		.filter((node) => !node.crosswalk)
		.map((node) => ({
			node,
			point: nodePoint(source, node),
			car: node.connectedSegments.some((id) => carries(source.segments.get(id)!.lanes))
		}));
	// Free placement follows the copied node centroid. Only magnetic
	// alignment uses the visible ring at each end.
	const centroid = ends.reduce(
		(sum, { node }) => ({ x: sum.x + node.x / ends.length, y: sum.y + node.y / ends.length }),
		{ x: 0, y: 0 }
	);
	const hull: Pt[] = [...clipboard.nodes, ...ends.map((e) => e.point)];
	let reach = 0;
	for (const s of source.segments.values()) {
		if (s.controlX !== undefined && s.controlY !== undefined)
			hull.push({ x: s.controlX, y: s.controlY });
		reach = Math.max(
			reach,
			s.totalWidth / 2 + Math.max(Math.abs(s.offsetStart), Math.abs(s.offsetEnd))
		);
	}
	const ghost = roadGhost(editor);
	const markerMaterial = new THREE.MeshBasicMaterial({
		color: MARKER_COLOR,
		transparent: true,
		opacity: 0.9
	});
	// Crossing markers preview the nodes a paste makes: node rings, one shape.
	const markerGeometry = nodeRingGeometry();
	const crossingMarkers: THREE.Mesh[] = [];
	const proposal = (event: MouseEvent): RoadEdit => {
		const { x, z } = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		const base = { dx: x - centroid.x, dy: z - centroid.y };
		let translation = base;
		let snap: PlacementSnap | null = null;
		let best = 1;
		for (const end of ends) {
			const at = translatedNode(end.point, base);
			const { node, score } = endpointAt(editor, at, end.car);
			if (!node || score >= best) continue;
			const p = nodePoint(editor.graph, node);
			best = score;
			snap = { clipboardNodeId: end.node.id, existingNodeId: node.id };
			translation = { dx: p.x - end.point.x, dy: p.y - end.point.y };
		}
		editor.setHoveredNode(snap?.existingNodeId ?? null);
		return {
			points: hull.map((p) => translatedNode(p, translation)),
			reach,
			nodes: snap ? [snap.existingNodeId] : [],
			lay(graph) {
				const { segmentIds } = layPaste(graph, clipboard, { translation, snap });
				return [...segmentIds.values()].map((id) => graph.segments.get(id)!);
			}
		};
	};

	const clearCrossingMarkers = () => {
		for (const marker of crossingMarkers) {
			editor.sceneManager.scene.remove(marker);
			editor.sceneManager.screenSized.delete(marker);
		}
		crossingMarkers.length = 0;
	};

	const onMouseMove = (event: MouseEvent) => {
		clearCrossingMarkers();
		const crossings = ghost.preview(proposal(event));
		for (const crossing of crossings) {
			const marker = new THREE.Mesh(markerGeometry, markerMaterial);
			marker.rotation.x = -Math.PI / 2;
			marker.position.set(crossing.x, MARKER_Y, crossing.y);
			editor.sceneManager.scene.add(marker);
			editor.sceneManager.screenSized.set(marker, Infinity);
			crossingMarkers.push(marker);
		}
	};

	const finish = () => {
		editor.pendingPlacement = null;
		editor.mode = 'select';
	};
	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0 || event.altKey) return;
		commitEdit(editor, proposal(event));
		finish();
	};
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Escape') finish();
	};

	const cleanup = () => {
		editor.setHoveredNode(null);
		ghost.destroy();
		clearCrossingMarkers();
		markerGeometry.dispose();
		markerMaterial.dispose();
	};

	return { onMouseDown, onMouseMove, onKeyDown, cleanup };
}
