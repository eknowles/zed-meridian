import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { displayPath, readJson, resolveInProject } from "../lib/files.js";
import type { Feature } from "../lib/geo.js";

type Severity = "error" | "warning" | "info";

interface Finding {
  severity: Severity;
  where: string;
  message: string;
}

/**
 * Paint and layout properties in the MapLibre style spec are namespaced by
 * layer type, so a prefix table catches misplaced properties without shipping
 * the whole spec.
 */
const PREFIXES: Record<string, string[]> = {
  background: ["background-"],
  fill: ["fill-"],
  line: ["line-"],
  symbol: ["text-", "icon-", "symbol-"],
  circle: ["circle-"],
  heatmap: ["heatmap-"],
  "fill-extrusion": ["fill-extrusion-"],
  raster: ["raster-"],
  hillshade: ["hillshade-"],
  "color-relief": ["color-relief-"],
  sky: ["sky-", "atmosphere-", "horizon-"],
};

const SOURCELESS = new Set(["background", "sky"]);
const UNIVERSAL_LAYOUT = new Set(["visibility"]);

export interface StyleLintArgs {
  path: string;
  checkData?: boolean;
}

export async function maplibreStyleLint(args: StyleLintArgs): Promise<string> {
  const { data, abs } = await readJson(args.path);
  const name = displayPath(abs);
  const f: Finding[] = [];
  const add = (severity: Severity, where: string, message: string) =>
    f.push({ severity, where, message });

  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return `**${name}** — not a style object.`;
  }
  const style = data as Record<string, any>;

  if (style.version !== 8) {
    add(
      "error",
      "$.version",
      `Style \`version\` is ${JSON.stringify(style.version)}; MapLibre requires \`8\`.`,
    );
  }

  const sources: Record<string, any> =
    style.sources && typeof style.sources === "object" ? style.sources : {};
  if (!style.sources) add("error", "$.sources", "Style has no `sources` object.");

  const layers: any[] = Array.isArray(style.layers) ? style.layers : [];
  if (!Array.isArray(style.layers)) add("error", "$.layers", "Style has no `layers` array.");

  // --- sources ---
  for (const [id, src] of Object.entries(sources)) {
    const where = `sources.${id}`;
    if (!src || typeof src !== "object") {
      add("error", where, "Source is not an object.");
      continue;
    }
    const t = src.type;
    if (typeof t !== "string") {
      add("error", where, "Source has no `type`.");
      continue;
    }
    if (t === "vector" || t === "raster" || t === "raster-dem") {
      if (!src.url && !Array.isArray(src.tiles)) {
        add("error", where, `A \`${t}\` source needs either a \`url\` (TileJSON) or a \`tiles\` array.`);
      }
      if (Array.isArray(src.tiles) && src.tiles.length === 0) {
        add("error", where, "`tiles` is an empty array.");
      }
      if (src.minzoom !== undefined && src.maxzoom !== undefined && src.minzoom > src.maxzoom) {
        add("error", where, `Source \`minzoom\` (${src.minzoom}) is above \`maxzoom\` (${src.maxzoom}).`);
      }
    } else if (t === "geojson") {
      if (src.data === undefined) add("error", where, "A `geojson` source needs a `data` member.");
      if (src.cluster && layers.some((l) => l?.source === id && l?.type !== "circle" && l?.type !== "symbol")) {
        add(
          "info",
          where,
          "Clustering is on. Remember cluster features carry `point_count` and `cluster_id` instead of your own properties, so layers over this source usually need a `has`/`!has` filter pair.",
        );
      }
    } else if (t === "image" || t === "video") {
      if (!Array.isArray(src.coordinates) || src.coordinates.length !== 4) {
        add("error", where, `A \`${t}\` source needs exactly four corner \`coordinates\`.`);
      }
    }
  }

  // --- layers ---
  const seenIds = new Map<string, number>();
  const usedSources = new Set<string>();
  const needsGlyphs: string[] = [];
  const needsSprite: string[] = [];

  layers.forEach((layer, i) => {
    const where = `layers[${i}]${layer?.id ? ` (${layer.id})` : ""}`;
    if (!layer || typeof layer !== "object") {
      add("error", where, "Layer is not an object.");
      return;
    }
    if (typeof layer.id !== "string" || layer.id === "") {
      add("error", where, "Layer has no `id`.");
    } else {
      seenIds.set(layer.id, (seenIds.get(layer.id) ?? 0) + 1);
    }

    const type = layer.type;
    if (typeof type !== "string" || !(type in PREFIXES)) {
      add(
        "error",
        where,
        `Unknown layer type ${JSON.stringify(type)}. Valid types: ${Object.keys(PREFIXES).join(", ")}.`,
      );
      return;
    }

    // source wiring
    if (SOURCELESS.has(type)) {
      if (layer.source) add("warning", where, `A \`${type}\` layer must not have a \`source\`.`);
    } else if (typeof layer.source !== "string") {
      add("error", where, `A \`${type}\` layer needs a \`source\`.`);
    } else {
      usedSources.add(layer.source);
      const src = sources[layer.source];
      if (!src) {
        add(
          "error",
          where,
          `References source \`"${layer.source}"\`, which is not defined. Available: ${
            Object.keys(sources).length ? Object.keys(sources).map((s) => `"${s}"`).join(", ") : "none"
          }.`,
        );
      } else {
        if (src.type === "vector" && typeof layer["source-layer"] !== "string") {
          add(
            "error",
            where,
            "A layer over a vector source must name a `source-layer`. Without it the layer silently renders nothing.",
          );
        }
        if (src.type !== "vector" && layer["source-layer"] !== undefined) {
          add(
            "warning",
            where,
            `\`source-layer\` is set but the source is \`${src.type}\`, where it has no meaning and is ignored.`,
          );
        }
        const compatible = geometryCompatible(type, src.type);
        if (compatible === false) {
          add("error", where, `A \`${type}\` layer cannot render a \`${src.type}\` source.`);
        }
      }
    }

    // zoom range
    const { minzoom, maxzoom } = layer;
    if (typeof minzoom === "number" && typeof maxzoom === "number" && minzoom >= maxzoom) {
      add(
        "error",
        where,
        `\`minzoom\` (${minzoom}) is not below \`maxzoom\` (${maxzoom}), so this layer never renders.`,
      );
    }
    for (const [k, v] of [["minzoom", minzoom], ["maxzoom", maxzoom]] as const) {
      if (v !== undefined && (typeof v !== "number" || v < 0 || v > 24)) {
        add("error", where, `\`${k}\` must be a number between 0 and 24, got ${JSON.stringify(v)}.`);
      }
    }

    // paint / layout namespacing
    const prefixes = PREFIXES[type];
    for (const bucket of ["paint", "layout"] as const) {
      const obj = layer[bucket];
      if (obj === undefined) continue;
      if (typeof obj !== "object" || obj === null) {
        add("error", where, `\`${bucket}\` is not an object.`);
        continue;
      }
      for (const key of Object.keys(obj)) {
        if (bucket === "layout" && UNIVERSAL_LAYOUT.has(key)) continue;
        if (!prefixes.some((p) => key.startsWith(p))) {
          add(
            "error",
            where,
            `\`${bucket}.${key}\` is not a property of a \`${type}\` layer (its properties start with ${prefixes
              .map((p) => `\`${p}\``)
              .join(" or ")}). MapLibre ignores it silently.`,
          );
        }
      }
    }

    if (layer.layout?.visibility === "none") {
      add("info", where, "Layer is hidden (`layout.visibility: none`).");
    }

    if (type === "symbol") {
      if (layer.layout?.["text-field"] !== undefined) needsGlyphs.push(layer.id ?? `layers[${i}]`);
      if (layer.layout?.["icon-image"] !== undefined) needsSprite.push(layer.id ?? `layers[${i}]`);
    }

    // legacy filter syntax
    if (Array.isArray(layer.filter) && isLegacyFilter(layer.filter)) {
      add(
        "info",
        where,
        `Uses the legacy filter syntax (\`${JSON.stringify(layer.filter).slice(0, 60)}\`). It still works, but expression syntax composes better and is the only form supported in \`paint\`.`,
      );
    }
  });

  for (const [id, count] of seenIds) {
    if (count > 1) {
      add("error", `layers`, `Layer id \`"${id}"\` is used ${count} times. Ids must be unique.`);
    }
  }

  // --- top-level resources ---
  if (needsGlyphs.length && typeof style.glyphs !== "string") {
    add(
      "error",
      "$.glyphs",
      `No \`glyphs\` URL, but ${needsGlyphs.length} symbol layer${needsGlyphs.length === 1 ? "" : "s"} set \`text-field\` (${needsGlyphs.join(", ")}). Labels will not draw.`,
    );
  }
  if (needsSprite.length && typeof style.sprite !== "string" && !Array.isArray(style.sprite)) {
    add(
      "error",
      "$.sprite",
      `No \`sprite\`, but ${needsSprite.length} symbol layer${needsSprite.length === 1 ? "" : "s"} set \`icon-image\` (${needsSprite.join(", ")}). Icons will not draw.`,
    );
  }

  for (const id of Object.keys(sources)) {
    if (!usedSources.has(id)) {
      add(
        "warning",
        `sources.${id}`,
        "Source is declared but no layer uses it. MapLibre will still fetch its TileJSON or data.",
      );
    }
  }

  if (style.center !== undefined) {
    const c = style.center;
    if (!Array.isArray(c) || c.length < 2 || Math.abs(c[1]) > 90 || Math.abs(c[0]) > 180) {
      add(
        "error",
        "$.center",
        `\`center\` must be [lon, lat] within ±180 / ±90, got ${JSON.stringify(c)}. A swapped pair is the usual cause.`,
      );
    }
  }

  // --- cross-check property references against local GeoJSON ---
  if (args.checkData !== false) {
    const styleDir = dirname(abs);
    for (const [id, src] of Object.entries(sources)) {
      if (src?.type !== "geojson" || typeof src.data !== "string") continue;
      if (/^https?:/i.test(src.data)) continue;
      let keys: Set<string>;
      try {
        keys = await propertyKeysOf(resolve(styleDir, src.data), abs);
      } catch (err) {
        add(
          "warning",
          `sources.${id}.data`,
          `Could not read \`${src.data}\` to cross-check property references: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        continue;
      }
      const consumers = layers.filter((l) => l?.source === id);
      for (const layer of consumers) {
        const refs = new Set<string>();
        collectPropertyRefs(layer.filter, refs);
        collectPropertyRefs(layer.paint, refs);
        collectPropertyRefs(layer.layout, refs);
        const missing = [...refs].filter((k) => !keys.has(k));
        if (missing.length) {
          add(
            "error",
            `layers (${layer.id})`,
            `References ${missing.map((m) => `\`${m}\``).join(", ")}, which ${
              missing.length === 1 ? "is" : "are"
            } not a property in \`${src.data}\`. Available: ${
              [...keys].slice(0, 12).map((k) => `\`${k}\``).join(", ") || "none"
            }${keys.size > 12 ? ", …" : ""}.`,
          );
        }
      }
    }
  }

  return render(name, layers.length, Object.keys(sources).length, f);
}

function geometryCompatible(layerType: string, sourceType: string): boolean | null {
  const rasterish = new Set(["raster", "raster-dem", "image", "video"]);
  const vectorish = new Set(["vector", "geojson"]);
  if (layerType === "raster") return rasterish.has(sourceType) ? true : false;
  if (layerType === "hillshade" || layerType === "color-relief") {
    return sourceType === "raster-dem" ? true : false;
  }
  if (["fill", "line", "symbol", "circle", "heatmap", "fill-extrusion"].includes(layerType)) {
    return vectorish.has(sourceType) ? true : false;
  }
  return null;
}

function isLegacyFilter(filter: unknown[]): boolean {
  const head = filter[0];
  if (typeof head !== "string") return false;
  const legacyOnly = new Set(["!has", "none"]);
  if (legacyOnly.has(head)) return true;
  // ["==", "key", value] — a bare string in position 1 is the legacy form;
  // the expression form uses ["==", ["get", "key"], value].
  if (["==", "!=", ">", ">=", "<", "<=", "in", "has"].includes(head)) {
    return typeof filter[1] === "string";
  }
  if (["all", "any"].includes(head)) {
    return filter.slice(1).some((c) => Array.isArray(c) && isLegacyFilter(c));
  }
  return false;
}

/** Collect every property name reachable through `get` / `has` in an expression tree. */
function collectPropertyRefs(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    const head = node[0];
    if ((head === "get" || head === "has") && typeof node[1] === "string" && node.length === 2) {
      out.add(node[1]);
    }
    // Legacy filter form: ["==", "key", value]
    if (
      typeof head === "string" &&
      ["==", "!=", ">", ">=", "<", "<=", "in", "has", "!has"].includes(head) &&
      typeof node[1] === "string"
    ) {
      out.add(node[1]);
    }
    for (const child of node) collectPropertyRefs(child, out);
    return;
  }
  if (node && typeof node === "object") {
    for (const v of Object.values(node)) collectPropertyRefs(v, out);
  }
}

async function propertyKeysOf(dataPath: string, styleAbs: string): Promise<Set<string>> {
  const abs = resolveInProject(dataPath);
  const text = await readFile(abs, "utf8");
  const parsed = JSON.parse(text);
  const keys = new Set<string>();
  const feats: Feature[] =
    parsed?.type === "FeatureCollection" && Array.isArray(parsed.features)
      ? parsed.features
      : parsed?.type === "Feature"
        ? [parsed]
        : [];
  for (const feat of feats) {
    if (feat?.properties && typeof feat.properties === "object") {
      for (const k of Object.keys(feat.properties)) keys.add(k);
    }
  }
  void styleAbs;
  return keys;
}

function render(name: string, layerCount: number, sourceCount: number, findings: Finding[]): string {
  const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;

  const lines = [
    `# ${name}`,
    `${layerCount} layer${layerCount === 1 ? "" : "s"} over ${sourceCount} source${sourceCount === 1 ? "" : "s"}`,
    "",
  ];

  if (!findings.length) {
    lines.push("No issues found.");
    return lines.join("\n");
  }

  lines.push(
    `**${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}**, ${
      findings.length - errors - warnings
    } note${findings.length - errors - warnings === 1 ? "" : "s"}.`,
  );
  lines.push("");
  const icon = { error: "✗", warning: "!", info: "·" } as const;
  for (const f of findings) {
    lines.push(`- ${icon[f.severity]} \`${f.where}\` — ${f.message}`);
  }
  return lines.join("\n");
}
