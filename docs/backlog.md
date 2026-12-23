# Backlog

## Next

- Check whether opposing movements interrupt the solid centerline (#213).
- Give setback handles the connector dots’ hover feedback.
- Retest live sidewalk-to-road conversion and crosswalk placement (#214).

## Editing

- Prevent Save during a refused drag. Reopening can restore the rejected overlap.
- Refresh hover and previews when the camera or city changes under a stationary pointer.
- Resolve conflicting hits on crossing bands, road handles and nearby joined ends.
- Check marquee selection of individual crossings and crossings stranded at dead ends.
- Keep attached ends on the same physical side after reversing a street.
- Recheck joins and overlaps after pasting, welding, changing setbacks or widening a crossing.
- Detect repeated intersections between the same pair of roads and overlaps after shallow forks diverge (#89).
- Check parallel draw and paste against the same overlap limits as moves, including round caps.
- Retest Shift and modifier changes while dragging joined ends, returning to the start and cancelling a pending path.
- Review how to restore blocked turns and whether sidewalk-to-sidewalk drags should still add crossings.

## Geometry cases to reproduce

These cases predate the network rewrite. Remove corresponding exceptions in
`unit/jitter.ts` as fixes land.

| Scene or edit                                                             | Check                                                               |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `curved-y` with 45 m setbacks                                             | Floating center and edge lines (#94)                                |
| Road leaving a merged junction back over it (Palmetto Bay 3012,-2566)     | Torn outline and overlap                                            |
| Left turn onto a divided road of two nodes (US-1 at SW 152nd St)          | Default lanes lead into a U-turn, so the turn has no guides         |
| Two carriageways laid over each other from their fork on                  | One bare slab up to where they part                                 |
| `curved-y` with fixed controls and junction moved 6 m across and 8 m back | Open seam between branches                                          |
| Shorten a Y branch below 30 m, then 12 m                                  | Overlap, holes and sudden changes in reach (#89)                    |
| `tight-bend` and bends past 155°                                          | Inside sidewalk crossing other lanes                                |
| Walk the junctions together in `offset` and `off-ramp`                    | Sidewalk overlap, missing seams and paint on grass                  |
| Two attached branches less than 10° apart                                 | Gap at the junction and lane choice if a ramp bends behind its host |
| Street and avenue at 12–17°, 20° with 80 m taper, or 75° with 154 m taper | Sidewalk spikes and widening grass                                  |
| Street becoming an avenue through a 40° bend with 80 m and 40 m tapers    | Sidewalk seams at the north arm                                     |
| Curved avenue with control 15 m off axis and 59.5–60 m east taper         | Abrupt width change and grass under the sidewalk                    |
| Shift one end by 8 m over 40 m with 25 m setback, or 3–6 m over 60 m      | Excess corner paving and paint outside the road                     |
| Unequal sidewalk widths, especially across a one-way mouth                | Blend verge and concrete widths without notches                     |
| Split an arm with a crosswalk 6 m from its junction                       | Changed corner and approach length (#59)                            |
| `compact-roundabout`, a ring node dragged 5 m sideways                    | Ring lying over the leg beside it                                   |
| Neighbourhood, move node 16 or 112 east 0.5 m                             | Uneven zebra bars at node 122                                       |

Archived corner cases in `_archive/2026-12-02-corners-72/graphs/`

- Check sidewalk seams and spikes on overlapping roads (`stock-237`, `random-67`), shallow forks (`random-b-1122`, `stock-664`) and holes (`random-b-1381`).
- Check stop line overhang on skewed mouths (`stock-25-avenue-avenue-highway`, `random-b-612`).
- Drag 1 cm to reproduce flipped corner orientation (#75, `sol-round1/random-58`, `random-100`, `random-247`) and rotated zebra bars (`sol-round5/two-sides-street_street_-35_0-2-0`).
- Check line intersections in `_archive/2026-12-01-corners/review-72/random-b-846`.

## Paths and crossings

- Recheck shifted and metre-long paths, mixed-material welds after reload, and sidewalk snaps near corners or narrow ramps.
- Check shallow, returning and diagonal strokes against the visible roadway, including asymmetric sidewalks and free ends.
- Preserve path width on sidewalk-to-sidewalk strokes. Check paths wider than a one-way lane.
- Keep hidden crossings on short streets selectable and prevent duplicates. Show disconnected ends.
- Keep stripes and stop lines apart after widening, on tight bends, within 2.5 m of a free end and across interleaved or bidirectional lanes.
- Preserve crossing position and identity when splitting at a crossing, joining two edited arms or moving a crossing beyond a later split.
- Check paste positions on edge attachments and hairpins, including copies made mid-drag.
- Validate malformed references and duplicate IDs on load.

## Later

- Distinguish real curbs from mesh cuts and check shared edges through bends and tapers for 3D.
- Connect lane paths across roads, including bidirectional lanes. Consider paving overrides and circles for five- and six-arm intersections.
- Skip graph scans on unchanged frames. Evaluate asynchronous saves.
- Reserve worktree ports atomically during concurrent setup.
