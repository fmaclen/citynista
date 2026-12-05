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

- **later** — Hover and previews (Select's hover, Split's ring, the Crosswalk
  tool's band) stay where they were when the camera zooms or pans under a
  still pointer, or another city opens from the menu, until the pointer
  moves over the map again; a click still acts on what is under it.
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

- **later** — The curved Y (`e2e/scenes/curved-y.json`) with its
  junction's setbacks dragged 45 m along each leg: a short piece of white
  edge line floats in the middle of the junction, joined to neither road.
  Master draws it too. Which lines run through a junction is #94.
- **later** — The curved Y at rest: two short pieces of its centre line
  (about 6 m and 1 m) float inside its junction, as master paints a centre
  line through any junction's mouth. Which lines run through a junction is
  #94.
- **later** — The curved Y with its node moved 6 m sideways and 8 m back
  along the trunk, the legs' control points left where they were (a drag in
  the editor carries them along and draws clean): a seam opens at the gore
  between the legs (`seam open` at j). Master draws it with the legs over
  each other.
- **later** — A cramped fork whose short leg bends across the long one, the
  two lying over each other most of their length (no room, #89): a 1 mm
  drag can move the junction's reach from 35 m to 74 m, where the contact
  dips to nothing and comes back. Master draws both frames with lines
  crossing.
- **later** — A Y whose leg ends short of where the legs part (under about
  30 m on the curved Y, `e2e/scenes/curved-y.json`): the junction reaches
  only as far as the short leg leaves room, and its paving laps over that
  leg, a few m²; under about 12 m it leaves holes. Master draws the same
  Y broken from about 30 m too (the legs over each other).
- **later** — A road shifted hard at its junction end only (8 m over a 40 m
  arm) and set back 25 m: its corner's sidewalk and grass run about 6 cm wider
  than the road's own just inside the seam. The road lays its widths along its
  end, the corner square to the curb, which slants with the shift.
- **later** — An avenue (grass strips 2 m) forking off a street at 12° to 17°:
  a sidewalk spike, or sidewalk over asphalt, in the gore between them.
- **later** — A street carrying on as an avenue through a 40° bend, a street
  ending on it from the north, the through road's tapers at 80 m and 40 m:
  the north street's sidewalk seams open, three of them (two on master).
- **later** — A street ending on a gently curved avenue (control 15 m off
  the line), the avenue's east taper between 59.5 and 60 m: the avenue's
  straight run of curb passes within centimetres of the street's curb point,
  so the corner turns in 23 cm. The street has no run to give, the blend
  falls under the street's own sidewalk and is trimmed away, and the corner
  steps from the avenue's 4 m to the street's 2 m with grass under the foot
  of the street's sidewalk. Master draws this setting clean. No junction in
  the examples or scenes reaches it.
- **later** — A straight street carrying its sidewalk across a one-way
  lane's mouth, between a 2 m sidewalk on one side and 3 m with 1 m of grass
  on the other, the taper at 60 m: the grass widens along 30 m of straight
  curb before the mouth (as on master). A sidewalk carried straight on
  blends along its whole line.
- **later** — A street forking off an avenue at 20° with the street's taper
  at 80 m: the grass widens along the 25 m of straight curb between the two
  (as on master). Roads leaving side by side report no straight run.
- **later** — An avenue meeting a street at 75°, the street's taper at its
  154 m maximum: two sidewalk spikes (master has eight open seams there).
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
  each other. The sidewalk seam rule sees the squeeze from about 51 m in:
  `j2`'s asphalt reaches `mid`'s outer sidewalk corners, so its corner
  sidewalks stop short of them; a step past the merge, `j1+j2`'s stop short
  of `w1j1`'s and `j1e1`'s, which lie over `w2j2` and `j2e2`. Their entries
  in `WALKS` (`unit/jitter.ts`) cover every frame of the walk, so another
  miss at those ends, even at rest, would pass unseen.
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
- **later** — A footpath node already on one crosswalk's end takes the click
  meant for a nearer end of another crosswalk 2 m away.
- **later** — A street's curve or offset handle lying inside a crosswalk's
  band takes the press while the hover shows the band.
- **later** — A marquee never picks a crosswalk: one goes with its street
  when the street is deleted or copied, but a crosswalk alone is selected
  only by clicking it.
- **later** — The zebra a junction draws where its corner sidewalk crosses
  the mouth of a road with no sidewalks of its own, or one attached at an
  edge (12 in the neighbourhood example), looks like a crosswalk but is not
  one: a click there selects the road or the node.
- **later** — A junction crossing whose node loses its other roads stays
  drawn at the dead end it leaves, and once switched off there (Delete) the
  connector, which a dead end does not open, cannot bring it back.
- **later** — Joining two roads at a node where each had a crossing added by
  hand leaves two crossings on the joined road stored alike (same road, end
  and sidewalks), so a click on the second selects the first and Delete
  switches off both.
- **later** — Two crosswalks keep their gap (`gapBetween`) only as they are
  placed, slid or sized: one widened afterwards by a wider footpath joined
  to it can come nearer its neighbour, a stop line then falling on the
  other's stripes, and the two jump apart by the difference on the first
  pixel of a drag of either.
- **later** — The Crosswalk tool adds a second crosswalk point where one
  already lies on a street too short to draw either: it refuses only
  crosswalks drawn.
- **later** — A crosswalk point that took the place of a junction's crossing
  is a third kind of `Road.crossings` entry (`whole` with `end`): it can lie
  up to two crosswalks' gap past where that crossing stood, beyond the
  sign's room the `signed` rule in `crossingReach` reads, so only `end`
  makes the junction's paint stop behind it whatever its approach's
  control. Folding it away wants the build to hold the gap itself.
- **later** — A junction's crossing slid far along its road, then the road
  split between the two, stays the junction's: it is drawn on the
  junction's half at the nearest place with room, and back where it was
  once the halves are joined again.
- **idea** — Retire the junction crossings added by hand in the connector
  (dragging between two sidewalk dots) in favour of the Crosswalk tool, so
  a crosswalk is added one way: about 80 lines out and a schema bump, as a
  stored one would vanish.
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
- **later** — Where roads lie over each other at a junction (`stock-237`,
  `random-67`), the spike check still flags a corner sidewalk. Ending
  corners on the roads' own points took away the one at a narrow angle
  (`stock-614`). Graphs in `_archive/2026-12-02-corners-72/graphs/`.
- **later** — On the generated graphs in
  `_archive/2026-12-02-corners-72/graphs/`, 1,693 of 2,625 break the
  sidewalk and grass seam rule. In those looked at (`random-117`,
  `random-12`, `random-119`), a walkway passes the mouth of a road with no
  sidewalk close to its own road's end, and the clearing round that mouth
  (`cleared` in `cornersOf`) takes the corner's end away. No example or
  scene has one. Since corners stopped lapping the roads, those graphs show
  10 new sidewalk spikes (`stock-160-street-avenue-highway-lane`) and 2 new
  holes where wide roads lie over each other (`random-b-1381`), against 33
  spikes, all 275 cracks and all 13 rings not simple gone.
- **later** — The same clearing on a junction a person would draw: an
  Avenue carried on as a Street, with a One-way lane leaving square between
  them (80 m arms), stops the corner on the Avenue's side 1.1 m short of its
  outer sidewalk edge, as it did before corners ended on the roads' own
  points; the sidewalk seam rule reports it. With the lane at 110° and the
  Avenue at 210°, 2.48 m short (2.43 m before). Issue #81.
- **later** — The sidewalk seam rule asks that a corner hold each of a road's
  end points, not that the two share the edge between them: on the example,
  seven corners (at `node-22`, `-103`, `-128`, `-129`, `-130`, `-143`,
  `-145`) carry an extra point on a road's end, up to 0.44 mm off the line
  between the road's points. Flat it cannot show; whether 3D meshes need the
  shared edge exactly is the owner's call.
- **later** — The sidewalk seam rule reads only a junction's corners. Where
  a node of two roads carries sidewalks across (a bend, a taper), nothing
  checks that their ends land on the roads' own points: a vertex there
  moved 3 mm passes.
- **later** — A corner's end piece can reach back past its road's end just
  outside the road's outer edge, where nothing cuts it: about 2 cm² of
  sidewalk on an Avenue shifted 4 m over 60 m at a crossroads, 52 cm² (42 cm
  long) at 6 m, and 170 cm² (27 cm long) beside the Street where a Street
  carries on as an Avenue 5° off line with a One-way lane leaving
  (`sol-round6/gen/street_avenue_lane_5_45` in
  `_archive/2026-12-02-corners-72/graphs/`). Before corners ended on the
  roads' own points each lapped further: 1,100 cm² and 890 cm² there.
- **later** — A road shifted 3 m further at one end than the other (on 60 m)
  paints outside the roads and on the sidewalk or grass at a crossroads,
  before and after corners ended on the roads' own points.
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
- **later** — A two-way road forking into two one-way legs that run on side
  by side, as a roundabout's entry and exit do (the owner's compact
  roundabout of 17 November, `_archive/2026-12-03-close-nodes/roundabout.json`):
  the legs' asphalt overlaps just past the fork
  (`double cover: e-entry and e-exit`), and the grass island between the legs
  ends in a long thin spike where they reach the ring.
- **later** — A straight-through node a few metres from a junction shortens
  that junction's reach on its road: a street T split 6 m out along one arm
  ends that arm 2.8 m from the T's node instead of 8.5 m. It draws clean, but
  the corner changes shape. (On master the merge hides this when the split is
  closer; see #59.)

## Editing

- **later** — A setback handle dragged far enough to push a crosswalk point
  along its road carries the footpaths joined to it across others
  unchecked: refusing a move (`watchCrossings` in `core/crossings.ts`) reads
  only select drags that move roads.
- **later** — ⌘S pressed while a move is held red stores the city with the
  road where it lies red, across the other road with no junction between
  them; letting go puts the screen back and shows nothing unsaved, but
  reopening the city brings the overlap back.
- **later** — Legs of one junction dragged almost onto each other are not
  refused: the junction reaches along both until they part, so two legs a
  few degrees apart become one long unmarked slab, and a junction dropped
  beside a road one of its short legs runs along grows into that road's
  junction. Refusing a moved road the move leaves with nothing drawn would
  catch the slab, but also a short leg a junction swallows at 35°; it waits
  on #89.
- **later** — Two roads leaving one node may be dragged to lie over each other
  unrefused within (hA + hB) / sin θ of it (`sharedReach` in
  `core/crossings.ts`), however far that reaches at a few degrees: two
  footpaths along each other, or one bent to leave along the other that
  parts from it and meets it again 80 m on. Excusing only the contact that
  runs on unbroken from the node would catch these.
- **later** — A footpath end dragged up beside another path, square end just
  clear of it, is not refused though its round cap (the node's joint) laps
  the other by up to half its width: refusing a move reads the paths'
  bodies, not their joints.
- **later** — Drawing or pasting a road along another of its kind leaves it
  lying over that road, joined to nothing; a move there is refused.
- **later** — `liesOver` in `core/crossings.ts` reads one road's body over
  another's as `overlapOf` in `core/setbacks.ts` does, with its own
  projection: one reading would serve both once #89 settles how far a
  junction reaches. Its `OVER_BY` has to stay above setbacks' `OVER`.
- **later** — A move is checked against the pairs of roads crossing or lying
  over each other as it began, not the places: a road already across
  another, bent to cross it again, is not refused.
- **later** — A lone footpath end welded onto another (`weld` in
  `modes/select.ts`) can move a path end narrower than its neighbour by a
  metre or two as it is redrawn, after the held move was checked, and lay it
  across another path unrefused.
- **later** — A footpath end freed from a crosswalk can narrow it, and the
  path joined to its other end then shifts as it is redrawn; a move checks
  that path only if it is joined to a road the move reshapes, so it can be
  laid across another path unrefused.

## Tooling

- **later** — Two checkouts whose `scripts/worktree-setup` runs overlap can
  both pick the same port slot before either writes its `.env`. A lock
  (`flock`, not on macOS) around the pick would close it.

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
