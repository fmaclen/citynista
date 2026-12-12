import type { ModeHandlers } from './types';
import type { Editor, HandleRef } from '../editor.svelte';
import { beginOffsetDrag, dragOffset, type OffsetDrag } from './offset';
import { dragSetback, setbackHandleAt, type SetbackHandle } from './setback';
import { segmentEnds, controlFrame, toFrame } from '../core/attach';
import { closestOnRoad, crosswalkAt, sidewalkAt, widestAt } from '../core/road-line';
import { controlHandle } from '../rendering/selection-renderer';
import { setControlPoint, type Segment, type Node } from '../core/graph';

import { HOVER_COLOR } from '../rendering/editor-palette';
import { CURVE_HANDLE, hitsHandle } from '../rendering/handle-shapes';
import { directionFrom, drawIndex, endpointAt, holdsKind, pickAt } from './picking';
import { createMarquee } from './marquee';
import { openConnector } from './connector';
import { dragCrosswalk, dragWidth, grabCrosswalk, grabWidth, widthHandleAt } from './crosswalk';
import { watchCrossings } from '../core/crossings';
import { folded } from '../core/parallel';
import { CORNER_PX, measureRoads } from '../core/measure';

// Snap radii are sized in screen pixels and converted to world units at
// the current zoom; hit areas live in modes/picking.
const STRAIGHT_SNAP_PX = 14;
const MARQUEE_COLOR = HOVER_COLOR;

type DragTarget =
	| { type: 'nodes' }
	| { type: 'controlPoint'; segmentId: string }
	| { type: 'segments'; segmentIds: string[] }
	| ({ type: 'crosswalk' } & ReturnType<typeof grabCrosswalk>)
	| ({ type: 'width' } & ReturnType<typeof grabWidth>)
	| null;

export function setupSelectMode(editor: Editor): ModeHandlers {
	let isDragging = false;
	let dragTarget: DragTarget = null;
	let dragStartX = 0;
	let dragStartZ = 0;
	// Shift+click on a selected node means "deselect" only if no drag
	// follows — a shift+drag instead smooths the node's tangent live.
	let pendingShiftToggle: string | null = null;
	// Dragging a setback handle of the selected node sets that road's setback.
	let taperDrag: SetbackHandle | null = null;
	// Dragging the selected road's lateral offset handle.
	let offsetDrag: OffsetDrag | null = null;
	let dragDistance = 0;
	// The footpath node a lone one is dragged onto, if any.
	let onto: Node | null = null;
	let destinations: ReturnType<typeof drawIndex> | undefined;
	// A move that lays a road across another of its kind, or leaves it lying
	// over one, where the two did not as the press began is refused
	// (watchCrossings in core/crossings.ts): the roads that would show red
	// while held, and let go there, the graph and the selection go back to
	// how the press found them, with no undo step. A lone footpath node held
	// on another is read as the one it becomes when let go (weld). `found` is
	// the selection before the press.
	let found = { nodes: [] as string[], segments: [] as string[], crosswalk: null as string | null };
	let check: ReturnType<typeof watchCrossings> | null = null;
	const watch = (roads: Iterable<string>) => {
		check = watchCrossings(editor.graph, roads, () => editor.roadRenderer.derived!);
	};
	const refused = () => {
		const roads =
			check?.(onto ? [...editor.selectedNodes, onto.id] : undefined) ?? new Set<string>();
		const road = offsetDrag && editor.graph.segments.get(offsetDrag.segmentId);
		if (road && folded(editor.graph, road)) roads.add(road.id);
		return roads;
	};
	// Whether the move held is refused, its last frame checked; it is then
	// no longer watched.
	const refusedAtEnd = () => {
		flushApply();
		const held = refused().size > 0;
		check = null;
		editor.showRefused([]);
		return held;
	};

	const marquee = createMarquee(editor, MARQUEE_COLOR, 0.4);
	// Control points expressed in their segment's local frame at drag start,
	// so curves scale and rotate proportionally with their moving endpoints.
	const controlFrames = new Map<string, { u: number; v: number }>();

	// A selected node moves with a drag. A footpath node dragged on its own
	// lands where a drawn end would: on the footpath node under the pointer,
	// becoming it on release (`weld`), else joined to the car road there
	// (footJoinAt in picking.ts), else, over open ground, a joined one holds
	// on (`holdOn`) and any other is free at the pointer. With ⌘/Ctrl held,
	// the key that frees draw mode's cursor from snapping, a joined one comes
	// free there too. A joined one moved with anything more stays on what it
	// is joined to.
	const lone = () => editor.selectedNodes.size === 1;
	// A joined end over open ground: on its crosswalk's end where it is, or
	// on its sidewalk at the place along its road nearest the pointer.
	const holdOn = (node: Node, x: number, z: number) => {
		const join = node.joined;
		const road = join && 'road' in join && editor.graph.segments.get(join.road);
		if (join && 'crosswalk' in join) {
			const p = crosswalkAt(
				editor.graph,
				editor.roadRenderer.derived,
				editor.graph.nodes.get(join.crosswalk)
			);
			return p && { ...p[join.side], join };
		}
		if (!join || !road) return null;
		const held = { ...join, t: closestOnRoad(editor.graph, road, x, z).t };
		const p = sidewalkAt(editor.graph, held, widestAt(editor.graph, node));
		return p && { ...p, join: held };
	};
	const dragged = (id: string) =>
		editor.selectedNodes.has(id) && (lone() || !editor.graph.nodes.get(id)?.joined);

	const captureControlFrames = () => {
		controlFrames.clear();
		for (const segment of editor.graph.segments.values()) {
			if (!dragged(segment.startNodeId) && !dragged(segment.endNodeId)) continue;
			const frame = controlFrame(editor.graph, segment);
			if (frame) controlFrames.set(segment.id, frame);
		}
	};

	const restoreControlFrames = () => {
		for (const [segmentId, frame] of controlFrames) {
			const segment = editor.graph.segments.get(segmentId);
			if (segment) toFrame(editor.graph, segment, frame);
		}
	};

	const worldPerPixel = () => editor.sceneManager.worldPerPixel();

	const findControlPointAt = (worldX: number, worldZ: number) => {
		for (const segmentId of editor.selectedSegments) {
			const segment = editor.graph.segments.get(segmentId);
			if (!segment) continue;

			const startNode = editor.graph.nodes.get(segment.startNodeId);
			const endNode = editor.graph.nodes.get(segment.endNodeId);
			if (!startNode || !endNode) continue;

			const ends = segmentEnds(editor.graph, segment);
			if (!ends) continue;
			const handle = controlHandle(segment, ends.a, ends.b);

			// The square is drawn on screen, axis-aligned to the world.
			if (hitsHandle(CURVE_HANDLE, handle, { x: 1, y: 0 }, worldX, worldZ, worldPerPixel())) {
				return segment;
			}
		}
		return null;
	};

	// The handle a press here would grab, in the order onMouseDown tries them.
	const handleAt = (worldX: number, worldZ: number): HandleRef | null => {
		const taper = editor.selectedNodes.size === 1 && setbackHandleAt(editor, worldX, worldZ);
		if (taper) return { kind: 'taper', index: taper.index };
		if (editor.offsetHandleAt(worldX, worldZ)) return { kind: 'offset', index: 0 };
		const width = widthHandleAt(editor, worldX, worldZ);
		if (width !== null) return { kind: 'width', index: width };
		const curve = findControlPointAt(worldX, worldZ);
		return curve ? { kind: 'curve', segmentId: curve.id } : null;
	};

	const moveControlPoint = (segmentId: string, dx: number, dz: number, factor: number) => {
		const segment = editor.graph.segments.get(segmentId);
		if (!segment) return;

		// A straight road's handle starts half way between its ends as drawn.
		const ends = segmentEnds(editor.graph, segment);
		if (!ends) return;

		const cx = segment.controlX ?? (ends.a.x + ends.b.x) / 2;
		const cy = segment.controlY ?? (ends.a.y + ends.b.y) / 2;
		setControlPoint(segment, cx + dx * factor, cy + dz * factor);
	};

	// Every direction a smooth continuation of a neighboring road would
	// enter this segment with at the given node — one candidate per
	// neighbor, so the handle can snap to any of them.
	const approachDirectionsAt = (segment: Segment, node: Node) => {
		const directions: { x: number; y: number }[] = [];

		for (const segmentId of node.connectedSegments) {
			if (segmentId === segment.id) continue;
			const adjacent = editor.graph.segments.get(segmentId);
			const out = adjacent && directionFrom(editor, adjacent, node.id);
			// Inward along the neighbor's continuation, into this segment.
			if (out) directions.push({ x: -out.x, y: -out.y });
		}

		return directions;
	};

	// Shift while dragging the control point snaps to the nearest "perfect
	// curve": straight when near the chord, otherwise the candidate closest
	// to the cursor among every combination of neighbor tangents — ray
	// intersections (tangent-continuous at both ends) and single rays
	// (tangent-continuous at one end, cursor sliding along the ray). Keep
	// dragging the other way and the next neighbor's tangent catches.
	const snapControlPoint = (segmentId: string, worldX: number, worldZ: number) => {
		const segment = editor.graph.segments.get(segmentId);
		if (!segment) return;

		const startNode = editor.graph.nodes.get(segment.startNodeId);
		const endNode = editor.graph.nodes.get(segment.endNodeId);
		const ends = segmentEnds(editor.graph, segment);
		if (!startNode || !endNode || !ends) return;
		// The curve is spanned between the ends as drawn.
		const start = ends.a;
		const end = ends.b;

		const chordX = end.x - start.x;
		const chordY = end.y - start.y;
		const chordLength = Math.hypot(chordX, chordY);
		if (chordLength < 0.0001) return;

		// Straight snap: cursor close to the line between the endpoints.
		const t = Math.max(
			0,
			Math.min(
				1,
				((worldX - start.x) * chordX + (worldZ - start.y) * chordY) / (chordLength * chordLength)
			)
		);
		const nearestX = start.x + chordX * t;
		const nearestY = start.y + chordY * t;
		if (Math.hypot(worldX - nearestX, worldZ - nearestY) < STRAIGHT_SNAP_PX * worldPerPixel()) {
			setControlPoint(segment);
			return;
		}

		const fromStarts = approachDirectionsAt(segment, startNode);
		const fromEnds = approachDirectionsAt(segment, endNode);
		const reach = chordLength * 5;
		const candidates: { x: number; y: number }[] = [];

		for (const fromStart of fromStarts) {
			for (const fromEnd of fromEnds) {
				const denominator = fromStart.x * fromEnd.y - fromStart.y * fromEnd.x;
				if (Math.abs(denominator) <= 0.0001) continue;
				const a = (chordX * fromEnd.y - chordY * fromEnd.x) / denominator;
				const b = (chordX * fromStart.y - chordY * fromStart.x) / denominator;
				if (a > 0.01 && b > 0.01 && a < reach && b < reach) {
					candidates.push({
						x: start.x + fromStart.x * a,
						y: start.y + fromStart.y * a
					});
				}
			}
		}
		for (const [origin, directions] of [
			[start, fromStarts],
			[end, fromEnds]
		] as const) {
			for (const direction of directions) {
				const along = Math.max(
					0,
					Math.min(reach, (worldX - origin.x) * direction.x + (worldZ - origin.y) * direction.y)
				);
				candidates.push({ x: origin.x + direction.x * along, y: origin.y + direction.y * along });
			}
		}

		if (candidates.length > 0) {
			let best = candidates[0];
			let bestDistance = Infinity;
			for (const candidate of candidates) {
				const distance = Math.hypot(worldX - candidate.x, worldZ - candidate.y);
				if (distance < bestDistance) {
					bestDistance = distance;
					best = candidate;
				}
			}
			setControlPoint(segment, best.x, best.y);
			return;
		}

		// No neighbors at all: symmetric curve via the perpendicular bisector.
		const perpX = -chordY / chordLength;
		const perpY = chordX / chordLength;
		const midX = (start.x + end.x) / 2;
		const midY = (start.y + end.y) / 2;
		const offset = (worldX - midX) * perpX + (worldZ - midY) * perpY;
		setControlPoint(segment, midX + perpX * offset, midY + perpY * offset);
	};

	// Shift-dragging near the line between two of the node's far endpoints
	// snaps the node onto it and straightens that pair — one perfectly
	// straight continuous road. Every pair of segments through the node is
	// a candidate, so it works at junctions and merge nodes too: the other
	// arms simply follow the node.
	const snapNodeStraight = (node: Node): boolean => {
		const ends: { segment: Segment; far: Node }[] = [];
		for (const segmentId of node.connectedSegments) {
			const segment = editor.graph.segments.get(segmentId);
			if (!segment) continue;
			const farId = segment.startNodeId === node.id ? segment.endNodeId : segment.startNodeId;
			const far = editor.graph.nodes.get(farId);
			if (!far) continue;
			ends.push({ segment, far });
		}
		if (ends.length < 2) return false;

		const threshold = STRAIGHT_SNAP_PX * worldPerPixel();
		let best: { x: number; y: number; pair: [Segment, Segment] } | null = null;
		let bestDistance = threshold;
		for (let i = 0; i < ends.length; i++) {
			for (let j = i + 1; j < ends.length; j++) {
				const ax = ends[i].far.x;
				const ay = ends[i].far.y;
				const dx = ends[j].far.x - ax;
				const dy = ends[j].far.y - ay;
				const lengthSq = dx * dx + dy * dy;
				if (lengthSq < 0.0001) continue;

				const t = ((node.x - ax) * dx + (node.y - ay) * dy) / lengthSq;
				if (t < 0.05 || t > 0.95) continue;
				const px = ax + dx * t;
				const py = ay + dy * t;
				const distance = Math.hypot(node.x - px, node.y - py);
				if (distance < bestDistance) {
					bestDistance = distance;
					best = { x: px, y: py, pair: [ends[i].segment, ends[j].segment] };
				}
			}
		}
		if (!best) return false;

		node.x = best.x;
		node.y = best.y;
		for (const segment of best.pair) {
			setControlPoint(segment);
			controlFrames.delete(segment.id);
		}
		return true;
	};

	// Shift-dragging a dangling end node near the extension of a road at
	// its far end snaps it onto that line and straightens the segment — a
	// perfectly straight continuation.
	const snapEndNodeToContinuation = (node: Node): boolean => {
		if (node.connectedSegments.length !== 1) return false;
		const segment = editor.graph.segments.get(node.connectedSegments[0]);
		if (!segment) return false;
		const farId = segment.startNodeId === node.id ? segment.endNodeId : segment.startNodeId;
		const far = editor.graph.nodes.get(farId);
		if (!far) return false;

		const threshold = STRAIGHT_SNAP_PX * worldPerPixel();
		let best: { x: number; y: number } | null = null;
		let bestDistance = threshold;
		for (const direction of approachDirectionsAt(segment, far)) {
			const along = (node.x - far.x) * direction.x + (node.y - far.y) * direction.y;
			if (along < 1) continue;
			const candidate = { x: far.x + direction.x * along, y: far.y + direction.y * along };
			const distance = Math.hypot(node.x - candidate.x, node.y - candidate.y);
			if (distance < bestDistance) {
				bestDistance = distance;
				best = candidate;
			}
		}
		if (!best) return false;

		node.x = best.x;
		node.y = best.y;
		setControlPoint(segment);
		controlFrames.delete(segment.id);
		return true;
	};

	// A node with exactly two segments becomes a perfect tangent point: the
	// shared tangent is the line between the two far endpoints, and each
	// segment's control sits on it at a third of its chord.
	const smoothTangentThrough = (node: Node) => {
		if (node.connectedSegments.length !== 2) return;

		const ends: { segment: Segment; far: Node }[] = [];
		for (const segmentId of node.connectedSegments) {
			const segment = editor.graph.segments.get(segmentId);
			if (!segment) return;
			const farId = segment.startNodeId === node.id ? segment.endNodeId : segment.startNodeId;
			const far = editor.graph.nodes.get(farId);
			if (!far) return;
			ends.push({ segment, far });
		}

		const dirX = ends[1].far.x - ends[0].far.x;
		const dirY = ends[1].far.y - ends[0].far.y;
		const length = Math.hypot(dirX, dirY);
		if (length < 0.0001) return;

		for (const [index, { segment, far }] of ends.entries()) {
			const sign = index === 0 ? -1 : 1;
			const chord = Math.hypot(far.x - node.x, far.y - node.y);
			const reach = chord * 0.35;
			setControlPoint(
				segment,
				node.x + (dirX / length) * sign * reach,
				node.y + (dirY / length) * sign * reach
			);
		}
	};

	// The rebuild first: it stores where joined path ends show, which the
	// selection band follows. scripts/measure-drag.ts finds a drag's rebuild
	// in its profile by this name.
	const applyChanges = () => {
		editor.rebuildRoads();
		editor.refreshSelectionVisuals();
		if (check) editor.showRefused(refused());
		editor.readout = reshaped();
	};

	// Offset distance, or the dimensions of the roads being reshaped.
	const reshaped = () => {
		if (offsetDrag && editor.currentOffsetHandle) {
			const value = Math.abs(offsetDrag.by);
			return [{ kind: 'offset' as const, value, ...editor.currentOffsetHandle.point }];
		}
		const roads =
			dragTarget?.type === 'controlPoint'
				? [dragTarget.segmentId]
				: dragTarget?.type === 'nodes' && lone()
					? (editor.graph.nodes.get([...editor.selectedNodes][0])?.connectedSegments ?? [])
					: [];
		return measureRoads(
			editor.graph,
			roads.flatMap((id) => editor.graph.segments.get(id) ?? []),
			CORNER_PX * worldPerPixel()
		);
	};

	// A drag mutates node positions cheaply on every mousemove but the rebuild
	// is heavy, so coalesce rebuilds to one per animation frame — high-frequency
	// mousemoves otherwise saturate the main thread and tank the frame rate. It
	// runs at the start of the frame, before the frame draws.
	const scene = editor.sceneManager;
	const scheduleApply = () => {
		scene.nextFrame = applyChanges;
	};
	const flushApply = () => {
		if (scene.nextFrame !== applyChanges) return;
		scene.nextFrame = null;
		applyChanges();
	};

	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0) return;
		if (event.altKey) return;

		const worldPos = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		dragStartX = worldPos.x;
		dragStartZ = worldPos.z;
		found = {
			nodes: [...editor.selectedNodes],
			segments: [...editor.selectedSegments],
			crosswalk: editor.selectedCrosswalk
		};

		// The hover highlight would go stale while dragging; selection visuals
		// take over from here. A handle pressed is in hand.
		editor.setHoveredSegment(null);
		editor.lightHandle(handleAt(worldPos.x, worldPos.z), 'active');

		// Dragging a setback handle of the selected node (Shift moves every
		// road's together). The handles sit out where each road stops short,
		// so node dragging still works at the centre.
		if (editor.selectedNodes.size === 1) {
			const handle = setbackHandleAt(editor, worldPos.x, worldPos.z);
			if (handle) {
				taperDrag = handle;
				return;
			}
		}

		const offset = editor.offsetHandleAt(worldPos.x, worldPos.z);
		if (offset) {
			const drag = beginOffsetDrag(editor, offset, worldPos.x, worldPos.z);
			offsetDrag = drag;
			// The road, and every road at an end that moves with it.
			if (drag)
				watch([
					drag.segmentId,
					...drag.ends.flatMap((end) =>
						end.free ? (editor.graph.nodes.get(end.nodeId)?.connectedSegments ?? []) : []
					)
				]);
			return;
		}

		const width = widthHandleAt(editor, worldPos.x, worldPos.z);
		if (width !== null) {
			isDragging = true;
			dragTarget = { type: 'width', ...grabWidth(editor, width, worldPos.x, worldPos.z) };
			watch(movedRoads(dragTarget));
			return;
		}

		const controlPointSegment = findControlPointAt(worldPos.x, worldPos.z);
		if (controlPointSegment) {
			isDragging = true;
			dragTarget = { type: 'controlPoint', segmentId: controlPointSegment.id };
			watch(movedRoads(dragTarget));
			return;
		}

		const { node, crosswalk, segment: pickedSegment } = pickAt(editor, worldPos.x, worldPos.z);
		if (node) {
			// A crosswalk's ring (one its road is too short to draw) is selected
			// on its own, as a crosswalk is.
			if (event.shiftKey && !node.crosswalk) {
				if (editor.selectedNodes.has(node.id)) {
					// Deselect only if this turns out to be a click, not a
					// shift+drag (which smooths the node's tangent instead).
					pendingShiftToggle = node.id;
				} else {
					editor.selectNode(node.id);
				}
			} else if (!editor.selectedNodes.has(node.id)) {
				editor.clearSelection();
				editor.selectNode(node.id);
			}
			isDragging = true;
			dragDistance = 0;
			dragTarget = { type: 'nodes' };
			captureControlFrames();
			watch(movedRoads(dragTarget));
			return;
		}

		if (crosswalk) {
			editor.selectCrosswalk(crosswalk.key);
			isDragging = true;
			dragTarget = {
				type: 'crosswalk',
				...grabCrosswalk(editor, crosswalk, worldPos.x, worldPos.z)
			};
			watch(movedRoads(dragTarget));
			return;
		}

		const segment = pickedSegment;
		if (segment) {
			if (event.shiftKey) {
				if (editor.selectedSegments.has(segment.id)) {
					editor.deselectSegment(segment.id);
					return;
				}
				editor.selectSegment(segment.id);
			} else if (!editor.selectedSegments.has(segment.id)) {
				editor.clearSelection();
				editor.selectSegment(segment.id);
			}
			isDragging = true;
			dragTarget = { type: 'segments', segmentIds: [...editor.selectedSegments] };
			watch(movedRoads(dragTarget));
			return;
		}

		if (!event.shiftKey) {
			editor.clearSelection();
		}
		marquee.begin(event.clientX, event.clientY);
	};

	const onMouseMove = (event: MouseEvent) => {
		const worldPos = editor.sceneManager.screenToWorld(event.clientX, event.clientY);

		if (taperDrag) {
			dragSetback(editor, taperDrag, worldPos.x, worldPos.z, event.shiftKey);
			return;
		}

		if (offsetDrag) {
			if (dragOffset(editor, offsetDrag, worldPos.x, worldPos.z, event.shiftKey)) scheduleApply();
			return;
		}

		if (marquee.active) {
			marquee.update(event.clientX, event.clientY);
			return;
		}

		if (!isDragging || !dragTarget) {
			editor.lightHandle(handleAt(worldPos.x, worldPos.z));
			const { node, crosswalk, segment } = pickAt(editor, worldPos.x, worldPos.z);
			editor.setHoveredNode(node?.id ?? null);
			editor.setHoveredCrosswalk(crosswalk?.key ?? null);
			// With a node selected, stay focused on it — don't light up other
			// segments on hover. Click still reselects; Esc/empty ground clears.
			editor.setHoveredSegment(editor.selectedNodes.size > 0 ? null : (segment?.id ?? null));
			return;
		}

		const dx = worldPos.x - dragStartX;
		const dz = worldPos.z - dragStartZ;

		dragDistance += Math.hypot(dx, dz);
		if (dragTarget.type === 'nodes') {
			if (dragDistance > 1) pendingShiftToggle = null;

			const { x, z } = worldPos;
			for (const nodeId of editor.selectedNodes) {
				const node = editor.graph.nodes.get(nodeId);
				// A crosswalk point its road is too short to draw holds its place.
				if (node?.crosswalk) continue;
				if (node && lone() && holdsKind(editor, node, false)) {
					const { node: destination, foot } = endpointAt(
						editor,
						{ x, y: z },
						false,
						widestAt(editor.graph, node),
						node,
						(destinations ??= drawIndex(editor))
					);
					onto = destination;
					const freed = onto || foot || event.metaKey || event.ctrlKey;
					const held = freed ? null : holdOn(node, x, z);
					const to = onto ?? foot ?? held ?? { x, y: z };
					editor.graph.anchors.set(node, { joined: onto ? onto.joined : (foot ?? held)?.join });
					[node.x, node.y] = [to.x, to.y];
				} else if (node && dragged(nodeId)) {
					node.x += dx;
					node.y += dz;
				}
			}
			restoreControlFrames();
			// Shift while dragging a single node: near the collinear line it
			// snaps onto it and straightens; otherwise a two-segment node
			// keeps the road perfectly tangent through it, both controls
			// re-solving every frame.
			if (event.shiftKey && editor.selectedNodes.size === 1) {
				const nodeId = [...editor.selectedNodes][0];
				const node = editor.graph.nodes.get(nodeId);
				if (node && !snapNodeStraight(node) && !snapEndNodeToContinuation(node)) {
					smoothTangentThrough(node);
				}
			}
			scheduleApply();
			// Taper handles ride along with a moving node.
			editor.refreshTaperHandles();
		} else if (dragTarget.type === 'crosswalk') {
			dragCrosswalk(editor, dragTarget, worldPos.x, worldPos.z);
			scheduleApply();
		} else if (dragTarget.type === 'width') {
			dragWidth(editor, dragTarget, worldPos.x, worldPos.z);
			scheduleApply();
		} else if (dragTarget.type === 'controlPoint') {
			if (event.shiftKey) {
				snapControlPoint(dragTarget.segmentId, worldPos.x, worldPos.z);
			} else {
				moveControlPoint(dragTarget.segmentId, dx, dz, 1);
			}
			scheduleApply();
		} else if (dragTarget.type === 'segments') {
			// Dragging a path moves the selected segments rigidly; curvature only
			// changes via the control-point handle. Shared endpoints move once.
			const movedNodes = new Set<string>();
			for (const segmentId of dragTarget.segmentIds) {
				const segment = editor.graph.segments.get(segmentId);
				if (!segment) continue;

				for (const nodeId of [segment.startNodeId, segment.endNodeId]) {
					if (movedNodes.has(nodeId)) continue;
					movedNodes.add(nodeId);

					// A joined end stays on what it is joined to.
					const node = editor.graph.nodes.get(nodeId);
					if (node && !node.joined) {
						node.x += dx;
						node.y += dz;
					}
				}
				if (segment.hasControlPoint) {
					moveControlPoint(segment.id, dx, dz, 1);
				}
			}
			scheduleApply();
		}

		dragStartX = worldPos.x;
		dragStartZ = worldPos.z;
	};

	const release = (event: MouseEvent) => {
		if (taperDrag) {
			editor.graph.save();
			taperDrag = null;
			return;
		}

		if (offsetDrag) {
			const { origin, by } = offsetDrag;
			if (settle() && by !== 0) editor.offsetOrigin = { width: origin.width, by: origin.by + by };
			letGo();
			return;
		}

		if (marquee.active) {
			marquee.update(event.clientX, event.clientY);
			const contents = marquee.contents();
			marquee.end();
			for (const nodeId of contents.nodeIds) {
				editor.selectNode(nodeId);
			}
			for (const segmentId of contents.segmentIds) {
				editor.selectSegment(segmentId);
			}
			return;
		}

		// A shift+click on a selected node that never turned into a drag is
		// the deselect gesture.
		if (pendingShiftToggle !== null) {
			editor.deselectNode(pendingShiftToggle);
			pendingShiftToggle = null;
		}

		if (isDragging) settle(onto);
		letGo();
	};

	// Nothing is in hand any more.
	const letGo = () => {
		isDragging = false;
		dragTarget = null;
		taperDrag = null;
		if (offsetDrag) editor.selectionRenderer.showOffsetOutline(offsetDrag.segmentId, null);
		offsetDrag = null;
		pendingShiftToggle = null;
		dragDistance = 0;
		editor.readout = [];
		onto = null;
		destinations = undefined;
		controlFrames.clear();
	};

	// Escape with a move in hand (roads, nodes, a crosswalk or a handle) ends
	// it there and puts it back as a refused one goes back, with no undo
	// step, but for the selection, which stays as it is; the button still
	// down moves nothing more.
	const cancel = () => {
		if (!isDragging && !taperDrag && !offsetDrag) return false;
		if (scene.nextFrame === applyChanges) scene.nextFrame = null;
		check = null;
		editor.showRefused([]);
		editor.putBack({
			nodes: [...editor.selectedNodes],
			segments: [...editor.selectedSegments],
			crosswalk: editor.selectedCrosswalk
		});
		editor.lightHandle(null);
		letGo();
		return true;
	};

	// A move ends kept, as one undo step, or refused and put back.
	const settle = (to: Node | null = null) => {
		if (refusedAtEnd()) {
			editor.putBack(found);
			return false;
		}
		if (to) weld(to);
		editor.graph.save();
		return true;
	};

	// The lone footpath node dragged onto another becomes it: its paths end
	// there, and one between the two goes, drawn so at once.
	const weld = (to: Node) => {
		const from = [...editor.selectedNodes][0];
		for (const id of [...(editor.graph.nodes.get(from)?.connectedSegments ?? [])]) {
			const s = editor.graph.segments.get(id);
			if (s?.startNodeId === to.id || s?.endNodeId === to.id) editor.graph.deleteSegment(id);
			else editor.graph.reattach(id, from, to.id);
		}
		editor.graph.deleteNode(from);
		editor.clearSelection();
		editor.selectNode(to.id);
		editor.rebuildRoads();
	};

	// The roads a drag reshapes: every road at a node it moves, or the one
	// whose curve is dragged.
	const movedRoads = (target: NonNullable<DragTarget>) => {
		// A crosswalk point slid (its key its node's id) takes the footpaths
		// joined to it along; a junction's crossing holds none.
		if (target.type === 'crosswalk' || target.type === 'width')
			return editor.graph.anchors.on(target.key).flatMap((end) => end.connectedSegments);
		if (target.type === 'controlPoint') return [target.segmentId];
		const nodes =
			target.type === 'nodes'
				? [...editor.selectedNodes]
				: target.segmentIds.flatMap((id) => {
						const segment = editor.graph.segments.get(id);
						return segment ? [segment.startNodeId, segment.endNodeId] : [];
					});
		return new Set(nodes.flatMap((id) => editor.graph.nodes.get(id)?.connectedSegments ?? []));
	};

	// Out of hand, a handle still under the pointer goes back to hover, and
	// so does the crosswalk under it.
	const onMouseUp = (event: MouseEvent) => {
		release(event);
		const worldPos = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		editor.lightHandle(handleAt(worldPos.x, worldPos.z));
		editor.setHoveredCrosswalk(pickAt(editor, worldPos.x, worldPos.z).crosswalk?.key ?? null);
	};

	// Double-clicking a node (≥2 arms, junctions and transitions) opens the lane
	// connector for it; a crosswalk opens its node's: a crosswalk point's on
	// its control's badge, a junction's crossing on its junction.
	const onDoubleClick = (event: MouseEvent) => {
		if (event.button !== 0) return;
		const worldPos = editor.sceneManager.screenToWorld(event.clientX, event.clientY);
		const { node, crosswalk } = pickAt(editor, worldPos.x, worldPos.z);
		if (crosswalk) openConnector(editor, crosswalk.node);
		else if (node && (node.crosswalk || node.connectedSegments.length >= 2)) {
			openConnector(editor, node.id);
		} else if (node && node.connectedSegments.length === 1) {
			// A dangling endpoint: continue its road onward with the same lanes.
			editor.continueFromNode(node.id);
		}
	};

	// Shift also changes the preview while the pointer stands still.
	const offsetModifier = (event: KeyboardEvent) => {
		if (!offsetDrag || event.key !== 'Shift' || event.repeat) return;
		const { x, y } = offsetDrag.pointer;
		if (dragOffset(editor, offsetDrag, x, y, event.shiftKey)) scheduleApply();
	};

	const onKeyDown = (event: KeyboardEvent) => {
		offsetModifier(event);
		if (event.key === 'Delete' || event.key === 'Backspace') {
			if (editor.selectedNodes.size || editor.selectedSegments.size || editor.selectedCrosswalk) {
				event.preventDefault();
				editor.deleteSelected();
			}
		} else if (event.key === 'Escape' && !event.repeat) {
			// Held down, it does no more than its first press did.
			if (!cancel()) editor.clearSelection();
		}
		// A drag whose node or road the key took away has nothing left to read.
		if (editor.readout.length) editor.readout = reshaped();
	};

	// A handle in hand, or a drag under way: what Shift does to it. Else,
	// with something selected, how to select more; and at rest, until the
	// camera was first dragged, how to.
	const hints = () => {
		const shift = (label: string) => [{ keys: ['Shift'], label }];
		if (taperDrag) return shift('Set back every road');
		if (offsetDrag) return shift('Snap to lanes and edges');
		if (dragTarget && dragDistance > 0) {
			if (dragTarget.type === 'controlPoint')
				return editor.graph.segments.has(dragTarget.segmentId) ? shift('Snap the curve') : [];
			// One node alone snaps, straight or smooth, along the roads it
			// holds; a dead end only into line with a road at its far end.
			const [id] = editor.selectedNodes;
			const node = dragTarget.type === 'nodes' && lone() ? editor.graph.nodes.get(id) : null;
			const [road, more] = (node?.connectedSegments ?? []).map((s) => editor.graph.segments.get(s));
			const far =
				road && editor.graph.nodes.get(road.startNodeId === id ? road.endNodeId : road.startNodeId);
			return more || (far && approachDirectionsAt(road, far).length) ? shift('Snap into line') : [];
		}
		// A crosswalk's ring is selected on its own: nothing adds to it.
		const ring = (id: string) => editor.graph.nodes.get(id)?.crosswalk;
		if (editor.selectedSegments.size || [...editor.selectedNodes].some((id) => !ring(id)))
			return [{ keys: ['Shift-click'], label: 'Add to the selection' }];
		return editor.cameraMoved
			? []
			: [{ keys: ['Alt-drag', 'Space-drag'], label: 'Move the camera' }];
	};

	const cleanup = () => {
		// A refused move held as the mode changes goes back.
		if (refusedAtEnd()) editor.putBack(found);
		if (scene.nextFrame === applyChanges) scene.nextFrame = null;
		letGo();
		editor.setHoveredNode(null);
		editor.setHoveredSegment(null);
		editor.setHoveredCrosswalk(null);
		editor.lightHandle(null);
		marquee.dispose();
	};

	return {
		onMouseDown,
		onMouseMove,
		onMouseUp,
		onDoubleClick,
		onKeyDown,
		onKeyUp: offsetModifier,
		hints,
		cleanup
	};
}
