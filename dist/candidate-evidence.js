/* Spatial lookups for the locally bundled candidate evidence. */
(function (root) {
  'use strict';
  const METERS_PER_DEGREE = 111195.08;
  const WALK_RADIUS_M = 100;

  function getBounds(lines) {
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const line of lines) {
      for (const [lng, lat] of line) {
        bounds[0] = Math.min(bounds[0], lng);
        bounds[1] = Math.min(bounds[1], lat);
        bounds[2] = Math.max(bounds[2], lng);
        bounds[3] = Math.max(bounds[3], lat);
      }
    }
    return bounds;
  }

  function overlaps([west, south, east, north], [lng, lat], dx = 0, dy = 0) {
    return lng + dx >= west && lng - dx <= east && lat + dy >= south && lat - dy <= north;
  }

  function ringPosition([lng, lat], ring) {
    let inside = false;
    for (let i = 1; i < ring.length; i++) {
      const [ax, ay] = ring[i - 1];
      const [bx, by] = ring[i];
      const cross = (lng - ax) * (by - ay) - (lat - ay) * (bx - ax);
      if (Math.abs(cross) <= 1e-16
          && lng >= Math.min(ax, bx) && lng <= Math.max(ax, bx)
          && lat >= Math.min(ay, by) && lat <= Math.max(ay, by)) return 'edge';
      if ((ay > lat) !== (by > lat) && lng < ax + (bx - ax) * (lat - ay) / (by - ay)) inside = !inside;
    }
    return inside ? 'inside' : 'outside';
  }

  function covers(polygon, point) {
    return ringPosition(point, polygon[0]) !== 'outside'
      && !polygon.slice(1).some(hole => ringPosition(point, hole) === 'inside');
  }

  function segmentDistance([lng, lat], a, b, xScale) {
    const x = (a[0] - lng) * xScale, y = (a[1] - lat) * METERS_PER_DEGREE;
    const dx = (b[0] - a[0]) * xScale, dy = (b[1] - a[1]) * METERS_PER_DEGREE;
    const lengthSquared = dx * dx + dy * dy;
    const offset = lengthSquared ? Math.max(0, Math.min(1, -(x * dx + y * dy) / lengthSquared)) : 0;
    return Math.hypot(x + offset * dx, y + offset * dy);
  }

  function create(walkVolume, parcels) {
    let roads;
    let sites;
    function setParcels(data) {
      parcels = data;
      sites = undefined;
    }
    function nearbyWalk([lat, lng], radiusM = WALK_RADIUS_M) {
      if (!walkVolume) return null;
      roads ??= walkVolume.links.map(link => ({ link, bounds: getBounds(link.lines) }));
      const point = [lng, lat];
      const xScale = METERS_PER_DEGREE * Math.cos(lat * Math.PI / 180);
      const nearby = [];
      for (const { link, bounds } of roads) {
        if (!overlaps(bounds, point, radiusM / xScale, radiusM / METERS_PER_DEGREE)) continue;
        let distanceM = Infinity;
        for (const line of link.lines) {
          for (let i = 1; i < line.length; i++) {
            distanceM = Math.min(distanceM, segmentDistance(point, line[i - 1], line[i], xScale));
          }
        }
        if (distanceM <= radiusM) nearby.push({ id: link.id, name: link.name, trips: link.trips, distanceM });
      }
      return nearby;
    }

    function parcelAt([lat, lng]) {
      if (!parcels) return { status: 'unavailable' };
      sites ??= parcels.map(parcel => ({ parcel, bounds: getBounds(parcel.polygons.flat()) }));
      const point = [lng, lat];
      const matches = sites.filter(({ parcel, bounds }) => overlaps(bounds, point) && parcel.polygons.some(polygon => covers(polygon, point)));
      if (matches.length > 1) return { status: 'ambiguous' };
      if (!matches.length) return { status: 'unmatched' };
      const { polygons, ...parcel } = matches[0].parcel;
      return { status: 'found', ...parcel };
    }

    function compare(point) {
      const nearby = nearbyWalk(point);
      const strongest = nearby?.sort((a, b) => b.trips - a.trips || a.distanceM - b.distanceM)[0] ?? null;
      return {
        walk: nearby ? { radiusM: WALK_RADIUS_M, nearbyCount: nearby.length, strongest } : null,
        parcel: parcelAt(point),
      };
    }

    return { nearbyWalk, compare, setParcels };
  }

  const api = { create, covers };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CandidateEvidence = api;
})(globalThis);
