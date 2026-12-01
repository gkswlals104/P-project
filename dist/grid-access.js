/* Coverage and facility-addition effects for the same grid origins. */
(function (root) {
  'use strict';

  function create(routing, cells, limit, snapDistance) {
    const originCache = new WeakMap();
    let cachedBaseline;

    function measure(model, type, entrances) {
      const { network, speed, walkingSpeed } = model;
      if (cachedBaseline?.network === network && cachedBaseline.speed === speed
          && cachedBaseline.walkingSpeed === walkingSpeed && cachedBaseline.type === type) {
        return cachedBaseline;
      }
      if (!originCache.has(network)) {
        originCache.set(network, cells.map(({ point }) => routing.snap(network, point, snapDistance)));
      }
      const origins = originCache.get(network);
      const arrivals = routing.timesToDestinations(network, entrances, origins, speed, Infinity, walkingSpeed);
      const totals = {
        reached: { grids: 0, population: 0 },
        gap: { grids: 0, population: 0 },
        unlinked: { grids: 0, population: 0 },
      };
      const rows = cells.map((cell, index) => {
        const before = arrivals[index];
        const kind = !origins[index] ? 'unlinked' : before <= limit ? 'reached' : 'gap';
        totals[kind].grids++;
        totals[kind].population += cell.population ?? 0;
        return { cell, kind, before };
      });
      cachedBaseline = { network, speed, walkingSpeed, type, origins, totals, rows };
      return cachedBaseline;
    }

    function addFacility(baseline, entrance) {
      const { network, speed, walkingSpeed, origins, rows, totals } = baseline;
      const arrivals = routing.timesToDestinations(network, [entrance], origins, speed, limit, walkingSpeed);
      const highlighted = [];
      let newlyCovered = 0;
      for (const [index, after] of arrivals.entries()) {
        const { cell, kind, before } = rows[index];
        if (kind !== 'gap' || after > limit || !(cell.population > 0)) continue;
        newlyCovered += cell.population;
        highlighted.push({ cell, kind: 'newly', before, after });
      }
      const before = totals.reached.population;
      return { benefit: { before, after: before + newlyCovered, newlyCovered }, highlighted };
    }

    return { measure, addFacility };
  }

  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GridAccess = api;
})(globalThis);
