import * as THREE from 'three';
import type { Segment } from '../core/segment.svelte';
// Segment ends as drawn (an end attached at another road's edge moved
// there; see core/attach.ts).
interface Pt {
	x: number;
	y: number;
}
import { shownAt, shownLine } from '../core/road-line';
import { editorLineGeometry, createEditorLineMaterial } from './editor-line';
import {
	HOVER_COLOR,
	SELECT_COLOR,
	DANGER_COLOR,
	HANDLE_FILL,
	type HandleState
} from './editor-palette';
import {
	CURVE_HANDLE,
	disposeHandleObject,
	handleObject,
	setHandleState,
	type ScreenSized
} from './handle-shapes';

// Segment highlights: a translucent full-width ribbon from node to node; the
// revealed node rings mark its ends (no end caps, which would double the tint
// where they overlap the ribbon). Hover, selection and delete-hover are the *same* highlight
// and differ only in color — cyan for hover, yellow for selection, red for
// delete. The fill ignores depth, so it composites cleanly over the network at
// any camera tilt without z-fighting.
// A selected road also shows its curvature handle: a square on the control
// point, on beaded guides from the road's ends (see handle-shapes.ts).
// One lane of a selected road is lit while its row in the lane panel is
// hovered, and the lanes a road being drawn would join are lit the same way
// (modes/draw.ts), each the whole length of its road.
const HIGHLIGHT_OPACITY = 0.2;
const FILL_RENDER_ORDER = 1;
const GUIDE_RENDER_ORDER = 2;
const CONTROL_RENDER_ORDER = 8;
const CURVE_SAMPLES = 50;
const RIBBON_MARGIN = 1;
const HOVER_Y = 0.16;
const SELECT_Y = 0.17;
const REFUSED_Y = 0.175;
const REFUSED_OPACITY = 0.6;
const GUIDE_Y = 0.21;
const CONTROL_Y = 0.22;
const LANE_Y = 0.18;
const LANE_OPACITY = 0.55;

interface Highlight {
	ribbon: THREE.Mesh;
	material: THREE.MeshBasicMaterial;
}

interface SegmentVisual {
	group: THREE.Group;
	fill: Highlight;
	lane: THREE.Mesh;
	handles: THREE.Mesh;
	control: THREE.Group;
}

// Where the curvature handle is drawn: the control point, moved as the
// road's middle is by its shift (its normal half way along).
export function controlHandle(segment: Segment, startNode: Pt, endNode: Pt) {
	const cx = segment.controlX ?? (startNode.x + endNode.x) / 2;
	const cy = segment.controlY ?? (startNode.y + endNode.y) / 2;
	const mid = shownAt(segment, startNode, endNode, 0.5);
	return { x: cx + mid.point.x - mid.line.x, y: cy + mid.point.y - mid.line.y };
}

function buildRibbonGeometry(
	segment: Segment,
	startNode: Pt,
	endNode: Pt,
	lo: number,
	hi: number,
	y: number
) {
	const steps = segment.hasControlPoint ? CURVE_SAMPLES : 1;
	// Where the road is drawn: the line moved by the segment's shift.
	const line = shownLine(segment, startNode, endNode, steps);

	const positions = new Float32Array((steps + 1) * 6);
	for (const [i, { x, y: z, normal: n }] of line.entries()) {
		positions[i * 6] = x + n.x * hi;
		positions[i * 6 + 1] = y;
		positions[i * 6 + 2] = z + n.y * hi;
		positions[i * 6 + 3] = x + n.x * lo;
		positions[i * 6 + 4] = y;
		positions[i * 6 + 5] = z + n.y * lo;
	}

	const indices: number[] = [];
	for (let i = 0; i < steps; i++) {
		const a = i * 2;
		indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
	}

	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
	geometry.setIndex(indices);
	return geometry;
}

function createHighlight(color: number, opacity = HIGHLIGHT_OPACITY): Highlight {
	const material = new THREE.MeshBasicMaterial({
		color,
		transparent: true,
		opacity,
		// A transparent overlay over the road: skip depth entirely, so nothing
		// drawn at the road's height hides it. renderOrder keeps it beneath the
		// guides and control handle.
		depthTest: false,
		depthWrite: false,
		side: THREE.DoubleSide
	});

	const ribbon = new THREE.Mesh(new THREE.BufferGeometry(), material);
	ribbon.renderOrder = FILL_RENDER_ORDER;

	return { ribbon, material };
}

function updateHighlight(
	highlight: Highlight,
	segment: Segment,
	startNode: Pt,
	endNode: Pt,
	y: number
) {
	const halfWidth = segment.totalWidth / 2 + RIBBON_MARGIN;

	highlight.ribbon.geometry.dispose();
	highlight.ribbon.geometry = buildRibbonGeometry(
		segment,
		startNode,
		endNode,
		-halfWidth,
		halfWidth,
		y
	);
}

function disposeHighlight(highlight: Highlight) {
	highlight.ribbon.geometry.dispose();
	highlight.material.dispose();
}

export class SelectionRenderer {
	private scene: THREE.Scene;
	private screenSized: ScreenSized;
	private visuals = new Map<string, SegmentVisual>();
	// Where each selected road's band runs from and to.
	private ends = new Map<string, [Pt, Pt]>();
	private hover: Highlight | null = null;
	// The roads a move would lay across others, in red (modes/select.ts).
	private refused = new Map<string, Highlight>();
	private guideMaterial = createEditorLineMaterial(HANDLE_FILL);
	// The curvature handle under the pointer or in hand.
	private lit: { segmentId: string; state: HandleState } | null = null;
	// The lanes a road being drawn would join at each of its ends, and their
	// ribbons.
	private joined: { id: string; lanes: string[]; ribbon: THREE.Mesh }[] = [];
	// One lane of a selected road, lit while its row in the lane panel is hovered.
	private laneMaterial = new THREE.MeshBasicMaterial({
		color: HOVER_COLOR,
		transparent: true,
		opacity: LANE_OPACITY,
		depthTest: false,
		depthWrite: false,
		side: THREE.DoubleSide
	});

	constructor(scene: THREE.Scene, screenSized: ScreenSized) {
		this.scene = scene;
		this.screenSized = screenSized;
	}

	showHover(segment: Segment, startNode: Pt, endNode: Pt, danger = false) {
		if (!this.hover) {
			this.hover = createHighlight(HOVER_COLOR);
			this.scene.add(this.hover.ribbon);
		}

		this.hover.material.color.setHex(danger ? DANGER_COLOR : HOVER_COLOR);
		updateHighlight(this.hover, segment, startNode, endNode, HOVER_Y);
		this.hover.ribbon.visible = true;
	}

	hideHover() {
		if (this.hover) this.hover.ribbon.visible = false;
	}

	showRefused(roads: { segment: Segment; from: Pt; to: Pt }[]) {
		const ids = new Set(roads.map((r) => r.segment.id));
		for (const [id, highlight] of this.refused) {
			if (ids.has(id)) continue;
			this.scene.remove(highlight.ribbon);
			disposeHighlight(highlight);
			this.refused.delete(id);
		}
		for (const { segment, from, to } of roads) {
			let highlight = this.refused.get(segment.id);
			if (!highlight) {
				highlight = createHighlight(DANGER_COLOR, REFUSED_OPACITY);
				this.refused.set(segment.id, highlight);
				this.scene.add(highlight.ribbon);
			}
			updateHighlight(highlight, segment, from, to, REFUSED_Y);
		}
	}

	get refusedShown() {
		return [...this.refused.keys()];
	}

	showSegment(segment: Segment, startNode: Pt, endNode: Pt, laneIndex: number | null = null) {
		this.ends.set(segment.id, [
			{ x: startNode.x, y: startNode.y },
			{ x: endNode.x, y: endNode.y }
		]);
		let visual = this.visuals.get(segment.id);

		if (!visual) {
			const fill = createHighlight(SELECT_COLOR);

			const handles = new THREE.Mesh(new THREE.BufferGeometry(), this.guideMaterial);
			handles.renderOrder = GUIDE_RENDER_ORDER;

			const control = handleObject(
				CURVE_HANDLE,
				{ x: 0, y: 0 },
				{ x: 1, y: 0 },
				CONTROL_Y,
				CONTROL_RENDER_ORDER,
				this.lit?.segmentId === segment.id ? this.lit.state : 'rest'
			);
			this.screenSized.set(control, Infinity);

			const lane = new THREE.Mesh(new THREE.BufferGeometry(), this.laneMaterial);
			lane.renderOrder = FILL_RENDER_ORDER;

			const group = new THREE.Group();
			group.add(fill.ribbon);
			group.add(lane);
			group.add(handles);
			group.add(control);
			this.scene.add(group);

			visual = { group, fill, lane, handles, control };
			this.visuals.set(segment.id, visual);
		}

		updateHighlight(visual.fill, segment, startNode, endNode, SELECT_Y);

		// Lanes run left to right across the road as drawn, centred on it.
		const lit = laneIndex === null ? undefined : segment.lanes[laneIndex];
		visual.lane.visible = lit !== undefined;
		if (lit) {
			const lo =
				-segment.totalWidth / 2 +
				segment.lanes.slice(0, laneIndex ?? 0).reduce((sum, l) => sum + l.width, 0);
			visual.lane.geometry.dispose();
			visual.lane.geometry = buildRibbonGeometry(
				segment,
				startNode,
				endNode,
				lo,
				lo + lit.width,
				LANE_Y
			);
		}

		// The guides and the curvature handle move with the road's shift.
		const control = controlHandle(segment, startNode, endNode);
		visual.handles.geometry.dispose();
		visual.handles.geometry = editorLineGeometry(
			[
				shownAt(segment, startNode, endNode, 0).point,
				control,
				shownAt(segment, startNode, endNode, 1).point
			],
			GUIDE_Y
		);

		visual.control.position.set(control.x, CONTROL_Y, control.y);
	}

	// Lights the lanes of each road given between `lo` and `hi` across it (from
	// its centre, to its right as drawn), named for ?model scripts, in place of
	// those lit before.
	showJoined(
		roads: {
			segment: Segment;
			startNode: Pt;
			endNode: Pt;
			lanes: string[];
			lo: number;
			hi: number;
		}[]
	) {
		for (const { ribbon } of this.joined) {
			this.scene.remove(ribbon);
			ribbon.geometry.dispose();
		}
		this.joined = roads.map(({ segment, startNode, endNode, lanes, lo, hi }) => {
			const geometry = buildRibbonGeometry(segment, startNode, endNode, lo, hi, LANE_Y);
			const ribbon = new THREE.Mesh(geometry, this.laneMaterial);
			ribbon.renderOrder = FILL_RENDER_ORDER;
			this.scene.add(ribbon);
			return { id: segment.id, lanes, ribbon };
		});
	}

	// The roads and lanes lit as joined.
	get joinedShown() {
		return this.joined.map(({ id, lanes }) => ({ id, lanes }));
	}

	// Tints one road's curvature handle for its state and the rest back to
	// rest; null for none.
	lightControl(segmentId: string | null, state: HandleState = 'hover') {
		this.lit = segmentId === null ? null : { segmentId, state };
		for (const [id, visual] of this.visuals) {
			setHandleState(visual.control, id === segmentId ? state : 'rest');
		}
	}

	hideSegment(segmentId: string) {
		this.ends.delete(segmentId);
		const visual = this.visuals.get(segmentId);
		if (!visual) return;

		disposeHighlight(visual.fill);
		visual.lane.geometry.dispose();
		visual.handles.geometry.dispose();
		disposeHandleObject(visual.control);
		this.screenSized.delete(visual.control);

		this.scene.remove(visual.group);
		this.visuals.delete(segmentId);
	}

	// Each selected road's band: where it runs from and to.
	get shown() {
		return [...this.ends].map(([id, [from, to]]) => ({ id, from, to }));
	}

	clear() {
		for (const segmentId of [...this.visuals.keys()]) {
			this.hideSegment(segmentId);
		}
	}

	dispose() {
		this.clear();
		this.showRefused([]);
		this.showJoined([]);
		this.guideMaterial.dispose();
		this.laneMaterial.dispose();
	}
}
