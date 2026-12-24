# Whole-block drags (#124)

Median full-detail road redraws per second on the same machine, comparing the cleanup build (`01e4ea1`) with the combined editor and geometry changes.

| Selection                     | Cleanup | Combined |
| ----------------------------- | ------: | -------: |
| Busiest junction              |    39.0 |     60.1 |
| One block                     |    24.7 |     60.9 |
| Ten junctions                 |    15.3 |     47.3 |
| Street grid                   |     9.2 |     30.0 |
| Paris, Étoile (27 nodes)      |     7.5 |     20.5 |
| New York, Flatiron (15 nodes) |    15.3 |     35.7 |

The test browser ran at about 60 Hz, so the first two cases hit its ceiling. The larger selections still fell well short of the 100 redraws/s goal.

## Moves in a large town

An edit works out again only the junctions near it, and copies the rest of the last result. `ALTERED` and `VIEW` in `src/lib/core/place.ts` say how near. Adding, removing or reattaching a road and undo work out the whole town.

The flat map is drawn in one pass per layer of paint, however many streets it holds (`src/lib/rendering/flat-layers.ts`).

In an imported town of 3,335 roads one step of the busiest junction went from 78 to 25 ms with both, as `?stats` counts it in Chromium at 1280 × 720. The neighbourhood went from 1,183 draw calls to 21.

## Repeat the neighbourhood measurements

Start a production preview with `bun run build && bun run preview`. In another terminal run `bun scripts/measure-drag.ts --sustained`. Omit the flag to profile the cost of individual moves in milliseconds.

Each run drags one pixel per animation frame, reversing every 16 pixels. After eight warm-up moves, the script times 40 moves using elapsed wall time. It checks that each move rebuilds roads and junctions and advances the renderer frame count. The result is the median of three runs in Chromium at 1280 × 720.

For the comparison above, the builds alternated order between runs. The cleanup build predates the renderer counter, so the comparison also counted WebGL colour clears. Both builds produced the same final graph for every selection and Escape restored each starting graph.

The last two rows used separate city imports outside the neighbourhood script. At zoom 25/18, the Paris selection ran from pixel (325, 228) to (1030, 575) centred on `osm-368313`. The New York selection ran from (374, 144) to (904, 584) centred on `osm-42428201`. Both drags started at the viewport centre.
