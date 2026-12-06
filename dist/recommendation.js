/* Rank facility-addition scenarios using the simulator's routing and parcel data. */
(function (root) {
  'use strict';

  // Preliminary site area filters for this project, in square meters.
  const MINIMUM_AREA = {
    'hospital-care': 1000, '병원': 1000, '종합병원': 2400, '요양병원': 950,
    '치과병원': 650, '한방병원': 750, '정신병원': 900,
    '도서관': 350, '공원': 650, '공원·놀이터': 650, '시장': 550, '학교': 2300, '유치원': 500,
    '보육시설': 250, '놀이터': 450, '운동장': 1800, '체육시설': 800,
    '문화시설': 500, '영화관': 650, '공연장': 700, '자연보호공간': 2500,
    '백화점': 2500, '쇼핑센터': 1200, '소방시설': 850, '행정기관': 500,
    '공공시설': 500, '주민공동시설': 300, '복지시설': 350,
    '어린이집·유치원': 250, '생활체육': 800, '주민센터·행정기관': 300,
  };
  const GROUP_AREA = { shopping: 120, health: 200, education: 350, culture: 350, civic: 300 };
  const PREFERRED_SEPARATION_M = 250;
  const OPEN_SPACE = new Set(['공원', '놀이터', '공원·놀이터', '운동장', '자연보호공간']);

  function minimumArea(type, group) {
    return MINIMUM_AREA[type] ?? GROUP_AREA[group] ?? 300;
  }

  function fitsParcel(parcel, uses, minArea, type) {
    if (parcel.landUse !== '대' || parcel.greenbelt || parcel.areaM2 < minArea || !(parcel.roadBoundaryM >= 2)) return false;
    if (OPEN_SPACE.has(type)) {
      return !uses.length && parcel.zones.some(zone => /주거|녹지/.test(zone));
    }
    return !uses.some(use => /공동주택|단독주택|공장|위험물 저장|발전시설/.test(use))
      && parcel.zones.some(zone => /주거|상업|준공업/.test(zone));
  }

  // '아깝게 탈락한' 필지: 주택이 들어서 있지 않고, 면적이 최소 기준의 70% 이상인 필지.
  // (도로·하천·개발제한구역 등은 후보 점 자료에서 이미 빠져 있다)
  const NEAR_MISS_AREA_RATIO = 0.7;
  function nearMissParcel(parcel, uses, minArea) {
    return !uses.some(use => /공동주택|단독주택/.test(use)) && parcel.areaM2 >= minArea * NEAR_MISS_AREA_RATIO;
  }

  function rankOrder(a, b) {
    return b.local - a.local || b.district - a.district
      || (b.walk?.trips ?? -1) - (a.walk?.trips ?? -1)
      || a.pnu.localeCompare(b.pnu);
  }

  async function recommend({ routing, gridAccess, baseline, start, points, parcels, buildingUses,
    nearbyWalk, matchesParcel, type, group, limit, gateDistance, signal, onProgress, includeConstrained = false }) {
    const { network, speed, walkingSpeed, origins, rows } = baseline;
    const search = routing.explore(network, start, speed, limit, walkingSpeed);
    const reviewRows = rows.filter(({ cell }, i) => cell.population > 0 && origins[i]
      && routing.arrive(network, search, origins[i]).seconds <= limit);
    const localGaps = reviewRows.filter(({ kind }) => kind === 'gap');
    const localIds = new Set(localGaps.map(({ cell }) => cell.grid_id));
    const reviewPopulation = reviewRows.reduce((sum, { cell }) => sum + cell.population, 0);
    const regionalPopulation = localGaps.reduce((sum, { cell }) => sum + cell.population, 0);
    const minArea = minimumArea(type, group);
    if (!localIds.size) return { recommendations: [], regionalPopulation, reviewPopulation, minArea, checked: 0, withLocalBenefit: 0 };

    const latitudes = localGaps.map(({ cell }) => cell.point[0]);
    const longitudes = localGaps.map(({ cell }) => cell.point[1]);
    const south = Math.min(...latitudes), north = Math.max(...latitudes);
    const west = Math.min(...longitudes), east = Math.max(...longitudes);
    const maxDistance = Math.max(speed / (network.minTimeFactor ?? 1), walkingSpeed) * limit + 100;
    const ranking = [];
    const constrained = []; // 부지 기준은 못 맞췄지만 '아깝게 탈락한' 필지 (includeConstrained일 때만)
    let checked = 0;
    let constrainedChecked = 0;
    let deadline = performance.now() + 25;
    for (const [pnu, lat, lng] of points) {
      if (performance.now() >= deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        deadline = performance.now() + 25;
        onProgress?.(checked);
      }
      signal?.throwIfAborted();
      const parcel = parcels.get(pnu);
      const uses = buildingUses[pnu] ?? [];
      if (!parcel) continue;
      const fits = fitsParcel(parcel, uses, minArea, type);
      if (!fits && !(includeConstrained && nearMissParcel(parcel, uses, minArea))) continue;
      const point = [lat, lng];
      const near = [Math.max(south, Math.min(north, lat)), Math.max(west, Math.min(east, lng))];
      if (routing.meters(point, near) > maxDistance) continue;
      const entrance = routing.snap(network, point, gateDistance);
      if (!entrance) continue;
      if (fits) checked++;
      else constrainedChecked++;
      const { benefit, highlighted } = gridAccess.addFacility(baseline, entrance);
      const localGrids = highlighted.map(({ cell }) => cell).filter(cell => localIds.has(cell.grid_id));
      const localDetail = highlighted.filter(({ cell }) => localIds.has(cell.grid_id))
        .map(({ cell, before, after }) => ({
          gridId: cell.grid_id, population: cell.population, point: cell.point, beforeSeconds: before, afterSeconds: after,
        }));
      const local = localGrids.reduce((sum, cell) => sum + cell.population, 0);
      if (!local) continue;
      const walk = nearbyWalk(point)?.reduce((best, link) => (
        !best || link.trips > best.trips || (link.trips === best.trips && link.distanceM < best.distanceM) ? link : best
      ), null);
      (fits ? ranking : constrained).push({ pnu, name: parcel.address, point, local, district: benefit.newlyCovered, walk: walk ?? null, localGrids, localDetail });
    }
    ranking.sort(rankOrder);
    const first = ranking.find(matchesParcel);
    const recommendations = [];
    if (first) {
      recommendations.push(first);
      const firstGrids = new Set(first.localGrids.map(cell => cell.grid_id));
      const alternatives = [];
      for (const candidate of ranking) {
        if (candidate.pnu === first.pnu) continue;
        const exclusiveLocal = candidate.localGrids.reduce((sum, cell) =>
          firstGrids.has(cell.grid_id) ? sum : sum + cell.population, 0);
        const separationM = routing.meters(first.point, candidate.point);
        alternatives.push({ ...candidate, exclusiveLocal, separationM });
      }
      alternatives.sort((a, b) =>
        Number(b.exclusiveLocal > 0) - Number(a.exclusiveLocal > 0)
        || Number(b.separationM >= PREFERRED_SEPARATION_M) - Number(a.separationM >= PREFERRED_SEPARATION_M)
        || b.exclusiveLocal - a.exclusiveLocal || rankOrder(a, b));
      const second = alternatives.find(matchesParcel);
      if (second) {
        first.exclusiveLocal = first.local - (second.local - second.exclusiveLocal);
        recommendations.push(second);
      }
    }
    // 추천 1순위보다 수혜 인구가 큰데 부지 기준 때문에 빠진 필지 중 가장 큰 곳
    constrained.sort(rankOrder);
    const bestConstrained = includeConstrained
      ? constrained.find(candidate => (!first || candidate.local > first.local) && matchesParcel(candidate)) ?? null
      : null;
    const strip = ({ localGrids, localDetail, ...candidate }) => ({ ...candidate, grids: localDetail });
    return {
      constrained: bestConstrained ? strip(bestConstrained) : null,
      constrainedChecked,
      recommendations: recommendations.map(strip),
      regionalPopulation, reviewPopulation, minArea, checked, withLocalBenefit: ranking.length, preferredSeparationM: PREFERRED_SEPARATION_M,
    };
  }

  const api = { recommend, minimumArea };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FacilityRecommendation = api;
})(globalThis);
