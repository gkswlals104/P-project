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
async function toolCompareCandidates({ query, type } = {}) {
  if (!query) return { ok: false, message: '검토할 장소(아파트 단지명·주소)를 알려주세요.' };
  const matches = choices(query, 'coverageSearch');
  if (!matches.length) return { ok: false, message: `"${query}"에 해당하는 장소를 찾지 못했어요.` };
  const place = matches[0];

  const model = agentActiveModel();
  if (!model.bounds.contains(place.point)) return { ok: false, message: '해당 장소는 관악구 분석 범위 밖이에요.' };
  const start = place.gridId ? gridAccess.originFor(model, place.gridId) : startFor(model.network, model.access, place);
  if (!start) return { ok: false, message: '검토할 지점을 현재 도로망에 연결할 수 없어요.' };

  let scenarioType = 'hospital-care';
  let matchedEntry = SCENARIO_FACILITY_TYPES.get(scenarioType);
  if (type) {
    matchedEntry = null;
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

  const parcels = await loadParcels();
  if (!parcels) return { ok: false, message: '필지 자료를 불러오지 못했어요.' };
  recommendationParcels ??= new Map(parcels.map(parcel => [parcel.pnu, parcel]));

  const baseline = gridBaseline(model, scenarioType, existing.flatMap(([, entrances]) => entrances));
  const result = await window.FacilityRecommendation.recommend({
    routing, gridAccess, baseline, start, type: scenarioType, group: existing[0][0].group,
    ...recommendationData, parcels: recommendationParcels, nearbyWalk: candidateData.nearbyWalk,
    matchesParcel: ({ point, pnu }) => candidateData.compare(point).parcel.pnu === pnu,
    limit: MAX_TIME, gateDistance: GATE_SNAP_M,
  });

  const { recommendations, regionalPopulation, reviewPopulation, checked } = result;
  if (!recommendations.length) {
    if (regionalPopulation > 0) {
      return {
        ok: true, place: place.name, label: matchedEntry.label, found: false,
        message: `${matchedEntry.label} 15분 사각지대 인구 ${regionalPopulation}명. ` + (checked
          ? `도로망에 연결된 부지 ${checked}곳을 검토했지만 조건을 만족하는 부지를 찾지 못했어요.`
          : '면적·용도지역 등 부지 기준을 충족하는 후보를 찾지 못했어요.'),
      };
    }
    if (reviewPopulation > 0) {
      return {
        ok: true, place: place.name, label: matchedEntry.label, found: false,
        message: `검토 지역 주민 ${reviewPopulation}명이 모두 기존 ${matchedEntry.label} 시설에 15분 안에 갈 수 있어요. 신규 수혜 인구는 0명이에요.`,
      };
    }
    return {
      ok: true, place: place.name, label: matchedEntry.label, found: false,
      message: '이 출발지의 15분 검토 지역에서 분석 가능한 거주 격자를 찾지 못했어요.',
    };
  }
  const [one, two] = recommendations;
  return {
    ok: true,
    place: place.name,
    label: matchedEntry.label,
    found: true,
    candidate1: { name: one.name, point: one.point, newlyReachedPopulation: one.local },
    candidate2: two ? {
      name: two.name, point: two.point, newlyReachedPopulation: two.local,
      exclusiveNewlyReachedPopulation: two.exclusiveLocal, separationMeters: Math.round(two.separationM),
    } : null,
  };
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

  function evaluate(point, label) {
    const entrance = routing.snap(model.network, point, GATE_SNAP_M);
    if (!entrance) return { label: label ?? null, point, newlyReachedPopulation: null, message: '이 지점을 도로망에 연결하지 못했어요.' };
    let siteCheck = null;
    if (parcels) {
      const info = candidateData.compare(point);
      if (info.parcel.status === 'found') {
        const uses = recommendationData?.buildingUses?.[info.parcel.pnu] ?? [];
        siteCheck = {
          parcelFound: true, address: info.parcel.address, areaM2: info.parcel.areaM2,
          fitsSiteCriteria: agentFitsParcel(info.parcel, uses, minArea, scenarioType),
        };
      } else {
        siteCheck = { parcelFound: false, status: info.parcel.status };
      }
    }
    const { benefit } = gridAccess.addFacility(baseline, entrance);
    return { label: label ?? null, point, siteCheck, newlyReachedPopulation: benefit.newlyCovered };
  }

  const candidate1 = evaluate(point1, label1);
  const candidate2 = evaluate(point2, label2);
  const p1 = candidate1.newlyReachedPopulation ?? -1;
  const p2 = candidate2.newlyReachedPopulation ?? -1;
  return {
    ok: true,
    facilityType: matchedEntry.label,
    candidate1,
    candidate2,
    better: p1 === p2 ? null : p1 > p2 ? 1 : 2,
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
};

const AGENT_TOOL_SCHEMAS = [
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
          gridId: { type: 'string', description: '이미 알고 있는 격자 ID (예: 다사513436)' },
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
      description: '검토할 장소(아파트 단지명·주소)를 기준으로, 지정한 시설 유형의 15분 사각지대를 가장 많이 해소하는 신규 부지 후보 두 곳을 추천하고 각각의 신규 수혜 인구를 비교한다. 결과 계산에 시간이 다소 걸릴 수 있다.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '검토할 장소명(아파트 단지명·주소)' },
          type: { type: 'string', description: '검토할 시설 유형 (기본값: 병원급 진료). 예: 병원, 도서관, 어린이집, 공원' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'compare_scenario',
      description: '사용자가 직접 지정한 두 후보 지점(위도, 경도)에 같은 시설 유형을 지었을 때 각각 신규로 15분 안에 도달 가능해지는 인구를 계산해 비교한다. "A 부지 대신 B 부지에 지으면?" 같은 질문에 사용한다.',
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

const AGENT_SYSTEM_PROMPT = '너는 관악구 15분 생활권 시뮬레이터의 분석 비서야. '
  + '주어진 도구만 사용해서 실제 데이터에 기반해 한국어로 간결하게 답해. 도구가 반환하지 않은 내용은 지어내지 마.';

// Gemini 네이티브 API는 OpenAI 방식의 {type:'function', function:{...}} 래퍼가 아니라
// functionDeclarations 배열 안에 {name, description, parameters}를 바로 넣는다.
const AGENT_FUNCTION_DECLARATIONS = AGENT_TOOL_SCHEMAS.map(tool => tool.function);

async function agentCallModel(config, contents) {
  // Google AI Studio가 발급하는 'AQ.'로 시작하는 신규 키는 OpenAI 호환 엔드포인트(Authorization: Bearer)에서
  // 인증 오류가 나는 경우가 있어, Gemini 네이티브 generateContent 엔드포인트 + x-goog-api-key 헤더를 사용한다.
  const base = config.baseURL.replace(/\/$/, '');
  const url = base + '/models/' + config.model + ':generateContent';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: AGENT_SYSTEM_PROMPT }] },
      contents,
      tools: [{ functionDeclarations: AGENT_FUNCTION_DECLARATIONS }],
    }),
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error('에이전트 API 호출 실패 (' + res.status + ') ' + bodyText.slice(0, 300));
  }
  const data = await res.json();
  const candidate = data.candidates?.[0];
  if (!candidate?.content) throw new Error('모델 응답이 비어 있어요.');
  return candidate.content;
}

const agentHistory = [];

async function agentAsk(userMessage) {
  const config = window.GWANAK_AGENT_CONFIG;
  if (!config?.apiKey) {
    return '에이전트 API 키가 설정되지 않았어요. dist/agent-config.js 파일에 발급받은 키를 넣어주세요 (agent-config.example.js 참고).';
  }
  agentHistory.push({ role: 'user', parts: [{ text: userMessage }] });
  let content;
  let guard = 0;
  while (guard++ < 5) {
    content = await agentCallModel(config, agentHistory);
    const functionCalls = (content.parts || []).filter(part => part.functionCall);
    if (!functionCalls.length) break;
    agentHistory.push(content);
    const responseParts = [];
    for (const part of functionCalls) {
      const { name, args } = part.functionCall;
      const fn = window.GwanakAgent.tools[name];
      let result;
      try {
        result = fn ? await fn(args || {}) : { ok: false, message: '알 수 없는 도구예요: ' + name };
      } catch (err) {
        result = { ok: false, message: '도구 호출 중 오류: ' + err.message };
      }
      responseParts.push({ functionResponse: { name, response: { name, content: result } } });
    }
    agentHistory.push({ role: 'user', parts: responseParts });
  }
  const textPart = (content?.parts || []).find(part => typeof part.text === 'string');
  const text = textPart?.text ?? '응답을 생성하지 못했어요.';
  agentHistory.push({ role: 'model', parts: [{ text }] });
  if (agentHistory.length > 20) agentHistory.splice(0, agentHistory.length - 20);
  return text;
}

function agentRenderMessage(role, text) {
  const log = document.getElementById('agentLog');
  if (!log) return;
  const item = document.createElement('div');
  item.className = 'agent-message agent-message--' + role;
  item.textContent = text;
  log.append(item);
  log.scrollTop = log.scrollHeight;
}

function agentSetup() {
  const form = document.getElementById('agentForm');
  const input = document.getElementById('agentInput');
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
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    input.disabled = true;
    agentRenderMessage('user', text);
    try {
      const reply = await agentAsk(text);
      agentRenderMessage('assistant', reply);
    } catch (err) {
      agentRenderMessage('assistant', '오류가 발생했어요: ' + err.message);
    } finally {
      input.disabled = false;
      input.focus();
    }
  });
}

document.addEventListener('DOMContentLoaded', agentSetup);
