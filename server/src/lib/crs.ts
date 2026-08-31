import proj4 from "proj4";

/**
 * A small registry of the projections that actually come up in day-to-day work,
 * plus a passthrough for arbitrary proj4/WKT strings.
 *
 * EPSG:27700 uses the standard 7-parameter Helmert approximation to OSGB36.
 * That is accurate to roughly 5 m across Great Britain, which is fine for
 * checking data but is NOT a substitute for OSTN15 in survey work.
 */
const REGISTRY: Record<string, { def: string; name: string; unit: string }> = {
  "EPSG:4326": {
    def: "+proj=longlat +datum=WGS84 +no_defs",
    name: "WGS 84 (lon/lat)",
    unit: "degrees",
  },
  "EPSG:3857": {
    def: "+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +no_defs",
    name: "WGS 84 / Pseudo-Mercator (web mercator)",
    unit: "metres",
  },
  "EPSG:27700": {
    def: "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +units=m +no_defs",
    name: "OSGB36 / British National Grid",
    unit: "metres",
  },
  "EPSG:29903": {
    def: "+proj=tmerc +lat_0=53.5 +lon_0=-8 +k=1.000035 +x_0=200000 +y_0=250000 +ellps=mod_airy +towgs84=482.5,-130.6,564.6,-1.042,-0.214,-0.631,8.15 +units=m +no_defs",
    name: "TM65 / Irish Grid",
    unit: "metres",
  },
  "EPSG:2157": {
    def: "+proj=tmerc +lat_0=53.5 +lon_0=-8 +k=0.99982 +x_0=600000 +y_0=750000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
    name: "IRENET95 / Irish Transverse Mercator",
    unit: "metres",
  },
  "EPSG:2154": {
    def: "+proj=lcc +lat_1=49 +lat_2=44 +lat_0=46.5 +lon_0=3 +x_0=700000 +y_0=6600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
    name: "RGF93 / Lambert-93 (France)",
    unit: "metres",
  },
  "EPSG:25832": {
    def: "+proj=utm +zone=32 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
    name: "ETRS89 / UTM zone 32N",
    unit: "metres",
  },
  "EPSG:3035": {
    def: "+proj=laea +lat_0=52 +lon_0=10 +x_0=4321000 +y_0=3210000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
    name: "ETRS89 / LAEA Europe",
    unit: "metres",
  },
};

for (const [code, { def }] of Object.entries(REGISTRY)) {
  proj4.defs(code, def);
}

export function knownCrs(): { code: string; name: string; unit: string }[] {
  return Object.entries(REGISTRY).map(([code, v]) => ({
    code,
    name: v.name,
    unit: v.unit,
  }));
}

export function resolveCrs(input: string): string {
  const key = input.trim().toUpperCase();
  if (REGISTRY[key]) return key;
  // Bare EPSG numbers, e.g. "27700"
  if (/^\d{4,6}$/.test(key) && REGISTRY[`EPSG:${key}`]) return `EPSG:${key}`;
  // Anything that looks like a proj4 or WKT string is passed straight through.
  if (input.includes("+proj=") || input.includes("PROJCS") || input.includes("GEOGCS")) {
    return input;
  }
  throw new Error(
    `Unknown CRS "${input}". Known codes: ${Object.keys(REGISTRY).join(", ")}. ` +
      `You can also pass a full proj4 or WKT string.`,
  );
}

export function crsLabel(code: string): string {
  return REGISTRY[code] ? `${code} — ${REGISTRY[code].name}` : code;
}

export function transform(
  from: string,
  to: string,
  coord: [number, number],
): [number, number] {
  const f = resolveCrs(from);
  const t = resolveCrs(to);
  const out = proj4(f, t, coord);
  return [out[0], out[1]];
}
