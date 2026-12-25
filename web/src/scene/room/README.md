# Room and table

Both originals are from Poly Haven under CC0 1.0 (`CC0-1.0.txt`). `pack.ts`
makes the files from them, with the hashes of the originals inside.

| File | Size | Content |
|---|---|---|
| `brown-photostudio-02.webp` | 147 kB | "Brown Photostudio 02" by Sergej Majboroda, all around, slightly out of focus. Backdrop, light and reflections |
| `first.webp` | 2 kB | The same at 128 px. Stands there from the first picture on, inside the script |
| `silver-oak-veneer-01.webp` | 57 kB | "Silver Oak Veneer 01" by Jenelle van Heerden, 1 m of the table top |

`bun web/src/scene/room/pack.ts DIR` takes about 6 s. It makes the pixels
that these files were packed from; in the backdrop 37 of 14 million values differ, by 1.
Bun packs WebP with other settings, so new files have other bytes.
A changed picture needs its new hash in `tools/verify/reviewed-files.tsv`.

- `room.ts` draws the backdrop. Each line of sight ends on the floor or on a round
  wall 3.6 m away, and the photograph is read in the direction of that place. So the
  floor lies still under the table when the view turns. The size of the room is an estimate.
- `table.ts` has the table, 1500 x 800 x 740 mm, the shadow of the machine in the
  light of the window and the light from its door. Both are computed at the start for
  the closed machine; taken apart, its shadow is weaker. The shadow takes the main light
  and the window's share of the photograph's light, `SHARE`.
- `bounds.ts` keeps the free camera over the table top (40 mm), within 2.7 m of its
  middle and at most 2.7 m above it. A view that the page chose may stand farther away in a narrow
  window; the walls then give way.
