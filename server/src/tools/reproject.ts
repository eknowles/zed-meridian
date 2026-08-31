import { writeFile } from "node:fs/promises";
import { crsLabel, knownCrs, resolveCrs, transform } from "../lib/crs.js";
import { displayPath, readJson, resolveInProject } from "../lib/files.js";
import type { Geometry } from "../lib/geo.js";

export interface ReprojectPointsArgs {
  from: string;
  to: string;
  coordinates: number[][];
}

export async function reprojectPoints(args: ReprojectPointsArgs): Promise<string> {
  const from = resolveCrs(args.from);
  const to = resolveCrs(args.to);

  const rows = args.coordinates.map((c) => {
    if (!Array.isArray(c) || c.length < 2 || !c.every((v) => typeof v === "number" && Number.isFinite(v))) {
      return `| ${JSON.stringify(c)} | — | not a pair of finite numbers |`;
    }
    try {
      const [x, y] = transform(from, to, [c[0], c[1]]);
      return `| ${fmt(c[0])}, ${fmt(c[1])} | ${fmt(x)}, ${fmt(y)} | |`;
    } catch (err) {
      return `| ${fmt(c[0])}, ${fmt(c[1])} | — | ${err instanceof Error ? err.message : String(err)} |`;
    }
  });

  const lines = [
    `**${crsLabel(from)} → ${crsLabel(to)}**`,
    "",
    "| in | out | note |",
    "| --- | --- | --- |",
    ...rows,
  ];
  if (from === "EPSG:27700" || to === "EPSG:27700") {
    lines.push("");
    lines.push(
      "⚠ British National Grid conversion uses the 7-parameter Helmert approximation, accurate to roughly 5 m across GB. For survey-grade work you need OSTN15.",
    );
  }
  return lines.join("\n");
}

export interface ReprojectFileArgs {
  path: string;
  from: string;
  to?: string;
  output?: string;
}

/**
 * Rewrites a GeoJSON file into another CRS. Defaults to EPSG:4326 because that
 * is the only CRS RFC 7946 actually permits — the common case is data that was
 * exported in a national grid and mislabelled as GeoJSON.
 */
export async function reprojectFile(args: ReprojectFileArgs): Promise<string> {
  const to = resolveCrs(args.to ?? "EPSG:4326");
  const from = resolveCrs(args.from);
  const { data, abs } = await readJson(args.path);

  let converted = 0;
  let failed = 0;

  const mapPosition = (p: unknown): unknown => {
    if (!Array.isArray(p) || typeof p[0] !== "number" || typeof p[1] !== "number") return p;
    try {
      const [x, y] = transform(from, to, [p[0], p[1]]);
      converted++;
      return p.length > 2 ? [x, y, p[2]] : [x, y];
    } catch {
      failed++;
      return p;
    }
  };

  const walk = (coords: unknown, depth: number): unknown => {
    if (depth === 0) return mapPosition(coords);
    if (!Array.isArray(coords)) return coords;
    return coords.map((c) => walk(c, depth - 1));
  };

  const depths: Record<string, number> = {
    Point: 0,
    MultiPoint: 1,
    LineString: 1,
    Polygon: 2,
    MultiLineString: 2,
    MultiPolygon: 3,
  };

  const convertGeom = (g: Geometry | null): Geometry | null => {
    if (!g || typeof g !== "object") return g;
    if (g.type === "GeometryCollection") {
      return { ...g, geometries: (g.geometries ?? []).map((x) => convertGeom(x) as Geometry) };
    }
    const d = depths[g.type];
    if (d === undefined) return g;
    return { ...g, coordinates: walk(g.coordinates, d) };
  };

  const root = data as any;
  let out: any;
  if (root?.type === "FeatureCollection") {
    out = {
      ...root,
      features: (root.features ?? []).map((feat: any) => {
        const { bbox, ...rest } = feat ?? {};
        return { ...rest, geometry: convertGeom(feat?.geometry) };
      }),
    };
    delete out.bbox;
  } else if (root?.type === "Feature") {
    const { bbox, ...rest } = root;
    out = { ...rest, geometry: convertGeom(root.geometry) };
  } else if (root?.type && depths[root.type] !== undefined) {
    out = convertGeom(root);
  } else {
    throw new Error(`${displayPath(abs)} is not a GeoJSON Feature, FeatureCollection, or geometry.`);
  }
  if (out && typeof out === "object") delete out.crs;

  const outPath = args.output ?? defaultOutput(args.path, to);
  const outAbs = resolveInProject(outPath);
  await writeFile(outAbs, `${JSON.stringify(out, null, 2)}\n`, "utf8");

  const lines = [
    `Reprojected **${displayPath(abs)}** → **${displayPath(outAbs)}**`,
    "",
    `- ${crsLabel(from)} → ${crsLabel(to)}`,
    `- ${converted.toLocaleString("en-GB")} position${converted === 1 ? "" : "s"} converted${
      failed ? `, ${failed} left unchanged (transform failed)` : ""
    }`,
    `- Stale \`bbox\` and any legacy \`crs\` member were dropped.`,
  ];
  if (to !== "EPSG:4326") {
    lines.push("");
    lines.push(
      "⚠ RFC 7946 defines GeoJSON as WGS 84 only. A file in any other CRS is valid JSON but not valid GeoJSON, and most tools will misplace it.",
    );
  }
  return lines.join("\n");
}

function defaultOutput(path: string, to: string): string {
  const suffix = to.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  return path.replace(/\.(geo)?json$/i, "") + `.${suffix}.geojson`;
}

export function listCrs(): string {
  const lines = ["| code | name | unit |", "| --- | --- | --- |"];
  for (const { code, name, unit } of knownCrs()) {
    lines.push(`| \`${code}\` | ${name} | ${unit} |`);
  }
  lines.push("");
  lines.push("Any full proj4 or WKT string is also accepted in place of a code.");
  return lines.join("\n");
}

function fmt(n: number): string {
  return Math.abs(n) >= 1000 ? n.toFixed(3) : n.toFixed(7).replace(/0+$/, "").replace(/\.$/, "");
}
