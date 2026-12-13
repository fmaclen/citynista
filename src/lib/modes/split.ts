import * as THREE from 'three';
import type { Editor } from '../editor.svelte';
import type { Segment } from '../core/graph';
import type { ModeHandlers } from './types';
import { drawIndex, crosswalkHitAt, nodeHitAt, segmentHitAt, roadPoint } from './picking';
import { splitBlocked } from './placement';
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

const MARKER_Y = NODE_Y_OFFSET;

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

	const updateTarget = (worldX: number, worldZ: number, height: number) => {
		marker.position.y = MARKER_Y + height;
		clear();
		const index = drawIndex(editor);
		if (crosswalk) {
			const ring = nodeHitAt(
				editor,
				worldX,
				worldZ,
				(n) => !!n.crosswalk && Math.abs(editor.heightOf(n.id) - height) < 1,
				index
			).node;
			const on = !ring && crosswalkHitAt(editor, worldX, worldZ, height);
			editor.setHoveredNode(ring?.id ?? null);
			editor.setHoveredCrosswalk(on ? on.key : null);
			if (ring || on) return;
		}
		const { segment, score, near } = segmentHitAt(
			editor,
			worldX,
			worldZ,
			crosswalk ? (s) => carries(s.lanes) : undefined,
			index,
			undefined,
			height,
			1
		);
		if (!segment || score >= 1) return;
		const on = roadAt(editor.graph, segment, near.t);
		if (!on) return;
		if (crosswalk) {
			editor.setHoveredSegment(segment.id);
			const derived = editor.roadRenderer.derived;
			const geo = derived?.roadsById.get(segment.id);
			const span = derived?.spans.get(segment.id);
			const depth = crosswalkDepth(leastDepth(metWidths(editor.graph, segment)));
			const { along } = crosswalkPlace(editor.graph, derived, segment, near.t, depth)!;
			const shown = geo && span ? crosswalkShown(geo, span, along, depth) : null;
			// A road merged into a junction draws none, its ring showing there.
			const drawn = shown && geo && editor.roadRenderer.scene?.road(segment.id);
			const band = drawn ? crosswalkCorners(geo, along, depth) : null;
			const blocked = drawnCrosswalks(derived).some(
				(cw) => cw.road === segment.id && Math.abs(cw.along - along) < gapBetween(cw.depth, depth)
			);
			editor.crosswalkPreview = { band, blocked };
			markerMaterial.color.setHex(blocked ? DANGER_COLOR : SELECT_COLOR);
			if (band) {
				outline.geometry.dispose();
				outline.geometry = bandOutline(
					band,
					editor.sceneManager.worldPerPixel(),
					editor.crosswalkSurface({ road: segment.id })
				);
				outline.visible = true;
			}
			const ring = shown?.point ?? on.point;
			marker.position.set(ring.x, MARKER_Y + height, ring.y);
			marker.visible = !band;
			if (!blocked) target = { segment, x: on.line.x, y: on.line.y, t: near.t };
			return;
		}

		// Keep cuts clear of existing nodes while allowing finer placement at higher zoom.
		const gap = 1.5 * Math.min(segment.totalWidth / 2 + 2, editor.nodeRingRadius());
		for (const t of [0, 1]) {
			const end = roadAt(editor.graph, segment, t)!.point;
			if (Math.hypot(on.point.x - end.x, on.point.y - end.y) < gap) return;
		}

		editor.setHoveredSegment(segment.id);
		marker.position.set(on.point.x, MARKER_Y + height, on.point.y);
		marker.visible = true;
		const blocked = splitBlocked(editor, segment, near.t, on.line);
		markerMaterial.color.setHex(blocked ? DANGER_COLOR : SELECT_COLOR);
		if (blocked) return;
		target = { segment, x: on.line.x, y: on.line.y, t: near.t };
	};

	const onMouseMove = (event: MouseEvent) => {
		const worldPos = roadPoint(editor, event);
		updateTarget(worldPos.x, worldPos.z, worldPos.height);
	};

	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0) return;
		const worldPos = roadPoint(editor, event);
		updateTarget(worldPos.x, worldPos.z, worldPos.height);
		if (!target) return;

		const node = crosswalk
			? addCrosswalk(editor.graph, target.segment, target.t)
			: editor.graph.createNode(target.x, target.y);
		if (!crosswalk)
			splitSegment(editor.graph, editor.roadRenderer.derived, target.segment, target.t, node.id);
		clear();
		editor.rebuildRoads();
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
