import {
  areaM2,
  bboxOf,
  centroidOf,
  formatArea,
  formatLength,
  haversineM,
  lengthM,
  pointInPolygon,
  positions,
  type Geometry,
  type Position,
} from "../lib/geo.js";
import { readJson } from "../lib/files.js";

async function resolveGeometry(
  inline: Geometry | undefined,
  path: string | undefined,
): Promise<Geometry> {
  if (inline) return inline;
  if (!path) throw new Error("Provide either `geometry` or `path`.");
  const { data } = await readJson(path);
  const root = data as any;
  if (root?.type === "FeatureCollection") {
    return {
      type: "GeometryCollection",
      geometries: (root.features ?? []).map((f: any) => f?.geometry).filter(Boolean),
    };
  }
  if (root?.type === "Feature") return root.geometry;
  return root;
}

export interface MeasureArgs {
  geometry?: Geometry;
  path?: string;
}

export async function geometryMeasure(args: MeasureArgs): Promise<string> {
  const geom = await resolveGeometry(args.geometry, args.path);
  if (!geom || typeof geom.type !== "string") {
    throw new Error("Input is not a GeoJSON geometry.");
  }

  const bbox = bboxOf(geom);
  const centroid = centroidOf(geom);
  const area = areaM2(geom);
  const len = lengthM(geom);
  let vertices = 0;
  for (const _ of positions(geom)) vertices++;

  const lines = [`**${geom.type}**`, ""];
  lines.push(`- Vertices: ${vertices.toLocaleString("en-GB")}`);
  if (bbox) lines.push(`- bbox: \`[${bbox.map((v) => Number(v.toFixed(6))).join(", ")}]\``);
  if (centroid) {
    lines.push(`- Centroid: \`${centroid[0].toFixed(6)}, ${centroid[1].toFixed(6)}\` (lon, lat)`);
  }
  if (area > 0) {
    lines.push(`- Area: **${formatArea(area)}**`);
    lines.push(`  - ${(area / 10_000).toFixed(2)} ha · ${(area / 2_589_988.11).toFixed(4)} sq mi`);
  }
  if (len > 0) lines.push(`- Perimeter / length: **${formatLength(len)}**`);
  if (bbox) {
    const w = haversineM([bbox[0], (bbox[1] + bbox[3]) / 2], [bbox[2], (bbox[1] + bbox[3]) / 2]);
    const h = haversineM([bbox[0], bbox[1]], [bbox[0], bbox[3]]);
    lines.push(`- bbox span on the ground: ${formatLength(w)} × ${formatLength(h)}`);
  }
  lines.push("");
  lines.push(
    "_Areas and lengths are geodesic on a sphere of radius 6 371 008.8 m — within about 0.5 % of ellipsoidal values._",
  );
  return lines.join("\n");
}

export interface DistanceArgs {
  from: number[];
  to: number[];
}

export function distance(args: DistanceArgs): string {
  const a = args.from as Position;
  const b = args.to as Position;
  for (const [label, p] of [["from", a], ["to", b]] as const) {
    if (!Array.isArray(p) || p.length < 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) {
      throw new Error(`\`${label}\` must be [lon, lat].`);
    }
    if (Math.abs(p[1]) > 90) {
      throw new Error(
        `\`${label}\` has a latitude of ${p[1]}, outside ±90°. Positions are [lon, lat], not [lat, lon].`,
      );
    }
  }
  const m = haversineM(a, b);
  const bearing = initialBearing(a, b);
  return [
    `**${formatLength(m)}** between \`${a[0]}, ${a[1]}\` and \`${b[0]}, ${b[1]}\``,
    "",
    `- ${(m / 1609.344).toFixed(3)} miles · ${(m / 1852).toFixed(3)} nautical miles`,
    `- Initial bearing: ${bearing.toFixed(1)}° (${compass(bearing)})`,
  ].join("\n");
}

function initialBearing(a: Position, b: Position): number {
  const φ1 = (a[1] * Math.PI) / 180;
  const φ2 = (b[1] * Math.PI) / 180;
  const Δλ = ((b[0] - a[0]) * Math.PI) / 180;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function compass(deg: number): string {
  const points = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  return points[Math.round(deg / 22.5) % 16];
}

export interface ContainsArgs {
  point: number[];
  geometry?: Geometry;
  path?: string;
}

export async function contains(args: ContainsArgs): Promise<string> {
  const geom = await resolveGeometry(args.geometry, args.path);
  const p = args.point as Position;
  if (!Array.isArray(p) || p.length < 2) throw new Error("`point` must be [lon, lat].");

  if (geom.type === "GeometryCollection") {
    const hits: number[] = [];
    (geom.geometries ?? []).forEach((g, i) => {
      if ((g.type === "Polygon" || g.type === "MultiPolygon") && pointInPolygon(p, g)) hits.push(i);
    });
    return hits.length
      ? `\`${p[0]}, ${p[1]}\` falls inside ${hits.length} of ${(geom.geometries ?? []).length} geometries (indices ${hits.slice(0, 20).join(", ")}${hits.length > 20 ? ", …" : ""}).`
      : `\`${p[0]}, ${p[1]}\` falls outside every polygon in the collection.`;
  }

  if (geom.type !== "Polygon" && geom.type !== "MultiPolygon") {
    throw new Error(`Containment needs a Polygon or MultiPolygon, got ${geom.type}.`);
  }
  const inside = pointInPolygon(p, geom);
  const bbox = bboxOf(geom);
  const inBbox =
    bbox && p[0] >= bbox[0] && p[0] <= bbox[2] && p[1] >= bbox[1] && p[1] <= bbox[3];
  const lines = [
    inside
      ? `\`${p[0]}, ${p[1]}\` is **inside** the ${geom.type}.`
      : `\`${p[0]}, ${p[1]}\` is **outside** the ${geom.type}.`,
  ];
  if (!inside && inBbox) {
    lines.push("");
    lines.push("It falls within the bounding box but outside the geometry itself — or inside a hole.");
  }
  return lines.join("\n");
}
