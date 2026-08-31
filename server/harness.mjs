#!/usr/bin/env node
/**
 * Drives the built server over real MCP stdio, exactly as Zed would.
 * Usage: node harness.mjs <projectRoot>
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.argv[2] ?? resolve(here, "..", "fixtures"));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve(here, "dist", "index.js")],
  cwd: root,
  stderr: "inherit",
});

const client = new Client({ name: "harness", version: "0.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(`\n=== ${tools.length} tools registered ===`);
for (const t of tools) console.log(`  ${t.name} — ${t.title ?? ""}`);

const cases = [
  ["geojson_lint", { path: "broken.geojson" }],
  ["geojson_lint", { path: "clean.geojson" }],
  ["geojson_lint", { path: "clean.geojson", expectedBbox: [-1, 51, 0, 52] }],
  ["geojson_summary", { path: "clean.geojson" }],
  ["geojson_summary", { path: "broken.geojson" }],
  ["maplibre_style_lint", { path: "style.json" }],
  ["reproject_points", { from: "EPSG:4326", to: "EPSG:27700", coordinates: [[-0.1278, 51.5074]] }],
  ["reproject_points", { from: "EPSG:27700", to: "EPSG:4326", coordinates: [[530034, 180382]] }],
  ["list_crs", {}],
  ["tile_math", { mode: "point", lon: -0.1278, lat: 51.5074, z: 14 }],
  ["tile_math", { mode: "tile", z: 14, x: 8189, y: 5447 }],
  ["tile_math", { mode: "coverage", bbox: [-0.51, 51.28, 0.33, 51.69], minzoom: 8, maxzoom: 14 }],
  ["geometry_measure", { path: "clean.geojson" }],
  ["distance", { from: [-0.1278, 51.5074], to: [-3.1883, 55.9533] }],
  ["distance", { from: [51.5074, -0.1278], to: [0, 0] }],
  ["point_in_polygon", { point: [-0.125, 51.52], path: "clean.geojson" }],
  ["point_in_polygon", { point: [10, 10], path: "clean.geojson" }],
  ["geojson_lint", { path: "../server/package.json" }],
  ["geojson_lint", { path: "nope.geojson" }],
];

let failures = 0;
for (const [name, args] of cases) {
  console.log(`\n${"─".repeat(70)}\n▶ ${name} ${JSON.stringify(args)}\n`);
  try {
    const res = await client.callTool({ name, arguments: args });
    const body = res.content.map((c) => c.text ?? `[${c.type}]`).join("\n");
    console.log(body);
    if (res.isError) console.log("  ↑ returned as an error result (expected for the negative cases)");
  } catch (err) {
    failures++;
    console.log(`✗ THREW: ${err.message}`);
  }
}

console.log(`\n${"═".repeat(70)}\nharness done — ${failures} unexpected throw(s)`);
await client.close();
process.exit(failures === 0 ? 0 : 1);
