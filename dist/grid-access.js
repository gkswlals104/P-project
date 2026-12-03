/* Coverage and facility-addition effects for the same grid origins. */
(function (root) {
  'use strict';

  function create(routing, cells, limit, snapDistance) {
    const originCache = new WeakMap();
    const residentIndices = cells.flatMap((cell, index) => cell.population > 0 ? [index] : []);
    let cachedBaseline;
    let coverageCache;

    function originsFor({ network, residentialApproaches }) {
      if (!originCache.has(network)) {
        const origins = cells.map(({ grid_id, point, population }) => {
          const origin = routing.snap(network, point, snapDistance);
          const approach = residentialApproaches?.[grid_id];
          if (origin || !approach || !(population > 0)) return origin;
          const join = routing.snap(network, approach.path.at(-1), 1);
          // Charge the mapped approach leg before entering the main road network.
          return join && { ...join, distance: approach.distanceM + join.distance, residentialApproach: approach };
        });
        originCache.set(network, origins);
      }
      return originCache.get(network);
    }

    function measure(model, type, entrances) {
      const { network, speed, walkingSpeed } = model;
      if (cachedBaseline?.network === network && cachedBaseline.speed === speed
          && cachedBaseline.walkingSpeed === walkingSpeed && cachedBaseline.type === type) {
        return cachedBaseline;
      }
      const origins = originsFor(model);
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

    function coverage(model, category) {
      const { network, access, speed, walkingSpeed } = model;
      const { id, group = id } = category;
      if (coverageCache?.network !== network || coverageCache.speed !== speed || coverageCache.walkingSpeed !== walkingSpeed) {
        const allOrigins = originsFor(model);
        const origins = residentIndices.map(index => allOrigins[index]);
        coverageCache = { network, speed, walkingSpeed, origins, categories: new Map(), serviceTimes: new Map() };
      }
      const { origins, categories, serviceTimes } = coverageCache;
      if (categories.has(id)) return categories.get(id);

      const services = category.services.map(([label, types]) => {
        const key = JSON.stringify([group, types]);
        if (!serviceTimes.has(key)) {
          const destinations = [];
          for (const [facility, entrances] of access) {
            if (facility.group === group && types.includes(facility.type)) destinations.push(...entrances);
          }
          const times = destinations.length
            ? routing.timesToDestinations(network, destinations, origins, speed, limit, walkingSpeed)
            : null;
          serviceTimes.set(key, times);
        }
        return { label, times: serviceTimes.get(key) };
      });
      const hasAllServices = services.every(({ times }) => times);
      const rows = new Map();
      for (const [position, index] of residentIndices.entries()) {
        const cell = cells[index];
        const reached = services.filter(({ times }) => times && times[position] <= limit).length;
        let kind = 'gap';
        if (!origins[position]) kind = 'unlinked';
        else if (!hasAllServices) kind = 'unknown';
        else if (reached === services.length) kind = 'reached';
        else if (reached > 0) kind = 'partial';
        const seconds = services.length === 1 ? services[0].times?.[position] : undefined;
        rows.set(cell.grid_id, { cell, kind, reached, position, seconds,
          residentialApproach: origins[position]?.residentialApproach });
      }
      const result = { rows, services };
      categories.set(id, result);
      return result;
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

    return { measure, coverage, addFacility };
  }

  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GridAccess = api;
})(globalThis);
