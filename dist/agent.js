'use strict';

/*
 * Agentic AI layer for the 관악구 15분 생활권 시뮬레이터.
 * This file is loaded after app.js and grid-access.js, and reuses their
 * top-level bindings (state, gridAccess, choices, selectCoverageLocation,
 * COVERAGE_CATEGORIES, getGridCells, activeRouting, MAX_TIME, ORIGIN_SNAP_M,
 * routing) directly — classic <script> tags on one page share one lexical
 * scope for top-level const/let, so no window.* export was needed on the
 * app.js side for this to work.
 */

window.GwanakAgent = window.GwanakAgent || {};

function agentActiveModel() {
  gridAccess ??= window.GridAccess.create(routing, getGridCells(), MAX_TIME, ORIGIN_SNAP_M);
  return activeRouting();
}

function agentGridScore(model, cell) {
  const values = [];
  for (const category of COVERAGE_CATEGORIES) {
    const result = gridAccess.coverage(model, category);
    const row = result.rows.get(cell.grid_id);
    if (!row || row.kind === 'unknown' || row.kind === 'unlinked') continue;
    values.push(row.reached / result.services.length);
  }
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

// ---- 격자 위치를 사람이 읽을 수 있는 주소로 바꾼다 ----
// 격자 중심에서 가장 가까운 도로명주소(지번 동 이름 포함)와, 300m 이내의 대표 장소(아파트 단지·역 등)를 붙인다.
const AGENT_LANDMARK_KINDS = new Set(['아파트 단지', '철도·지하철', '교통시설', '지명', '자연 지명', '문화·여가', '지도 장소', '역사 장소']);
const AGENT_LANDMARK_RADIUS_M = 300;
const agentLocationCache = new Map();
let agentAddressPoints = null;
let agentLandmarkPoints = null;
let agentGridCenter = null;

function agentMeters([lat1, lng1], [lat2, lng2]) {
  const y = (lat2 - lat1) * 111195;
  const x = (lng2 - lng1) * 111195 * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
  return Math.hypot(x, y);
}

function agentNearest(points, point) {
  let best = null;
  let bestDistance = Infinity;
  for (const entry of points) {
    const distance = agentMeters(point, entry.point);
    if (distance < bestDistance) { best = entry; bestDistance = distance; }
  }
  return best ? { entry: best, distance: bestDistance } : null;
}

function agentGridLocation(gridId) {
  if (agentLocationCache.has(gridId)) return agentLocationCache.get(gridId);
  const places = window.GWANAK_SEARCH_PLACES || [];
  agentAddressPoints ??= places.filter(entry => entry.kind === '도로명주소' && entry.point);
  agentLandmarkPoints ??= places.filter(entry => AGENT_LANDMARK_KINDS.has(entry.kind) && entry.point && entry.name);
  agentGridCenter ??= new Map(getGridCells().map(cell => [cell.grid_id, cell.point]));
  const center = agentGridCenter.get(gridId);
  let location = null;
  if (center) {
    const address = agentNearest(agentAddressPoints, center);
    const landmark = agentNearest(agentLandmarkPoints, center);
    const lot = address?.entry.aliases?.find(alias => /동\s/.test(alias)) ?? null; // 예: '신림동 255-33'
    const dong = lot ? lot.split(/\s/)[0] : null;
    const parts = [];
    if (address) parts.push((dong ? dong + ' ' : '') + address.entry.address + ' 일대');
    if (landmark && landmark.distance <= AGENT_LANDMARK_RADIUS_M) parts.push(landmark.entry.name + ' 인근');
    location = parts.join(', ') || null;
  }
  agentLocationCache.set(gridId, location);
  return location;
}

// 도구 결과 안의 모든 gridId 옆에 location(주소)을 붙인다.
function agentAttachLocations(value) {
  if (Array.isArray(value)) { value.forEach(agentAttachLocations); return value; }
  if (value && typeof value === 'object') {
    if (typeof value.gridId === 'string' && !('location' in value)) {
      try { value.location = agentGridLocation(value.gridId); } catch { value.location = null; }
    }
    Object.values(value).forEach(agentAttachLocations);
  }
  return value;
}

function agentAllGridScores(model) {
  return getGridCells().filter(cell => cell.population > 0)
    .map(cell => ({ cell, score: agentGridScore(model, cell) }));
}

// ① 장소 검색 — 이름/주소로 찾아 해당 거주 격자로 이동하고 레이더 진단을 반환한다.
function toolSearchPlace({ query }) {
  if (!query) return { ok: false, message: '검색어가 없어요.' };
  const matches = choices(query, 'coverageSearch');
  if (!matches.length) return { ok: false, message: `"${query}"에 해당하는 장소를 찾지 못했어요.` };
  const place = matches[0];
  selectCoverageLocation(place);
  const cell = state.coverageLocation?.cells?.[0];
  if (!cell) return { ok: false, message: `"${place.name}"은 찾았지만 거주 인구가 있는 격자를 확인하지 못했어요.` };
  const model = agentActiveModel();
  const axes = COVERAGE_CATEGORIES.map(category => {
    const result = gridAccess.coverage(model, category);
    const row = result.rows.get(cell.grid_id);
    return {
      label: category.label,
      reached: row?.reached ?? 0,
      total: result.services.length,
      kind: row?.kind ?? 'unknown',
    };
  });
  return {
    ok: true,
    place: place.name,
    gridId: cell.grid_id,
    population: cell.population,
    axes,
  };
}

// ④ 우선순위 — 점수가 가장 낮은(개선이 시급한) 격자를 인구와 함께 반환한다.
function toolTopPriorityGrids({ limit = 5 } = {}) {
  const model = agentActiveModel();
  const scored = agentAllGridScores(model).filter(row => row.score !== null);
  scored.sort((a, b) => a.score - b.score || b.cell.population - a.cell.population);
  return scored.slice(0, Math.max(1, Math.min(limit, 20))).map(row => ({
    gridId: row.cell.grid_id,
    population: row.cell.population,
    scorePercent: Math.round(row.score * 100),
  }));
}

// ⑧ 형평성 — 인구는 많은데 점수는 낮은 격자를 인구순으로 반환한다.
function toolEquityGrids({ minPopulation = 300, maxScore = 50, limit = 5 } = {}) {
  const model = agentActiveModel();
  const scored = agentAllGridScores(model).filter(row =>
    row.score !== null && row.cell.population >= minPopulation && row.score * 100 <= maxScore);
  scored.sort((a, b) => b.cell.population - a.cell.population);
  return scored.slice(0, Math.max(1, Math.min(limit, 20))).map(row => ({
    gridId: row.cell.grid_id,
    population: row.cell.population,
    scorePercent: Math.round(row.score * 100),
  }));
}

// ⑤ 원인 진단 — 장소명 또는 격자 ID로 왜 점수가 낮은지, 어떤 분야가 부족하고 가장 가까운 시설까지
// 얼마나 걸리는지를 반환한다.
function toolDiagnoseGrid({ query, gridId } = {}) {
  let targetGridId = gridId;
  let place;
  if (!targetGridId) {
    if (!query) return { ok: false, message: '격자 ID나 장소명을 알려주세요.' };
    const matches = choices(query, 'coverageSearch');
    if (!matches.length) return { ok: false, message: `"${query}"에 해당하는 장소를 찾지 못했어요.` };
    place = matches[0];
    selectCoverageLocation(place);
    const cell = state.coverageLocation?.cells?.[0];
    if (!cell) return { ok: false, message: `"${place.name}"은 찾았지만 거주 인구가 있는 격자를 확인하지 못했어요.` };
    targetGridId = cell.grid_id;
  }
  const model = agentActiveModel();
  const { gaps, unresolved } = gridAccess.diagnose(model, targetGridId, COVERAGE_CATEGORIES, null);
  if (!gaps.length) {
    return {
      ok: true,
      gridId: targetGridId,
      place: place?.name ?? null,
      message: unresolved
        ? '일부 시설 유형은 도로망에 연결된 수록 출입구가 없어 도달 여부를 확인하기 어려워요.'
        : '이 격자는 대표 서비스 전 분야에 15분 안에 도달할 수 있어요.',
      gaps: [],
    };
  }
  return {
    ok: true,
    gridId: targetGridId,
    place: place?.name ?? null,
    gaps: gaps.map(gap => ({
      label: gap.label,
      facilityName: gap.facilityName ?? null,
      seconds: gap.seconds,
      overByMinutes: gap.seconds != null ? Math.round((gap.seconds - MAX_TIME) / 60) : null,
      distanceMeters: gap.distance != null ? Math.round(gap.distance) : null,
      detour: gap.detour ?? false,
    })),
  };
}

// ② 거리/시간 질의 — 특정 장소에서 지정한 시설 유형까지 가장 가까운 시설의 실제 이동 시간을
// 15분 기준과 무관하게 계산한다 (diagnose_grid의 탐색 로직을 15분 제한 없이 일반화한 버전).
function toolTimeToNearest({ query, gridId, type } = {}) {
  if (!type) return { ok: false, message: '찾을 시설 유형(예: 병원, 도서관)을 알려주세요.' };
  let targetGridId = gridId;
  let place;
  if (!targetGridId) {
    if (!query) return { ok: false, message: '출발지(장소명 또는 격자 ID)를 알려주세요.' };
    const matches = choices(query, 'coverageSearch');
    if (!matches.length) return { ok: false, message: `"${query}"에 해당하는 장소를 찾지 못했어요.` };
    place = matches[0];
    selectCoverageLocation(place);
    const cell = state.coverageLocation?.cells?.[0];
    if (!cell) return { ok: false, message: `"${place.name}"은 찾았지만 거주 인구가 있는 격자를 확인하지 못했어요.` };
    targetGridId = cell.grid_id;
  }
  const model = agentActiveModel();
  const origin = gridAccess.originFor(model, targetGridId);
  if (!origin) return { ok: false, message: '해당 격자의 출발 지점을 도로망에서 찾지 못했어요.' };

  let matchedTypes = null;
  let matchedLabel = null;
  outer: for (const category of COVERAGE_CATEGORIES) {
    for (const [label, types] of category.services) {
      if (label.includes(type) || type.includes(label)) {
        matchedTypes = types;
        matchedLabel = label;
        break outer;
      }
    }
  }
  if (!matchedTypes) return { ok: false, message: `"${type}"에 해당하는 시설 유형을 찾지 못했어요.` };

  const { network, access, speed, walkingSpeed } = model;
  const search = routing.explore(network, origin, speed, Infinity, walkingSpeed);
  let best;
  for (const [facility, entrances] of access) {
    if (!matchedTypes.includes(facility.type)) continue;
    for (const entrance of entrances) {
      const arrival = routing.arrive(network, search, entrance);
      if (Number.isFinite(arrival.seconds) && (!best || arrival.seconds < best.seconds)) {
        best = { ...arrival, entrance, facilityName: facility.name };
      }
    }
  }
  if (!best) {
    return {
      ok: true, gridId: targetGridId, place: place?.name ?? null, label: matchedLabel,
      message: `"${matchedLabel}" 유형의 도달 가능한 시설을 찾지 못했어요.`,
    };
  }
  return {
    ok: true,
    gridId: targetGridId,
    place: place?.name ?? null,
    label: matchedLabel,
    facilityName: best.facilityName,
    seconds: Math.round(best.seconds),
    minutes: Math.round(best.seconds / 60),
    distanceMeters: Math.round(best.distance),
    within15min: best.seconds <= MAX_TIME,
  };
}

// ⑥ 시설유형별 약점 — 관악구 전체에서 어떤 분야(상업/의료/교육·보육/문화·여가/행정·복지)가
// 가장 부족한지, 분야별로 15분 내 완전히 도달 가능한 인구 비율을 집계해 약한 순으로 반환한다.
function toolCategoryWeakness() {
  const model = agentActiveModel();
  const cells = getGridCells().filter(cell => cell.population > 0);
  const totalPopulation = cells.reduce((sum, cell) => sum + cell.population, 0);
  const ranking = COVERAGE_CATEGORIES.map(category => {
    const result = gridAccess.coverage(model, category);
    let reachedPopulation = 0;
    for (const cell of cells) {
      const row = result.rows.get(cell.grid_id);
      if (row?.kind === 'reached') reachedPopulation += cell.population;
    }
    const reachedPercent = totalPopulation ? Math.round((reachedPopulation / totalPopulation) * 1000) / 10 : null;
    return { label: category.label, reachedPercent, reachedPopulation, totalPopulation };
  });
  ranking.sort((a, b) => (a.reachedPercent ?? 0) - (b.reachedPercent ?? 0));
  return { ok: true, ranking };
}

// ③ 후보 비교 — 검토할 장소를 기준으로 15분 사각지대를 가장 많이 해소하는 신규 시설 후보
// 두 곳을 추천한다 (recommend()를 그대로 사용, 기존 "개선안 비교" 탭과 같은 로직).
async function toolCompareCandidates({ query, gridId, type } = {}, { signal, onStatus } = {}) {
  const model = agentActiveModel();
  let place;
  if (gridId) {
    // 앞 단계(격자 찾기·진단)에서 받은 격자 번호로 바로 검토한다
    const cell = getGridCells().find(c => c.grid_id === gridId);
    if (!cell) return { ok: false, message: `격자 "${gridId}"를 찾지 못했어요.` };
    place = { name: agentGridLocation(gridId) ?? gridId, point: cell.point, gridId };
  } else {
    if (!query) return { ok: false, message: '검토할 장소(아파트 단지명·주소)나 격자 번호를 알려주세요.' };
    const matches = choices(query, 'coverageSearch');
    if (!matches.length) return { ok: false, message: `"${query}"에 해당하는 장소를 찾지 못했어요. 앞 단계 결과에 격자 번호가 있으면 gridId로 다시 호출하세요.` };
    place = matches[0];
  }

  if (!model.bounds.contains(place.point)) return { ok: false, message: '해당 장소는 관악구 분석 범위 밖이에요.' };
  let start = place.gridId ? gridAccess.originFor(model, place.gridId) : startFor(model.network, model.access, place);
  let startNote = null;
  let mapOrigin = place.gridId ? { name: place.name, point: place.point, gridId: place.gridId } : place;
  if (!start) {
    // '신림동'처럼 넓은 지명은 대표 지점이 도로에서 멀어 연결이 안 될 수 있다.
    // 그럴 때는 대표 지점에서 가장 가까운 거주 격자를 기준점으로 삼는다.
    const nearby = getGridCells().filter(cell => cell.population > 0)
      .map(cell => ({ cell, distance: agentMeters(place.point, cell.point) }))
      .sort((a, b) => a.distance - b.distance).slice(0, 15);
    for (const { cell, distance } of nearby) {
      const origin = gridAccess.originFor(model, cell.grid_id);
      if (!origin) continue;
      start = origin;
      mapOrigin = { name: agentGridLocation(cell.grid_id) ?? '거주 격자 ' + cell.grid_id, point: cell.point, gridId: cell.grid_id };
      startNote = `'${place.name}'은 넓은 지역 이름이라, 대표 지점에서 약 ${Math.round(distance)}m 떨어진 가장 가까운 거주 격자(`
        + `${agentGridLocation(cell.grid_id) ?? cell.grid_id})를 기준으로 검토함`;
      break;
    }
  }
  if (!start) return { ok: false, message: '검토할 지점을 현재 도로망에 연결할 수 없어요. 아파트 단지명이나 도로명 주소로 다시 알려주세요.' };

  if (!type) {
    return { ok: false, message: '검토할 시설 유형(type)이 없어요. 직전 진단에서 부족했던 분야(예: 생활체육, 보건소, 경찰시설)를 type으로 넣거나, 사용자에게 어떤 시설을 검토할지 물어보세요.' };
  }
  let scenarioType = null;
  let matchedEntry = null;
  {
    for (const [key, entry] of SCENARIO_FACILITY_TYPES) {
      if (entry.label.includes(type) || type.includes(entry.label) || key.includes(type)) {
        scenarioType = key;
        matchedEntry = entry;
        break;
      }
    }
    if (!matchedEntry) return { ok: false, message: `"${type}"에 해당하는 시설 유형을 찾지 못했어요.` };
  }

  const existing = facilitiesOfType(model.access, scenarioType).filter(([, entrances]) => entrances.length);
  if (!existing.length) {
    return { ok: false, message: '이 시설 유형은 도로망에 연결된 기존 시설 자료가 없어 추천을 계산할 수 없어요.' };
  }
  if (!populationData || !recommendationData || !window.FacilityRecommendation) {
    return { ok: false, message: '후보 추천에 필요한 격자 또는 부지 자료를 불러오지 못했어요.' };
  }

  onStatus?.('필지 자료 불러오는 중');
  const parcels = await loadParcels();
  if (!parcels) return { ok: false, message: '필지 자료를 불러오지 못했어요.' };
  onStatus?.('후보 부지 계산 중');
  recommendationParcels ??= new Map(parcels.map(parcel => [parcel.pnu, parcel]));

  const baseline = gridBaseline(model, scenarioType, existing.flatMap(([, entrances]) => entrances));
  const result = await window.FacilityRecommendation.recommend({
    routing, gridAccess, baseline, start, type: scenarioType, group: existing[0][0].group,
    ...recommendationData, parcels: recommendationParcels, nearbyWalk: candidateData.nearbyWalk,
    matchesParcel: ({ point, pnu }) => candidateData.compare(point).parcel.pnu === pnu,
    limit: MAX_TIME, gateDistance: GATE_SNAP_M, includeConstrained: true,
    signal, onProgress: checked => onStatus?.(`후보 부지 계산 중 · 필지 ${checked.toLocaleString('ko-KR')}곳 검토`),
  });

  const { recommendations, regionalPopulation, reviewPopulation, checked, minArea } = result;
  const describe = r => ({
    name: r.name,
    pnu: r.pnu,
    point: r.point,
    beneficiaries: {
      description: '검토 지역에서 기존에 15분 안에 접근하지 못하다가 새로 도달하게 되는 주민',
      newlyReachedPopulation: r.local,
      districtWideNewlyReachedPopulation: r.district,
      ...agentGridSummary(r.grids || []),
    },
    site: agentSiteEvidence(r.point, minArea, scenarioType),
  });
  const [one, two] = recommendations;
  // 수혜 인구는 더 크지만 부지 기준 미달로 추천에서 빠진 필지
  const excludedCandidate = result.constrained ? {
    description: '부지 기준을 충족하지 못해 추천에서 제외된 필지 중 수혜 인구가 가장 큰 곳 (추천 후보 아님)',
    ...describe(result.constrained),
    morePopulationThanCandidate1: one ? result.constrained.local - one.local : null,
  } : null;
  // 처음 찾은 목표 격자(gridId로 받은 곳)가 추천 후보로 실제 해결되는지 확인
  const targetGridId = gridId || place.gridId || null;
  let targetCheck = null;
  if (targetGridId) {
    const row = baseline.rows.find(r => r.cell.grid_id === targetGridId);
    const covers = r => !!r && (r.grids || []).some(g => g.gridId === targetGridId);
    const name = agentGridLocation(targetGridId) ?? targetGridId;
    const pop = row?.cell.population ?? null;
    if (row && row.kind !== 'gap') {
      targetCheck = { targetGridId, location: name, population: pop, status: 'already_reached',
        summary: `목표 지역(${name})은 이미 기존 ${matchedEntry.label} 시설에 15분 안에 갈 수 있어 신규 시설로 바뀌는 점이 없음` };
    } else {
      const by1 = covers(one), by2 = covers(two), byExcluded = covers(result.constrained);
      const solved = by1 || by2;
      targetCheck = {
        targetGridId, location: name, population: pop, solvedByCandidate1: by1, solvedByCandidate2: by2,
        solvedByExcludedParcel: byExcluded, status: solved ? 'solved' : 'not_solved',
        summary: solved
          ? `목표 지역(${name}, ${pop}명)은 ${[by1 && '후보1', by2 && '후보2'].filter(Boolean).join('·')}로 15분 안에 도달하게 됨`
          : `추천 후보 두 곳으로는 목표 지역(${name}, ${pop}명)이 여전히 15분 안에 도달하지 못함. 후보의 수혜 주민은 목표 지역이 아닌 주변 격자 주민임`
            + (byExcluded ? `. 목표 지역까지 닿는 곳은 부지 기준 미달로 제외된 필지(${result.constrained.name})뿐임 → 현행 부지 기준 안에서는 목표 지역을 해결할 수 없음` : ''),
      };
    }
  }
  const excludedFinding = excludedCandidate
    ? `수혜 인구가 더 큰 필지 ${excludedCandidate.name}(${excludedCandidate.beneficiaries.newlyReachedPopulation}명`
      + (one ? `, 후보1보다 ${excludedCandidate.morePopulationThanCandidate1}명 많음` : '')
      + `)는 부지 제약(${(excludedCandidate.site.parcel.siteIssues || []).join('; ') || excludedCandidate.site.parcel.status || '확인 불가'})으로 추천에서 제외됨`
    : null;

  if (!recommendations.length) {
    const base = { ok: true, place: place.name, startNote, label: matchedEntry.label, found: false, excludedCandidate,
      findings: excludedFinding ? [excludedFinding] : [] };
    if (regionalPopulation > 0) {
      return { ...base,
        message: `${matchedEntry.label} 15분 사각지대 인구 ${regionalPopulation}명. ` + (checked
          ? `도로망에 연결된 부지 ${checked}곳을 검토했지만 조건을 만족하는 부지를 찾지 못했어요.`
          : '면적·용도지역 등 부지 기준을 충족하는 후보를 찾지 못했어요.'),
      };
    }
    if (reviewPopulation > 0) {
      return { ...base,
        message: `검토 지역 주민 ${reviewPopulation}명이 모두 기존 ${matchedEntry.label} 시설에 15분 안에 갈 수 있어요. 신규 수혜 인구는 0명이에요.`,
      };
    }
    return { ...base, message: '이 출발지의 15분 검토 지역에서 분석 가능한 거주 격자를 찾지 못했어요.' };
  }
  agentShowOnScenarioMap({ origin: mapOrigin, scenarioType, one, two, regionalPopulation, minArea, label: matchedEntry.label });
  const candidate1 = describe(one);
  const candidate2 = two ? { ...describe(two), separationMetersFromCandidate1: Math.round(two.separationM) } : null;
  const comparison = two ? agentCompareEvidence(candidate1, candidate2, one.grids || [], two.grids || []) : { findings: [] };
  if (excludedFinding) comparison.findings.unshift(excludedFinding);
  if (targetCheck?.status === 'not_solved') comparison.findings.unshift(targetCheck.summary);
  return {
    ok: true,
    place: place.name,
    startNote,
    label: matchedEntry.label,
    found: true,
    reviewArea: {
      description: '출발지에서 15분 안에 갈 수 있는 검토 지역',
      residentPopulation: reviewPopulation,
      gapPopulation: regionalPopulation,
      parcelsChecked: checked,
      siteRule: `지목 '대', 개발제한구역 아님, 면적 ${minArea}㎡ 이상, 도로 접면 2m 이상, 용도지역·기존 건축물 용도 조건`,
    },
    candidate1,
    candidate2,
    excludedCandidate,
    targetCheck,
    excludedCheck: excludedCandidate
      ? `부지 기준을 아깝게 못 맞춘 필지 ${result.constrainedChecked ?? 0}곳 중 후보1보다 수혜 인구가 큰 곳이 있어 함께 비교함`
      : `부지 기준을 아깝게 못 맞춘 필지(면적이 최소 기준의 70% 이상이고 주택이 없는 필지) ${result.constrainedChecked ?? 0}곳도 계산했지만, 후보1보다 수혜 인구가 큰 곳은 없음. 즉 부지 제약 때문에 더 좋은 곳을 놓친 경우는 없음`,
    comparison,
  };
}

// AI가 추천한 후보 두 곳을 '개선안 비교' 탭에 그대로 띄운다 (화면의 자동 추천과 같은 방식).
// 지도 표시에 실패해도 답변은 계속 진행한다.
// 채팅창이 지도를 가리면, 가려지지 않은 왼쪽 공간 안에 후보와 수혜 격자가 다 보이도록 지도를 다시 맞춘다.
function agentFitVisibleMap() {
  const points = ['origin', 'one', 'two'].map(slot => scenario[slot]?.point).filter(Boolean);
  if (!points.length) return;
  const bounds = L.latLngBounds(points);
  for (const { cell } of analysisByGrid.values()) bounds.extend(cell.bounds);
  agentFitBoundsVisible(bounds);
}

function agentFitBoundsVisible(bounds) {
  try {
    const panel = document.getElementById('agentPanel');
    const mapRect = map.getContainer().getBoundingClientRect();
    let right = 20;
    if (panel && !panel.hidden) {
      const panelRect = panel.getBoundingClientRect();
      const overlap = mapRect.right - panelRect.left;
      // 채팅창이 지도의 60% 이상을 덮는 좁은 화면에서는 여백을 주지 않는다
      if (overlap > 0 && overlap < mapRect.width * 0.6) right = overlap + 20;
    }
    map.fitBounds(bounds, { paddingTopLeft: [30, 70], paddingBottomRight: [right, 30], maxZoom: 16, animate: false });
  } catch (err) {
    console.warn('[agent] 지도 맞춤 실패', err);
  }
}

// ---- 격자 목록 답변을 지도에 ①②③으로 표시 ----
let agentGridLayer = null;
function agentClearGridHighlight() {
  agentGridLayer?.clearLayers();
}

function agentHighlightGrids(items) {
  const cells = new Map(getGridCells().map(cell => [cell.grid_id, cell]));
  const rows = (items || []).filter(item => item?.gridId && cells.has(item.gridId)).slice(0, 20);
  if (!rows.length) return 0;
  agentGridLayer ??= L.layerGroup().addTo(map);
  agentGridLayer.clearLayers();
  const bounds = L.latLngBounds([]);
  const escape = text => String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  rows.forEach((item, index) => {
    const cell = cells.get(item.gridId);
    const rank = String.fromCharCode(0x2460 + index); // ①②③…
    const name = item.location ?? '격자 ' + item.gridId;
    const facts = [];
    if (item.population != null) facts.push('인구 ' + Number(item.population).toLocaleString('ko-KR') + '명');
    if (item.scorePercent != null) facts.push('점수 ' + item.scorePercent + '%');
    const popup = '<div class="agent-grid-popup"><strong>' + rank + ' ' + escape(name) + '</strong>'
      + '<span>' + escape(facts.join(' · ')) + '</span><small>격자 ' + escape(item.gridId) + '</small>'
      + '<button type="button" class="agent-grid-diagnose">이 격자 진단 보기</button></div>';
    // 번호·사각형을 누르면 지도 클릭(출발지 변경)으로 넘어가지 않고, 그 격자로 확대해 정보 말풍선을 연다
    const open = event => {
      if (event) L.DomEvent.stop(event);
      map.setView(cell.point, Math.max(map.getZoom(), 17), { animate: true });
      L.popup({ offset: [0, -10], autoPan: true, className: 'agent-grid-popup-wrap' })
        .setLatLng(cell.point).setContent(popup).openOn(map);
      setTimeout(() => {
        document.querySelector('.agent-grid-popup .agent-grid-diagnose')?.addEventListener('click', () => {
          map.closePopup();
          agentDiagnoseGridOnMap(cell);
        }, { once: true });
      }, 0);
    };
    L.polygon(cell.ring, { color: '#d93025', weight: 2.5, fillColor: '#ff6b5e', fillOpacity: .32, bubblingMouseEvents: false })
      .bindTooltip(rank + ' ' + name + (facts.length ? ' · ' + facts.join(' · ') : ''), { sticky: true })
      .on('click', open)
      .addTo(agentGridLayer);
    L.marker(cell.point, {
      keyboard: true, bubblingMouseEvents: false, title: rank + ' ' + name, riseOnHover: true,
      icon: L.divIcon({ className: 'agent-grid-badge', html: '<span>' + (index + 1) + '</span>', iconSize: [26, 26] }),
    }).on('click', open).addTo(agentGridLayer);
    bounds.extend(cell.bounds);
  });
  agentFitBoundsVisible(bounds);
  return rows.length;
}

// 사각지대 탭으로 넘어가 해당 격자의 레이더 진단을 연다
function agentDiagnoseGridOnMap(cell) {
  try {
    if (state.mode !== 'coverage') setMode('coverage');
    const select = (tries = 0) => {
      if (!analysisByGrid.size && tries < 20) return requestAnimationFrame(() => select(tries + 1));
      selectCoverageGrid(L.latLng(cell.point[0], cell.point[1]));
      map.setView(cell.point, Math.max(map.getZoom(), 16), { animate: false });
    };
    select();
  } catch (err) {
    console.warn('[agent] 격자 진단 열기 실패', err);
  }
}

let agentLastScenario = null;
function agentShowOnScenarioMap(args) {
  agentLastScenario = args;
  const { origin, scenarioType, one, two, regionalPopulation, minArea, label } = args;
  agentClearGridHighlight();
  try {
    clearRecommendation();
    scenario.type = byId('scenarioType').value = scenarioType;
    scenario.origin = origin;
    setPlaceInput('scenarioOrigin', origin);
    scenario.one = { name: one.name, point: one.point };
    scenario.two = two ? { name: two.name, point: two.point } : null;
    scenario.effect = 'both';
    recommendationReport = { one, two, regionalPopulation, minArea };
    setScenarioTarget('one');
    setMode('scenario');
    recommendationContext = recommendationKey();
    renderScenario(true);
    agentFitVisibleMap();
    showRecommendationStatus(`AI 추천 · ${label} 후보 ${two ? 2 : 1}곳 · 검토 지역 사각지대 인구 `
      + people(regionalPopulation) + ' · 대지 ' + minArea.toLocaleString('ko-KR') + '㎡ 이상 검토.');
    return true;
  } catch (err) {
    console.warn('[agent] 개선안 비교 탭 표시 실패', err);
    return false;
  }
}

// ⑨ 지도에 다시 보여주기 — 마지막으로 추천한 후보를 개선안 비교 탭에 다시 띄운다.
function toolShowCandidatesOnMap() {
  if (!agentLastScenario) {
    return { ok: false, message: '아직 추천한 후보가 없어요. 먼저 장소와 시설 종류로 신규 부지 추천을 해야 지도에 보여줄 수 있어요.' };
  }
  const shown = agentShowOnScenarioMap(agentLastScenario);
  const { origin, one, two, label } = agentLastScenario;
  return shown
    ? { ok: true, shown: true, facilityType: label, origin: origin.name, candidate1: one.name, candidate2: two?.name ?? null,
        message: '개선안 비교 탭으로 전환해 후보 위치와 새로 혜택받는 격자를 지도에 표시했어요.' }
    : { ok: false, message: '지도에 표시하는 중 문제가 생겼어요.' };
}

// ⑦ 가상 시나리오 비교 — 사용자가 직접 지정한 두 좌표에 같은 시설 유형을 지었을 때
// 신규로 15분 안에 도달 가능해지는 인구를 비교한다. fitsParcel은 recommendation.js의
// 내부(비공개) 함수라 외부에서 호출할 수 없으므로, 그 로직을 그대로 옮겨와 유지한다.
const AGENT_OPEN_SPACE_TYPES = new Set(['공원', '놀이터', '공원·놀이터', '운동장', '자연보호공간']);
function agentFitsParcel(parcel, uses, minArea, type) {
  if (parcel.landUse !== '대' || parcel.greenbelt || parcel.areaM2 < minArea || !(parcel.roadBoundaryM >= 2)) return false;
  if (AGENT_OPEN_SPACE_TYPES.has(type)) {
    return !uses.length && parcel.zones.some(zone => /주거|녹지/.test(zone));
  }
  return !uses.some(use => /공동주택|단독주택|공장|위험물 저장|발전시설/.test(use))
    && parcel.zones.some(zone => /주거|상업|준공업/.test(zone));
}

// ---- 후보 근거 헬퍼: 수혜 격자 · 부지 조건 · 보행 통행량 · 두 후보 비교를 코드에서 계산해 모델에 넘긴다 ----
const AGENT_OVERLAP_HIGH_RATIO = 0.5; // 작은 쪽 수혜 인구의 50% 이상이 겹치면 '거의 같은 주민'으로 표시
const AGENT_GRID_LIST_LIMIT = 20;     // 모델에 넘길 수혜 격자 수 (인구 많은 순). 답변에는 3개만 쓰고, 나머지는 후속 질문용
const AGENT_PARCEL_STATUS = { unmatched: '수록 필지 없음', ambiguous: '여러 필지에 걸침', unavailable: '필지 자료 없음' };

function agentWalkPeriod() {
  const days = window.GWANAK_WALK_VOLUME?.days;
  if (!days?.length) return null;
  const f = d => d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8);
  return { from: f(days[0]), to: f(days.at(-1)), dayCount: days.length };
}

function agentToMinutes(seconds) {
  return Number.isFinite(seconds) ? Math.round(seconds / 60) : null;
}

function agentGridSummary(grids) {
  const sorted = [...grids].sort((a, b) => b.population - a.population);
  return {
    gridCount: grids.length,
    totalPopulation: grids.reduce((sum, g) => sum + g.population, 0),
    grids: sorted.slice(0, AGENT_GRID_LIST_LIMIT).map(g => ({
      gridId: g.gridId,
      population: g.population,
      beforeMinutes: agentToMinutes(g.beforeSeconds), // null = 기존에는 15분 탐색 범위 안에서 도달 불가
      afterMinutes: agentToMinutes(g.afterSeconds),
    })),
    omittedGridCount: Math.max(0, grids.length - AGENT_GRID_LIST_LIMIT),
  };
}

function agentSiteEvidence(point, minArea, scenarioType) {
  const info = candidateData.compare(point);
  let parcel;
  if (info.parcel.status === 'found') {
    const p = info.parcel;
    const uses = recommendationData?.buildingUses?.[p.pnu] ?? [];
    const issues = [];
    if (p.landUse !== '대') issues.push(`지목이 '${p.landUse || '미확인'}'(대 아님)`);
    if (p.greenbelt) issues.push('개발제한구역 중첩');
    if (!(p.areaM2 >= minArea)) issues.push(`필지 면적 ${p.areaM2}㎡로 최소 기준 ${minArea}㎡ 미달`);
    if (!(p.roadBoundaryM >= 2)) issues.push(`도로 접면 ${p.roadBoundaryM ?? '확인 불가'}m로 기준 2m 미만`);
    if (AGENT_OPEN_SPACE_TYPES.has(scenarioType)) {
      if (uses.length) issues.push(`기존 건축물(${uses.join(', ')})이 있어 공원·녹지형 시설 부지로 부적합`);
      if (!p.zones.some(zone => /주거|녹지/.test(zone))) issues.push('용도지역이 주거·녹지가 아님');
    } else {
      const blocked = uses.filter(use => /공동주택|단독주택|공장|위험물 저장|발전시설/.test(use));
      if (blocked.length) issues.push(`기존 건축물 주용도(${blocked.join(', ')})와 충돌`);
      if (!p.zones.some(zone => /주거|상업|준공업/.test(zone))) issues.push('용도지역이 주거·상업·준공업이 아님');
    }
    parcel = {
      found: true, pnu: p.pnu, address: p.address, landUse: p.landUse, areaM2: p.areaM2, minimumAreaM2: minArea,
      zones: p.zones, roadBoundaryM: p.roadBoundaryM, greenbelt: p.greenbelt, buildingUses: uses,
      fitsSiteCriteria: issues.length === 0, siteIssues: issues,
      source: '지적도 · 도시계획(용도지역) · 건축물대장',
    };
  } else {
    parcel = { found: false, status: AGENT_PARCEL_STATUS[info.parcel.status] ?? info.parcel.status };
  }
  let walk;
  if (window.GWANAK_WALK_VOLUME) {
    const nearbyRoads = (candidateData.nearbyWalk(point) || [])
      .sort((a, b) => b.trips - a.trips || a.distanceM - b.distanceM)
      .filter((link, i, all) => all.findIndex(other => (other.name || other.id) === (link.name || link.id)) === i) // 같은 도로는 최다 구간만
      .slice(0, 3)
      .map(link => ({ road: link.name || '도로 구간 ' + link.id, trips: link.trips, distanceMeters: Math.round(link.distanceM) }));
    walk = {
      source: 'CAMUS Lab 보행 추정 통행', period: agentWalkPeriod(), radiusMeters: 100, unit: '건(도보 추정)',
      nearbyRoads, note: nearbyRoads.length ? null : '후보 반경 100m 이내에 집계된 도로 구간 없음',
    };
  } else {
    walk = { available: false, note: '보행 통행량 자료를 불러오지 못함' };
  }
  return { parcel, walk };
}

function agentCompareEvidence(c1, c2, grids1, grids2) {
  const ids1 = new Set(grids1.map(g => g.gridId));
  const shared = grids2.filter(g => ids1.has(g.gridId));
  const sharedPopulation = shared.reduce((sum, g) => sum + g.population, 0);
  const pop1 = grids1.reduce((sum, g) => sum + g.population, 0);
  const pop2 = grids2.reduce((sum, g) => sum + g.population, 0);
  const smaller = Math.min(pop1, pop2);
  const overlapRatio = smaller > 0 ? Math.round((sharedPopulation / smaller) * 100) / 100 : null;
  const larger = pop1 === pop2 ? null : pop1 > pop2 ? 1 : 2;
  const findings = [];
  if (larger) {
    const big = larger === 1 ? c1 : c2;
    const issues = big.site?.parcel?.siteIssues ?? [];
    if (big.site?.parcel?.found === false) findings.push(`수혜 인구가 더 큰 후보${larger}은 부지(필지) 정보를 확인할 수 없음: ${big.site.parcel.status}`);
    else if (issues.length) findings.push(`수혜 인구가 더 큰 후보${larger}에 부지 제약이 있음: ${issues.join('; ')}`);
  }
  if (overlapRatio !== null && overlapRatio >= AGENT_OVERLAP_HIGH_RATIO) {
    findings.push(`두 후보의 수혜 주민이 ${sharedPopulation}명 겹침(작은 쪽 수혜 인구의 ${Math.round(overlapRatio * 100)}%) — 거의 같은 주민에게 혜택을 줌`);
  }
  return {
    candidate1Population: pop1, candidate2Population: pop2, largerBeneficiary: larger,
    sharedPopulation, sharedGridCount: shared.length, overlapRatio,
    candidate1OnlyPopulation: pop1 - sharedPopulation, candidate2OnlyPopulation: pop2 - sharedPopulation,
    findings,
  };
}

function agentResolveScenarioType(type) {
  if (!type) return { scenarioType: 'hospital-care', matchedEntry: SCENARIO_FACILITY_TYPES.get('hospital-care') };
  for (const [key, entry] of SCENARIO_FACILITY_TYPES) {
    if (entry.label.includes(type) || type.includes(entry.label) || key.includes(type)) {
      return { scenarioType: key, matchedEntry: entry };
    }
  }
  return { scenarioType: null, matchedEntry: null };
}

async function toolCompareScenario({ point1, point2, type, label1, label2 } = {}) {
  const isPoint = p => Array.isArray(p) && p.length === 2 && p.every(n => typeof n === 'number');
  if (!isPoint(point1) || !isPoint(point2)) {
    return { ok: false, message: '두 후보 지점을 각각 [위도, 경도] 형태로 알려주세요.' };
  }
  const model = agentActiveModel();
  if (!model.bounds.contains(point1) || !model.bounds.contains(point2)) {
    return { ok: false, message: '후보 지점 중 하나 이상이 관악구 분석 범위 밖이에요.' };
  }
  const { scenarioType, matchedEntry } = agentResolveScenarioType(type);
  if (!scenarioType) return { ok: false, message: `"${type}"에 해당하는 시설 유형을 찾지 못했어요.` };

  const existing = facilitiesOfType(model.access, scenarioType).filter(([, entrances]) => entrances.length);
  if (!existing.length) {
    return { ok: false, message: '이 시설 유형은 도로망에 연결된 기존 시설 자료가 없어 비교를 계산할 수 없어요.' };
  }
  const baseline = gridBaseline(model, scenarioType, existing.flatMap(([, entrances]) => entrances));
  const minArea = window.FacilityRecommendation.minimumArea(scenarioType, existing[0][0].group);

  const parcels = await loadParcels();
  if (parcels) recommendationParcels ??= new Map(parcels.map(parcel => [parcel.pnu, parcel]));

  const gridLists = [];
  function evaluate(point, label) {
    const entrance = routing.snap(model.network, point, GATE_SNAP_M);
    const site = parcels ? agentSiteEvidence(point, minArea, scenarioType) : null;
    if (!entrance) {
      gridLists.push([]);
      return { label: label ?? null, point, site, beneficiaries: null, message: '이 지점을 도로망에 연결하지 못했어요.' };
    }
    const { benefit, highlighted } = gridAccess.addFacility(baseline, entrance);
    const grids = highlighted.map(({ cell, before, after }) => ({
      gridId: cell.grid_id, population: cell.population, beforeSeconds: before, afterSeconds: after,
    }));
    gridLists.push(grids);
    return {
      label: label ?? null,
      point,
      beneficiaries: {
        description: '관악구 전체에서 기존에 15분 안에 접근하지 못하다가 새로 도달하게 되는 주민',
        newlyReachedPopulation: benefit.newlyCovered,
        ...agentGridSummary(grids),
      },
      site,
    };
  }

  const candidate1 = evaluate(point1, label1);
  const candidate2 = evaluate(point2, label2);
  return {
    ok: true,
    facilityType: matchedEntry.label,
    siteRule: `지목 '대', 개발제한구역 아님, 면적 ${minArea}㎡ 이상, 도로 접면 2m 이상, 용도지역·기존 건축물 용도 조건`,
    candidate1,
    candidate2,
    comparison: agentCompareEvidence(candidate1, candidate2, gridLists[0], gridLists[1]),
  };
}

window.GwanakAgent.tools = {
  search_place: toolSearchPlace,
  top_priority_grids: toolTopPriorityGrids,
  equity_grids: toolEquityGrids,
  diagnose_grid: toolDiagnoseGrid,
  time_to_nearest: toolTimeToNearest,
  category_weakness: toolCategoryWeakness,
  compare_candidates: toolCompareCandidates,
  compare_scenario: toolCompareScenario,
  show_candidates_on_map: toolShowCandidatesOnMap,
};

const AGENT_TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'show_candidates_on_map',
      description: '가장 최근에 추천한 신규 부지 후보를 지도의 개선안 비교 탭에 다시 표시한다. 사용자가 "지도에 보여줘", "개선안 비교에서 보여줘", "위치 보여줘"처럼 방금 추천한 후보를 화면에서 보고 싶어 할 때 사용한다.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_place',
      description: '아파트 단지명, 시설명, 또는 주소로 장소를 검색해 해당 거주 격자로 지도를 이동하고 15분 생활권 레이더 진단을 반환한다.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '검색할 장소명, 시설명 또는 주소' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'top_priority_grids',
      description: '관악구 전체 거주 격자 중 15분 생활권 점수가 가장 낮은(개선이 시급한) 격자를 인구와 함께 순서대로 반환한다.',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: '반환할 격자 개수 (기본 5, 최대 20)' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'equity_grids',
      description: '인구가 일정 수 이상이면서 15분 생활권 점수가 낮은, 즉 혜택을 못 받는 인구가 몰린 격자를 인구순으로 반환한다.',
      parameters: {
        type: 'object',
        properties: {
          minPopulation: { type: 'integer', description: '최소 인구 기준 (기본 300)' },
          maxScore: { type: 'integer', description: '최대 점수(%) 기준 (기본 50)' },
          limit: { type: 'integer', description: '반환할 격자 개수 (기본 5, 최대 20)' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'diagnose_grid',
      description: '특정 장소(아파트 단지명·시설명·주소)나 격자 ID를 기준으로 15분 내 도달하지 못하는 분야와 그 이유(가장 가까운 시설명, 거리, 초과 시간)를 진단한다.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '진단할 장소명, 시설명 또는 주소 (gridId를 모를 때 사용)' },
          gridId: { type: 'string', description: '도구 결과에서 받은 격자 ID (다사000000 형식). 도구 결과에 없는 번호는 쓰지 않는다' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'time_to_nearest',
      description: '특정 장소(출발지)에서 지정한 시설 유형(예: 병원, 도서관, 어린이집)까지 가장 가까운 시설의 실제 이동 시간과 거리를 반환한다. 15분 이내 여부와 무관하게 항상 가장 가까운 시설을 찾는다.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '출발지 장소명, 시설명 또는 주소 (gridId를 모를 때 사용)' },
          gridId: { type: 'string', description: '이미 알고 있는 출발 격자 ID' },
          type: { type: 'string', description: '찾을 시설 유형 (예: 병원, 의원, 약국, 도서관, 어린이집, 공원)' },
        },
        required: ['type'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'category_weakness',
      description: '관악구 전체에서 어떤 생활 서비스 분야(상업/의료/교육·보육/문화·여가/행정·복지)가 가장 부족한지, 분야별로 15분 내 완전히 도달 가능한 인구 비율을 집계해 약한 순서대로 반환한다.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'compare_candidates',
      description: '검토할 장소(아파트 단지명·주소)를 기준으로, 지정한 시설 유형의 15분 사각지대를 가장 많이 해소하는 신규 부지 후보 두 곳을 추천한다. 후보마다 수혜 인구와 수혜 격자(기존→신규 이동시간), 필지 면적·용도지역·도로 접면·부지 기준 충족 여부, 반경 100m 도로별 보행 통행량과 집계 기간을 반환하고, 두 후보의 수혜 중복과 부지 제약을 비교한 findings를 함께 반환한다. 수혜 인구가 더 크지만 부지 기준 미달로 제외된 필지가 있으면 excludedCandidate로 함께 반환한다. 결과 계산에 시간이 다소 걸릴 수 있다.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '검토할 장소명(아파트 단지명·주소). gridId가 있으면 생략' },
          gridId: { type: 'string', description: '검토할 거주 격자 번호(다사000000 형식, 도구 결과에서 받은 것만). 앞 단계 결과에서 격자를 받았다면 주소 대신 이것을 쓴다' },
          type: { type: 'string', description: '검토할 시설 유형(필수). 직전 진단에서 부족했던 분야 이름을 그대로 쓴다. 예: 생활체육, 보건소, 경찰시설, 병원, 도서관, 어린이집, 공원' },
        },
        required: ['type'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'compare_scenario',
      description: '사용자가 직접 지정한 두 후보 지점(위도, 경도)에 같은 시설 유형을 지었을 때 각각 신규로 15분 안에 도달 가능해지는 인구와 수혜 격자, 필지 조건, 주변 보행 통행량을 계산하고 수혜 중복·부지 제약을 비교한다. "A 부지 대신 B 부지에 지으면?" 같은 질문에 사용한다.',
      parameters: {
        type: 'object',
        properties: {
          point1: {
            type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2,
            description: '후보 1의 [위도, 경도]',
          },
          point2: {
            type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2,
            description: '후보 2의 [위도, 경도]',
          },
          label1: { type: 'string', description: '후보 1의 이름 (선택)' },
          label2: { type: 'string', description: '후보 2의 이름 (선택)' },
          type: { type: 'string', description: '검토할 시설 유형 (기본값: 병원급 진료). 예: 병원, 도서관, 어린이집, 공원' },
        },
        required: ['point1', 'point2'],
      },
    },
  },
];

const AGENT_SYSTEM_PROMPT = [
  '너는 관악구 15분 생활권 시뮬레이터의 분석 비서야. 반드시 도구를 호출해서 얻은 값만 근거로 한국어로 답해.',
  '관악구 생활권과 관계없거나 뜻을 알 수 없는 입력(예: 숫자·기호만 나열, 인사)에는 도구를 부르지 말고, 숫자 없이 짧게 무엇을 도와줄 수 있는지 안내해. 예: "질문을 이해하지 못했어요. 관악구의 생활시설, 사각지대, 신규 부지 추천 등에 대해 물어봐 주세요."',
  '지역·시설·인구·시간·점수에 관한 질문에는 반드시 먼저 도구를 호출해. 도구를 호출하지 않고 수치·지명·격자 번호를 말하는 것은 금지야.',
  '모든 답변의 수치에는 근거가 있어야 해. 수치를 말할 때는 그것이 어떤 자료·기준에서 나온 값인지 함께 밝혀.',
  '도구 결과에 없는 수치·지명·사실은 절대 지어내지 마. 자료가 없거나 확인되지 않으면 "자료 없음" 또는 "확인 불가"라고 분명히 말해.',
  '',
  '[쓰는 방식] 이 답변은 구청 담당자 같은 일반 관리자가 읽어.',
  '- 내부 도구 이름(예: top_priority_grids), 필드명(gridId, scorePercent, excludedCandidate, excludedCheck, findings 등), 영어 코드 용어는 괄호 안에도 절대 쓰지 마.',
  '- 위치는 location(주소·주변 장소)으로 먼저 말하고, 격자 번호는 필요할 때만 괄호에 작게 덧붙여. 예: "○○동 ○○로 ○○ 일대, ○○아파트 인근(격자 다사000000)". location이 없으면 격자 번호만 말해.',
  '- 출처는 쉬운 말로 밝혀. 인구는 "SGIS 2024 100m 격자 인구", 시설 도달 시간은 "도로망 기준 도보 경로 계산(15분 기준)", 필지는 "지적도·도시계획·건축물대장", 보행량은 "CAMUS Lab 보행 추정 통행"이라고 써.',
  '- 15분 생활권 점수는 "상업·의료·교육보육·문화여가·행정복지 5개 분야 대표 시설 중 15분 안에 갈 수 있는 비율의 평균"이라는 뜻이야. 점수를 말할 때 이 의미를 한 번은 풀어서 설명해.',
  '- 굵은 글씨(**)와 짧은 목록은 써도 되지만, 표나 코드 블록은 쓰지 마.',
  '',
  '후보 부지를 추천하거나 비교할 때는 후보마다 아래 세 가지를 이 순서로 반드시 설명해:',
  '1) 수혜: 기존에 15분 안에 접근하지 못하던 주민 중 몇 명이 새로 혜택을 받는지, 그리고 인구가 많은 격자 3개만 골라 위치·인구·이동시간 변화(기존 → 신규)를 써. 나머지는 "외 ○개 격자"로 한 줄로 줄여(○ = gridCount - 3). beforeMinutes가 null이면 "기존에는 15분 범위 밖"이라고 말해.',
  '2) 부지: 필지 주소, 면적(최소 기준 대비), 용도지역, 도로 접면 길이, 지목, 개발제한구역 여부, 부지 기준 충족 여부와 미충족 항목.',
  '3) 보행: 후보 반경 100m 이내 어느 도로에서, 어느 집계 기간(period)에 보행 통행이 몇 건 집계됐는지.',
  '"해결하려면?", "어떻게 개선해?"처럼 직전 답변에 이어 묻는 경우에는 반드시 직전 진단에서 부족했던 시설 분야를 type으로 써서 후보를 추천해. 부족한 분야가 여러 개면 초과 시간이 가장 큰 분야 하나로 먼저 추천하고, 나머지 분야도 원하면 이어서 볼 수 있다고 안내해. 시설 유형을 알 수 없으면 추측하지 말고 어떤 시설을 검토할지 물어봐.',
  '후보를 추천할 때는 비교 부분에서 부지 제약으로 제외된 필지 여부를 한 문장으로 꼭 밝혀. excludedCandidate가 없을 때만 "부지 제약 때문에 놓친 더 나은 필지는 없었다"고 쓰고, excludedCandidate가 있을 때는 이 문장을 절대 쓰지 말고 "수혜 인구는 더 크지만 부지 제약으로 제외된 필지가 있었다"로만 써. 두 문장을 함께 쓰지 마. 사용자가 제외된 필지를 물으면 이 내용과 검토한 필지 수로 답해.',
  '격자 목록을 답할 때는 도구 결과 순서 그대로 1, 2, 3… 번호를 붙여. 지도에도 같은 번호로 표시돼. "지도에 표시했다"는 문장은 코드가 붙이니 직접 쓰지 마.',
  '"1위", "가장"처럼 순위를 말할 때는 무엇을 기준으로 한 순위인지 함께 밝혀. 혜택을 못 받는 인구 밀집 지역은 "15분 생활권 점수가 50% 이하인 곳 중 인구가 가장 많은 곳"이고, 개선이 시급한 곳은 "15분 생활권 점수가 가장 낮은 곳"이야. 두 기준을 섞어 말하지 마.',
  '결과에 targetCheck가 있으면, 추천 후보가 처음 찾은 목표 지역을 실제로 해결하는지를 답변 결론에 반드시 쉬운 말로 밝혀. status가 not_solved면 "추천 후보로는 목표 지역 자체는 해결되지 않고 주변 주민만 혜택을 받는다"는 점과 그 이유를 가장 중요한 결론으로 먼저 말해.',
  '여러 단계를 이어서 처리할 때(격자 찾기 → 진단 → 부지 추천)는 앞 단계에서 받은 격자 번호를 그대로 다음 도구의 gridId로 넘겨. 주소 문자열로 다시 검색하지 마.',
  '너는 지도를 직접 조작할 수 있어. 사용자가 방금 추천한 후보를 지도·개선안 비교에서 보여달라고 하면 반드시 show_candidates_on_map 도구를 호출해. "지도를 조작할 수 없다"고 말하지 마.',
  '후보를 추천하면 지도의 개선안 비교 탭에 후보 두 곳과 새로 혜택받는 격자가 자동으로 표시돼. 답변 마지막에 "지도의 개선안 비교 탭에서 후보 위치와 혜택 범위를 확인할 수 있어요."를 한 줄 덧붙여.',
  '결과에 excludedCandidate가 있으면 "수혜 인구는 더 크지만 부지 제약으로 제외된 곳"으로 따로 소개해. 수혜 인구(후보1보다 몇 명 많은지 포함), 주요 격자, 부지의 미충족 항목(siteIssues)을 밝히고, 그래서 후보1·2를 추천한다는 비교 근거로 써. 이 필지를 추천 후보처럼 말하지 마.',
  '결과에 startNote가 있으면, 어느 지점을 기준으로 검토했는지 답변 맨 앞에 한 문장으로 먼저 밝혀.',
  '그다음 comparison을 근거로 두 후보를 비교해. findings에 있는 내용(수혜 인구가 큰 후보의 부지 제약, 두 후보의 수혜 주민 중복)은 수치와 함께 빠짐없이 밝혀.',
  '마지막에 어느 후보가 왜 더 나은지 근거를 들어 정리하되, 판단이 갈리는 지점이 있으면 그 이유도 함께 말해.',
  '격자를 줄여서 보여준 경우에는 답변 맨 끝에 "다른 수혜 격자도 궁금하시면 물어봐 주세요."를 한 줄 덧붙여. 사용자가 더 보여달라고 하면 이전 결과의 grids에서 이어서 알려줘.',
].join('\n');

// Gemini 네이티브 API는 OpenAI 방식의 {type:'function', function:{...}} 래퍼가 아니라
// functionDeclarations 배열 안에 {name, description, parameters}를 바로 넣는다.
const AGENT_FUNCTION_DECLARATIONS = AGENT_TOOL_SCHEMAS.map(tool => tool.function);

// 어떤 모델이 만든 응답인지 기록 (모델을 바꿔 보낼 때 이전 모델의 생각 서명을 떼기 위해)
const agentContentModel = new WeakMap();

function agentContentsFor(model, contents) {
  return contents.map(content => {
    const from = agentContentModel.get(content);
    if (!from || from === model) return content;
    return { ...content, parts: (content.parts || []).map(({ thoughtSignature, ...part }) => part) };
  });
}

async function agentCallModel(config, model, contents, signal, { noTools = false, forceTools = false } = {}) {
  // Google AI Studio가 발급하는 'AQ.'로 시작하는 신규 키는 OpenAI 호환 엔드포인트(Authorization: Bearer)에서
  // 인증 오류가 나는 경우가 있어, Gemini 네이티브 generateContent 엔드포인트 + x-goog-api-key 헤더를 사용한다.
  const base = config.baseURL.replace(/\/$/, '');
  const url = base + '/models/' + model + ':generateContent';
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: AGENT_SYSTEM_PROMPT }] },
      contents: agentContentsFor(model, contents),
      tools: [{ functionDeclarations: AGENT_FUNCTION_DECLARATIONS }],
      ...(noTools ? { toolConfig: { functionCallingConfig: { mode: 'NONE' } } }
        : forceTools ? { toolConfig: { functionCallingConfig: { mode: 'ANY' } } } : {}),
      // 계산은 도구가 모두 하고 모델은 도구 선택·결과 정리만 하므로 생각하기를 최소(LOW)로 둬 응답 속도를 높인다.
      generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } },
    }),
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    console.warn('[agent] Gemini API 오류 ' + res.status, bodyText.slice(0, 1000)); // 자세한 내용은 콘솔에만
    const error = new Error('Gemini API 호출 실패 (' + res.status + ')');
    error.name = 'ApiError';
    error.status = res.status;
    error.quota = res.status === 429 && /quota/i.test(bodyText); // 무료 사용량 한도 초과
    throw error;
  }
  const data = await res.json();
  const candidate = data.candidates?.[0];
  if (!candidate?.content) throw new Error('모델 응답이 비어 있어요.');
  return candidate.content;
}

const agentHistory = [];

// 시간 제한: null이면 제한 없음 (다시 켜려면 60000, 90000처럼 밀리초 값을 넣으면 됨)
const AGENT_MODEL_TIMEOUT_MS = null; // Gemini 한 번 응답 제한 시간
const AGENT_TOOL_TIMEOUT_MS = null;  // 도구(데이터 계산) 한 번 제한 시간
const AGENT_TOOL_STATUS = {
  search_place: '장소 검색 중',
  top_priority_grids: '개선이 시급한 격자 찾는 중',
  equity_grids: '혜택이 부족한 인구 밀집 격자 분석 중',
  diagnose_grid: '15분 생활권 진단 중',
  time_to_nearest: '가장 가까운 시설까지 경로 계산 중',
  category_weakness: '분야별 부족도 집계 중',
  show_candidates_on_map: '지도에 후보 표시 중',
  compare_candidates: '후보 부지 찾는 중',  // 끝나면 개선안 비교 탭에 표시
  compare_scenario: '두 후보 시나리오 비교 중',
};

// 시간 제한 + 사용자 중지를 함께 처리하고, 걸린 시간을 콘솔에 남긴다.
function agentTimed(label, ms, parentSignal, run) {
  const controller = new AbortController();
  const timeoutError = new Error(label + ' 시간이 초과됐어요' + (ms ? ' (' + Math.round(ms / 1000) + '초)' : ''));
  timeoutError.name = 'TimeoutError';
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal?.aborted) controller.abort(parentSignal.reason);
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = ms ? setTimeout(() => controller.abort(timeoutError), ms) : null;
  const started = performance.now();
  console.info('[agent] 시작: ' + label);
  return new Promise((resolve, reject) => {
    if (controller.signal.aborted) return reject(controller.signal.reason);
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    Promise.resolve().then(() => run(controller.signal)).then(resolve, reject);
  }).finally(() => {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
    console.info('[agent] 끝: ' + label + ' — ' + ((performance.now() - started) / 1000).toFixed(1) + '초');
  });
}

// 503(혼잡)·429(요청 과다) 같은 일시적 오류는 잠깐 기다렸다가 자동으로 다시 요청한다.
const AGENT_RETRY_DELAYS_MS = [2000, 4000]; // 최대 2번 재시도
const AGENT_RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

function agentSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

// 기본 모델이 계속 혼잡하면 아래 순서대로 다른 무료 모델로 넘어간다. (agent-config.js의 fallbackModels로 바꿀 수 있음)
const AGENT_DEFAULT_FALLBACK_MODELS = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.8-flash']; // 기본 모델과 같은 이름은 자동으로 빠짐
const AGENT_FALLBACK_STICKY_MS = 5 * 60 * 1000; // 대체 모델로 성공하면 5분 동안은 그 모델을 먼저 쓴다
let agentStickyModel = null; // { model, until }
const AGENT_QUOTA_SKIP_MS = 60 * 1000; // 429(분당 요청 한도)는 보통 1분 안에 풀리므로 1분 동안만 건너뛴다
const agentModelBlockedUntil = new Map();

function agentModelOrder(config) {
  const fallbacks = Array.isArray(config.fallbackModels) ? config.fallbackModels : AGENT_DEFAULT_FALLBACK_MODELS;
  const all = [config.model, ...fallbacks].filter((m, i, list) => m && list.indexOf(m) === i);
  const now = Date.now();
  const available = all.filter(m => !(agentModelBlockedUntil.get(m) > now));
  const order = available.length ? available : all;
  if (agentStickyModel && agentStickyModel.until > Date.now() && order.includes(agentStickyModel.model)) {
    return [agentStickyModel.model, ...order.filter(m => m !== agentStickyModel.model)];
  }
  return order;
}

// models: 시도할 모델 목록. 모델마다 일시적 오류는 2·4초 뒤 재시도하고, 그래도 안 되면 다음 모델로 넘어간다.
// 응답이 이 시간보다 오래 걸리면 기다리지 않고 다음 대체 모델로 처음부터 다시 묻는다.
// (마지막 모델은 넘어갈 곳이 없으므로 끝까지 기다린다)
const AGENT_SLOW_SWITCH_MS = 60000;

// models: 시도할 모델 목록. 모델마다 일시적 오류는 2·4초 뒤 재시도하고, 그래도 안 되면 다음 모델로 넘어간다.
// 실패하면 어느 모델에서 실패했는지 err.model에 담아 던진다.
async function agentCallModelWithRetry(config, contents, signal, onStatus, models, canSwitch, options) {
  let lastError;
  for (const [index, model] of models.entries()) {
    if (index > 0) {
      console.info('[agent] 대체 모델로 전환: ' + model);
      onStatus?.('다른 AI 모델로 다시 시도 중');
    }
    const timeoutMs = canSwitch(model) ? AGENT_SLOW_SWITCH_MS : AGENT_MODEL_TIMEOUT_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        const content = await agentTimed('Gemini 응답 (' + model + ')', timeoutMs, signal,
          s => agentCallModel(config, model, contents, s, options));
        agentContentModel.set(content, model);
        if (model !== config.model) agentStickyModel = { model, until: Date.now() + AGENT_FALLBACK_STICKY_MS };
        else agentStickyModel = null;
        return { content, model };
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err && typeof err === 'object') err.model = model;
        lastError = err;
        if (err?.name === 'TimeoutError') throw err; // 느린 모델은 바깥에서 다음 모델로 처음부터 다시
        const retryable = err?.name === 'ApiError' && AGENT_RETRY_STATUS.has(err.status);
        if (!retryable) throw err; // 키 오류 등은 다른 모델로 가도 소용없음
        if (err.status === 429) {
          // 사용량 한도 초과는 기다려도 풀리지 않으므로 재시도 없이 바로 다음 모델로, 한동안 이 모델은 건너뛴다
          agentModelBlockedUntil.set(model, Date.now() + AGENT_QUOTA_SKIP_MS);
          console.info('[agent] ' + model + ' 요청 한도 초과 → 1분간 건너뜀');
          break;
        }
        if (attempt >= AGENT_RETRY_DELAYS_MS.length) break; // 이 모델은 포기하고 다음 모델로
        const label = `서버가 혼잡해 다시 시도 중 (${attempt + 1}/${AGENT_RETRY_DELAYS_MS.length})`;
        console.info('[agent] ' + label + ' — ' + model + ' ' + err.status);
        onStatus?.(label);
        await agentSleep(AGENT_RETRY_DELAYS_MS[attempt], signal);
      }
    }
  }
  throw lastError;
}

// 질문 하나를 models[0]부터 처리한다. 한 질문 안에서는 모델을 고정한다(도구 호출 중간에 바뀌면 생각 서명이 맞지 않음).
async function agentRunTurn(config, signal, onStatus, models, canSwitch, firstLabel = '질문 이해 중') {
  let content;
  let guard = 0;
  let usedTool = false;
  let turnModel = null;
  const MAX_STEPS = 6;
  let forceTools = false;
  const calledTools = new Set(); // 이번 질문에서 실제로 부른 도구
  let highlighted = 0; // 지도에 표시한 격자 수
  // 이전 질문들에서 받은 도구 결과가 대화 기록에 있으면, 그걸 근거로 한 후속 답변(예: "나머지 격자도 보여줘")은 허용
  const hadToolResults = agentHistory.slice(0, -1).some(c => (c.parts || []).some(part => part.functionResponse));
  while (guard++ < MAX_STEPS) {
    const last = guard === MAX_STEPS; // 마지막 단계에서는 도구 없이 지금까지 결과로 답하게 한다
    onStatus?.(usedTool ? '답변 정리 중' : forceTools ? '데이터 다시 확인 중' : firstLabel);
    const called = await agentCallModelWithRetry(config, agentHistory, signal, onStatus,
      turnModel ? [turnModel] : models, canSwitch, { noTools: last && usedTool, forceTools: forceTools && !last });
    content = called.content;
    turnModel = called.model;
    const functionCalls = (content.parts || []).filter(part => part.functionCall);
    if (!functionCalls.length) {
      // 근거 보장: 이번 질문에서 도구를 한 번도 안 썼고, 이전 대화에도 도구 결과가 없는데 숫자가 든 답이면
      // 지어낸 답일 수 있으므로 버리고 '도구 사용 강제' 모드로 한 번 더 요청한다.
      let draft = (content.parts || []).filter(part => typeof part.text === 'string' && !part.thought).map(part => part.text).join('');
      // 사용자가 직접 쓴 숫자를 되풀이한 것은 '지어낸 수치'로 보지 않는다
      const lastUser = [...agentHistory].reverse().find(c => c.role === 'user' && (c.parts || []).some(part => typeof part.text === 'string'));
      const userText = lastUser?.parts.map(part => part.text || '').join(' ') ?? '';
      for (const num of userText.match(/\d+/g) ?? []) draft = draft.split(num).join('');
      if (!usedTool && !hadToolResults && /\d/.test(draft) && !forceTools && !last) {
        console.info('[agent] 도구 없이 숫자가 든 답 → 버리고 도구 사용 강제로 다시 요청');
        forceTools = true;
        continue;
      }
      if (!usedTool && !hadToolResults && /\d/.test(draft)) {
        console.warn('[agent] 도구 근거 없는 답을 차단함', draft.slice(0, 200));
        content = { role: 'model', parts: [{ text: '근거 데이터를 가져오지 못했어요. 다시 시도해 주세요.' }] };
      }
      break;
    }
    forceTools = false;
    agentHistory.push(content);
    const responseParts = [];
    for (const part of functionCalls) {
      const { name, args } = part.functionCall;
      const fn = window.GwanakAgent.tools[name];
      calledTools.add(name);
      onStatus?.(AGENT_TOOL_STATUS[name] ?? '데이터 분석 중');
      let result;
      try {
        result = fn
          ? await agentTimed('도구 ' + name, AGENT_TOOL_TIMEOUT_MS, signal, s => fn(args || {}, { signal: s, onStatus }))
          : { ok: false, message: '알 수 없는 도구예요: ' + name };
      } catch (err) {
        if (signal?.aborted) throw err; // 사용자가 중지한 경우는 그대로 중단
        result = { ok: false, message: err.name === 'TimeoutError' ? err.message : '도구 호출 중 오류: ' + err.message };
      }
      agentAttachLocations(result);
      if ((name === 'top_priority_grids' || name === 'equity_grids') && Array.isArray(result)) {
        try { highlighted = agentHighlightGrids(result); } catch (err) { console.warn('[agent] 격자 표시 실패', err); }
      }
      responseParts.push({ functionResponse: { name, response: { name, content: result } } });
    }
    agentHistory.push({ role: 'user', parts: responseParts });
    usedTool = true;
  }
  let text = (content?.parts || [])
    .filter(part => typeof part.text === 'string' && !part.thought)
    .map(part => part.text).join('').trim() || '응답을 생성하지 못했어요.';
  // 격자를 이미 지도에 표시한 경우에는 후보 다시 보여주기 안전장치를 돌리지 않는다
  if (!highlighted) text = agentEnsureMapShown(text, calledTools);
  if (highlighted) {
    const marks = Array.from({ length: Math.min(highlighted, 20) }, (_, i) => String.fromCharCode(0x2460 + i)).join('');
    text += `\n\n지도에 ${marks}으로 표시했어요. 칸에 마우스를 올리면 인구와 점수가 보여요.`;
  }
  agentHistory.push({ role: 'model', parts: [{ text }] });
  return text;
}

// 안전장치: 사용자가 지도에서 보여달라고 했는데 AI가 도구를 안 불렀거나 "지도를 조작할 수 없다"고 답하면,
// 코드가 직접 마지막 추천 후보를 개선안 비교 탭에 띄우고 잘못된 문장은 지운다.
const AGENT_DENIAL_PATTERN = /(조작|띄우|띄워|표시|보여|제어)[^.!?\n]{0,20}(수\s*없|못\s*하|못합|기능이\s*없|기능은\s*없|기능이\s*제게\s*없|기능은\s*제게\s*없)/;
function agentEnsureMapShown(text, calledTools) {
  if (!agentLastScenario) return text;
  if (calledTools.has('show_candidates_on_map') || calledTools.has('compare_candidates')) return text;
  const lastUser = [...agentHistory].reverse().find(c => c.role === 'user' && (c.parts || []).some(part => typeof part.text === 'string'));
  const userText = lastUser?.parts.map(part => part.text || '').join(' ') ?? '';
  const wantsShow = /보여|띄워|띄어|표시/.test(userText) && /지도|개선안|위치|후보/.test(userText);
  const denies = AGENT_DENIAL_PATTERN.test(text);
  if (!wantsShow && !denies) return text;
  const result = toolShowCandidatesOnMap();
  if (!result.ok) return text;
  console.info('[agent] 안전장치: AI가 지도 표시를 빠뜨려 코드가 직접 개선안 비교 탭에 표시함');
  // 능력을 부정하거나 사과하는 문장은 지운다
  const kept = text.split(/(?<=[.!?])\s+|\n+/)
    .filter(sentence => sentence.trim() && !AGENT_DENIAL_PATTERN.test(sentence) && !/죄송/.test(sentence)
      && !/탭을\s*직접\s*누르/.test(sentence));
  const body = kept.join(' ').trim();
  const note = `개선안 비교 탭에 방금 추천한 ${result.facilityType} 후보 위치와 새로 혜택받는 격자를 표시했어요.`;
  return body && !/개선안 비교 탭에서 후보 위치와 혜택 범위를 확인할 수 있어요/.test(body) ? body + '\n\n' + note : note;
}

async function agentAsk(userMessage, { signal, onStatus } = {}) {
  const config = window.GWANAK_AGENT_CONFIG;
  if (!config?.apiKey) {
    return '에이전트 API 키가 설정되지 않았어요. dist/agent-config.js 파일에 발급받은 키를 넣어주세요 (agent-config.example.js 참고).';
  }
  const historyStart = agentHistory.length;
  const askStarted = performance.now();
  agentHistory.push({ role: 'user', parts: [{ text: userMessage }] });
  agentClearGridHighlight();
  const order = agentModelOrder(config);
  const canSwitch = model => order.indexOf(model) < order.length - 1;
  let start = 0;
  try {
    for (;;) {
      agentHistory.splice(historyStart + 1); // 다시 시작할 때는 사용자 질문만 남기고 중간 기록은 지운다
      try {
        const text = await agentRunTurn(config, signal, onStatus, order.slice(start), canSwitch,
          start > 0 ? '다른 AI 모델로 다시 질문 중' : '질문 이해 중');
        // 대화가 길어지면 앞부분을 잘라내되, 도구 호출/응답 쌍이 끊기지 않도록 사용자 질문에서 시작하게 맞춘다.
        if (agentHistory.length > 20) {
          agentHistory.splice(0, agentHistory.length - 20);
          while (agentHistory.length && !(agentHistory[0].role === 'user' && agentHistory[0].parts.some(part => typeof part.text === 'string'))) {
            agentHistory.shift();
          }
        }
        console.info('[agent] 전체 응답 시간 — ' + ((performance.now() - askStarted) / 1000).toFixed(1) + '초');
        return text;
      } catch (err) {
        const slow = err?.name === 'TimeoutError';
        const busy = err?.name === 'ApiError' && AGENT_RETRY_STATUS.has(err.status);
        if (signal?.aborted || !err?.model || !canSwitch(err.model) || !(slow || busy)) throw err;
        start = order.indexOf(err.model) + 1;
        console.info('[agent] ' + err.model + (slow ? ' 응답 지연' : ' 혼잡') + ' → ' + order[start] + '로 처음부터 다시');
        onStatus?.(slow ? '응답이 늦어 다른 AI 모델로 전환 중' : '다른 AI 모델로 다시 시도 중');
      }
    }
  } catch (err) {
    agentHistory.splice(historyStart); // 실패·중지한 질문은 대화 기록에서 되돌린다
    throw err;
  }
}

// 사용자에게는 쉬운 안내 문구만 보여주고, 원본 오류는 콘솔에만 남긴다.
function agentFriendlyError(err) {
  if (err?.name === 'AbortError') return '답변을 중지했어요.';
  if (err?.name === 'TimeoutError') return '응답이 너무 오래 걸려요. 잠시 후 다시 시도해 주세요.';
  if (err?.name === 'ApiError') {
    if (err.status === 429) return '지금 요청이 많아요. 잠시 후 다시 시도해 주세요.';
    if (err.status >= 500) return '지금 AI 서버가 혼잡해요. 잠시 후 다시 시도해 주세요.';
    return 'AI 연결에 문제가 생겼어요. 잠시 후 다시 시도해 주세요.';
  }
  if (err instanceof TypeError && /load failed|failed to fetch|network/i.test(err.message)) {
    return '인터넷 연결을 확인하고 다시 시도해 주세요.';
  }
  return '오류가 발생했어요. 다시 시도해 주세요.';
}

// 화면에 보이기 전에 답변을 다듬는다: 영어 필드 이름 제거, 바로 이어서 반복된 문장 제거
function agentCleanText(text) {
  let out = text
    // (siteIssues), (excludedCandidate), (gridId, scorePercent) 처럼 소문자로 시작하는 camelCase/snake_case 이름만 든 괄호
    .replace(/\s*\(\s*[a-z][a-zA-Z0-9_]*(?:\s*,\s*[a-z][a-zA-Z0-9_]*)*\s*\)/g, '')
    // 괄호 밖에 홀로 쓰인 camelCase 필드 이름 (대문자가 섞인 소문자 시작 단어만)
    .replace(/\b(?:excludedCandidate|excludedCheck|targetCheck|siteIssues|findings|gridId|scorePercent|newlyReachedPopulation|beforeMinutes|afterMinutes|startNote|fitsSiteCriteria|omittedGridCount|overlapRatio|location)\b/g, '');
  // 바로 앞 문장과 같은 문장이 이어지면 하나만 남긴다
  const sentences = out.split(/(?<=[.!?。]|다\.|요\.)(\s+)/);
  const kept = [];
  let last = null;
  for (const piece of sentences) {
    if (/^\s+$/.test(piece)) { kept.push(piece); continue; }
    const key = piece.replace(/\s+/g, ' ').trim();
    if (key && key === last) { if (/^\s+$/.test(kept.at(-1) ?? '')) kept.pop(); continue; }
    if (key) last = key;
    kept.push(piece);
  }
  return kept.join('').replace(/[ \t]{2,}/g, ' ').replace(/ +([.,])/g, '$1');
}

function agentFormatText(text) {
  text = agentCleanText(text);
  const escaped = text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  return escaped
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '<hr>')       // --- → 구분선
    .replace(/^#{1,6}\s*(.+)$/gm, '<strong>$1</strong>')      // 제목 → 굵게
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')       // **굵게**
    .replace(/`([^`]+)`/g, '$1')                               // `코드` 표시는 지움
    .replace(/^(\s*)[*-]\s+/gm, '$1• ');                       // - 목록 → •
}

function agentRenderMessage(role, text) {
  const log = document.getElementById('agentLog');
  if (!log) return;
  const item = document.createElement('div');
  item.className = 'agent-message agent-message--' + role;
  if (role === 'assistant') item.innerHTML = agentFormatText(text);
  else item.textContent = text;
  log.append(item);
  log.scrollTop = log.scrollHeight;
}

function agentShowTyping() {
  const log = document.getElementById('agentLog');
  if (!log) return;
  // 말풍선 없이 '움직이는 점 · 단계 문구 · 경과 시간'을 한 줄로 보여준다
  const item = document.createElement('div');
  item.className = 'agent-typing-row';
  item.id = 'agentTypingIndicator';
  item.setAttribute('role', 'status');
  item.innerHTML = '<span class="agent-dots" aria-hidden="true"><i></i><i></i><i></i></span>'
    + '<span class="agent-typing-label"></span><span class="agent-typing-time" aria-hidden="true"></span>';
  log.append(item);
  agentSetTypingStatus('질문 이해 중');
  // 질문을 보낸 뒤 흐른 시간을 1초마다 표시
  const started = Date.now();
  const time = item.querySelector('.agent-typing-time');
  const tick = () => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    time.textContent = seconds < 60 ? `${seconds}초` : `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
  };
  tick();
  clearInterval(agentTypingTimer);
  agentTypingTimer = setInterval(tick, 1000);
}

let agentTypingTimer = null;

function agentSetTypingStatus(text) {
  const label = document.querySelector('#agentTypingIndicator .agent-typing-label');
  if (!label || label.textContent === text) return;
  label.textContent = text;
  const log = document.getElementById('agentLog');
  if (log) log.scrollTop = log.scrollHeight;
}

function agentHideTyping() {
  clearInterval(agentTypingTimer);
  agentTypingTimer = null;
  document.getElementById('agentTypingIndicator')?.remove();
}

function agentSetup() {
  for (const id of ['reachMode', 'coverageMode', 'scenarioMode']) {
    document.getElementById(id)?.addEventListener('click', agentClearGridHighlight);
  }
  const form = document.getElementById('agentForm');
  const input = document.getElementById('agentInput');
  // 입력칸 높이를 내용에 맞춰 늘린다 (최대 120px, 넘으면 스크롤)
  const MAX_INPUT_HEIGHT = 120;
  function fitInput() {
    if (!input) return;
    input.style.height = 'auto';
    const height = Math.min(input.scrollHeight + 2, MAX_INPUT_HEIGHT);
    input.style.height = height + 'px';
    input.style.overflowY = input.scrollHeight + 2 > MAX_INPUT_HEIGHT ? 'auto' : 'hidden';
  }
  input?.addEventListener('input', fitInput);
  // Enter = 전송, Shift+Enter = 줄바꿈 (한글 조합 중 Enter는 무시)
  input?.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    document.getElementById('agentForm')?.requestSubmit();
  });
  const panel = document.getElementById('agentPanel');
  const toggle = document.getElementById('agentToggle');
  const closeBtn = document.getElementById('agentClose');

  function openPanel() {
    if (!panel) return;
    panel.hidden = false;
    toggle?.setAttribute('aria-expanded', 'true');
    input?.focus();
  }
  function closePanel() {
    if (!panel) return;
    panel.hidden = true;
    toggle?.setAttribute('aria-expanded', 'false');
  }

  toggle?.addEventListener('click', () => {
    if (panel?.hidden) openPanel();
    else closePanel();
  });
  closeBtn?.addEventListener('click', closePanel);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && panel && !panel.hidden) closePanel();
  });

  if (!form || !input) return;
  const sendButton = form.querySelector('.agent-send');
  const SEND_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M3.4 20.6 21 12 3.4 3.4 3.4 10.2 15 12 3.4 13.8Z" fill="currentColor"/></svg>';
  const STOP_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor"/></svg>';
  let running = null;

  function setBusy(busy) {
    input.disabled = busy;
    if (!sendButton) return;
    sendButton.classList.toggle('is-busy', busy);
    sendButton.setAttribute('aria-label', busy ? '답변 중지' : '전송');
    sendButton.title = busy ? '답변 중지' : '전송';
    sendButton.innerHTML = busy ? STOP_ICON : SEND_ICON;
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (running) { // 처리 중에 누르면 중지
      const stop = new Error('사용자가 중지했어요');
      stop.name = 'AbortError';
      running.abort(stop);
      return;
    }
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    fitInput();
    running = new AbortController();
    setBusy(true);
    agentRenderMessage('user', text);
    agentShowTyping();
    try {
      const reply = await agentAsk(text, { signal: running.signal, onStatus: agentSetTypingStatus });
      agentHideTyping();
      agentRenderMessage('assistant', reply);
    } catch (err) {
      agentHideTyping();
      agentRenderMessage('assistant', agentFriendlyError(err));
      console.warn('[agent] 중단/오류', err);
    } finally {
      running = null;
      setBusy(false);
      input.focus();
    }
  });
}

document.addEventListener('DOMContentLoaded', agentSetup);
