# Backlog

Running list of decisions, open questions, and side-quests spawned while
building the road/junction/connector model. Lightweight on purpose — promote any
of these to GitHub issues if/when we want them tracked there.

Status key: **now** (in progress) · **next** (agreed, queued) · **later**
(parked) · **idea** (unvalidated).

## Connector tool

- **later** — Re-enabling a blocked movement is "drag the same pair again."
  Revisit if it feels unclear.
- **later** — Fallback if drag still confuses: TM:PE-style click-source-then-
  click-targets.

## Overlays (general)

- **later** — A path end joined to a crosswalk on a street too short to draw
  one meets bare asphalt but carries no loose-end marker (`loose` in
  `core/anchors.ts` reads the graph, not what was drawn).
- **next** — Apply the hover convention (blue + slight scale + grab cursor) to
  **setback handles** and any other overlay, not just connector dots.

## Junctions / geometry

- **next** — #213: break the solid centerline at a node when a connection
  actually crosses the opposing flow (it's functionally an intersection there).
  Check first whether the line cutting in `road-model/node.ts` already does
  this; no test covers it.
- **later** — #214: converting a lane type live (e.g. sidewalk→road to draw a
  slip lane) didn't regenerate crosswalks / fully recompute. Check first
  whether it still happens: lane edits now go through the same rebuild as a
  fresh load, and no test covers it.

- **later** — The diagonal avenue's 5–6-arm crossings render as big asphalt
  blobs; they really want traffic circles.
- **later** — Materials: a per-junction paving override from a menu. Today a
  junction is paved in the material that carries the most car-lane width
  across its arms.

## Known drawing bugs

Each is left out of `bun run test:jitter` (the `KNOWN` and `WALKS` lists in
`unit/jitter.ts`) or was found by review; fixing one means dropping its
exclusion.

- **later** — `junction-materials`: with `tee` nudged south, or `tee-e` or
  `tee-w` nudged north, the lines of `tee-west` and `tee-east` cross `tee`'s.
- **later** — Neighbourhood example, its spread sample of nodes moved 5 m
  west: at `node-94`, where the collector's turn pocket meets the north-south
  arterial, the arterial's lines either side (`segment-391`, `segment-393`)
  cross the junction's.
- **later** — `tight-junction`: with `b` or `c` moved 5 m north or south, the
  merged junction's own lines cross.
- **later** — `tight-bend`: with `a` or `b` moved toward the other, tightening
  the hairpin, the sidewalk on the inside of the fold lies over the far lanes
  and their paint.
- **later** — Bends sharper than about 155° make the two roads overlap: the
  bend setback stops growing at `TAPER.SHARPEST`.
- **later** — `offset`, its junction walked into its neighbour: nearing the
  merge, sidewalk runs over asphalt and `w1j1`'s lines cross `j1`'s; in the
  last 1.5 m before `j1` and `j2` draw as one, their corner sidewalks lie over
  each other.
- **later** — `off-ramp`, its junction walked toward its neighbour: one frame
  paints on grass.
- **later** — A few attached ramps whose curve is pulled across or behind the
  host road connect to a worse lane than before the one-pass `PlaceBuilder`.
- **later** — Two legs attached at a road's two edges that part at under
  about 10° leave a thin wedge of ground between them at the node, which the
  crack rule reads as a crack (`unit/road-model.test.ts` parts them wider).
- **later** — A footpath shifted off its line (the offset handle) can sit
  clear of its node's joint.
- **later** — A 1 m footpath's two joints report double cover.
- **later** — After a road's lanes are changed from footpath to car or back,
  leaving two nodes at one place, the footpath node cannot be picked by its
  ring.
- **later** — A crosswalk on a road too short to hold one is not drawn, and
  the footpath ends joined to it rest at its stored place; one hidden because
  a wide path joined it on a short road still refuses a new one placed near
  it.
- **later** — A footpath makes crosswalks where it crosses a road's line, not
  its roadway: one that grazes a roadway and comes back makes two, and one
  crossing a roadway without crossing the line (a road with one very wide
  sidewalk) makes none. One drawn slanting to the far end of a crosswalk
  makes a second where it crosses the line. One curving back across within
  a crosswalk's depth shares the one crosswalk and leaves its return leg
  lying across the asphalt.
- **later** — A two-way crosswalk within 2.5 m of a free road end gets one
  stop line, and one drawn at the nearest room to a junction has its stop
  line reach 25 cm past the road's end.
- **later** — On a road whose lane directions interleave, a crosswalk's stop
  bar spans the lanes between the outermost approaching ones; a lane stored
  as running both ways gets none.
- **later** — With a street's body and its crosswalk both selected, dragging
  the crosswalk's band slides the crosswalk and leaves the street.
- **later** — A footpath node already on one crosswalk's end takes the click
  meant for a nearer end of another crosswalk 2 m away.
- **later** — Near a junction the Crosswalk tool's preview shows where the
  pointer is, and the stripes land at the nearest room. The preview is a
  ring, and it does not outline a band it hovers.
- **later** — A street's curve or offset handle lying inside a crosswalk's
  band takes the press while the hover shows the band.
- **later** — A crosswalk dragged onto or within a metre of another leaves the
  second with little or no area of its own to click.
- **later** — Zoomed far out, the ring of a path end joined to a crosswalk
  covers its band and takes every click on it; and where a street's own
  node is the nearest ring, a press on the joined end's ring over the
  stripes takes the crosswalk.
- **later** — Two crosswalks stored at the same place on one road (one
  dragged to where it can last be drawn, at a road end where a wider one was
  asked for) share one drawn answer (`crosswalkKey` is road and place, not
  node), so the wider one's joined ends and depth read the other's.
- **later** — A paste whose copied crosswalk then moves (deepened by a
  wider path its end snapped onto, or near a road's end with the copy laid
  across a street close by) moves the snapped path node after the paste
  has joined crossings, so the node's other paths can cross nearby paths
  unjoined.
- **later** — The paste preview lays the copy without its junction edits, so
  near a junction whose setbacks were shortened a copied crosswalk shows
  elsewhere in the preview than where the paste lays it.
- **later** — Copying a road with one attached at its edge drops the
  attachment (`sides`, not carried by `mapJunction`), so the copy draws the
  two roads meeting there instead, and on a street attached at a slant a
  crosswalk near that end lands a few metres off.
- **later** — A footpath end joined to a road's side is copied as far along
  the road's curve as it was (`joined.t`); on a street attached at an
  edge, whose curve on the copy starts elsewhere, it lands off its place.
  Copied crosswalks are laid nearest where they were drawn (`layPaste`).
- **later** — A crosswalk on a street folded back on itself by its curve
  handle, its two halves within a road's width, can be pasted onto the
  other half (`layPaste` takes the nearest place on the copy).
- **later** — Copying mid-drag, before the next frame is drawn, takes the
  street's new ends with its crosswalk's old place, so the copy's crosswalk
  lands elsewhere along it.
- **later** — A crosswalk not yet built reads its middle at the place asked
  for but its spacing at the nearest room; one on a road too short to draw
  it jumps, when dragged, to where the road would have room.
- **later** — On a tight bend a crosswalk's stop line is laid by distance
  along the road, so on the inside of the bend it can reach into the band;
  two crosswalks far enough apart along the road can lay bands that overlap
  there (the ground they share drawn once, as the earlier one's); and on a
  hairpin a lane line can stop up to its depth short of the band.
- **later** — A footpath given a painted lane (hatching, lines) and laid
  across a street paints them over the asphalt. A footpath's joint takes the
  material of its widest footpath's widest lane only.
- **later** — A footpath drawn exactly through the node between two pieces of
  a street makes a crosswalk on each piece and leaves a short piece of path
  between them.
- **later** — A footpath drawn diagonally past a road's free end is judged by
  where its end lies beside the road's line carried on, so it can keep its
  whole length with no crosswalk, or lose its outer piece.
- **later** — A street cut right at a crosswalk sends it to the half whose
  line is nearer, which is not always the half that can draw it nearer, or
  at all.
- **later** — Shift-dragging a footpath end joined to a crosswalk leaves the
  end in place and straightens its path's curve; dragging one whose path has
  come to cross another footpath joins the two on release.
- **later** — Dragging a joined footpath end: ⌘/Ctrl frees it over open
  ground only (over a street, a crosswalk's end or a footpath node it still
  joins), and is read when the pointer moves, not when the key changes; a
  drag away and back can add an undo step and land centimetres off on a
  curve; a very wide end near a crosswalk beside a road's end flips between
  the crosswalk and the sidewalk.
- **later** — Dragging the body of a curved footpath with both ends joined
  leaves the ends and reshapes the curve.
- **later** — Two footpaths of one width and different materials welded at a
  node: the joint takes one material on release and the other after a
  reload.
- **later** — A crosswalk widened by its path can cover the stop line of
  another crosswalk a few metres away.
- **later** — A wide path drawn through an existing crosswalk beside another
  can widen it over its neighbour; a path drawn from sidewalk to sidewalk,
  leaving no piece, makes a crosswalk of the standard depth whatever its
  width; one curved stroke of a wide path crossing a street twice close
  together can lay two bands that overlap; and a new crosswalk is not
  checked against a junction's own crossings.
- **later** — A ring of footpath laid with the Circle tool across a street
  makes no crosswalks.
- **later** — The draw preview shows a whole path where the click will cut
  it at a crosswalk, and near a junction shows an end joined to a crosswalk
  at the crosswalk's stored place rather than where it is drawn.
- **later** — A path brush wider than a One-way lane snaps both sides of the
  lane to one place, so the lane cannot be crossed with it.
- **later** — Zoomed out beside a narrow ramp, the sidewalk snap can miss the
  wider road the cursor is over.
- **later** — Clicking a pending path's start a second time leaves its lone
  node in the undo history.
- **later** — Neighbourhood example, `node-16` or `node-112` moved 0.5 m
  east: the zebra from `segment-211` to `segment-212` at `node-122` breaks
  into eleven uneven bars, some a few centimetres deep; at rest it is seven
  even bars.
- **later** — Where a corner joins a road with a grass strip between its
  roadway and sidewalk to one without, the strip runs out round the corner
  and the sidewalk takes its place: on a tee of two Streets and an Avenue
  whose sidewalks are 2 m behind its 1 m strip, about 2.5 m of concrete
  halfway round, between two 2 m sidewalks (the corner is held within the
  farther sidewalk edge from the curb). Better: the ground the strip leaves
  becomes grass.
- **later** — A corner between sidewalks of different widths is paved out
  to the wider one's edge for much of its way round, not blended from one
  width to the other: on a junction of Streets with 3, 2 and 4 m sidewalks,
  the corner between the 4 and 3 m ones is 4 m wide halfway round where a
  blend gives 3.5. Holding the paving to the blended band alone leaves a
  notch where such a corner meets the wider road's sidewalk, so the blend
  needs a smooth shape of its own.
- **later** — Where a corner's sidewalk meets a road whose sidewalk has a
  grass strip on its road side, its edge against the strip steps off the
  road's own: on the example, at `node-110` where the street ends on the
  avenue, 1–2 cm at the seam and about 7 cm a metre into the junction (the
  inner edge blends the strip's width along the curb). Small, but every such
  misalignment becomes a seam to stitch once the roads are built as 3D
  meshes.
- **later** — Where a corner meets a road's own sidewalk strip at the seam,
  or a crossing's landing, the two are built from different points (the
  corner from the curb outline, the strip from the road's lane rows), and a
  wedge a few millimetres wide can stay where their edges nearly meet. No
  city a person would draw shows one, but the spike check flags some on
  stock roads at narrow angles (`stock-614`, a Street and an Avenue in line
  and a One-way lane 23° off the Avenue) and on roads lying over each other
  (`stock-237`, `random-67`). A 10 cm smoothing of each corner hid them until #72;
  smoothing the junction's corners together would cost about 75 ms of a
  street-grid drag frame. Better: build both from shared points, after #71.
  Graphs in `_archive/2026-12-02-corners-72/graphs/`.
- **later** — Where a shifted Street, a curved Avenue and a curved One-way
  lane overlap at a junction, the lane's paint starts about a metre nearer
  the junction than before #72 and its yellow line clips the Avenue's edge
  line (`random-b-846` in `_archive/2026-12-01-corners/review-72/`).
- **later** — On generated junctions where one walkway crosses the mouths of
  two or three wide roads, the probe that says which side of its curb line
  a corner's sidewalk lies on (`outwardSide` in `road-model/corners.ts`)
  can flip as a node is dragged a centimetre, so the sidewalk and its
  crossing are drawn inside the junction for that frame (`random-58`,
  `random-100`, `random-247` in
  `_archive/2026-12-02-corners-72/graphs/sol-round1/`). Issue #75.
- **later** — Where a Street is attached at the edge of another road, the
  zebra across it takes its stripes' direction from the nearest car path, so
  dragging it a centimetre can turn them and change 4.5 m² of paint
  (`two-sides-street_street_-35_0-2-0` and `-1` in
  `_archive/2026-12-02-corners-72/graphs/sol-round5/`).

## Next projects

- **later** — A rebuild where nothing changed still takes about 1.3 ms in
  `PlaceBuilder.build` on the example (2.3 ms for all of `rebuildRoads`):
  each stage's check that its inputs are unchanged walks every road, 0.74 ms
  for the 237 car roads (their drawn ends, lanes and nodes' junction edits),
  0.22 ms re-placing the 66 joined path ends, 0.09 ms for the footpaths. An
  edit counter or dirty flags on the graph would let a stage skip without
  walking it.
- **later** — Dragging a loose footpath node spends 2.4 ms a frame in
  `footJoinAt`, whose road hit test (`segmentHitAt`, `closestOnRoad`) samples
  every road's line; the build is 2.2 ms of a 7.4 ms frame.
- **idea** — Pedestrian lanes need a pass of their own: how they connect,
  end and cross does not work well yet. Until then they connect only where
  the user makes the connection (see `docs/road-model.md`, attached roads).
- **idea** — The graph as plain data with one change counter instead of
  Svelte rune classes. Only the lane panel and one toolbar button need the
  reactivity, tests fake the graph with casts, and the example city has to be
  rebuilt by a script that drives a browser.
- **idea** — Before cities are stored for other people: migrate a city of an
  older schema version instead of dropping it, and make saving asynchronous
  (about twenty call sites assume it is instant).
- **idea** — Curb and boundary ownership in the description, for 3D: which
  edges are real curbs and which are only where a surface was sliced.
- **idea** — A lane graph for vehicles. Lane paths through nodes are in the
  description, tied to their connections, but nothing joins them with the
  roads' lanes into one network, and two-way lanes have no path across a
  two-road node.
- **later** — A footpath end joined to a street's side near a junction lies on
  the street's line carried on, where its sidewalk has already turned the
  corner (`sidewalkAt` reads the graph's line, not the built corner).
- **later** — A hand-edited city whose path end names a car road as its
  crosswalk keeps that join, and one listing two nodes under one id indexes
  the dropped one's attachments (`fromJSON` in `core/graph.svelte.ts`).
- **later** — A street reversed in place keeps its joined footpath ends'
  stored side and place along it, so they jump to the other sidewalk and the
  other end's side of the street.
