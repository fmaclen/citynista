import * as THREE from 'three';
import type { Editor } from '../editor.svelte';
import { Graph } from '../core/graph.svelte';
import type { GraphData } from '../core/types';
import { RoadRenderer } from '../rendering/road-renderer';
import { DANGER_COLOR, HOVER_COLOR, SELECT_COLOR } from '../rendering/editor-palette';
import { nodeRingGeometry } from '../rendering/node-renderer';
import { DIRECTION_HANDLE, disposeHandleObject, handleObject } from '../rendering/handle-shapes';
import { getTotalWidth } from '../core/lane-template';
import { segmentEnds } from '../core/attach';

// What the drawing modes show before a click: the roads it would lay, drawn
// faint from a scratch graph, and a ring under the cursor.

const GHOST_OPACITY = 0.45;
const GHOST_ELEVATION = 0.06;
const CURSOR_Y = 0.3;
const ARROW_Y = 0.32;
const ARROW_ORDER = 8;

interface Pt {
	x: number;
	y: number;
}

// An arrow for the way traffic runs: where it sits and the way it points.
export interface Arrow {
	at: Pt;
	dir: Pt;
}

function addArrow(editor: Editor, to: Arrow) {
	const arrow = handleObject(DIRECTION_HANDLE, to.at, to.dir, ARROW_Y, ARROW_ORDER);
	editor.sceneManager.screenSized.set(arrow, Infinity);
	editor.sceneManager.scene.add(arrow);
	return arrow;
}

function dropArrow(editor: Editor, arrow: THREE.Object3D) {
	editor.sceneManager.screenSized.delete(arrow);
	editor.sceneManager.scene.remove(arrow);
	disposeHandleObject(arrow);
}

// The pending roads: `show` lays them into a scratch graph and draws it. Given
// a copy of the roads they touch (`around`), it lays them in among those and
// draws only what `lay` names: the pending roads and the joints at the nodes
// they touch, built as the click will build them. The copied roads are already
// on the map and aren't drawn again. `point` shows arrows for the way a
// one-way road runs; `block` turns the roads red where the click would lay
// nothing. The mode sets the numbers of what is pending (`editor.readout`);
// they go when the roads do.
export function roadGhost(editor: Editor) {
	const renderer = new RoadRenderer(editor.sceneManager.scene, {
		opacity: GHOST_OPACITY,
		lift: GHOST_ELEVATION
	});
	const graph = new Graph();
	const state: NonNullable<Editor['ghost']> = { graph, renderer, arrow: null, blocked: false };
	editor.ghost = state;
	let arrows: THREE.Object3D[] = [];

	// Arrows along the pending road, the middle one of them reported.
	const point = (to: Arrow[]) => {
		for (const arrow of arrows) dropArrow(editor, arrow);
		arrows = to.map((arrow) => addArrow(editor, arrow));
		state.arrow = to[Math.floor(to.length / 2)] ?? null;
	};

	const block = (on: boolean) => {
		state.blocked = on;
		renderer.tint(on ? DANGER_COLOR : null);
	};

	return {
		show(lay: (graph: Graph) => Shown | void, around?: GraphData) {
			graph.clear();
			if (around) graph.fromJSON(around);
			const shown = lay(graph);
			renderer.update(
				graph,
				shown ? { roads: new Set(shown.roads), nodes: new Set(shown.nodes) } : undefined
			);
		},
		point,
		block,
		clear() {
			graph.clear();
			renderer.clear();
			point([]);
			block(false);
			editor.readout = [];
		},
		destroy() {
			point([]);
			editor.readout = [];
			renderer.destroy();
			if (editor.ghost === state) editor.ghost = null;
		}
	};
}

interface Shown {
	roads: string[];
	nodes: string[];
}

// A node ring under the cursor, the size and style of the node the click
// makes: cyan while free (hover), yellow once snapped (committed). Around it
// a faint disc in the same colour, world-sized, as wide as the armed preset
// is across, so the road's width shows before the first click at any zoom.
const WIDTH_OPACITY = 0.18;
const WIDTH_Y = CURSOR_Y - 0.01;
const WIDTH_SEGMENTS = 64;

export function ghostCursor(editor: Editor) {
	const material = new THREE.MeshBasicMaterial({
		color: HOVER_COLOR,
		transparent: true,
		opacity: 0.8
	});
	const mesh = new THREE.Mesh(nodeRingGeometry(), material);
	mesh.rotation.x = -Math.PI / 2;
	mesh.visible = false;
	editor.sceneManager.scene.add(mesh);
	editor.sceneManager.screenSized.set(mesh, Infinity);

	// A unit-diameter disc, scaled to the preset's width.
	const widthMaterial = new THREE.MeshBasicMaterial({
		color: HOVER_COLOR,
		transparent: true,
		opacity: WIDTH_OPACITY,
		depthWrite: false
	});
	const width = new THREE.Mesh(new THREE.CircleGeometry(0.5, WIDTH_SEGMENTS), widthMaterial);
	width.name = 'cursor-width';
	width.rotation.x = -Math.PI / 2;
	width.visible = false;
	editor.sceneManager.scene.add(width);

	return {
		place(at: { x: number; y: number }, snapped: boolean) {
			const colour = snapped ? SELECT_COLOR : HOVER_COLOR;
			mesh.visible = true;
			mesh.position.set(at.x, CURSOR_Y, at.y);
			material.color.setHex(colour);

			const across = getTotalWidth(editor.activeBrush?.lanes ?? []);
			width.visible = across > 0;
			width.position.set(at.x, WIDTH_Y, at.y);
			width.scale.set(across, across, 1);
			widthMaterial.color.setHex(colour);
		},
		hide() {
			mesh.visible = false;
			width.visible = false;
		},
		destroy() {
			editor.sceneManager.scene.remove(mesh, width);
			editor.sceneManager.screenSized.delete(mesh);
			mesh.geometry.dispose();
			material.dispose();
			width.geometry.dispose();
			widthMaterial.dispose();
		}
	};
}

// The lanes of a road that the road being drawn would join: lit the whole
// length of their road, as the lane panel lights a lane (selection-renderer.ts),
// each one-way lane with an arrow for the way its traffic runs, so the lane
// and the traffic it hands on or takes show before the click.
export interface Join {
	road: string;
	// The lanes joined, each with its span across the road from its centre.
	lanes: { id: string; lo: number; hi: number }[];
	arrows: Arrow[];
}

export function joinMarks(editor: Editor) {
	let arrows: THREE.Object3D[] = [];

	const hide = () => {
		for (const arrow of arrows) dropArrow(editor, arrow);
		arrows = [];
		editor.selectionRenderer.showJoined([]);
	};

	return {
		// One entry for each end of the road being drawn that joins lanes.
		show(joins: Join[]) {
			hide();
			const lit = joins.flatMap((join) => {
				const segment = editor.graph.segments.get(join.road);
				const ends = segment && segmentEnds(editor.graph, segment);
				if (!segment || !ends || !join.lanes.length) return [];
				arrows.push(...join.arrows.map((to) => addArrow(editor, to)));
				return {
					segment,
					startNode: ends.a,
					endNode: ends.b,
					lanes: join.lanes.map((l) => l.id),
					lo: Math.min(...join.lanes.map((l) => l.lo)),
					hi: Math.max(...join.lanes.map((l) => l.hi))
				};
			});
			editor.selectionRenderer.showJoined(lit);
		},
		destroy: hide
	};
}
