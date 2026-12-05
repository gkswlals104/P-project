/* Route calculations shared by the map and its local verification. */
(function (root) {
  'use strict';
  const EARTH = 111195.08;
  const GRID_SIZE = 0.002;
  const EPS = 1e-8;
  const STEPS = 4;
  const DISMOUNT = 8;

  function meters(a, b) {
    const latitude = (a[0] + b[0]) * Math.PI / 360;
    return EARTH * Math.hypot(b[0] - a[0], (b[1] - a[1]) * Math.cos(latitude));
  }

  function interpolate(a, b, part) {
    return [a[0] + (b[0] - a[0]) * part, a[1] + (b[1] - a[1]) * part];
  }

  class MinHeap {
    constructor() {
      this.items = [];
    }
    push(item) {
      const items = this.items;
      let index = items.length;
      items.push(item);
      while (index > 0) {
        const parent = (index - 1) >> 1;
        if (items[parent][0] <= item[0]) break;
        items[index] = items[parent];
        index = parent;
      }
      items[index] = item;
    }
    pop() {
      const items = this.items;
      const first = items[0];
      const last = items.pop();
      let index = 0;
      if (items.length) {
        while (index * 2 + 1 < items.length) {
          let child = index * 2 + 1;
          if (child + 1 < items.length && items[child + 1][0] < items[child][0]) child++;
          if (items[child][0] >= last[0]) break;
          items[index] = items[child];
          index = child;
        }
        items[index] = last;
      }
      return first;
    }
  }

  function networkSignature(nodes, edges) {
    let value = 2166136261;
    const mix = number => { value = Math.imul(value ^ number, 16777619); };
    for (const [lat, lon] of nodes) {
      mix(Math.round(lat * 1e7));
      mix(Math.round(lon * 1e7));
    }
    for (const [from, to, length] of edges) {
      mix(from);
      mix(to);
      mix(Math.round(length * 100));
    }
    return value >>> 0;
  }

  function toblerTimeFactor(grade) {
    // Grades are signed tenths of a percent. Normalize walking time to flat ground.
    return Math.exp(3.5 * (Math.abs(grade / 1000 + 0.05) - 0.05));
  }

  function withBicycleWalkLinks(data, links) {
    if (!links.length) return data;
    const indices = new Map();
    for (const [index, point] of data.nodes.entries()) {
      const key = point.join(',');
      indices.set(key, indices.has(key) ? -1 : index);
    }
    const nodes = data.nodes.slice();
    const edges = data.edges.slice();
    for (const { path } of links) {
      const from = indices.get(path[0].join(','));
      const to = indices.get(path.at(-1).join(','));
      // The recorded footway must meet distinct, unambiguous nodes in the current network.
      if (!(from >= 0) || !(to >= 0) || from === to) continue;
      const inner = path.slice(1, -1).map(point => nodes.push(point) - 1);
      const route = [from, ...inner, to];
      for (let i = 1; i < route.length; i++) {
        const a = route[i - 1], b = route[i];
        edges.push([a, b, meters(nodes[a], nodes[b]), 3 | DISMOUNT]);
      }
    }
    return { ...data, nodes, edges };
  }

  function makeNetwork(nodes, edges, { avoidStairs = false, grades } = {}) {
    const excludedFlags = avoidStairs ? STEPS : 0;
    const forwardFactors = grades && Float64Array.from(grades, toblerTimeFactor);
    const backwardFactors = grades && Float64Array.from(grades, grade => toblerTimeFactor(-grade));
    let minTimeFactor = 1;
    const adjacency = nodes.map(() => []);
    const grid = new Map();
    const cell = value => Math.floor(value / GRID_SIZE);
    for (let index = 0; index < edges.length; index++) {
      const [u, v, length, flags] = edges[index];
      if (!(flags & excludedFlags)) {
        if (flags & 1) {
          const factor = forwardFactors?.[index] ?? 1;
          adjacency[u].push([v, length, flags, factor]);
          minTimeFactor = Math.min(minTimeFactor, factor);
        }
        if (flags & 2) {
          const factor = backwardFactors?.[index] ?? 1;
          adjacency[v].push([u, length, flags, factor]);
          minTimeFactor = Math.min(minTimeFactor, factor);
        }
      }
      // Keep excluded edges in the index so a point on a stair cannot jump to a nearby road.
      const a = nodes[u], b = nodes[v];
      for (let row = cell(Math.min(a[0], b[0])); row <= cell(Math.max(a[0], b[0])); row++) {
        for (let col = cell(Math.min(a[1], b[1])); col <= cell(Math.max(a[1], b[1])); col++) {
          const key = row + '/' + col;
          if (!grid.has(key)) grid.set(key, []);
          grid.get(key).push(index);
        }
      }
    }
    return { nodes, edges, adjacency, grid, excludedFlags, forwardFactors, backwardFactors, minTimeFactor };
  }

  function snap(network, point, maxDistance) {
    const [lat, lon] = point;
    const xScale = EARTH * Math.cos(lat * Math.PI / 180);
    const cell = value => Math.floor(value / GRID_SIZE);
    const seen = new Set();
    let best = null;
    for (let row = cell(lat - maxDistance / EARTH); row <= cell(lat + maxDistance / EARTH); row++) {
      for (let col = cell(lon - maxDistance / xScale); col <= cell(lon + maxDistance / xScale); col++) {
        for (const index of network.grid.get(row + '/' + col) || []) {
          if (seen.has(index)) continue;
          seen.add(index);
          const [u, v, , flags] = network.edges[index];
          const a = network.nodes[u], b = network.nodes[v];
          const x = (b[1] - a[1]) * xScale, y = (b[0] - a[0]) * EARTH;
          const projected = ((lon - a[1]) * xScale * x + (lat - a[0]) * EARTH * y) / (x * x + y * y);
          const part = Math.max(0, Math.min(1, projected));
          const coordinate = interpolate(a, b, part);
          const distance = meters(point, coordinate);
          let closer = !best || distance < best.distance;
          if (best && network.excludedFlags && Math.abs(distance - best.distance) < EPS) {
            // Prefer a usable road when it meets the stair at the same point.
            const blocked = flags & network.excludedFlags;
            const bestBlocked = network.edges[best.index][3] & network.excludedFlags;
            if (blocked !== bestBlocked) closer = !blocked;
          }
          if (distance <= maxDistance && closer) {
            best = { index, part, coordinate, point, distance };
          }
        }
      }
    }
    return best && !(network.edges[best.index][3] & network.excludedFlags) ? best : null;
  }

  function speedOn(flags, speed, walkingSpeed) {
    return flags & DISMOUNT ? walkingSpeed : speed;
  }

  function exploreFrom(network, starts, speed, limit, walkingSpeed) {
    const travel = new Float64Array(network.nodes.length).fill(Infinity);
    const distance = new Float64Array(network.nodes.length);
    const previous = new Int32Array(network.nodes.length).fill(-1);
    const queue = new MinHeap();
    const seed = (node, gap, connector, edgeSpeed, factor, startDistance) => {
      const seconds = connector + gap / edgeSpeed * factor;
      if (seconds <= limit && seconds < travel[node]) {
        travel[node] = seconds;
        distance[node] = startDistance + gap;
        queue.push([seconds, node]);
      }
    };
    for (const start of starts) {
      const [a, b, length, flags] = network.edges[start.index];
      const connector = start.distance / walkingSpeed;
      const edgeSpeed = speedOn(flags, speed, walkingSpeed);
      if ((flags & 2) || start.part < EPS) {
        seed(a, start.part * length, connector, edgeSpeed, network.backwardFactors?.[start.index] ?? 1, start.distance);
      }
      if ((flags & 1) || start.part > 1 - EPS) {
        seed(b, (1 - start.part) * length, connector, edgeSpeed, network.forwardFactors?.[start.index] ?? 1, start.distance);
      }
    }

    while (queue.items.length) {
      const [seconds, at] = queue.pop();
      if (seconds > travel[at]) continue;
      if (seconds > limit) break;
      for (const [next, gap, edgeFlags, factor] of network.adjacency[at]) {
        const candidate = seconds + gap / speedOn(edgeFlags, speed, walkingSpeed) * factor;
        if (candidate <= limit && candidate < travel[next]) {
          travel[next] = candidate;
          distance[next] = distance[at] + gap;
          previous[next] = at;
          queue.push([candidate, next]);
        }
      }
    }
    return { travel, distance, previous, speed, walkingSpeed };
  }

  function explore(network, start, speed, limit = Infinity, walkingSpeed = speed) {
    return { ...exploreFrom(network, [start], speed, limit, walkingSpeed), start };
  }

  function reachable(network, search, limit) {
    const { travel, speed, walkingSpeed, start } = search;
    const range = [];
    for (let i = 0; i < network.edges.length; i++) {
      const [u, v, length, flags] = network.edges[i];
      if (flags & network.excludedFlags) continue;
      const flatTime = length / speedOn(flags, speed, walkingSpeed);
      const forward = flatTime * (network.forwardFactors?.[i] ?? 1);
      const backward = flatTime * (network.backwardFactors?.[i] ?? 1);
      const spans = [];
      if ((flags & 1) && travel[u] < limit) {
        spans.push([0, Math.min(1, (limit - travel[u]) / forward)]);
      }
      if ((flags & 2) && travel[v] < limit) {
        spans.push([Math.max(0, 1 - (limit - travel[v]) / backward), 1]);
      }
      if (i === start.index) {
        const remaining = limit - start.distance / walkingSpeed;
        if (remaining > 0) spans.push([
          Math.max(0, start.part - ((flags & 2) ? remaining / backward : 0)),
          Math.min(1, start.part + ((flags & 1) ? remaining / forward : 0)),
        ]);
      }
      if (!spans.length) continue;
      spans.sort((a, b) => a[0] - b[0]);
      const merged = [spans[0]];
      for (let j = 1; j < spans.length; j++) {
        const last = merged[merged.length - 1], next = spans[j];
        if (next[0] <= last[1] + EPS) last[1] = Math.max(last[1], next[1]);
        else merged.push(next);
      }
      for (const [from, to] of merged) {
        if (to - from > EPS) range.push([interpolate(network.nodes[u], network.nodes[v], from),
                                         interpolate(network.nodes[u], network.nodes[v], to)]);
      }
    }
    return range;
  }

  function arrive(network, search, end) {
    const [u, v, length, flags] = network.edges[end.index];
    const { travel, distance, speed, walkingSpeed, start } = search;
    const edgeSpeed = speedOn(flags, speed, walkingSpeed);
    const forwardFactor = network.forwardFactors?.[end.index] ?? 1;
    const backwardFactor = network.backwardFactors?.[end.index] ?? 1;
    let seconds = Infinity;
    let lengthTraveled = Infinity;
    let terminal = -1;
    const consider = (node, fraction, factor) => {
      const gap = fraction * length;
      const candidate = travel[node] + gap / edgeSpeed * factor;
      if (candidate < seconds) {
        seconds = candidate;
        lengthTraveled = distance[node] + gap;
        terminal = node;
      }
    };
    if ((flags & 1) || end.part < EPS) {
      consider(u, end.part, forwardFactor);
    }
    if ((flags & 2) || end.part > 1 - EPS) {
      consider(v, 1 - end.part, backwardFactor);
    }
    const startsOnEdge = search.startsByEdge?.get(end.index) || (start?.index === end.index ? [start] : []);
    for (const nearby of startsOnEdge) {
      const direction = end.part - nearby.part;
      if (Math.abs(direction) < EPS || (direction > 0 && (flags & 1)) || (direction < 0 && (flags & 2))) {
        const gap = Math.abs(direction) * length;
        const factor = direction >= 0 ? forwardFactor : backwardFactor;
        const direct = nearby.distance / walkingSpeed + gap / edgeSpeed * factor;
        if (direct < seconds) {
          seconds = direct;
          lengthTraveled = nearby.distance + gap;
          terminal = -1;
        }
      }
    }
    return { seconds: seconds + end.distance / walkingSpeed, distance: lengthTraveled + end.distance, terminal };
  }

  function reverseNetwork(network) {
    if (network.reverse) return network.reverse;
    const adjacency = network.nodes.map(() => []);
    for (const [from, neighbors] of network.adjacency.entries()) {
      for (const [to, length, flags, factor] of neighbors) adjacency[to].push([from, length, flags, factor]);
    }
    const edges = network.edges.map(([u, v, length, flags]) => [
      u, v, length, (flags & ~3) | ((flags & 1) << 1) | ((flags & 2) >> 1),
    ]);
    // A reverse search follows original directed costs, including that direction's grade.
    network.reverse = {
      nodes: network.nodes, edges, adjacency,
      forwardFactors: network.backwardFactors, backwardFactors: network.forwardFactors,
    };
    return network.reverse;
  }

  function timesToDestinations(network, destinations, origins, speed, limit, walkingSpeed = speed) {
    if (!destinations.length) return new Float64Array(origins.length).fill(Infinity);
    // Traverse toward the origins so directed paths still measure travel to a facility.
    const reverse = reverseNetwork(network);
    const search = exploreFrom(reverse, destinations, speed, limit, walkingSpeed);
    search.startsByEdge = new Map();
    for (const destination of destinations) {
      if (!search.startsByEdge.has(destination.index)) search.startsByEdge.set(destination.index, []);
      search.startsByEdge.get(destination.index).push(destination);
    }
    return Float64Array.from(origins, origin => {
      if (!origin) return Infinity;
      const { seconds } = arrive(reverse, search, origin);
      return seconds <= limit ? seconds : Infinity;
    });
  }

  function route(network, search, end) {
    const arrival = arrive(network, search, end);
    if (!Number.isFinite(arrival.seconds)) return null;
    const path = [];
    for (let n = arrival.terminal; n !== -1; n = search.previous[n]) {
      path.push(network.nodes[n]);
    }
    path.reverse();
    return {
      seconds: arrival.seconds, distance: arrival.distance,
      path: [search.start.point, search.start.coordinate, ...path, end.coordinate, end.point],
    };
  }

  const api = { meters, networkSignature, withBicycleWalkLinks, makeNetwork, snap, explore, reachable, arrive, route, timesToDestinations };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WalkRouting = api;
})(globalThis);
