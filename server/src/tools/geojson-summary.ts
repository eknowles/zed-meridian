import {
  areaM2,
  bboxOf,
  centroidOf,
  decimalPlaces,
  formatArea,
  formatLength,
  lengthM,
  positions,
  unionBBox,
  type BBox,
  type Feature,
  type Geometry,
} from "../lib/geo.js";
import { displayPath, readJson } from "../lib/files.js";

interface PropStat {
  present: number;
  types: Map<string, number>;
  nulls: number;
  distinct: Set<string>;
  distinctOverflow: boolean;
  min?: number;
  max?: number;
  examples: string[];
}

const DISTINCT_CAP = 50;

export interface SummaryArgs {
  path: string;
  propertyDetail?: boolean;
}

export async function geojsonSummary(args: SummaryArgs): Promise<string> {
  const { data, abs, bytes } = await readJson(args.path);
  const name = displayPath(abs);

  const features = extractFeatures(data);
  if (features === null) {
    return `**${name}** — not a GeoJSON FeatureCollection, Feature, or geometry.`;
  }

  const typeCounts = new Map<string, number>();
  let bbox: BBox | null = null;
  let vertices = 0;
  let totalArea = 0;
  let totalLength = 0;
  let maxPrecision = 0;
  let nullGeoms = 0;
  let biggest: { index: number; vertices: number } | null = null;

  features.forEach((f, i) => {
    const g = f.geometry;
    if (!g) {
      nullGeoms++;
      return;
    }
    typeCounts.set(g.type, (typeCounts.get(g.type) ?? 0) + 1);
    bbox = unionBBox(bbox, bboxOf(g));

    let v = 0;
    for (const p of positions(g)) {
      v++;
      if (Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number") {
        maxPrecision = Math.max(maxPrecision, decimalPlaces(p[0]), decimalPlaces(p[1]));
      }
    }
    vertices += v;
    if (!biggest || v > biggest.vertices) biggest = { index: i, vertices: v };

    if (g.type === "Polygon" || g.type === "MultiPolygon") totalArea += areaM2(g);
    if (g.type === "LineString" || g.type === "MultiLineString") totalLength += lengthM(g);
  });

  const lines: string[] = [];
  lines.push(`# ${name}`);
  lines.push("");
  lines.push("## Shape");
  lines.push(`- Features: **${features.length}**${nullGeoms ? ` (${nullGeoms} with null geometry)` : ""}`);
  lines.push(`- Vertices: **${vertices.toLocaleString("en-GB")}**`);
  lines.push(`- File size: ${(bytes / 1024).toFixed(1)} KB`);
  if (typeCounts.size) {
    const hist = [...typeCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([t, c]) => `${t} ×${c}`)
      .join(", ");
    lines.push(`- Geometry types: ${hist}`);
  }
  if (typeCounts.size > 1) {
    lines.push(
      `- ⚠ Mixed geometry types. A single MapLibre layer renders one geometry family, so this needs either a filter per layer or splitting.`,
    );
  }

  lines.push("");
  lines.push("## Extent");
  if (bbox) {
    const b = bbox as BBox;
    lines.push(`- bbox: \`[${b.map((v) => Number(v.toFixed(6))).join(", ")}]\``);
    const c = centroidOf({
      type: "MultiPoint",
      coordinates: [
        [b[0], b[1]],
        [b[2], b[3]],
      ],
    } as Geometry);
    if (c) lines.push(`- Centre: \`${c[0].toFixed(6)}, ${c[1].toFixed(6)}\` (lon, lat)`);
    lines.push(`- Span: ${Number((b[2] - b[0]).toFixed(4))}° lon × ${Number((b[3] - b[1]).toFixed(4))}° lat`);
    lines.push(`- Suggested MapLibre \`fitBounds\`: \`[[${b[0]}, ${b[1]}], [${b[2]}, ${b[3]}]]\``);
  } else {
    lines.push("- No usable coordinates found.");
  }
  if (totalArea > 0) lines.push(`- Total polygon area: ${formatArea(totalArea)}`);
  if (totalLength > 0) lines.push(`- Total line length: ${formatLength(totalLength)}`);
  if (maxPrecision > 0) lines.push(`- Coordinate precision: up to ${maxPrecision} decimal places`);
  if (biggest) {
    const b = biggest as { index: number; vertices: number };
    if (b.vertices > 1000) {
      lines.push(
        `- Heaviest feature: index ${b.index} with ${b.vertices.toLocaleString("en-GB")} vertices — a candidate for simplification.`,
      );
    }
  }

  // Property profile
  const stats = profileProperties(features);
  if (stats.size) {
    lines.push("");
    lines.push("## Properties");
    lines.push("");
    lines.push("| key | present | types | distinct | range / examples |");
    lines.push("| --- | --- | --- | --- | --- |");
    const sorted = [...stats.entries()].sort((a, b) => b[1].present - a[1].present);
    for (const [key, s] of sorted) {
      const types = [...s.types.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([t]) => t)
        .join(", ");
      const distinct = s.distinctOverflow ? `${DISTINCT_CAP}+` : String(s.distinct.size);
      let detail = "";
      if (s.min !== undefined && s.max !== undefined) {
        detail = `${Number(s.min.toFixed(4))} … ${Number(s.max.toFixed(4))}`;
      } else if (s.examples.length) {
        detail = [...new Set(s.examples)]
          .slice(0, 3)
          .map((e) => `\`${truncate(e, 24)}\``)
          .join(", ");
      }
      const coverage =
        s.present === features.length ? `${s.present}` : `${s.present}/${features.length}`;
      lines.push(`| \`${key}\` | ${coverage} | ${types} | ${distinct} | ${detail} |`);
    }

    const partial = sorted.filter(([, s]) => s.present < features.length);
    if (partial.length) {
      lines.push("");
      lines.push(
        `⚠ ${partial.length} key${partial.length === 1 ? " is" : "s are"} present on only some features: ${partial
          .map(([k]) => `\`${k}\``)
          .join(", ")}. Data-driven styling on those will fall through to the default value.`,
      );
    }
    // Below a handful of features "unique" is meaningless, and a float column
    // that happens not to repeat is not an identifier.
    const idish =
      features.length >= 4
        ? sorted.filter(
            ([, s]) =>
              !s.distinctOverflow &&
              s.distinct.size === features.length &&
              s.present === features.length &&
              !s.types.has("null"),
          )
        : [];
    if (idish.length) {
      lines.push("");
      lines.push(
        `Candidate${idish.length === 1 ? "" : "s"} for \`promoteId\` (unique across every feature): ${idish
          .map(([k]) => `\`${k}\``)
          .join(", ")}.`,
      );
    }
  }

  return lines.join("\n");
}

function extractFeatures(data: unknown): Feature[] | null {
  if (typeof data !== "object" || data === null) return null;
  const root = data as Record<string, unknown>;
  if (root.type === "FeatureCollection" && Array.isArray(root.features)) {
    return root.features.filter((f): f is Feature => !!f && typeof f === "object");
  }
  if (root.type === "Feature") return [root as unknown as Feature];
  if (typeof root.type === "string") {
    return [{ type: "Feature", geometry: root as unknown as Geometry, properties: null }];
  }
  return null;
}

function profileProperties(features: Feature[]): Map<string, PropStat> {
  const stats = new Map<string, PropStat>();
  for (const f of features) {
    const props = f?.properties;
    if (!props || typeof props !== "object") continue;
    for (const [k, v] of Object.entries(props)) {
      let s = stats.get(k);
      if (!s) {
        s = {
          present: 0,
          types: new Map(),
          nulls: 0,
          distinct: new Set(),
          distinctOverflow: false,
          examples: [],
        };
        stats.set(k, s);
      }
      s.present++;
      const t = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
      s.types.set(t, (s.types.get(t) ?? 0) + 1);
      if (v === null) {
        s.nulls++;
        continue;
      }
      if (typeof v === "number" && Number.isFinite(v)) {
        s.min = s.min === undefined ? v : Math.min(s.min, v);
        s.max = s.max === undefined ? v : Math.max(s.max, v);
      }
      const key = typeof v === "object" ? JSON.stringify(v) : String(v);
      if (!s.distinctOverflow) {
        s.distinct.add(key);
        if (s.distinct.size > DISTINCT_CAP) s.distinctOverflow = true;
      }
      if (s.examples.length < 3 && typeof v !== "object") s.examples.push(key);
    }
  }
  return stats;
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
