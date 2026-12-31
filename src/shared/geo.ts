import { EXTENT, ZOOM } from "./roads.ts";

const TILES = 2 ** ZOOM;

/** Longitude to fractional z12 tile x. */
export const tileX = (lon: number): number => ((lon + 180) / 360) * TILES;

/** Latitude to fractional z12 tile y (web mercator). */
export function tileY(lat: number): number {
  const r = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  return ((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * TILES;
}

export const lonOf = (x: number): number => (x / TILES) * 360 - 180;
export const latOf = (y: number): number =>
  (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / TILES))) * 180) / Math.PI;

/** Ground metres per tile unit at a latitude. */
export const metresPerUnit = (lat: number): number =>
  (40_075_016.686 * Math.cos((lat * Math.PI) / 180)) / (TILES * EXTENT);

/** Bump when the tile format or road selection changes: it is part of every tile URL. */
export const TILE_PATH = "/r/1/";
export const tileUrl = (x: number, y: number): string => `${TILE_PATH}${x}/${y}`;

/** The four tiles closest to a point: what every screen needs first. */
export function centreTiles(lat: number, lon: number): [number, number][] {
  const x = Math.round(tileX(lon)) - 1;
  const y = Math.round(tileY(lat)) - 1;
  return [[x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]];
}
