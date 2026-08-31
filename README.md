# Meridian

A Zed extension that gives the agent geospatial tools: GeoJSON linting, MapLibre
style analysis, reprojection including British National Grid, and slippy-map tile
math. Everything runs locally against the files in your project.

## Why this shape

Zed's extension API is narrower than VS Code's. There is no way to render a
panel (that is still an [open RFC](https://github.com/zed-industries/zed/discussions/53403)),
and global slash commands went away with text threads. What a Zed extension
*can* do with arbitrary logic is provide a **context server** — an MCP server the
agent can call tools on. That is the surface Meridian is built on.

So the extension is two pieces:

| piece | language | job |
| --- | --- | --- |
| `src/lib.rs` | Rust → WASM | Tells Zed how to launch the server. ~120 lines. |
| `server/` | TypeScript | The actual tools, published to npm, spawned as a subprocess. |

Zed runs the WASM component only to ask for a command, then talks MCP over stdio
to whatever that command starts. Keeping the logic in Node means you can iterate
on tools without a WASM rebuild.

## Tools

**`geojson_lint`** — validates against RFC 7946 and the failure modes that
actually bite in production:

- unclosed rings, rings with fewer than four positions, self-intersections
- reversed winding order (§3.1.6), which breaks `fill-extrusion`
- latitudes outside ±90 — the `[lat, lon]` swap, caught as a hard error
- a heuristic for the *ambiguous* swap, where both values are in range but every
  longitude sits between 25° and 90°
- stale `bbox` members, which make bbox-culling consumers silently drop features
- duplicate feature ids, which break `feature-state` and `promoteId`
- legacy `crs` members, removed from the spec in 2016
- property keys present on only some features
- data beyond ±85.0511°, which cannot be tiled

**`geojson_summary`** — profiles a file before you write a style against it:
feature and vertex counts, geometry mix, extent with a paste-ready `fitBounds`,
geodesic area and length, and a per-property table with types, coverage, distinct
counts and ranges. Suggests `promoteId` candidates.

**`maplibre_style_lint`** — the blank-map-with-no-console-error checks:

- layers pointing at sources that do not exist
- vector layers missing `source-layer`
- paint or layout properties on the wrong layer type (`fill-opacity` on a `line`
  layer is ignored silently)
- `minzoom` at or above `maxzoom`
- symbol layers with `text-field` but no `glyphs`, or `icon-image` but no `sprite`
- duplicate layer ids, unused sources, a `center` written `[lat, lon]`
- **cross-file**: where a `geojson` source points at a local file, every
  `["get", …]` in that layer is checked against the properties actually present.
  This is the one that catches `"populaton"`.

**`reproject_points`** / **`reproject_file`** / **`list_crs`** — conversions
between WGS 84, Web Mercator, British National Grid, Irish Grid and Irish
Transverse Mercator, Lambert-93, UTM 32N and LAEA Europe, or any proj4/WKT string.
`reproject_file` rewrites a whole GeoJSON and drops the stale `bbox` and legacy
`crs` on the way out.

BNG uses the 7-parameter Helmert approximation — roughly 5 m across GB. The tools
say so in their own output rather than letting you find out later. Survey work
needs OSTN15.

**`tile_math`** — lon/lat → z/x/y, tile → bounds, quadkey, parent and children,
ground resolution, and tile counts to cover a bbox across a zoom range before you
commit to generating them.

**`geometry_measure`** / **`distance`** / **`point_in_polygon`** — geodesic
measurement, great-circle distance with bearing, and containment that honours
holes and distinguishes "outside the geometry" from "outside the bounding box".

## Install

```bash
cd server && npm install && npm run build
```

Then in Zed: `zed: install dev extension` and pick this directory. Zed builds the
Rust to `wasm32-wasip2` itself — you need the target once:

```bash
rustup target add wasm32-wasip2
```

While developing the server, point the extension at your local build so it skips
the npm install:

```json
{
  "context_servers": {
    "meridian": {
      "source": "extension",
      "settings": {
        "server_path": "/absolute/path/to/meridian/server/dist/index.js"
      }
    }
  }
}
```

Check it came up under the agent panel's tool list, or watch stderr — the server
logs its resolved project root on startup.

## Testing without Zed

`server/harness.mjs` drives the built server over real MCP stdio, exactly as Zed
does, across every tool and a few deliberate failure cases:

```bash
cd server && node harness.mjs ../fixtures
```

`fixtures/` holds files with known-bad geometry, a broken style, and a clean
control, so you can see the difference in output between them.

## Safety

Paths resolve against the project root and anything outside it is refused. Files
over 64 MB are rejected rather than parsed. The self-intersection check is O(n²)
and skips rings above 2000 vertices. No network access at runtime; the only
network call is the npm install on first launch.

## Known gaps

- `reproject_file` holds the whole file in memory. Fine to 64 MB, wrong approach
  beyond that — streaming would want a different parser.
- The MapLibre check uses a prefix table rather than the full style spec, so it
  catches misplaced properties but not misspelled ones within the right namespace
  (`fill-colour` passes).
- Self-intersection is brute force. A sweep-line would lift the vertex cap.
- No topology checks across features — overlaps and gaps between neighbouring
  polygons are the obvious next tool.

## Releasing

Versions are driven by [release-please](https://github.com/googleapis/release-please)
from [conventional commits](https://www.conventionalcommits.org). Land a `fix:`
for a patch, a `feat:` for a minor, a `!` or `BREAKING CHANGE:` footer for a
major; anything else (`chore:`, `refactor:`) ships without a release.

release-please keeps a PR open against `main` with the pending changelog and
version bump. Merging it tags the release and triggers the npm publish. The
extension and the server are held at the same version by the `linked-versions`
plugin, so `extension.toml`, `Cargo.toml` and `server/package.json` always agree.

Publishing to npm uses [trusted publishing](https://docs.npmjs.com/trusted-publishers/)
— OIDC, no token stored in the repo — and attaches a provenance attestation.

Getting the extension itself into Zed is a separate, manual step: open a PR
against [zed-industries/extensions](https://github.com/zed-industries/extensions)
pointing at the new tag. CI does not do that for you.

## Licence

MIT.
