import * as THREE from 'three';
import type { Segment } from '../core/segment.svelte';
import { GuideRenderer, type FrameHooks } from './guide-renderer';
import { shownAt, shownLine, type Pt } from '../core/road-line';
import { editorLineGeometry, createEditorLineMaterial, trimEditorLine } from './editor-line';
import {
	HOVER_COLOR,
	SELECT_COLOR,
	DANGER_COLOR,
	HANDLE_FILL,
	NODE_RING_PX,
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
	band: { from: Pt; to: Pt; guide: Pt[] };
	reach: number;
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

// Project the ring onto the visible guide. On a curve or a taper the
// guide can point in a different direction from the road's drawn axis.
function guideEnd(control: Pt, end: Pt, ring: Pt) {
	const dx = end.x - control.x;
	const dy = end.y - control.y;
	const lengthSq = dx * dx + dy * dy;
	if (lengthSq < 1e-12 || Math.hypot(ring.x - end.x, ring.y - end.y) < 1e-6) return [end];
	const t = ((ring.x - control.x) * dx + (ring.y - control.y) * dy) / lengthSq;
	if (t <= 0) return [end];
	const corner = { x: control.x + dx * t, y: control.y + dy * t };
	return Math.hypot(corner.x - ring.x, corner.y - ring.y) < 1e-6 ? [ring] : [corner, ring];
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
	readonly offsetGuides: GuideRenderer;
	private screenSized: ScreenSized;
	private visuals = new Map<string, SegmentVisual>();
	private ringRadius = 0;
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
		color: HANDLE_FILL,
		transparent: true,
		opacity: LANE_OPACITY,
		depthTest: false,
		depthWrite: false,
		side: THREE.DoubleSide
	});

	constructor(scene: THREE.Scene, screenSized: ScreenSized, beforeFrame: FrameHooks) {
		this.scene = scene;
		this.offsetGuides = new GuideRenderer(scene, beforeFrame, 0.8, 0.75);
		this.screenSized = screenSized;
	}

	resizeGuides(worldPerPixel: number) {
		this.ringRadius = NODE_RING_PX * worldPerPixel;
		for (const visual of this.visuals.values()) this.fitGuide(visual);
	}

	private fitGuide(visual: SegmentVisual) {
		trimEditorLine(visual.handles.geometry, visual.band.guide, this.ringRadius);
		// While dragging, keep only guides that need to reach a distant ring.
		visual.handles.visible = visual.control.visible || visual.reach > this.ringRadius;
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

	showSegment(
		segment: Segment,
		startNode: Pt,
		endNode: Pt,
		startRing: Pt,
		endRing: Pt,
		laneIndex: number | null = null,
		edgeIndex: number | null = null
	) {
		const handle = controlHandle(segment, startNode, endNode);
		const start = guideEnd(handle, shownAt(segment, startNode, endNode, 0).point, startRing);
		const end = guideEnd(handle, shownAt(segment, startNode, endNode, 1).point, endRing);
		const length = ([a, b]: Pt[]) => (b ? Math.hypot(a.x - b.x, a.y - b.y) : 0);
		const reach = Math.max(length(start), length(end));
		const guide = [...start.reverse(), handle, ...end];
		const band = { from: startNode, to: endNode, guide };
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

			visual = { group, fill, lane, handles, control, band, reach };
			this.visuals.set(segment.id, visual);
		} else {
			visual.band = band;
			visual.reach = reach;
		}

		updateHighlight(visual.fill, segment, startNode, endNode, SELECT_Y);

		// Lanes run left to right across the road as drawn, centred on it.
		const lit = laneIndex === null ? undefined : segment.lanes[laneIndex];
		visual.lane.visible = lit !== undefined || edgeIndex !== null;
		if (lit || edgeIndex !== null) {
			const lo =
				-segment.totalWidth / 2 +
				segment.lanes.slice(0, edgeIndex ?? laneIndex ?? 0).reduce((sum, l) => sum + l.width, 0);
			visual.lane.geometry.dispose();
			visual.lane.geometry = buildRibbonGeometry(
				segment,
				startNode,
				endNode,
				lo - (lit ? 0 : 0.4),
				lo + (lit?.width ?? 0.4),
				LANE_Y
			);
		}

		visual.handles.geometry.dispose();
		visual.handles.geometry = editorLineGeometry(guide, GUIDE_Y);
		this.fitGuide(visual);
		visual.control.position.set(handle.x, CONTROL_Y, handle.y);
	}

	// The curve controls would cover the old edge as it crosses the center.
	showOffsetOutline(id: string, sides: Pt[][] | null) {
		const visual = this.visuals.get(id);
		if (visual) {
			visual.control.visible = !sides;
			this.fitGuide(visual);
		}
		if (!sides) this.offsetGuides.clear();
		else this.offsetGuides.show(sides);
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
		return [...this.visuals].map(([id, { band }]) => ({ id, ...band }));
	}

	clear() {
		this.offsetGuides.clear();
		for (const segmentId of [...this.visuals.keys()]) {
			this.hideSegment(segmentId);
		}
	}

	dispose() {
		this.clear();
		this.showRefused([]);
		this.showJoined([]);
		this.guideMaterial.dispose();
		this.offsetGuides.dispose();
		this.laneMaterial.dispose();
	}
}
