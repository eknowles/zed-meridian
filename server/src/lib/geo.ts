/**
 * Geometry primitives. Deliberately dependency-free (except proj4, which lives
 * in crs.ts) so the lint path stays fast on large files.
 */

export type Position = number[]; // [lon, lat] or [lon, lat, alt]
export type BBox = [number, number, number, number];

export const EARTH_RADIUS_M = 6371008.8; // IUGG mean radius

export interface Geometry {
  type: string;
  coordinates?: unknown;
  geometries?: Geometry[];
}

export interface Feature {
  type: "Feature";
  geometry: Geometry | null;
  properties: Record<string, unknown> | null;
  id?: string | number;
  bbox?: number[];
}

/** Walk every position in a geometry, depth-first. */
export function* positions(geom: Geometry | null | undefined): Generator<Position> {
  if (!geom) return;
  if (geom.type === "GeometryCollection") {
    for (const g of geom.geometries ?? []) yield* positions(g);
    return;
  }
  yield* walk(geom.coordinates, depthOf(geom.type));
}

function depthOf(type: string): number {
  switch (type) {
    case "Point":
      return 0;
    case "LineString":
    case "MultiPoint":
      return 1;
    case "Polygon":
    case "MultiLineString":
      return 2;
    case "MultiPolygon":
      return 3;
    default:
      return -1;
  }
}

function* walk(coords: unknown, depth: number): Generator<Position> {
  if (depth < 0 || !Array.isArray(coords)) return;
  if (depth === 0) {
    yield coords as Position;
    return;
  }
  for (const c of coords) yield* walk(c, depth - 1);
}

/** Every linear ring in a geometry, tagged with its role. */
export function* rings(
  geom: Geometry | null | undefined,
): Generator<{ ring: Position[]; role: "exterior" | "interior"; path: string }> {
  if (!geom) return;
  if (geom.type === "GeometryCollection") {
    for (const [i, g] of (geom.geometries ?? []).entries()) {
      for (const r of rings(g)) yield { ...r, path: `geometries[${i}].${r.path}` };
    }
    return;
  }
  if (geom.type === "Polygon") {
    const poly = geom.coordinates as Position[][];
    if (!Array.isArray(poly)) return;
    for (const [i, ring] of poly.entries()) {
      yield { ring, role: i === 0 ? "exterior" : "interior", path: `coordinates[${i}]` };
    }
  } else if (geom.type === "MultiPolygon") {
    const multi = geom.coordinates as Position[][][];
    if (!Array.isArray(multi)) return;
    for (const [p, poly] of multi.entries()) {
      if (!Array.isArray(poly)) continue;
      for (const [i, ring] of poly.entries()) {
        yield {
          ring,
          role: i === 0 ? "exterior" : "interior",
          path: `coordinates[${p}][${i}]`,
        };
      }
    }
  }
}

export function bboxOf(geom: Geometry | null | undefined): BBox | null {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  let seen = false;
  for (const p of positions(geom)) {
    const [x, y] = p;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    seen = true;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return seen ? [minX, minY, maxX, maxY] : null;
}

export function unionBBox(a: BBox | null, b: BBox | null): BBox | null {
  if (!a) return b;
  if (!b) return a;
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ];
}

/**
 * Signed area of a ring in planar (degree) space. Positive = counter-clockwise.
 * Only used for winding order, where sign is all that matters.
 */
export function signedArea(ring: Position[]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j];
    const b = ring[i];
    if (!a || !b) continue;
    sum += (b[0] - a[0]) * (b[1] + a[1]);
  }
  return -sum / 2;
}

export function isClosed(ring: Position[]): boolean {
  if (!Array.isArray(ring) || ring.length < 2) return false;
  const a = ring[0];
  const b = ring[ring.length - 1];
  return !!a && !!b && a[0] === b[0] && a[1] === b[1];
}

/** Spherical excess area in m², via the standard geodesic ring formula. */
export function ringAreaM2(ring: Position[]): number {
  if (ring.length < 3) return 0;
  let total = 0;
  for (let i = 0; i < ring.length; i++) {
    const p1 = ring[i];
    const p2 = ring[(i + 1) % ring.length];
    if (!p1 || !p2) continue;
    total += rad(p2[0] - p1[0]) * (2 + Math.sin(rad(p1[1])) + Math.sin(rad(p2[1])));
  }
  return Math.abs((total * EARTH_RADIUS_M * EARTH_RADIUS_M) / 2);
}

export function areaM2(geom: Geometry | null | undefined): number {
  if (!geom) return 0;
  if (geom.type === "GeometryCollection") {
    return (geom.geometries ?? []).reduce((s, g) => s + areaM2(g), 0);
  }
  let total = 0;
  for (const { ring, role } of rings(geom)) {
    const a = ringAreaM2(ring);
    total += role === "exterior" ? a : -a;
  }
  return Math.max(0, total);
}

export function haversineM(a: Position, b: Position): number {
  const dLat = rad(b[1] - a[1]);
  const dLon = rad(b[0] - a[0]);
  const lat1 = rad(a[1]);
  const lat2 = rad(b[1]);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function lengthM(geom: Geometry | null | undefined): number {
  if (!geom) return 0;
  if (geom.type === "GeometryCollection") {
    return (geom.geometries ?? []).reduce((s, g) => s + lengthM(g), 0);
  }
  const lines: Position[][] = [];
  if (geom.type === "LineString") lines.push(geom.coordinates as Position[]);
  else if (geom.type === "MultiLineString") lines.push(...(geom.coordinates as Position[][]));
  else if (geom.type === "Polygon") lines.push(...(geom.coordinates as Position[][]));
  else if (geom.type === "MultiPolygon")
    for (const poly of geom.coordinates as Position[][][]) lines.push(...poly);

  let total = 0;
  for (const line of lines) {
    if (!Array.isArray(line)) continue;
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1];
      const b = line[i];
      if (a && b) total += haversineM(a, b);
    }
  }
  return total;
}

/** Area-weighted centroid for polygons; mean position otherwise. */
export function centroidOf(geom: Geometry | null | undefined): Position | null {
  if (!geom) return null;
  let cx = 0,
    cy = 0,
    weight = 0;
  for (const { ring, role } of rings(geom)) {
    if (role !== "exterior" || ring.length < 3) continue;
    const a = Math.abs(signedArea(ring));
    if (a === 0) continue;
    let sx = 0,
      sy = 0,
      n = 0;
    for (const p of ring) {
      if (!p) continue;
      sx += p[0];
      sy += p[1];
      n++;
    }
    if (n === 0) continue;
    cx += (sx / n) * a;
    cy += (sy / n) * a;
    weight += a;
  }
  if (weight > 0) return [cx / weight, cy / weight];

  let sx = 0,
    sy = 0,
    n = 0;
  for (const p of positions(geom)) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    sx += p[0];
    sy += p[1];
    n++;
  }
  return n > 0 ? [sx / n, sy / n] : null;
}

/** Ray-casting point-in-polygon, honouring interior rings as holes. */
export function pointInPolygon(point: Position, geom: Geometry): boolean {
  const [x, y] = point;
  const polys: Position[][][] =
    geom.type === "Polygon"
      ? [geom.coordinates as Position[][]]
      : geom.type === "MultiPolygon"
        ? (geom.coordinates as Position[][][])
        : [];

  for (const poly of polys) {
    if (!Array.isArray(poly) || !poly[0]) continue;
    if (!inRing(x, y, poly[0])) continue;
    let inHole = false;
    for (let i = 1; i < poly.length; i++) {
      if (inRing(x, y, poly[i])) {
        inHole = true;
        break;
      }
    }
    if (!inHole) return true;
  }
  return false;
}

function inRing(x: number, y: number, ring: Position[]): boolean {
  if (!Array.isArray(ring)) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (!a || !b) continue;
    const intersects =
      a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0];
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Do two 2D segments properly cross (excluding shared endpoints)? */
export function segmentsCross(
  p1: Position,
  p2: Position,
  p3: Position,
  p4: Position,
): boolean {
  const d1 = cross(p3, p4, p1);
  const d2 = cross(p3, p4, p2);
  const d3 = cross(p1, p2, p3);
  const d4 = cross(p1, p2, p4);
  return (
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  );
}

function cross(a: Position, b: Position, c: Position): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

export function rad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function decimalPlaces(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const s = String(n);
  const dot = s.indexOf(".");
  if (dot === -1 || s.includes("e") || s.includes("E")) return 0;
  return s.length - dot - 1;
}

export function formatArea(m2: number): string {
  if (m2 >= 1e6) return `${(m2 / 1e6).toFixed(2)} km²`;
  return `${Math.round(m2).toLocaleString("en-GB")} m²`;
}

export function formatLength(m: number): string {
  if (m >= 1000) return `${(m / 1000).toFixed(2)} km`;
  return `${Math.round(m).toLocaleString("en-GB")} m`;
}
