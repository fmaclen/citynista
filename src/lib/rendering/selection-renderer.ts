import * as THREE from 'three';
import { heightProfile } from '../core/elevation';
import type { Graph, Segment } from '../core/graph';
import { GuideRenderer, type FrameHooks } from './guide-renderer';
import { shownAt, shownLine, type Pt } from '../core/road-line';
import {
	editPositions,
	editorLineGeometry,
	createEditorLineMaterial,
	trimEditorLine
} from './editor-line';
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
	hitsHandle,
	setHandleState,
	type ScreenSized
} from './handle-shapes';

const HIGHLIGHT_OPACITY = 0.2;
const FILL_RENDER_ORDER = 1;
const GUIDE_RENDER_ORDER = 2;
const CONTROL_RENDER_ORDER = 8;
const CURVE_SAMPLES = 50;
const RIBBON_MARGIN = 1;
const HOVER_Y = 0.31;
const SELECT_Y = 0.32;
const REFUSED_Y = 0.325;
const REFUSED_OPACITY = 0.6;
const GUIDE_Y = 0.36;
const CONTROL_Y = 0.37;
const LANE_Y = 0.33;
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

function controlHandle(segment: Segment, startNode: Pt, endNode: Pt) {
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
	graph: Graph,
	segment: Segment,
	startNode: Pt,
	endNode: Pt,
	lo: number,
	hi: number,
	y: number,
	geometry = new THREE.BufferGeometry()
) {
	const height = heightProfile(graph, segment);
	const steps = segment.hasControlPoint || height(0) !== height(1) ? CURVE_SAMPLES : 1;
	const line = shownLine(segment, startNode, endNode, steps);
	const positions = editPositions(geometry, (steps + 1) * 2, () => {
		const indices: number[] = [];
		for (let a = 0; a < steps * 2; a += 2) indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
		return indices;
	});
	for (const [i, { x, y: z, normal: n }] of line.entries()) {
		positions.setXYZ(i * 2, x + n.x * hi, y + height(i / steps), z + n.y * hi);
		positions.setXYZ(i * 2 + 1, x + n.x * lo, y + height(i / steps), z + n.y * lo);
	}
	return geometry;
}

function createHighlight(color: number, opacity = HIGHLIGHT_OPACITY): Highlight {
	const material = new THREE.MeshBasicMaterial({
		color,
		transparent: true,
		opacity,
		depthTest: false,
		depthWrite: false,
		side: THREE.DoubleSide
	});

	const ribbon = new THREE.Mesh(new THREE.BufferGeometry(), material);
	ribbon.renderOrder = FILL_RENDER_ORDER;

	return { ribbon, material };
}

function updateHighlight(
	graph: Graph,
	highlight: Highlight,
	segment: Segment,
	startNode: Pt,
	endNode: Pt,
	y: number
) {
	const halfWidth = segment.totalWidth / 2 + RIBBON_MARGIN;

	buildRibbonGeometry(
		graph,
		segment,
		startNode,
		endNode,
		-halfWidth,
		halfWidth,
		y,
		highlight.ribbon.geometry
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
	private refused = new Map<string, Highlight>();
	private guideMaterial = createEditorLineMaterial(HANDLE_FILL);
	private lit: { segmentId: string; state: HandleState } | null = null;
	private joined: { id: string; lanes: string[]; ribbon: THREE.Mesh }[] = [];
	private laneMaterial = new THREE.MeshBasicMaterial({
		color: HANDLE_FILL,
		transparent: true,
		opacity: LANE_OPACITY,
		depthTest: false,
		depthWrite: false,
		side: THREE.DoubleSide
	});

	constructor(
		private graph: Graph,
		scene: THREE.Scene,
		screenSized: ScreenSized,
		beforeFrame: FrameHooks
	) {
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
		updateHighlight(this.graph, this.hover, segment, startNode, endNode, HOVER_Y);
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
			updateHighlight(this.graph, highlight, segment, from, to, REFUSED_Y);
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

		updateHighlight(this.graph, visual.fill, segment, startNode, endNode, SELECT_Y);

		const lit = laneIndex === null ? undefined : segment.lanes[laneIndex];
		visual.lane.visible = lit !== undefined || edgeIndex !== null;
		if (lit || edgeIndex !== null) {
			const lo =
				-segment.totalWidth / 2 +
				segment.lanes.slice(0, edgeIndex ?? laneIndex ?? 0).reduce((sum, l) => sum + l.width, 0);
			buildRibbonGeometry(
				this.graph,
				segment,
				startNode,
				endNode,
				lo - (lit ? 0 : 0.4),
				lo + (lit?.width ?? 0.4),
				LANE_Y,
				visual.lane.geometry
			);
		}

		const height = heightProfile(this.graph, segment);
		const levels = [...start.map(() => height(0)), height(0.5), ...end.map(() => height(1))];
		editorLineGeometry(guide, GUIDE_Y, visual.handles.geometry, levels);
		this.fitGuide(visual);
		visual.control.position.set(handle.x, CONTROL_Y + height(0.5), handle.y);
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
			const geometry = buildRibbonGeometry(this.graph, segment, startNode, endNode, lo, hi, LANE_Y);
			const ribbon = new THREE.Mesh(geometry, this.laneMaterial);
			ribbon.renderOrder = FILL_RENDER_ORDER;
			this.scene.add(ribbon);
			return { id: segment.id, lanes, ribbon };
		});
	}

	get joinedShown() {
		return this.joined.map(({ id, lanes }) => ({ id, lanes }));
	}

	controlAt(pointer: (height: number) => { x: number; z: number }, scale: number) {
		for (const [id, { control }] of this.visuals) {
			const at = { x: control.position.x, y: control.position.z };
			const height = control.position.y - CONTROL_Y;
			const { x, z } = pointer(height);
			if (control.visible && hitsHandle(CURVE_HANDLE, at, { x: 1, y: 0 }, x, z, scale))
				return { id, height };
		}
		return null;
	}

	lightControl(segmentId: string | null, state: HandleState = 'hover') {
		const last = this.lit && this.visuals.get(this.lit.segmentId);
		if (last) setHandleState(last.control, 'rest');
		this.lit = segmentId === null ? null : { segmentId, state };
		const next = segmentId && this.visuals.get(segmentId);
		if (next) setHandleState(next.control, state);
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
