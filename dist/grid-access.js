/* Coverage and facility-addition effects for the same grid origins. */
(function (root) {
  'use strict';

  const DETOUR_RATIO = 1.5;
  const MAX_DIAGNOSES = 3;

  function create(routing, cells, limit, snapDistance) {
    const originCache = new WeakMap();
    const residentIndices = cells.flatMap((cell, index) => cell.population > 0 ? [index] : []);
    const indexByGrid = new Map(residentIndices.map(index => [cells[index].grid_id, index]));
    let cachedBaseline;
    let coverageCache;

    function originsFor({ network, residentialApproaches }) {
      if (!originCache.has(network)) {
        const origins = cells.map(({ grid_id, point, population }) => {
          const origin = routing.snap(network, point, snapDistance);
          const approach = population > 0 ? residentialApproaches?.[grid_id] : null;
          if (!approach || (origin && !approach.preferApproach)) return origin;
          const join = routing.snap(network, approach.path.at(-1), 1);
          // Charge the mapped approach leg before entering the main road network.
          return join ? { ...join, distance: approach.distanceM + join.distance, residentialApproach: approach } : origin;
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

    function originFor(model, gridId) {
      return originsFor(model)[indexByGrid.get(gridId)] ?? null;
    }

    function diagnose(model, gridId, categories, selection) {
      const origin = originFor(model, gridId);
      if (!origin) return { gaps: [], unresolved: true };
      const { network, access, speed, walkingSpeed } = model;
      const startPoint = origin.residentialApproach?.path[0] ?? origin.point;
      let unresolved = false;
      const pending = [];
      // The map can show park and playground individually while the radar combines them.
      const splitSelection = selection && !categories.some(({ services }) =>
        services.some(([label]) => label === selection.label));
      const diagnosticCategories = splitSelection ? [...categories, selection] : categories;
      const selectedTimes = splitSelection ? coverage(model, selection).services[0].times : null;
      for (const category of diagnosticCategories) {
        const { rows, services } = coverage(model, category);
        const { position } = rows.get(gridId);
        for (const [index, [label, types, publicPriority]] of category.services.entries()) {
          const { times } = services[index];
          const group = category.group ?? category.id;
          const includesSelection = splitSelection && group === selection.group && category !== selection
            && selection.facilityTypes.every(type => types.includes(type));
          if (includesSelection && selectedTimes?.[position] > limit) continue;
          if (!times) unresolved = true;
          else if (times[position] > limit) pending.push({ label, types, publicPriority: Boolean(publicPriority), group });
        }
      }
      if (!pending.length) return { gaps: [], unresolved };
      // Search beyond 15 minutes only from this selected grid, using the same origin as the radar.
      const search = routing.explore(network, origin, speed, Infinity, walkingSpeed);
      const gaps = [];
      for (const { label, types, publicPriority, group } of pending) {
        let best;
        for (const [facility, entrances] of access) {
          if (facility.group !== group || !types.includes(facility.type)) continue;
          for (const entrance of entrances) {
            const arrival = routing.arrive(network, search, entrance);
            if (Number.isFinite(arrival.seconds) && (!best || arrival.seconds < best.seconds)) {
              best = { ...arrival, entrance, facilityName: facility.name };
            }
          }
        }
        if (!best) {
          gaps.push({ label, publicPriority, seconds: null });
          continue;
        }
        if (best.seconds <= limit) continue;
        const directDistance = routing.meters(startPoint, best.entrance.point);
        // Walking uses one flat speed. Distance includes both connectors and any residential approach.
        const flatSeconds = network.forwardFactors && speed === walkingSpeed ? best.distance / speed : undefined;
        const slopeDelay = flatSeconds <= limit ? best.seconds - flatSeconds : 0;
        const detour = directDistance > 0 && best.distance / directDistance >= DETOUR_RATIO;
        gaps.push({ label, publicPriority, facilityName: best.facilityName,
          seconds: best.seconds, distance: best.distance, directDistance, flatSeconds, slopeDelay, detour });
      }
      gaps.sort((a, b) => Number(b.label === selection?.label) - Number(a.label === selection?.label)
        || Number(b.publicPriority) - Number(a.publicPriority)
        || (b.seconds ?? Infinity) - (a.seconds ?? Infinity) || a.label.localeCompare(b.label, 'ko'));
      return { gaps: gaps.slice(0, MAX_DIAGNOSES), unresolved };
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

    return { measure, coverage, diagnose, originFor, addFacility };
  }

  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GridAccess = api;
})(globalThis);
