#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { geojsonLint } from "./tools/geojson-lint.js";
import { geojsonSummary } from "./tools/geojson-summary.js";
import { maplibreStyleLint } from "./tools/maplibre-lint.js";
import { listCrs, reprojectFile, reprojectPoints } from "./tools/reproject.js";
import { tileMath } from "./tools/tile-math.js";
import { contains, distance, geometryMeasure } from "./tools/geometry-ops.js";
import { projectRoot } from "./lib/files.js";

const server = new McpServer(
  { name: "meridian", version: "0.1.0" },
  {
    instructions:
      "Geospatial tools for GeoJSON and MapLibre work. Paths are relative to the project root. " +
      "Prefer geojson_lint before trusting a data file, and maplibre_style_lint before debugging a map that renders nothing.",
  },
);

/** MCP tool results are content blocks; every tool here returns markdown. */
function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}

function fail(err: unknown) {
  return {
    content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
    isError: true,
  };
}

const geometrySchema = z
  .object({
    type: z.string(),
    coordinates: z.unknown().optional(),
    geometries: z.array(z.unknown()).optional(),
  })
  .passthrough();

server.registerTool(
  "geojson_lint",
  {
    title: "Lint a GeoJSON file",
    description:
      "Validate a GeoJSON file against RFC 7946 and the failure modes that actually bite: unclosed or self-intersecting rings, " +
      "reversed winding order, latitudes outside ±90 (the [lat, lon] swap), stale bbox members, duplicate feature ids, " +
      "legacy `crs` members, and property keys that only some features carry. Returns a grouped report.",
    inputSchema: {
      path: z.string().describe("Path to the .geojson/.json file, relative to the project root."),
      expectedBbox: z
        .array(z.number())
        .length(4)
        .optional()
        .describe("Optional [west, south, east, north] the data should fall inside. Flags anything outside it."),
    },
  },
  async ({ path, expectedBbox }) => {
    try {
      return text(await geojsonLint({ path, expectedBbox }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "geojson_summary",
  {
    title: "Profile a GeoJSON file",
    description:
      "Describe what is actually in a GeoJSON file: feature and vertex counts, geometry type mix, extent and a ready-to-paste " +
      "fitBounds, total area and length, coordinate precision, and a per-property table with types, coverage, distinct counts " +
      "and ranges. Use this before writing a style or picking a promoteId.",
    inputSchema: {
      path: z.string().describe("Path to the .geojson/.json file, relative to the project root."),
    },
  },
  async ({ path }) => {
    try {
      return text(await geojsonSummary({ path }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "maplibre_style_lint",
  {
    title: "Lint a MapLibre style",
    description:
      "Check a MapLibre GL style JSON for the mistakes that produce a blank map with no console error: layers pointing at " +
      "sources that do not exist, vector layers missing `source-layer`, paint properties on the wrong layer type, " +
      "minzoom above maxzoom, symbol layers with no glyphs or sprite, duplicate layer ids, and unused sources. " +
      "Where a geojson source points at a local file, it also checks that every [\"get\", …] reference matches a real property.",
    inputSchema: {
      path: z.string().describe("Path to the style JSON, relative to the project root."),
      checkData: z
        .boolean()
        .optional()
        .describe("Cross-check property references against local GeoJSON sources. Default true."),
    },
  },
  async ({ path, checkData }) => {
    try {
      return text(await maplibreStyleLint({ path, checkData }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "reproject_points",
  {
    title: "Reproject coordinates",
    description:
      "Convert coordinates between CRSs, including British National Grid (EPSG:27700), Irish Grid, Web Mercator and " +
      "WGS 84. Accepts registered EPSG codes or a raw proj4/WKT string. Call with no arguments handled by list_crs to see the registry.",
    inputSchema: {
      from: z.string().describe('Source CRS, e.g. "EPSG:27700".'),
      to: z.string().describe('Target CRS, e.g. "EPSG:4326".'),
      coordinates: z
        .array(z.array(z.number()))
        .describe("Array of [x, y] pairs in the source CRS (for EPSG:4326 that is [lon, lat])."),
    },
  },
  async ({ from, to, coordinates }) => {
    try {
      return text(await reprojectPoints({ from, to, coordinates }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "reproject_file",
  {
    title: "Reproject a GeoJSON file",
    description:
      "Rewrite every coordinate in a GeoJSON file into another CRS and save it alongside the original. " +
      "Defaults to EPSG:4326, since that is the only CRS RFC 7946 permits — the usual case is data exported in a " +
      "national grid and mislabelled as GeoJSON. Drops stale bbox and legacy crs members.",
    inputSchema: {
      path: z.string().describe("Path to the source file, relative to the project root."),
      from: z.string().describe('CRS the file is currently in, e.g. "EPSG:27700".'),
      to: z.string().optional().describe('Target CRS. Defaults to "EPSG:4326".'),
      output: z.string().optional().describe("Output path. Defaults to a sibling file with the CRS in its name."),
    },
  },
  async ({ path, from, to, output }) => {
    try {
      return text(await reprojectFile({ path, from, to, output }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "list_crs",
  {
    title: "List known CRSs",
    description: "Show the coordinate reference systems this server knows by code.",
    inputSchema: {},
  },
  async () => text(listCrs()),
);

server.registerTool(
  "tile_math",
  {
    title: "Slippy-map tile math",
    description:
      "Convert between lon/lat and z/x/y tiles, describe a tile (bounds, quadkey, parent, children, ground resolution), " +
      "or count the tiles needed to cover a bbox across a zoom range before you commit to generating them.",
    inputSchema: {
      mode: z
        .enum(["point", "tile", "coverage"])
        .describe("point: lon/lat/z → tile. tile: z/x/y → bounds. coverage: bbox + zoom range → tile counts."),
      lon: z.number().optional(),
      lat: z.number().optional(),
      z: z.number().int().min(0).max(24).optional(),
      x: z.number().int().optional(),
      y: z.number().int().optional(),
      bbox: z.array(z.number()).length(4).optional().describe("[west, south, east, north], for coverage mode."),
      minzoom: z.number().int().min(0).max(22).optional(),
      maxzoom: z.number().int().min(0).max(22).optional(),
      tileSize: z.number().int().optional().describe("Tile size in pixels for the resolution figure. Default 512."),
    },
  },
  async (args) => {
    try {
      return text(tileMath(args as Parameters<typeof tileMath>[0]));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "geometry_measure",
  {
    title: "Measure a geometry",
    description:
      "Geodesic area, length, bbox, centroid and vertex count for an inline geometry or a whole file. " +
      "Areas come back in m², km², hectares and square miles.",
    inputSchema: {
      geometry: geometrySchema.optional().describe("An inline GeoJSON geometry."),
      path: z.string().optional().describe("Or a path to a GeoJSON file, relative to the project root."),
    },
  },
  async ({ geometry, path }) => {
    try {
      return text(await geometryMeasure({ geometry: geometry as never, path }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "distance",
  {
    title: "Distance and bearing",
    description:
      "Great-circle distance and initial bearing between two [lon, lat] points, in metres, miles and nautical miles. " +
      "Rejects latitudes outside ±90 rather than silently returning a wrong answer.",
    inputSchema: {
      from: z.array(z.number()).length(2).describe("[lon, lat]"),
      to: z.array(z.number()).length(2).describe("[lon, lat]"),
    },
  },
  async ({ from, to }) => {
    try {
      return text(distance({ from, to }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "point_in_polygon",
  {
    title: "Test point containment",
    description:
      "Is a [lon, lat] point inside a polygon? Honours interior rings as holes, and distinguishes 'outside the geometry' " +
      "from 'outside the bounding box', which is usually the clue you need.",
    inputSchema: {
      point: z.array(z.number()).length(2).describe("[lon, lat]"),
      geometry: geometrySchema.optional().describe("An inline Polygon or MultiPolygon."),
      path: z.string().optional().describe("Or a path to a GeoJSON file, relative to the project root."),
    },
  },
  async ({ point, geometry, path }) => {
    try {
      return text(await contains({ point, geometry: geometry as never, path }));
    } catch (err) {
      return fail(err);
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is the protocol channel; anything human-readable goes to stderr.
  process.stderr.write(`meridian-mcp ready — project root: ${projectRoot()}\n`);
}

main().catch((err) => {
  process.stderr.write(`meridian-mcp failed to start: ${err?.stack ?? err}\n`);
  process.exit(1);
});
