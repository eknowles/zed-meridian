import {
  bboxOf,
  decimalPlaces,
  isClosed,
  positions,
  rings,
  segmentsCross,
  signedArea,
  unionBBox,
  type BBox,
  type Feature,
  type Geometry,
} from "../lib/geo.js";
import { displayPath, readJson } from "../lib/files.js";

type Severity = "error" | "warning" | "info";

interface Finding {
  rule: string;
  severity: Severity;
  message: string;
  where: string[];
}

const GEOMETRY_TYPES = new Set([
  "Point",
  "MultiPoint",
  "LineString",
  "MultiLineString",
  "Polygon",
  "MultiPolygon",
  "GeometryCollection",
]);

const MAX_EXAMPLES = 5;
const SELF_INTERSECT_BUDGET = 2000; // ring vertices; above this we skip the O(n²) check

class Report {
  private byRule = new Map<string, Finding>();

  add(rule: string, severity: Severity, message: string, where?: string) {
    let f = this.byRule.get(rule);
    if (!f) {
      f = { rule, severity, message, where: [] };
      this.byRule.set(rule, f);
    }
    if (where && f.where.length < MAX_EXAMPLES) f.where.push(where);
    else if (where) f.where.push("…");
  }

  count(rule: string): number {
    return this.byRule.get(rule)?.where.length ?? 0;
  }

  findings(): Finding[] {
    const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
    return [...this.byRule.values()].sort((a, b) => order[a.severity] - order[b.severity]);
  }
}

function checkGeometry(geom: Geometry | null, path: string, r: Report) {
  if (geom === null) {
    r.add("null-geometry", "info", "Feature has a null geometry.", path);
    return;
  }
  if (typeof geom !== "object" || typeof geom.type !== "string") {
    r.add("bad-geometry", "error", "Geometry is not an object with a `type` member.", path);
    return;
  }
  if (!GEOMETRY_TYPES.has(geom.type)) {
    r.add(
      "unknown-geometry-type",
      "error",
      `Unknown geometry type. RFC 7946 defines: ${[...GEOMETRY_TYPES].join(", ")}.`,
      `${path} (type: ${geom.type})`,
    );
    return;
  }

  if (geom.type === "GeometryCollection") {
    if (!Array.isArray(geom.geometries)) {
      r.add(
        "bad-geometry",
        "error",
        "GeometryCollection is missing a `geometries` array.",
        path,
      );
      return;
    }
    if (geom.geometries.length === 1) {
      r.add(
        "single-geometry-collection",
        "info",
        "GeometryCollection wraps a single geometry. RFC 7946 §3.1.8 suggests using the geometry directly.",
        path,
      );
    }
    geom.geometries.forEach((g, i) => checkGeometry(g, `${path}.geometries[${i}]`, r));
    return;
  }

  if (!Array.isArray(geom.coordinates)) {
    r.add("bad-geometry", "error", "Geometry is missing a `coordinates` array.", path);
    return;
  }

  // Positions
  let n = 0;
  let maxPrecision = 0;
  for (const p of positions(geom)) {
    n++;
    if (!Array.isArray(p) || p.length < 2) {
      r.add(
        "bad-position",
        "error",
        "A position is not an array of at least two numbers.",
        `${path} → ${JSON.stringify(p)}`,
      );
      continue;
    }
    const [x, y] = p;
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
      r.add(
        "non-finite-coordinate",
        "error",
        "A coordinate is null, NaN, Infinity, or not a number.",
        `${path} → ${JSON.stringify(p)}`,
      );
      continue;
    }
    if (Math.abs(y) > 90) {
      r.add(
        "latitude-out-of-range",
        "error",
        "Latitude is outside ±90°. The most common cause is positions written [lat, lon] instead of [lon, lat].",
        `${path} → [${x}, ${y}]`,
      );
    }
    if (Math.abs(x) > 180) {
      r.add(
        "longitude-out-of-range",
        "error",
        "Longitude is outside ±180°. Wrap it into range, or the data may be in a projected CRS rather than WGS 84.",
        `${path} → [${x}, ${y}]`,
      );
    }
    if (p.length > 3) {
      r.add(
        "position-too-long",
        "warning",
        "Position has more than three elements. RFC 7946 §3.1.1 allows only [lon, lat] or [lon, lat, altitude].",
        `${path} → ${JSON.stringify(p)}`,
      );
    }
    maxPrecision = Math.max(maxPrecision, decimalPlaces(x), decimalPlaces(y));
  }

  if (n === 0) {
    r.add("empty-geometry", "warning", "Geometry contains no positions.", path);
  }
  if (maxPrecision > 9) {
    r.add(
      "excessive-precision",
      "info",
      `Coordinates carry up to ${maxPrecision} decimal places. Seven is about 1 cm at the equator; the rest is file size.`,
      path,
    );
  }

  // Rings
  for (const { ring, role, path: rpath } of rings(geom)) {
    const full = `${path}.${rpath}`;
    if (!Array.isArray(ring)) {
      r.add("bad-ring", "error", "A polygon ring is not an array.", full);
      continue;
    }
    if (ring.length < 4) {
      r.add(
        "ring-too-short",
        "error",
        "A linear ring needs at least four positions (RFC 7946 §3.1.6), the first and last being identical.",
        `${full} (${ring.length} positions)`,
      );
      continue;
    }
    if (!isClosed(ring)) {
      r.add(
        "unclosed-ring",
        "error",
        "A linear ring does not close: its last position differs from its first.",
        full,
      );
    }

    const area = signedArea(ring);
    if (area === 0) {
      r.add("degenerate-ring", "warning", "A ring has zero area.", full);
    } else {
      const ccw = area > 0;
      if (role === "exterior" && !ccw) {
        r.add(
          "winding-order",
          "warning",
          "Exterior rings should wind counter-clockwise and interior rings clockwise (RFC 7946 §3.1.6). Some renderers, including MapLibre's fill-extrusion, get this wrong when it is reversed.",
          `${full} (exterior, clockwise)`,
        );
      } else if (role === "interior" && ccw) {
        r.add(
          "winding-order",
          "warning",
          "Exterior rings should wind counter-clockwise and interior rings clockwise (RFC 7946 §3.1.6). Some renderers, including MapLibre's fill-extrusion, get this wrong when it is reversed.",
          `${full} (interior, counter-clockwise)`,
        );
      }
    }

    let dupes = 0;
    for (let i = 1; i < ring.length; i++) {
      const a = ring[i - 1];
      const b = ring[i];
      if (a && b && a[0] === b[0] && a[1] === b[1]) dupes++;
    }
    if (dupes > 0) {
      r.add(
        "duplicate-positions",
        "info",
        "Rings contain consecutive duplicate positions, which some geometry engines treat as degenerate.",
        `${full} (${dupes})`,
      );
    }

    if (ring.length <= SELF_INTERSECT_BUDGET && selfIntersects(ring)) {
      r.add(
        "self-intersection",
        "warning",
        "A ring crosses itself. This is invalid under the Simple Features model and renders unpredictably.",
        full,
      );
    }
  }
}

function selfIntersects(ring: number[][]): boolean {
  const n = ring.length - 1; // last == first
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // adjacent through the closing point
      const a = ring[i],
        b = ring[i + 1],
        c = ring[j],
        d = ring[j + 1];
      if (a && b && c && d && segmentsCross(a, b, c, d)) return true;
    }
  }
  return false;
}

function checkDeclaredBBox(
  declared: unknown,
  computed: BBox | null,
  path: string,
  r: Report,
) {
  if (declared === undefined) return;
  if (!Array.isArray(declared) || (declared.length !== 4 && declared.length !== 6)) {
    r.add(
      "bad-bbox",
      "error",
      "`bbox` must be an array of four values (2D) or six (3D), per RFC 7946 §5.",
      path,
    );
    return;
  }
  if (!computed || declared.length !== 4) return;
  const tol = 1e-7;
  const [a, b, c, d] = declared as number[];
  const drift =
    Math.abs(a - computed[0]) > tol ||
    Math.abs(b - computed[1]) > tol ||
    Math.abs(c - computed[2]) > tol ||
    Math.abs(d - computed[3]) > tol;
  if (drift) {
    r.add(
      "stale-bbox",
      "warning",
      `Declared \`bbox\` does not match the geometry. Declared [${(declared as number[]).join(", ")}], actual [${computed.join(", ")}]. Consumers that trust bbox for culling will drop features.`,
      path,
    );
  }
}

export interface LintArgs {
  path: string;
  expectedBbox?: number[];
}

export async function geojsonLint(args: LintArgs): Promise<string> {
  const { data, abs, bytes } = await readJson(args.path);
  const r = new Report();
  const name = displayPath(abs);

  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return `**${name}** — not a GeoJSON object (the top level is ${Array.isArray(data) ? "an array" : typeof data}).`;
  }

  const root = data as Record<string, unknown>;
  if ("crs" in root) {
    r.add(
      "legacy-crs",
      "warning",
      "The `crs` member was removed in RFC 7946. GeoJSON is WGS 84 by definition; tools that honour a `crs` member are non-conformant.",
      "$",
    );
  }

  let features: Feature[] = [];
  let computed: BBox | null = null;

  if (root.type === "FeatureCollection") {
    if (!Array.isArray(root.features)) {
      return `**${name}** — FeatureCollection has no \`features\` array.`;
    }
    features = root.features as Feature[];
    features.forEach((f, i) => {
      const path = `features[${i}]`;
      if (typeof f !== "object" || f === null) {
        r.add("bad-feature", "error", "Feature is not an object.", path);
        return;
      }
      if (f.type !== "Feature") {
        r.add(
          "bad-feature",
          "error",
          'Every member of `features` must have type "Feature".',
          `${path} (type: ${String(f.type)})`,
        );
      }
      if (!("properties" in f)) {
        r.add(
          "missing-properties",
          "warning",
          "Feature has no `properties` member. RFC 7946 §3.2 requires it, even if null.",
          path,
        );
      }
      if (!("geometry" in f)) {
        r.add("bad-feature", "error", "Feature has no `geometry` member.", path);
        return;
      }
      checkGeometry(f.geometry, path, r);
      checkDeclaredBBox(f.bbox, bboxOf(f.geometry), path, r);
      computed = unionBBox(computed, bboxOf(f.geometry));
    });

    // Duplicate feature ids
    const seen = new Map<string, number>();
    features.forEach((f) => {
      if (f && (typeof f.id === "string" || typeof f.id === "number")) {
        const k = String(f.id);
        seen.set(k, (seen.get(k) ?? 0) + 1);
      }
    });
    for (const [k, c] of seen) {
      if (c > 1) {
        r.add(
          "duplicate-id",
          "warning",
          "Feature ids are not unique. MapLibre feature-state and `promoteId` both assume they are.",
          `id "${k}" ×${c}`,
        );
      }
    }

    // Property schema drift
    const keyCounts = new Map<string, number>();
    let withProps = 0;
    for (const f of features) {
      if (!f || typeof f.properties !== "object" || f.properties === null) continue;
      withProps++;
      for (const k of Object.keys(f.properties)) {
        keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
      }
    }
    if (withProps > 1) {
      for (const [k, c] of keyCounts) {
        if (c < withProps) {
          r.add(
            "inconsistent-properties",
            "info",
            "Some property keys are present on only a subset of features. Data-driven styling on those keys will fall through to the default.",
            `"${k}" on ${c}/${withProps}`,
          );
        }
      }
    }
  } else if (root.type === "Feature") {
    features = [root as unknown as Feature];
    checkGeometry((root as unknown as Feature).geometry, "$", r);
    computed = bboxOf((root as unknown as Feature).geometry);
  } else if (typeof root.type === "string" && GEOMETRY_TYPES.has(root.type)) {
    checkGeometry(root as unknown as Geometry, "$", r);
    computed = bboxOf(root as unknown as Geometry);
  } else {
    return `**${name}** — top-level \`type\` is ${JSON.stringify(root.type)}, which is not a GeoJSON type.`;
  }

  checkDeclaredBBox(root.bbox, computed, "$", r);

  // Coordinate-order sanity, reported as fact rather than guesswork.
  if (computed) {
    const c = computed as BBox;
    const swapped: BBox = [c[1], c[0], c[3], c[2]];
    // A longitude between ±25 and ±90 sits squarely in the range where most
    // populated latitudes live, so a [lat, lon] swap would still parse. Below
    // ±25 the numbers are unremarkable as longitudes and flagging them is noise.
    const minAbsX = Math.min(Math.abs(c[0]), Math.abs(c[2]));
    const maxAbsX = Math.max(Math.abs(c[0]), Math.abs(c[2]));
    const suspicious = minAbsX > 25 && maxAbsX <= 90;
    if (r.count("latitude-out-of-range") === 0 && suspicious) {
      r.add(
        "possible-coordinate-swap",
        "warning",
        `Every longitude here falls between ${minAbsX.toFixed(1)}° and ${maxAbsX.toFixed(1)}°, which is also where most populated latitudes sit — so a [lat, lon] swap would still parse. ` +
          `As written the data covers [${c.map((v) => v.toFixed(4)).join(", ")}]; swapped it would cover [${swapped.map((v) => v.toFixed(4)).join(", ")}]. ` +
          `Only one of those should look like the area you expect. Data genuinely at those longitudes (central Asia, east Africa, the Pacific) will trip this legitimately.`,
        "$",
      );
    }
    if (Math.abs(c[1]) > 85.0511 || Math.abs(c[3]) > 85.0511) {
      r.add(
        "outside-web-mercator",
        "info",
        "Data extends beyond ±85.0511°, the limit of Web Mercator. Those features cannot be tiled or shown on a standard slippy map.",
        "$",
      );
    }
    if (args.expectedBbox && args.expectedBbox.length === 4) {
      const [ex0, ey0, ex1, ey1] = args.expectedBbox;
      const outside = c[0] < ex0 || c[1] < ey0 || c[2] > ex1 || c[3] > ey1;
      if (outside) {
        r.add(
          "outside-expected-bbox",
          "error",
          `Data extends outside the expected bbox [${args.expectedBbox.join(", ")}]. Actual extent: [${c.join(", ")}].`,
          "$",
        );
      }
    }
  }

  return render(name, bytes, features.length, computed, r);
}

function render(
  name: string,
  bytes: number,
  featureCount: number,
  bbox: BBox | null,
  r: Report,
): string {
  const findings = r.findings();
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;

  const lines: string[] = [];
  lines.push(`# ${name}`);
  lines.push(
    `${featureCount} feature${featureCount === 1 ? "" : "s"} · ${(bytes / 1024).toFixed(1)} KB` +
      (bbox ? ` · extent [${bbox.map((v) => round(v)).join(", ")}]` : ""),
  );
  lines.push("");

  if (findings.length === 0) {
    lines.push("No issues found. Valid against RFC 7946.");
    return lines.join("\n");
  }

  lines.push(
    `**${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}**, ` +
      `${findings.length - errors - warnings} note${findings.length - errors - warnings === 1 ? "" : "s"}.`,
  );
  lines.push("");

  const icon = { error: "✗", warning: "!", info: "·" } as const;
  for (const f of findings) {
    lines.push(`### ${icon[f.severity]} ${f.rule}`);
    lines.push(f.message);
    const locations = f.where.filter((w) => w !== "$");
    if (locations.length) {
      const shown = locations.filter((w) => w !== "…");
      const more = locations.length - shown.length;
      lines.push("");
      lines.push(shown.map((w) => `- \`${w}\``).join("\n") + (more > 0 ? `\n- …and more` : ""));
    }
    lines.push("");
  }
  return lines.join("\n");
}

function round(v: number): string {
  return Number(v.toFixed(6)).toString();
}
