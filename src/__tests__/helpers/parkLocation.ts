import type {Entity} from '@themeparks/typelib';
import type {LatLng} from '../../geo.js';

/** Great-circle distance in kilometres. */
export function distanceKm(a: LatLng, b: LatLng): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const h = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2
    + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/**
 * Middle latitude and middle longitude of a set of points. A feed can hold a
 * row with a mistyped coordinate, which would drag a mean but not a median.
 */
export function medianPoint(points: LatLng[]): LatLng {
  if (points.length === 0) throw new Error('medianPoint: no points');
  const middle = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  return {latitude: middle(points.map(p => p.latitude)), longitude: middle(points.map(p => p.longitude))};
}

/**
 * How far each PARK sits from the median of the entities beneath it that have
 * a place of their own. A child at exactly the park's point is left out: that
 * is the fallback for a row without coordinates, and says nothing about where
 * the park is.
 */
export function parkOffsets(entities: Entity[]): Array<{id: string; km: number; children: number}> {
  const at = (e: Entity) => e.location as LatLng | undefined;
  return entities.filter(e => e.entityType === 'PARK').map(park => {
    const own = at(park);
    if (!own) throw new Error(`${park.id} has no location`);
    const points = entities
      .filter(e => e.parentId === park.id)
      .map(at)
      .filter((p): p is LatLng => !!p && (p.latitude !== own.latitude || p.longitude !== own.longitude));
    return {id: park.id, km: distanceKm(own, medianPoint(points)), children: points.length};
  });
}
