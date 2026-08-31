import { rad } from "../lib/geo.js";

const MAX_LAT = 85.0511287798066;

export function lonLatToTile(lon: number, lat: number, z: number): { x: number; y: number } {
  const clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(
    ((1 - Math.log(Math.tan(rad(clamped)) + 1 / Math.cos(rad(clamped))) / Math.PI) / 2) * n,
  );
  return { x: clampTile(x, n), y: clampTile(y, n) };
}

function clampTile(v: number, n: number): number {
  return Math.max(0, Math.min(n - 1, v));
}

export function tileBounds(z: number, x: number, y: number): [number, number, number, number] {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const north = tileLat(y, n);
  const south = tileLat(y + 1, n);
  return [west, south, east, north];
}

function tileLat(y: number, n: number): number {
  const t = Math.PI * (1 - (2 * y) / n);
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(t) - Math.exp(-t)));
}

export function quadkey(z: number, x: number, y: number): string {
  let key = "";
  for (let i = z; i > 0; i--) {
    let digit = 0;
    const mask = 1 << (i - 1);
    if ((x & mask) !== 0) digit += 1;
    if ((y & mask) !== 0) digit += 2;
    key += String(digit);
  }
  return key;
}

/** Ground resolution in metres per pixel for a 512 px tile. */
export function metresPerPixel(lat: number, z: number, tileSize = 512): number {
  return (156543.03392804097 * Math.cos(rad(lat)) * 256) / (tileSize * 2 ** z);
}

export interface TileArgs {
  mode: "point" | "tile" | "coverage";
  lon?: number;
  lat?: number;
  z?: number;
  x?: number;
  y?: number;
  bbox?: number[];
  minzoom?: number;
  maxzoom?: number;
  tileSize?: number;
}

export function tileMath(args: TileArgs): string {
  const size = args.tileSize ?? 512;

  if (args.mode === "point") {
    const { lon, lat, z } = args;
    if (lon === undefined || lat === undefined || z === undefined) {
      throw new Error("`point` mode needs `lon`, `lat`, and `z`.");
    }
    const { x, y } = lonLatToTile(lon, lat, z);
    const b = tileBounds(z, x, y);
    const out = [
      `**${lon}, ${lat}** at zoom ${z}`,
      "",
      `- Tile: \`${z}/${x}/${y}\``,
      `- Tile URL path: \`/${z}/${x}/${y}.pbf\``,
      `- Quadkey: \`${quadkey(z, x, y)}\``,
      `- Tile bounds: \`[${b.map((v) => Number(v.toFixed(6))).join(", ")}]\``,
      `- Ground resolution: ${metresPerPixel(lat, z, size).toFixed(3)} m/px (${size} px tiles)`,
    ];
    if (Math.abs(lat) > MAX_LAT) {
      out.push(
        `- ⚠ Latitude ${lat} is beyond the Web Mercator limit of ±${MAX_LAT.toFixed(4)}; the tile was clamped.`,
      );
    }
    return out.join("\n");
  }

  if (args.mode === "tile") {
    const { z, x, y } = args;
    if (z === undefined || x === undefined || y === undefined) {
      throw new Error("`tile` mode needs `z`, `x`, and `y`.");
    }
    const n = 2 ** z;
    if (x < 0 || x >= n || y < 0 || y >= n) {
      throw new Error(`Tile ${z}/${x}/${y} is out of range: at zoom ${z}, x and y run 0…${n - 1}.`);
    }
    const b = tileBounds(z, x, y);
    const centreLat = (b[1] + b[3]) / 2;
    return [
      `**Tile ${z}/${x}/${y}**`,
      "",
      `- Bounds: \`[${b.map((v) => Number(v.toFixed(6))).join(", ")}]\` (west, south, east, north)`,
      `- Centre: \`${((b[0] + b[2]) / 2).toFixed(6)}, ${centreLat.toFixed(6)}\``,
      `- Quadkey: \`${quadkey(z, x, y)}\``,
      `- Ground resolution: ${metresPerPixel(centreLat, z, size).toFixed(3)} m/px`,
      `- Parent: \`${z - 1}/${x >> 1}/${y >> 1}\``,
      `- Children: \`${z + 1}/${x * 2}/${y * 2}\`, \`${z + 1}/${x * 2 + 1}/${y * 2}\`, \`${z + 1}/${x * 2}/${y * 2 + 1}\`, \`${z + 1}/${x * 2 + 1}/${y * 2 + 1}\``,
    ].join("\n");
  }

  // coverage
  const { bbox } = args;
  if (!bbox || bbox.length !== 4) throw new Error("`coverage` mode needs a `bbox` of [west, south, east, north].");
  const minzoom = args.minzoom ?? 0;
  const maxzoom = args.maxzoom ?? 14;
  if (maxzoom < minzoom) throw new Error("`maxzoom` must be at least `minzoom`.");
  if (maxzoom > 22) throw new Error("`maxzoom` above 22 would produce an unusable count.");

  const rows: string[] = ["| zoom | x range | y range | tiles |", "| --- | --- | --- | --- |"];
  let total = 0;
  for (let z = minzoom; z <= maxzoom; z++) {
    const tl = lonLatToTile(bbox[0], bbox[3], z);
    const br = lonLatToTile(bbox[2], bbox[1], z);
    const nx = Math.abs(br.x - tl.x) + 1;
    const ny = Math.abs(br.y - tl.y) + 1;
    const count = nx * ny;
    total += count;
    rows.push(
      `| ${z} | ${Math.min(tl.x, br.x)}–${Math.max(tl.x, br.x)} | ${Math.min(tl.y, br.y)}–${Math.max(tl.y, br.y)} | ${count.toLocaleString("en-GB")} |`,
    );
  }

  const lines = [
    `**Tile coverage for \`[${bbox.join(", ")}]\`, z${minzoom}–z${maxzoom}**`,
    "",
    ...rows,
    "",
    `Total: **${total.toLocaleString("en-GB")} tiles**.`,
  ];
  if (total > 500_000) {
    lines.push("");
    lines.push(
      `⚠ At roughly 20 KB per vector tile that is on the order of ${((total * 20_000) / 1e9).toFixed(1)} GB. Consider capping maxzoom or clipping the extent.`,
    );
  }
  return lines.join("\n");
}
