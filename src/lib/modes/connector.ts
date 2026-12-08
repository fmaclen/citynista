import type { ModeHandlers } from './types';
import type { Editor } from '../editor.svelte';
import type { LaneRef } from '../core/types';
import type { LaneConnection } from '../core/lane-connections';
import { crossingAt } from '../core/road-line';
import { drawnCrosswalks, sameCrossing, storeCrossing, switchCrossing } from '../core/crosswalks';
import type { Node } from '../core/node.svelte';
import { endsOf, type EndInfo } from '../road-model/ends';
import { kindOf } from '../road-model/connect';
import {
	endKey,
	isTravel,
	type Control,
	type LaneRef as ModelLaneRef,
	type Pt as Point
} from '../road-model/model';
import { crossSection, frameAt, offsetPoint } from '../road-model/geometry';
import { CROSSING_HANDLE, hitsHandle } from '../rendering/handle-shapes';
import { HANDLE_HIT_SLACK_PX, LANE_DOT_PX } from '../rendering/editor-palette';
import { CONNECTION_Y } from '../rendering/connection-renderer';
import { pickAt } from './picking';
import { nodePoint } from '../core/road-line';

// The lane connector: a transient mode scoped to one node (entered by
// double-clicking it). Each lane shows a dot at its mouth: a filled disc where
// traffic enters the node, a hollow ring where it leaves, and a filled disc on
// lanes that connect either way (medians, grass, sidewalks). Drag from a disc
// to a dot of the same kind on another road to add that connection, or to
// remove it if it is there; a click on a connection's line removes it too.
// The drawing follows the connections. Every crossing at the node shows as a
// line straight across its road with a handle: click it to switch the
// crossing off (a hollow handle) or on again. A crossing moves in Select, as
// every crosswalk does. Dragging between the two sidewalk dots of one road
// adds a crossing there. A badge on each approach steps its control through
// none, stop, yield and signal, as one on a crosswalk point steps the
// crosswalk's.
//
// The mode is modal: while it's open nothing else hovers or selects. Clicking a
// road or node is ignored (so you can't accidentally grab the road next door);
// leave with Escape or a click on empty ground.

// A new crosswalk lands this far beyond the end of its road's taper.
const NEW_CROSSING_BEYOND = 3;
// Lane dots of two road ends that nearly meet sit at least this far apart.
const CONNECTOR_SPREAD = 10;
// A connection's line is picked from this far off it on screen, so a near
// miss takes the line rather than leaving the mode.
const LINE_REACH_PX = 12;

// A lane end in the lane connector: travel lanes are entered (`in`) or left
// (`out`); medians, grass and sidewalks connect either way (`both`).
export interface ConnectorEndpoint {
	ref: LaneRef;
	lane: ModelLaneRef;
	kind: string;
	point: Point;
	dir: Point;
	flow: 'in' | 'out' | 'both';
}

type Toggle = { from: ModelLaneRef; to: ModelLaneRef };

// Opens the connector on a junction (a footpath node is none), or on a
// crosswalk point, where it shows just its control's badge. The node's
// taper, and with it every lane dot, holds still while its connections are
// edited; the editor lets it go when the connector closes (`closeConnector`).
export function openConnector(editor: Editor, nodeId: string) {
	const node = editor.graph.nodes.get(nodeId);
	if (!node || !(node.crosswalk || editor.roadRenderer.derived?.junctions.has(nodeId))) return;
	editor.clearSelection();
	editor.roadRenderer.holdTaper(nodeId);
	editor.connectorNodeId = nodeId;
	editor.mode = 'connector';
}

const connectorNode = (editor: Editor) =>
	editor.connectorNodeId ? editor.graph.nodes.get(editor.connectorNodeId) : undefined;

const connectorJunction = (editor: Editor) =>
	editor.connectorNodeId
		? editor.roadRenderer.derived?.junctions.get(editor.connectorNodeId)
		: undefined;

// The road ends at the connector's node, as the drawing reads them.
function connectorEnds(editor: Editor): EndInfo[] {
	const junction = connectorJunction(editor);
	const scene = editor.roadRenderer.scene;
	return junction && scene ? endsOf(junction, scene.geos) : [];
}

// Lane dots and the connections between them. Where only two roads meet,
// every lane shows; at a junction of more, the travel lanes (its sidewalks
// are its corners and crosswalks).
function refreshConnectors(editor: Editor) {
	const id = editor.connectorNodeId;
	const junction = connectorJunction(editor);
	const ends = connectorEnds(editor);
	const node = id ? editor.roadRenderer.scene?.node(id) : undefined;
	editor.controlBadges = (node?.approaches ?? []).map((a) => ({
		key: a.end,
		control: a.control,
		x: a.badge.x,
		y: a.badge.y
	}));
	const crosswalk = connectorNode(editor);
	if (crosswalk?.crosswalk) {
		const at = nodePoint(editor.graph, crosswalk);
		const control = crosswalk.crosswalk.control ?? 'none';
		editor.controlBadges = [{ key: 'crosswalk', control, ...at }];
	}
	if (!junction || ends.length === 0) {
		editor.connectorEndpoints = [];
		editor.connectionRenderer.clear();
		editor.crossingRenderer.clear();
		return;
	}
	const link = ends.length === 2;
	// Where two road ends nearly meet, their dots spread apart along the
	// roads so every lane's dot can be told apart and aimed at.
	const gap = link
		? Math.hypot(ends[0].frame.p.x - ends[1].frame.p.x, ends[0].frame.p.y - ends[1].frame.p.y)
		: Infinity;
	const spread = Math.max(0, (CONNECTOR_SPREAD - gap) / 2);
	const endpoints: ConnectorEndpoint[] = [];
	for (const end of ends) {
		const segment = editor.graph.segments.get(end.ref.road);
		if (!segment) continue;
		for (const l of end.lanes) {
			const travel = isTravel(l.lane);
			if (!travel && !link) continue;
			if (!travel && l.lane.kind !== 'walk' && l.lane.kind !== 'buffer') continue;
			const laneIndex = segment.lanes.findIndex((x) => x.id === l.ref.lane);
			if (laneIndex < 0) continue;
			endpoints.push({
				ref: { segmentId: end.ref.road, laneIndex },
				lane: l.ref,
				kind: kindOf(l.lane),
				point: {
					x: l.point.x + end.frame.out.x * spread,
					y: l.point.y + end.frame.out.y * spread
				},
				dir: { x: -end.frame.out.x, y: -end.frame.out.y },
				flow: !travel ? 'both' : l.flow === 'in' ? 'in' : 'out'
			});
		}
	}
	const find = (r: ModelLaneRef) =>
		endpoints.find((e) => endKey(e.lane) === endKey(r) && e.lane.lane === r.lane);
	const connections: LaneConnection[] = [];
	for (const c of junction.connections) {
		const from = find(c.from);
		const to = find(c.to);
		if (!from || !to) continue;
		connections.push({
			connection: c,
			from: from.ref,
			to: to.ref,
			fromPoint: from.point,
			toPoint: to.point,
			fromDir: from.dir,
			toDir: { x: -to.dir.x, y: -to.dir.y }
		});
	}
	editor.connectorEndpoints = endpoints;
	editor.connectionRenderer.show(connections, endpoints);
	// Each crossing: its handle across the road, on a straight line from
	// sidewalk to sidewalk while it is on.
	editor.crossingRenderer.show(
		connectorCrossings(editor).map((c) => ({
			at: c.mid,
			dir: c.dir,
			stem: c.crossing.on ? ([c.from, c.to] as [Point, Point]) : undefined,
			hollow: !c.crossing.on
		}))
	);
}

// The lane dot nearest the cursor, either flow — used for hover feedback and
// for picking both ends of a connector drag (direction-agnostic).
function endpointNear(editor: Editor, worldX: number, worldZ: number) {
	const threshold = (LANE_DOT_PX + HANDLE_HIT_SLACK_PX) * editor.sceneManager.worldPerPixel();
	let best: ConnectorEndpoint | null = null;
	let bestDistance = threshold;
	for (const endpoint of editor.connectorEndpoints) {
		const distance = Math.hypot(endpoint.point.x - worldX, endpoint.point.y - worldZ);
		if (distance < bestDistance) {
			bestDistance = distance;
			best = endpoint;
		}
	}
	return best;
}

// The connection whose line is nearest the cursor on screen; where lines
// cross, the nearest is the one lit and clicked.
function movementNear(editor: Editor, clientX: number, clientY: number) {
	// Where the cursor, and a pixel right of it and below it, lie on the
	// level the lines are drawn at.
	const level = (dx: number, dy: number) => {
		const p = editor.sceneManager.screenToWorld(clientX + dx, clientY + dy, CONNECTION_Y);
		return { x: p.x, y: p.z };
	};
	return editor.connectionRenderer.movementNear(
		level(0, 0),
		level(1, 0),
		level(0, 1),
		LINE_REACH_PX
	);
}

// Two different sidewalks at the same road end.
function crossingPair(a: ConnectorEndpoint, b: ConnectorEndpoint) {
	return (
		a.kind === 'walk' &&
		b.kind === 'walk' &&
		endKey(a.lane) === endKey(b.lane) &&
		a.lane.lane !== b.lane.lane
	);
}

// Whether a drag from one lane dot to another makes (or unmakes) a
// connection: same kind, different road ends, and for travel lanes from
// where traffic comes in to where it leaves.
function canConnect(from: ConnectorEndpoint, to: ConnectorEndpoint) {
	// Two sidewalks of one road end: a crosswalk across that road.
	if (crossingPair(from, to)) return true;
	if (from.kind !== to.kind || endKey(from.lane) === endKey(to.lane)) return false;
	if (from.flow === 'both' || to.flow === 'both') return from.flow === to.flow;
	return from.flow === 'in' && to.flow === 'out';
}

// Adds the connection between two lane dots, or removes it if it is there.
// The node keeps the edit (an addition or a removal against the defaults)
// for as long as both lanes exist.
function toggleConnection(editor: Editor, from: ConnectorEndpoint, to: ConnectorEndpoint) {
	if (!canConnect(from, to)) return;
	if (crossingPair(from, to)) {
		toggleCrossing(editor, from, to);
		return;
	}
	editConnections(editor, [{ from: from.lane, to: to.lane }]);
}

// Double-clicking a lane dot removes every connection it has.
function toggleAllConnections(editor: Editor, endpoint: ConnectorEndpoint) {
	const hit = (r: ModelLaneRef) =>
		endKey(r) === endKey(endpoint.lane) && r.lane === endpoint.lane.lane;
	const mine = (connectorJunction(editor)?.connections ?? []).filter(
		(c) => hit(c.from) || hit(c.to)
	);
	if (mine.length) editConnections(editor, mine);
}

function editConnections(editor: Editor, toggles: Toggle[]) {
	const node = connectorNode(editor);
	const junction = connectorJunction(editor);
	if (!node || !junction) return;
	const key = (r: ModelLaneRef) => `${endKey(r)}/${r.lane}`;
	const same = (x: Toggle, y: Toggle) =>
		(key(x.from) === key(y.from) && key(x.to) === key(y.to)) ||
		(key(x.from) === key(y.to) && key(x.to) === key(y.from));
	const copy = (c: Toggle) => ({ from: { ...c.from }, to: { ...c.to } });
	let added = (node.junction?.added ?? []).map(copy);
	let removed = (node.junction?.removed ?? []).map(copy);
	for (const t of toggles) {
		const present = junction.connections.some((c) => same(c, t));
		if (present) {
			if (added.some((c) => same(c, t))) added = added.filter((c) => !same(c, t));
			else removed.push(copy(t));
		} else if (removed.some((c) => same(c, t))) removed = removed.filter((c) => !same(c, t));
		else added.push(copy(t));
	}
	node.junction = { ...node.junction, added, removed };
	editor.rebuildRoads();
	editor.graph.save();
	refreshConnectors(editor);
}

// The connector node's crossings, on and off, each straight across its
// road with a handle in the middle to switch it.
function connectorCrossings(editor: Editor) {
	const id = editor.connectorNodeId;
	const derived = editor.roadRenderer.derived;
	const list = id ? derived?.crossings.get(id) : undefined;
	const geos = editor.roadRenderer.scene?.geos;
	if (!list || !geos) return [];
	// One on that a crosswalk point took the place of (crossed in
	// core/place.ts) is not drawn, so shows no handle.
	const drawn = drawnCrosswalks(derived).filter((cw) => cw.node === id && cw.crossing);
	return list.flatMap((c, index) => {
		const geo = geos.get(c.road);
		if (!geo || c.place === undefined) return [];
		if (c.on && !drawn.some((cw) => sameCrossing(cw.crossing!)(c))) return [];
		const f = frameAt(geo.path, c.place);
		const spans = crossSection(geo.road, c.place);
		const sides = c.lanes.map((lane) => spans.find((sp) => sp.lane.id === lane));
		if (!sides[0] || !sides[1]) return [];
		const [p, q] = sides.map((sp) => offsetPoint(f.p, f.n, (sp!.left + sp!.right) / 2));
		const mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
		const l = Math.hypot(q.x - p.x, q.y - p.y) || 1;
		const dir = { x: (q.x - p.x) / l, y: (q.y - p.y) / l };
		return [{ index, crossing: c, from: p, to: q, mid, dir }];
	});
}

// The crossing whose handle is under the pointer, with its place among
// the handles shown (`shown`).
function crossingHandleAt(editor: Editor, worldX: number, worldZ: number) {
	const scale = editor.sceneManager.worldPerPixel();
	const list = connectorCrossings(editor);
	const shown = list.findIndex((c) =>
		hitsHandle(CROSSING_HANDLE, c.mid, c.dir, worldX, worldZ, scale)
	);
	return shown < 0 ? null : { ...list[shown], shown };
}

// Writes a crossing's stored edit on the connector's node: a default one
// switched, or one added by hand.
function editCrossing(editor: Editor, edit: (node: Node) => void) {
	const node = connectorNode(editor);
	if (!node) return;
	edit(node);
	editor.rebuildRoads();
	refreshConnectors(editor);
	editor.graph.save();
}

// A crossing between two sidewalks of one road end: switched off if it is
// on, on if it is off; one that isn't there yet is added a little way
// past the node.
function toggleCrossing(editor: Editor, a: ConnectorEndpoint, b: ConnectorEndpoint) {
	const lanes: [string, string] = [a.lane.lane, b.lane.lane];
	const same = sameCrossing({ road: a.lane.road, end: a.lane.end, lanes });
	const existing = connectorCrossings(editor).find((c) => same(c.crossing));
	if (existing) {
		editCrossing(editor, (node) => switchCrossing(node, existing.crossing));
		return;
	}
	const span = editor.roadRenderer.derived?.spans.get(a.lane.road);
	if (!span) return;
	const place = a.lane.end === 'start' ? NEW_CROSSING_BEYOND : span.length - NEW_CROSSING_BEYOND;
	const at = crossingAt(a.lane.end, place, span);
	editCrossing(editor, (node) =>
		storeCrossing(node, { road: a.lane.road, end: a.lane.end, lanes }, { at, on: true })
	);
}

// Steps an approach's control on: none, stop, yield, signal, and round.
export function cycleControl(editor: Editor, key: string) {
	const node = connectorNode(editor);
	const current = editor.controlBadges.find((b) => b.key === key)?.control;
	if (!node || !current) return;
	const order: Control[] = ['none', 'stop', 'yield', 'signal'];
	const next = order[(order.indexOf(current) + 1) % order.length];
	if (node.crosswalk) node.crosswalk = { ...node.crosswalk, control: next };
	else
		node.junction = {
			...node.junction,
			control: { ...(node.junction?.control ?? {}), [key]: next }
		};
	editor.rebuildRoads();
	editor.graph.save();
	refreshConnectors(editor);
}

export function setupConnectorMode(editor: Editor): ModeHandlers {
	refreshConnectors(editor);
	const canvas = editor.sceneManager.getCanvas();

	let dragStart: ConnectorEndpoint | null = null;
	// A mousedown on empty ground becomes an exit on mouseup, unless it turned
	// into a drag.
	let pendingExit = false;
	// Whether a press of the click or double-click under way took a line away.
	let tookLine = false;

	const setCursor = (cursor: string) => {
		canvas.style.cursor = cursor;
	};

	// Leaving the mode closes the connector (Editor.setupMode).
	const exit = () => {
		editor.mode = 'select';
	};

	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0) return;
		const world = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		pendingExit = false;
		// A double-click's later presses, where its first took a line away,
		// do nothing more: they switch no crossing, take no other line and
		// do not leave the mode. A dot they land on can still be dragged.
		if (event.detail < 2) tookLine = false;

		const crossing = crossingHandleAt(editor, world.x, world.z);
		if (crossing) {
			if (!tookLine) editCrossing(editor, (node) => switchCrossing(node, crossing.crossing));
			return;
		}

		const near = endpointNear(editor, world.x, world.z);
		if (near) {
			// Only discs are grabbable; an outgoing ring is a passive target.
			dragStart = near.flow !== 'out' ? near : null;
			if (dragStart) setCursor('grabbing');
			return;
		}

		if (tookLine) return;

		// A line is clicked only where no handle and no dot is. One shown goes
		// whatever its lanes: one left by a lane since turned round is one no
		// drag could make or unmake.
		const movement = movementNear(editor, event.clientX, event.clientY);
		if (movement) {
			tookLine = true;
			editConnections(editor, [movement.connection]);
			return;
		}

		// Nothing to act on: leave only from empty ground; clicking a road or
		// node is ignored.
		const { node, crosswalk, segment } = pickAt(editor, world.x, world.z);
		pendingExit = !node && !crosswalk && !segment;
	};

	const onMouseMove = (event: MouseEvent) => {
		const world = editor.sceneManager.screenToWorld(event.clientX, event.clientY);

		if (dragStart) {
			// Feedback: green over a lane it can connect to, red over anything
			// else under the cursor.
			const near = endpointNear(editor, world.x, world.z);
			const over = near && near !== dragStart ? near : null;
			const valid = !!over && canConnect(dragStart, over);
			editor.connectionRenderer.setDragFeedback(dragStart.ref, over ? over.ref : null, valid);
			editor.connectionRenderer.showRubberBand(
				dragStart.point,
				{ x: world.x, y: world.z },
				over ? (valid ? 'valid' : 'invalid') : 'neutral'
			);
			return;
		}

		const crossing = crossingHandleAt(editor, world.x, world.z);
		editor.lightHandle(crossing ? { kind: 'crossing', index: crossing.shown } : null);

		// Hovering ANY dot (incoming or outgoing) highlights it and every movement
		// that starts or ends there; only incoming dots are grabbable for a drag.
		// Off the handles and dots, the line under the cursor lights, as the
		// one a click removes.
		const near = endpointNear(editor, world.x, world.z);
		const movement = crossing || near ? null : movementNear(editor, event.clientX, event.clientY);
		editor.connectionRenderer.setHovered(near ? near.ref : null, movement);
		setCursor(near && near.flow !== 'out' ? 'grab' : near || movement ? 'pointer' : 'default');
	};

	const onMouseUp = (event: MouseEvent) => {
		editor.connectionRenderer.hideRubberBand();

		if (dragStart) {
			const world = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
			const near = endpointNear(editor, world.x, world.z);
			if (near && near !== dragStart) toggleConnection(editor, dragStart, near);
			dragStart = null;
			setCursor('default');
			return;
		}

		if (pendingExit) {
			pendingExit = false;
			exit();
		}
	};

	// Double-clicking a lane dot drops all of its connections, unless the
	// double-click began on a line and took it.
	const onDoubleClick = (event: MouseEvent) => {
		if (event.button !== 0 || tookLine) return;
		const world = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		if (crossingHandleAt(editor, world.x, world.z)) return;
		const near = endpointNear(editor, world.x, world.z);
		if (near) toggleAllConnections(editor, near);
	};

	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Escape') {
			event.preventDefault();
			exit();
		}
	};

	const cleanup = () => {
		dragStart = null;
		setCursor('default');
		editor.connectionRenderer.clear();
	};

	return {
		onMouseDown,
		onMouseMove,
		onMouseUp,
		onDoubleClick,
		onKeyDown,
		refresh: () => refreshConnectors(editor),
		cleanup
	};
}
