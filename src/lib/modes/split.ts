import * as THREE from 'three';
import type { Editor } from '../editor.svelte';
import type { Segment } from '../core/segment.svelte';
import type { ModeHandlers } from './types';
import { crosswalkHitAt, nodeHitAt, segmentHitAt } from './picking';
import { splitSegment } from '../core/crossings';
import {
	addCrosswalk,
	crosswalkDepth,
	drawnCrosswalks,
	gapBetween,
	leastDepth,
	metWidths
} from '../core/crosswalks';
import { crosswalkCorners } from '../road-model/road';
import { carries } from '../core/lane-types';
import { crosswalkPlace, roadAt } from '../core/road-line';
import { crosswalkShown } from '../core/place';
import { NODE_Y_OFFSET, nodeRingGeometry } from '../rendering/node-renderer';
import { bandOutline } from '../rendering/crosswalk-renderer';
import { DANGER_COLOR, SELECT_COLOR } from '../rendering/editor-palette';

// Sit the marker at the node ring's exact height so it doesn't drift on screen
// against the node that replaces it once a tilted camera projects them.
const MARKER_Y = NODE_Y_OFFSET;

// Split cuts a road where it is clicked, clear of its ends. The Crosswalk
// tool (`crosswalk`) picks car roads only, adding a crosswalk point there
// instead (core/crosswalks.ts) and cutting nothing, anywhere along the road
// clear of the crosswalks there: one too near an end is drawn at the
// nearest place with room.
//
// Split previews the node the cut makes: a node ring, sized on screen like
// one. The Crosswalk tool previews the crosswalk the click makes, outlined
// as a placed one is (crosswalkCorners in road-model/road.ts), where it
// will be drawn (crosswalkPlace in road-line.ts), as deep as a crosswalk
// with no footpath joined is (crosswalkDepth in core/crosswalks.ts). On a
// road with no room to draw one (crosswalkShown in core/place.ts), or
// merged into a junction, it previews the ring the click leaves instead.
// Nearer another crosswalk drawn than two keep apart (gapBetween in
// core/crosswalks.ts) the preview is red and a click adds none; over a
// crosswalk, or the ring of one its road is too short to draw, that
// crosswalk is outlined, as Select hovers it.
export function setupSplitMode(editor: Editor, crosswalk = false): ModeHandlers {
	const markerMaterial = new THREE.MeshBasicMaterial({
		color: SELECT_COLOR,
		transparent: true,
		opacity: 0.9,
		side: THREE.DoubleSide
	});
	const marker = new THREE.Mesh(nodeRingGeometry(), markerMaterial);
	marker.rotation.x = -Math.PI / 2;
	marker.position.y = MARKER_Y;
	marker.visible = false;
	editor.sceneManager.scene.add(marker);
	editor.sceneManager.screenSized.set(marker, Infinity);
	// The band's outline, painted after the node rings (order 0) so a refused
	// band reads red over the selected crosswalk it lands on.
	const outline = new THREE.Mesh(new THREE.BufferGeometry(), markerMaterial);
	outline.position.y = MARKER_Y;
	outline.renderOrder = 1;
	outline.visible = false;
	editor.sceneManager.scene.add(outline);

	let target: { segment: Segment; x: number; y: number; t: number } | null = null;

	const clear = () => {
		target = null;
		marker.visible = false;
		outline.visible = false;
		editor.crosswalkPreview = null;
		editor.setHoveredSegment(null);
	};

	const updateTarget = (worldX: number, worldZ: number) => {
		clear();

		if (crosswalk) {
			const ring = nodeHitAt(editor, worldX, worldZ, (n) => !!n.crosswalk).node;
			const on = !ring && crosswalkHitAt(editor, worldX, worldZ);
			editor.setHoveredNode(ring?.id ?? null);
			editor.setHoveredCrosswalk(on ? on.key : null);
			if (ring || on) return;
		}
		const { segment, score, near } = segmentHitAt(
			editor,
			worldX,
			worldZ,
			crosswalk ? (s) => carries(s.lanes) : undefined
		);
		if (!segment || score >= 1) return;
		const startNode = editor.graph.nodes.get(segment.startNodeId);
		const endNode = editor.graph.nodes.get(segment.endNodeId);
		if (!startNode || !endNode) return;

		// Where along the road the pointer is (the road as drawn, offset and
		// all); the cut itself lands on the segment's line, where nodes live.
		const on = roadAt(editor.graph, segment, near.t);
		if (!on) return;
		if (crosswalk) {
			editor.setHoveredSegment(segment.id);
			const derived = editor.roadRenderer.derived;
			const geo = derived?.geos.get(segment.id);
			const span = derived?.spans.get(segment.id);
			// As deep as it will be drawn, with no footpath joined yet.
			const depth = crosswalkDepth(leastDepth(metWidths(editor.graph, segment)));
			const { along } = crosswalkPlace(editor.graph, derived, segment, near.t, depth)!;
			const shown = geo && span ? crosswalkShown(geo, span, along, depth) : null;
			// A road merged into a junction draws none, its ring showing there.
			const drawn = shown && geo && editor.roadRenderer.scene?.road(segment.id);
			const band = drawn ? crosswalkCorners(geo.road, geo.path, along, depth) : null;
			const blocked = drawnCrosswalks(derived).some(
				(cw) => cw.road === segment.id && Math.abs(cw.along - along) < gapBetween(cw.depth, depth)
			);
			editor.crosswalkPreview = { band, blocked };
			markerMaterial.color.setHex(blocked ? DANGER_COLOR : SELECT_COLOR);
			if (band) {
				// Its stroke a ring's width on screen at the zoom it is laid out at.
				outline.geometry.dispose();
				outline.geometry = bandOutline(band, editor.sceneManager.worldPerPixel());
				outline.visible = true;
			}
			const ring = shown?.point ?? on.point;
			marker.position.set(ring.x, MARKER_Y, ring.y);
			marker.visible = !band;
			if (!blocked) target = { segment, x: on.line.x, y: on.line.y, t: near.t };
			return;
		}
		if (near.t < 0.02 || near.t > 0.98) return;

		// Too close to an endpoint would stack nodes — also stops a second click
		// landing right beside a node just placed (it is now an endpoint here).
		// The gap is the road's half width plus 2 m, half again; zoomed in far
		// enough that a node ring is smaller, the ring sets it instead, so a
		// cut can land as close as you can aim.
		const gap = 1.5 * Math.min(segment.totalWidth / 2 + 2, editor.nodeRingRadius());
		const nearStart = Math.hypot(on.line.x - startNode.x, on.line.y - startNode.y);
		const nearEnd = Math.hypot(on.line.x - endNode.x, on.line.y - endNode.y);
		if (Math.min(nearStart, nearEnd) < gap) return;

		editor.setHoveredSegment(segment.id);
		marker.position.set(on.point.x, MARKER_Y, on.point.y);
		marker.visible = true;
		target = { segment, x: on.line.x, y: on.line.y, t: near.t };
	};

	const onMouseMove = (event: MouseEvent) => {
		const worldPos = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		updateTarget(worldPos.x, worldPos.z);
	};

	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0) return;
		const worldPos = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		updateTarget(worldPos.x, worldPos.z);
		if (!target) return;

		const node = crosswalk
			? addCrosswalk(editor.graph, target.segment, target.t)
			: editor.graph.createNode(target.x, target.y);
		if (!crosswalk)
			splitSegment(editor.graph, editor.roadRenderer.derived, target.segment, target.t, node.id);
		clear();
		editor.rebuildRoads();
		// Select the fresh node or crosswalk so the cut or crosswalk reads as
		// confirmed.
		editor.clearSelection();
		if (crosswalk) editor.selectCrosswalk(node.id);
		if (!editor.selectedCrosswalk) editor.selectNode(node.id);
		editor.graph.save();
	};

	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Escape') editor.mode = 'select';
	};

	const cleanup = () => {
		clear();
		editor.setHoveredNode(null);
		editor.setHoveredCrosswalk(null);
		editor.sceneManager.scene.remove(marker);
		editor.sceneManager.screenSized.delete(marker);
		editor.sceneManager.scene.remove(outline);
		marker.geometry.dispose();
		outline.geometry.dispose();
		markerMaterial.dispose();
	};

	return { onMouseDown, onMouseMove, onKeyDown, cleanup };
}
