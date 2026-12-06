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

const numberOf = value => Number(value).toLocaleString('ko-KR');

function agentTravel() {
  const profile = profiles[state.transport];
  const speed = state.speeds[state.transport].toFixed(profile.digits) + ' ' + profile.unit;
  return {
    transport: profile.name,
    label: profile.name + ' · ' + speed + ' · ' + (state.avoidStairs ? '계단 제외' : '계단 포함'),
    key: JSON.stringify([state.transport, state.speeds.foot, state.speeds.bicycle, state.avoidStairs]),
  };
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
  agentClearGridHighlight();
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

let agentLastRankedGrids = [];

function agentRankGrids({ minPopulation = 1, maxScore = 100, order = 'score', limit = 5 } = {}) {
  const model = agentActiveModel();
  const scored = agentAllGridScores(model).filter(({ cell, score }) =>
    score !== null && cell.population >= minPopulation && score * 100 <= maxScore);
  scored.sort((a, b) => (order === 'population' ? b.cell.population - a.cell.population || a.score - b.score
    : a.score - b.score || b.cell.population - a.cell.population) || a.cell.grid_id.localeCompare(b.cell.grid_id));
  const rows = scored.slice(0, Math.max(1, Math.min(limit, 20))).map(({ cell, score }, index) => ({
    rank: index + 1, gridId: cell.grid_id, population: cell.population, scorePercent: Math.round(score * 100),
  }));
  return { rows, order, minPopulation, maxScore, travel: agentTravel().label };
}

function toolTopPriorityGrids({ limit } = {}) {
  return agentRankGrids({ limit });
}

function toolEquityGrids({ minPopulation = 300, maxScore = 50, limit, order = 'population' } = {}) {
  return agentRankGrids({ minPopulation, maxScore, limit, order: order === 'score' ? 'score' : 'population' });
}

function agentFindGrid({ query, gridId, rank }) {
  if (rank != null) {
    const item = agentLastRankedGrids.find(row => row.rank === rank);
    if (!item) return { message: '최근 지도 격자 결과에서 ' + rank + '번을 찾지 못했어요.' };
    gridId = item.gridId;
  }
  if (gridId) {
    const cell = getGridCells().find(item => item.grid_id === gridId);
    if (!cell) return { message: '격자 ' + gridId + '를 찾지 못했어요.' };
    if (!(cell.population > 0)) return { message: '격자 ' + gridId + '는 거주 인구가 확인된 분석 격자가 아니에요.' };
    return { cell };
  }
  if (!query) {
    const cell = getGridCells().find(item => item.grid_id === state.coverageGrid);
    return cell ? { cell } : { message: '장소명이나 격자 번호를 알려주세요.' };
  }
  const place = choices(query, 'coverageSearch')[0];
  if (!place) return { message: '"' + query + '"에 해당하는 장소를 찾지 못했어요.' };
  agentClearGridHighlight();
  selectCoverageLocation(place);
  const cell = state.coverageLocation?.cells?.[0];
  return cell ? { cell, place } : { message: '"' + place.name + '"에서 거주 격자를 확인하지 못했어요.' };
}

function toolDiagnoseGrid(args = {}) {
  const { cell, place, message } = agentFindGrid(args);
  if (!cell) return { ok: false, message };
  const model = agentActiveModel();
  const details = { gridId: cell.grid_id, population: cell.population, place: place?.name ?? null, travel: agentTravel().label };
  agentDiagnoseGridOnMap(cell);
  if (!gridAccess.originFor(model, cell.grid_id)) {
    return { ok: true, ...details, message: '이 격자에서 현재 이동 조건으로 도로망에 연결되는 경로를 확인하지 못했어요.' };
  }
  const { gaps, unresolved } = gridAccess.diagnose(model, cell.grid_id, COVERAGE_CATEGORIES, null);
  return {
    ok: true, ...details, unresolved,
    gaps: gaps.map(gap => ({
      label: gap.label, facilityName: gap.facilityName ?? null,
      time: gridTime(gap.seconds),
      overBy: gap.seconds != null ? gridTime(gap.seconds - MAX_TIME) : null,
      distance: gap.distance != null ? diagnosisDistance(gap.distance) : null,
      directDistance: gap.detour ? diagnosisDistance(gap.directDistance) : null,
      flatTime: gap.slopeDelay ? gridTime(gap.flatSeconds) : null,
    })),
  };
}

function toolTimeToNearest({ type, ...args } = {}) {
  if (!type) return { ok: false, message: '찾을 시설 유형(예: 병원, 도서관)을 알려주세요.' };
  const { cell, place, message } = agentFindGrid(args);
  if (!cell) return { ok: false, message };
  const { scenarioType, matchedEntry } = agentResolveScenarioType(type);
  if (!scenarioType) return { ok: false, message: '"' + type + '"에 해당하는 시설 유형을 찾지 못했어요.' };
  const model = agentActiveModel();
  const details = {
    gridId: cell.grid_id, place: place?.name ?? null, label: matchedEntry.label, travel: agentTravel().label,
  };
  agentDiagnoseGridOnMap(cell, matchedEntry.label);
  const origin = gridAccess.originFor(model, cell.grid_id);
  if (!origin) return { ok: true, ...details, message: '해당 격자의 출발 지점을 도로망에서 찾지 못했어요.' };
  const { network, access, speed, walkingSpeed } = model;
  const search = routing.explore(network, origin, speed, Infinity, walkingSpeed);
  const best = nearestScenarioFacility(network, search, facilitiesOfType(access, scenarioType));
  if (!best) return { ok: true, ...details, message: '현재 도로망에서 ' + matchedEntry.label + ' 시설에 도달하는 경로를 확인하지 못했어요.' };
  return {
    ok: true, ...details, facilityName: best.facility.name, time: gridTime(best.seconds),
    distanceMeters: Math.round(routing.arrive(network, search, best.access).distance), within15min: best.seconds <= MAX_TIME,
  };
}

const ROUTE_TYPE_ALIASES = new Map([
  ['경찰서', '경찰시설'], ['지구대', '경찰시설'], ['파출소', '경찰시설'],
  ['초등학교', '학교'], ['중학교', '학교'], ['고등학교', '학교'],
  ['슈퍼', '장보기'], ['슈퍼마켓', '장보기'],
]);
let agentLastRoute = null;

function agentRoutePlace(query, model) {
  const text = String(query ?? '').trim();
  const coordinates = /^\s*\[?(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\]?\s*$/.exec(text);
  if (coordinates) {
    return { name: text, point: coordinates.slice(1).map(Number), fromMap: true };
  }
  const local = text.replace(/^(?:서울(?:특별시|시)?\s+)?관악구\s+/, '');
  const options = [...choices(text, 'placeSearch'), ...(local !== text ? choices(local, 'placeSearch') : [])];
  const key = normalize(local);
  if (!key) return null;
  const exact = options.find(place => place.nameKey === key)
    ?? options.find(place => place.aliasKeys.includes(key) || place.addressKey === key);
  if (exact) return exact;
  // A building number must match in full. Do not turn "5" into "50".
  if (/\d$/.test(local)) return null;
  const first = options[0];
  if (!first || options.some(place => place.nameKey !== first.nameKey)) return null;
  return model.bounds.contains(first.point) ? first : null;
}

function agentRouteGrid(gridId) {
  const cell = getGridCells().find(item => item.grid_id === gridId && item.population > 0);
  return cell && { gridId, point: cell.point, name: '격자 ' + gridId };
}

function agentRouteOrigin(query, model) {
  const text = String(query ?? '').trim();
  if (text && !/^(?:여기|거기|이곳|(?:현재|지금)(?: 선택한)?\s*(?:위치|장소|격자|출발지)|이\s*격자|같은\s*출발지)$/.test(text)) {
    const grid = /^(?:격자\s*)?([가-힣]{2}\d{6})$/.exec(text);
    return grid ? agentRouteGrid(grid[1]) : agentRoutePlace(text, model);
  }
  if (/^같은\s*출발지$/.test(text)) return agentLastRoute?.origin;
  if (state.mode === 'coverage') return agentRouteGrid(state.coverageGrid);
  return state.mode === 'scenario' ? scenario.origin : state.reach;
}

function agentRouteAccesses(place, model) {
  const { network, access, bounds } = model;
  if (!place || !bounds.contains(place.point)) return [];
  if (place.gridId) return [gridAccess.originFor(model, place.gridId)].filter(Boolean);
  if (place.facility || place.entrance) {
    const points = place.entrance ? [place.point] : place.facility.entrances;
    const entrances = place.entrance ? points.map(point => routing.snap(network, point, GATE_SNAP_M)).filter(Boolean)
      : access.get(place.facility) ?? points.map(point => routing.snap(network, point, GATE_SNAP_M)).filter(Boolean);
    if (entrances.length) return entrances;
    // Where a recorded entrance is too far to attach, finish at the network itself.
    return points.map(point => routing.snap(network, point, ORIGIN_SNAP_M)).filter(Boolean)
      .map(snap => ({ ...snap, point: snap.coordinate, distance: 0, roadside: true }));
  }
  const surveyed = startFor(network, access, place);
  if (surveyed) return [surveyed];
  // Address and building records can have a reference point but no mapped entrance.
  if (place.searchPlace && !['아파트 단지', '공동주택'].includes(place.kind)) {
    return [routing.snap(network, place.point, ORIGIN_SNAP_M)].filter(Boolean);
  }
  return [];
}

function agentRouteOptions(query, model) {
  const key = normalize(query).replace(/^(?:가장)?가까운/, '');
  const typeLabel = ROUTE_TYPE_ALIASES.get(key) ?? key;
  const type = [...SCENARIO_FACILITY_TYPES].find(([id, entry]) =>
    normalize(id) === typeLabel || normalize(entry.label) === typeLabel ||
    entry.facilityTypes.some(value => normalize(value) === typeLabel));
  const specificSchool = /^(?:초등학교|중학교|고등학교)$/.test(key);
  const facilities = type ? facilitiesOfType(model.access, type[0])
    : [...model.access].filter(([facility]) => normalize(facility.type) === key);
  if (specificSchool) return facilities.filter(([facility]) => facility.name.endsWith(key)
    && (key !== '중학교' || !facility.name.endsWith('고등학교')));
  if (type || facilities.length) return facilities;
  const place = agentRoutePlace(query, model);
  return place ? [[place, agentRouteAccesses(place, model)]] : [];
}

function agentParseRouteRequest(text) {
  if (!/(?:경로|길찾기|가는\s*(?:길|방법)|어떻게\s*가)/.test(text) ||
      /경로\s*말고|(?:몇\s*분|얼마나\s*걸|소요\s*시간)/.test(text) && !/보여|그려|시각화/.test(text)) return null;
  const transport = /자전거(?:로|를\s*타고|\s*기준|(?=\s*(?:경로|길)))/.test(text) ? '자전거'
    : /도보(?:로|\s*기준|(?=\s*(?:경로|길)))|걸어서/.test(text) ? '도보' : undefined;
  const stairs = /계단(?:을|은)?\s*(포함|제외|빼|피|없이)/.exec(text);
  const ask = text.replace(/^\s*(?:그럼\s+|이번엔\s+|그리고\s+)*/, '')
    .replace(/도보(?:로|\s*기준(?:으로)?)|자전거(?:로|를\s*타고|\s*기준(?:으로)?)|걸어서/g, '')
    .replace(/계단(?:을|은)?\s*(?:포함(?:하고|해서)?|제외(?:하고|해서)?|빼고|피해서|없이)/g, '')
    .replace(/지도(?:에서|에)\s*/g, '').trim().replace(/^(여기|거기)서\s+/, '$1에서 ');
  const endpoints = /^(.*?)(?:부터|에서|\s*(?:→|->)\s*)\s*(.+?)(?:까지|(?:으?로)?\s+가는\s*(?:길|경로|방법)|\s+경로)/.exec(ask);
  const target = /^(.+?)(?:까지|으?로\s+가는\s*(?:길|경로|방법))/.exec(ask);
  const destination = (endpoints?.[2] ?? target?.[1])?.trim();
  if (!destination) {
    if (agentLastRoute && /(?:같은|방금|아까)\s*(?:그\s*)?경로/.test(ask)) {
      return { destination: agentLastRoute.query, usePreviousOrigin: true, transport,
        avoidStairs: stairs ? stairs[1] !== '포함' : undefined };
    }
    return null;
  }
  return { origin: endpoints?.[1].trim(), destination, transport,
    avoidStairs: stairs ? stairs[1] !== '포함' : undefined };
}

async function toolShowRoute({ origin, destination, transport, avoidStairs, speed, usePreviousOrigin } = {}) {
  if (!destination) return { ok: false, message: '어디까지 가는 경로를 볼까요? 시설명이나 주소를 알려주세요.' };
  const previousOrigin = agentRouteVisible || usePreviousOrigin ? agentLastRoute?.origin : null;
  const controls = await toolControlScreen({ transport, speed, avoidStairs });
  if (controls.problems.length) return { ok: false, message: controls.problems.join(' · ') };
  if (agentRouteVisible) renderMode();
  const model = agentActiveModel();
  const place = (!origin || /^(?:같은\s*출발지|여기|거기|이곳)$/.test(origin)) && previousOrigin
    ? previousOrigin : agentRouteOrigin(origin, model);
  if (!place) return { ok: false, message: origin
    ? '출발지 ‘' + origin + '’을 특정하지 못했어요. 전체 시설명이나 주소를 알려주세요.'
    : '출발지를 지도에서 선택하거나, 채팅에 출발지와 목적지를 함께 알려주세요.' };
  const starts = agentRouteAccesses(place, model);
  if (!starts.length) return { ok: false, message: '‘' + place.name + '’에서 현재 이동 조건으로 도로망에 연결되는 위치를 확인하지 못했어요.' };
  const destinations = agentRouteOptions(destination, model);
  if (!destinations.length) {
    return { ok: false, message: '목적지 ‘' + destination + '’을 특정하지 못했어요. 전체 시설명이나 주소를 알려주세요.' };
  }
  const { network, speed: travelSpeed, walkingSpeed } = model;
  let best = null;
  for (const start of starts) {
    const search = routing.explore(network, start, travelSpeed, Infinity, walkingSpeed);
    for (const [target, accesses] of destinations) {
      const arrival = timeTo(network, search, accesses);
      if (arrival && (!best || arrival.seconds < best.seconds)) {
        best = { start, end: arrival.access, target, search, seconds: arrival.seconds };
      }
    }
  }
  if (!best) {
    return { ok: false, message: '‘' + place.name + '’에서 ‘' + destination
      + '’까지 ' + agentTravel().label + ' 조건으로 연결되는 경로를 지도 데이터에서 확인하지 못했어요.' };
  }

  const { start, end, target, search } = best;
  const route = routing.route(network, search, end);
  const shownOrigin = start.roadside ? { ...place, name: place.name + ' 인근 도로' } : place;
  const shownDestination = end.roadside ? { ...target, name: target.name + ' 인근 도로' } : target;
  const distance = numberOf(Math.round(route.distance)) + 'm';
  const estimate = routing.meters(start.point, start.coordinate) > 1 || end.distance > 1;
  const roadside = Boolean(start.roadside || end.roadside);
  const summary = gridTime(route.seconds) + ' · ' + distance + ' · ' + (route.seconds <= MAX_TIME ? '15분 이내' : '15분 초과');
  agentClearGridHighlight();
  agentFitBoundsVisible(drawAgentRoute(start, end, route, shownOrigin, shownDestination, summary));
  agentLastRoute = { origin: place, query: destination, destination: target.name };
  return { ok: true, mapShown: true, from: shownOrigin.name, to: shownDestination.name,
    summary, estimate, roadside, travel: agentTravel().label };
}

function agentRouteReply(result) {
  if (!result.ok) return result.message;
  return [
    '**' + result.from + ' → ' + result.to + '**',
    result.travel + ' · ' + result.summary,
    '지도에 출발점, 도착점과 경로선을 표시했어요.',
    result.roadside && '출입구까지 이어지는 통행로가 확인되지 않아 인근 도로를 기준으로 계산했어요.',
    result.estimate && '점선은 장소 좌표와 도로망 사이의 추정 연결 구간이에요.',
  ].filter(Boolean).join('\n');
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
  const travel = agentTravel();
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
  if (!start && !gridId) {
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
  const { scenarioType, matchedEntry } = agentResolveScenarioType(type);
  if (!scenarioType) return { ok: false, message: '"' + type + '"에 해당하는 시설 유형을 찾지 못했어요.' };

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
    signal, onProgress: checked => onStatus?.(`후보 부지 계산 중 · 부지 기준 통과 ${checked.toLocaleString('ko-KR')}곳`),
  });

  const { recommendations, regionalPopulation, reviewPopulation, checked, minArea, withLocalBenefit } = result;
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
    description: '검토한 예비 탈락 필지 중 부지 기준을 충족하지 못했지만 신규 수혜가 컸던 곳',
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
    if (row?.kind === 'reached') {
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
          : `제시된 추천 후보로는 목표 지역(${name}, ${pop}명)의 신규 15분 도달을 확인하지 못했어요.`
            + (byExcluded ? ` 검토한 부지 중 목표 격자에 닿는 ${result.constrained.name}은 부지 기준을 충족하지 못했어요.` : ''),
      };
    }
  }
  const excludedFinding = excludedCandidate
    ? `수혜 인구가 더 큰 필지 ${excludedCandidate.name}(${excludedCandidate.beneficiaries.newlyReachedPopulation}명`
      + (one ? `, 후보1보다 ${excludedCandidate.morePopulationThanCandidate1}명 많음` : '')
      + `)는 부지 제약(${(excludedCandidate.site.parcel.siteIssues || []).join('; ') || excludedCandidate.site.parcel.status || '확인 불가'})으로 추천에서 제외됨`
    : null;

  const scenarioView = { origin: mapOrigin, scenarioType, one, two, regionalPopulation, minArea, label: matchedEntry.label,
    travel, kind: 'recommendation' };
  if (!recommendations.length) {
    const reason = regionalPopulation > 0
      ? !checked ? '시설 유형별 부지 기준과 가상 출입구의 도로망 연결을 함께 충족한 필지를 찾지 못했어요.'
        : !withLocalBenefit ? '부지 기준을 통과하고 도로망에 연결된 필지 ' + numberOf(checked)
          + '곳을 계산했지만 검토 지역에서 새로 15분 안에 도달하는 주민이 생기는 곳을 찾지 못했어요.'
          : '검토 지역에 신규 수혜를 만들 수 있는 필지는 있었지만, 가상 출입구가 해당 필지에 속하는 것으로 확인된 추천 후보를 찾지 못했어요.'
      : reviewPopulation > 0 ? '검토 지역 주민 ' + people(reviewPopulation) + '이 이미 이 시설에 15분 안에 도달해요.'
        : '이 출발지의 15분 검토 지역에서 분석 가능한 거주 격자를 찾지 못했어요.';
    const mapShown = agentShowOnScenarioMap({ ...scenarioView, reason });
    return {
      ok: true, place: place.name, startNote, label: matchedEntry.label, travel: travel.label, found: false,
      message: (regionalPopulation > 0 ? '검토 지역의 기존 15분 미도달 인구 ' + people(regionalPopulation) + '. ' : '') + reason,
      targetCheck, excludedCandidate, excludedFinding, mapShown,
    };
  }
  const candidate1 = describe(one);
  const candidate2 = two ? { ...describe(two), separationMetersFromCandidate1: Math.round(two.separationM) } : null;
  const comparison = two ? agentCompareEvidence(candidate1, candidate2, one.grids || [], two.grids || []) : null;
  const districtComparison = two ? agentCompareEvidence(candidate1, candidate2,
    agentCandidateImpact(model, baseline, one.point).grids, agentCandidateImpact(model, baseline, two.point).grids) : null;
  const mapShown = agentShowOnScenarioMap(scenarioView);
  return {
    ok: true,
    place: place.name,
    startNote,
    label: matchedEntry.label,
    found: true,
    travel: travel.label,
    mapShown,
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
    excludedFinding,
    constrainedChecked: result.constrainedChecked ?? 0,
    comparison,
    districtComparison,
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
  agentClearGridHighlight();
  if (!rows.length) return 0;
  agentGridLayer ??= L.layerGroup().addTo(map);
  const bounds = L.latLngBounds([]);
  const escape = text => String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  rows.forEach(item => {
    const cell = cells.get(item.gridId);
    const rank = String.fromCharCode(0x245f + item.rank); // ①②③…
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
      icon: L.divIcon({ className: 'agent-grid-badge', html: '<span>' + item.rank + '</span>', iconSize: [26, 26] }),
    }).on('click', open).addTo(agentGridLayer);
    bounds.extend(cell.bounds);
  });
  agentFitBoundsVisible(bounds);
  return rows.length;
}

// 사각지대 탭으로 넘어가 해당 격자의 레이더 진단을 연다
function agentDiagnoseGridOnMap(cell, type) {
  if (state.coverageLocation && !state.coverageLocation.cells.some(related => related.grid_id === cell.grid_id)) {
    state.coverageLocation = null;
    byId('coverageSearch').value = '';
    delete selections.coverageSearch;
    updateCoverageSearchResult();
  }
  state.coverageGrid = cell.grid_id;
  const service = COVERAGE_MAP_TYPES.get(type);
  if (service) {
    state.coverageType = byId('coverageType').value = type;
    state.coverageGroup = service.group;
  }
  setMode('coverage');
  map.setView(cell.point, Math.max(map.getZoom(), 16), { animate: false });
}

// ---- ⑩ 화면 조작 — 사람이 누를 수 있는 버튼·입력을 에이전트도 조작한다 ----
const AGENT_TAB_LABELS = { reach: '생활권 탐색', coverage: '사각지대', scenario: '개선안 비교' };

function agentMatchKey(map, text) {
  if (!text) return null;
  const key = String(text).replace(/\s+/g, '');
  for (const [k, v] of map) {
    const label = (v?.label ?? k).replace(/\s+/g, '');
    if (label === key || k === text) return k;
  }
  for (const [k, v] of map) {
    const label = (v?.label ?? k).replace(/\s+/g, '');
    if (label.includes(key) || key.includes(label)) return k;
  }
  return null;
}

function agentFindPlace(query, field) {
  if (!query) return null;
  return choices(query, field)[0] ?? null;
}

function agentSetLayer(id, on) {
  const button = byId(id);
  if (!button) return;
  const pressed = button.getAttribute('aria-pressed') === 'true';
  if (pressed !== on) button.click();
}

function agentScreenState() {
  const profile = profiles[state.transport];
  const layer = id => byId(id)?.getAttribute('aria-pressed') === 'true';
  return {
    tab: AGENT_TAB_LABELS[state.mode],
    transport: profile.name,
    speed: state.speeds[state.transport].toFixed(profile.digits) + ' ' + profile.unit,
    avoidStairs: state.avoidStairs,
    reachOrigin: state.reach?.name ?? null,
    coverageType: state.coverageType,
    scenario: {
      origin: scenario.origin?.name ?? null,
      facilityType: SCENARIO_FACILITY_TYPES.get(scenario.type)?.label ?? scenario.type,
      candidate1: scenario.one?.name ?? null,
      candidate2: scenario.two?.name ?? null,
    },
    layers: { gridMap: layer('gridMap'), walkVolume: layer('walkMap') },
  };
}

async function toolControlScreen(args = {}) {
  const done = [];
  const problems = [];
  try {
    // 1) 이동 조건
    if (args.transport) {
      const target = /자전|bicy|bike/i.test(args.transport) ? 'bicycle' : /도보|걷|foot|walk/i.test(args.transport) ? 'foot' : null;
      if (!target) problems.push(`이동수단 "${args.transport}"을 알 수 없어요 (도보/자전거)`);
      else if (target !== state.transport) {
        document.querySelector(`[data-transport="${target}"]`)?.click();
        done.push('이동수단을 ' + profiles[target].name + '로 바꿈');
      } else done.push('이동수단은 이미 ' + profiles[target].name);
    }
    if (args.speed != null) {
      const profile = profiles[state.transport];
      const value = Math.min(profile.max, Math.max(profile.min, Number(args.speed)));
      if (!Number.isFinite(value)) problems.push('속도 값을 알 수 없어요');
      else {
        const slider = byId('speed');
        slider.value = value;
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        done.push(`${profile.name} 속도를 ${value.toFixed(profile.digits)} ${profile.unit}로 설정`
          + (value !== Number(args.speed) ? ` (가능 범위 ${profile.min}~${profile.max} ${profile.unit}로 조정)` : ''));
      }
    }
    if (args.avoidStairs != null) {
      const box = byId('avoidStairs');
      if (box.checked !== !!args.avoidStairs) {
        box.checked = !!args.avoidStairs;
        box.dispatchEvent(new Event('change', { bubbles: true }));
      }
      done.push(args.avoidStairs ? '계단을 피하는 경로로 계산' : '계단 포함 경로로 계산');
    }
    // 2) 레이어
    if (args.gridLayer != null) { agentSetLayer('gridMap', !!args.gridLayer); done.push('격자(인구) 지도 ' + (args.gridLayer ? '켬' : '끔')); }
    if (args.walkLayer != null) { agentSetLayer('walkMap', !!args.walkLayer); done.push('보행 통행량 지도 ' + (args.walkLayer ? '켬' : '끔')); }

    // 3) 탭별 조작
    if (args.reachOrigin) {
      const place = agentFindPlace(args.reachOrigin, 'placeSearch');
      if (!place) problems.push(`"${args.reachOrigin}"을 찾지 못했어요`);
      else {
        setMode('reach');
        selectPlace('placeSearch', place);
        done.push(`생활권 탐색 출발지를 "${place.name}"로 설정 (15분 범위와 주변 시설 표시)`);
      }
    }
    if (args.coverageType) {
      const key = agentMatchKey(COVERAGE_MAP_TYPES, args.coverageType);
      if (!key) problems.push(`사각지대 시설 종류 "${args.coverageType}"을 찾지 못했어요`);
      else {
        setMode('coverage');
        selectCoverageType(key);
        done.push(`사각지대 지도를 "${COVERAGE_MAP_TYPES.get(key).label}" 기준으로 표시`);
      }
    }
    if (args.coveragePlace) {
      const place = agentFindPlace(args.coveragePlace, 'coverageSearch');
      if (!place) problems.push(`"${args.coveragePlace}"을 찾지 못했어요`);
      else {
        setMode('coverage');
        selectCoverageLocation(place);
        done.push(`사각지대에서 "${place.name}" 격자 진단 표시`);
      }
    }
    let scenarioChanged = false;
    if (args.scenarioType) {
      const key = agentMatchKey(SCENARIO_FACILITY_TYPES, args.scenarioType);
      if (!key) problems.push(`추가할 시설 종류 "${args.scenarioType}"을 찾지 못했어요`);
      else {
        clearRecommendation();
        clearSuggestedCandidates();
        scenario.type = byId('scenarioType').value = key;
        scenarioChanged = true;
        done.push(`개선안 비교 시설 종류를 "${SCENARIO_FACILITY_TYPES.get(key).label}"로 설정`);
      }
    }
    if (args.scenarioOrigin) {
      const place = agentFindPlace(args.scenarioOrigin, 'scenarioOrigin');
      if (!place) problems.push(`"${args.scenarioOrigin}"을 찾지 못했어요`);
      else {
        clearRecommendation();
        scenario.origin = place;
        setPlaceInput('scenarioOrigin', place);
        scenarioChanged = true;
        done.push(`개선안 비교 검토 지역을 "${place.name}"로 설정`);
      }
    }
    for (const [slot, query] of [['one', args.candidate1], ['two', args.candidate2]]) {
      if (!query) continue;
      const place = agentFindPlace(query, 'scenarioOrigin');
      if (!place) { problems.push(`후보 위치 "${query}"을 찾지 못했어요`); continue; }
      clearRecommendation();
      scenario[slot] = { name: place.name, point: place.point, fromMap: true };
      scenarioChanged = true;
      done.push(`${slot === 'one' ? '후보 1' : '후보 2'}를 "${place.name}"로 지정`);
    }
    if (args.clearCandidates) {
      scenario.one = scenario.two = null;
      clearRecommendation();
      scenarioChanged = true;
      done.push('후보를 지움');
    }
    if (args.recommend) {
      if (!scenario.origin) problems.push('후보 추천에는 검토 지역이 필요해요');
      else {
        setMode('scenario');
        agentClearGridHighlight();
        await recommendCandidates();
        agentFitVisibleMap();
        scenarioChanged = false;
        done.push(scenario.one ? '자동 후보 추천을 실행해 지도에 표시' : '자동 후보 추천을 실행했지만 조건에 맞는 후보가 없음');
      }
    }
    if (scenarioChanged) {
      setMode('scenario');
      agentClearGridHighlight();
      if (scenario.origin) { renderScenario(true); agentFitVisibleMap(); }
    }
    // 4) 탭 전환·전체 보기·저장
    if (args.tab) {
      const mode = /탐색|reach/i.test(args.tab) ? 'reach' : /사각|coverage/i.test(args.tab) ? 'coverage' : /개선|비교|scenario/i.test(args.tab) ? 'scenario' : null;
      if (!mode) problems.push(`탭 "${args.tab}"을 알 수 없어요`);
      else if (mode !== state.mode) { setMode(mode); done.push(AGENT_TAB_LABELS[mode] + ' 탭으로 전환'); }
    }
    if (args.wholeDistrict) { wholeDistrict(); done.push('관악구 전체가 보이게 지도를 맞춤'); }
    if (args.saveCsv) {
      if (state.mode !== 'scenario') setMode('scenario');
      byId('exportCsv')?.click();
      done.push(byId('shareStatus')?.textContent || '결과 CSV 저장을 시도함');
    }
  } catch (err) {
    console.warn('[agent] 화면 조작 오류', err);
    problems.push('화면을 바꾸는 중 오류가 생겼어요');
  }
  return { ok: problems.length === 0, done, problems, screen: agentScreenState() };
}

function toolScreenState() {
  return { ok: true, screen: agentScreenState() };
}

let agentLastScenario = null;
function agentShowOnScenarioMap(view) {
  if (view.travel.key !== agentTravel().key) return false;
  const { origin, scenarioType, one, two, regionalPopulation, minArea, label, kind, reason } = view;
  const automatic = kind === 'recommendation';
  try {
    agentClearGridHighlight();
    clearRecommendation();
    scenario.type = byId('scenarioType').value = scenarioType;
    scenario.origin = origin;
    if (origin) setPlaceInput('scenarioOrigin', origin);
    else {
      byId('scenarioOrigin').value = '';
      delete selections.scenarioOrigin;
    }
    scenario.one = one ? { name: one.name, point: one.point, fromMap: !automatic } : null;
    scenario.two = two ? { name: two.name, point: two.point, fromMap: !automatic } : null;
    scenario.effect = 'both';
    recommendationReport = automatic && one ? { one, two, regionalPopulation, minArea } : null;
    recommendationContext = recommendationReport ? recommendationKey() : null;
    setScenarioTarget(origin ? 'one' : 'origin');
    setMode('scenario');
    agentFitVisibleMap();
    const count = Number(Boolean(one)) + Number(Boolean(two));
    showRecommendationStatus(reason ?? (automatic ? `AI 추천 · ${label} 후보 ${count}곳 · 검토 지역 사각지대 인구 `
      + people(regionalPopulation) + ' · 대지 ' + numberOf(minArea) + '㎡ 이상 검토.'
      : `AI 가상 시나리오 · ${label} · 동일 조건으로 지정 부지 ${count}곳 비교.`));
    agentLastScenario = view;
    return true;
  } catch (err) {
    console.warn('[agent] 개선안 비교 탭 표시 실패', err);
    return false;
  }
}

function toolShowCandidatesOnMap({ type } = {}) {
  if (!agentLastScenario) {
    return { ok: false, message: '아직 계산한 후보가 없어요. 먼저 시설 후보를 비교해 주세요.' };
  }
  const { scenarioType, one, two, label, travel, reason } = agentLastScenario;
  if (type && agentResolveScenarioType(type).scenarioType !== scenarioType) {
    return { ok: false, message: '가장 최근 결과는 ' + label + '이에요. 요청한 시설 유형으로 다시 계산해 주세요.' };
  }
  if (travel.key !== agentTravel().key) {
    return { ok: false, message: '지도 이동 조건이 바뀌었어요. 현재 조건에서 후보를 다시 계산해 주세요.' };
  }
  if (!agentShowOnScenarioMap(agentLastScenario)) return { ok: false, message: '지도 표시를 완료하지 못했어요.' };
  return { ok: true, shown: true, facilityType: label, candidate1: one?.name, candidate2: two?.name, reason };
}

// ---- 후보 근거 헬퍼: 수혜 격자 · 부지 조건 · 보행 통행량 · 두 후보 비교를 코드에서 계산해 모델에 넘긴다 ----
const AGENT_OPEN_SPACE_TYPES = new Set(['공원', '놀이터', '공원·놀이터', '운동장', '자연보호공간']);
const AGENT_OVERLAP_HIGH_RATIO = 0.5; // 작은 쪽 수혜 인구의 50% 이상이 겹치면 '거의 같은 주민'으로 표시
const AGENT_GRID_LIST_LIMIT = 20;     // 모델에 넘길 수혜 격자 수 (인구 많은 순). 답변에는 3개만 쓰고, 나머지는 후속 질문용
const AGENT_PARCEL_STATUS = { unmatched: '수록 필지 없음', ambiguous: '여러 필지에 걸침', unavailable: '필지 자료 없음' };

function agentWalkPeriod() {
  const days = window.GWANAK_WALK_VOLUME?.days;
  if (!days?.length) return null;
  const f = d => d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8);
  return { from: f(days[0]), to: f(days.at(-1)), dayCount: days.length };
}

function agentGridSummary(grids) {
  const sorted = [...grids].sort((a, b) => b.population - a.population);
  return {
    gridCount: grids.length,
    totalPopulation: grids.reduce((sum, g) => sum + g.population, 0),
    grids: sorted.slice(0, AGENT_GRID_LIST_LIMIT).map(g => ({
      gridId: g.gridId,
      population: g.population,
      beforeTime: Number.isFinite(g.beforeSeconds) ? gridTime(g.beforeSeconds) : null,
      afterTime: gridTime(g.afterSeconds),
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
  const exact = [...SCENARIO_FACILITY_TYPES].find(([key, entry]) => key === type || entry.label === type);
  if (exact) return { scenarioType: exact[0], matchedEntry: exact[1] };
  for (const [key, entry] of SCENARIO_FACILITY_TYPES) {
    if (entry.label.includes(type) || type.includes(entry.label) || entry.facilityTypes.includes(type)) {
      return { scenarioType: key, matchedEntry: entry };
    }
  }
  return { scenarioType: null, matchedEntry: null };
}

function agentCandidateImpact(model, baseline, point) {
  const entrance = routing.snap(model.network, point, GATE_SNAP_M);
  if (!entrance) return { benefit: null, grids: [] };
  const { benefit, highlighted } = gridAccess.addFacility(baseline, entrance);
  const grids = highlighted.map(({ cell, before, after }) => ({
    gridId: cell.grid_id, population: cell.population, beforeSeconds: before, afterSeconds: after,
  }));
  return { benefit, grids };
}

async function toolCompareScenario({ point1, point2, type, label1, label2, usePreviousSites = false } = {}) {
  const isPoint = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
  const previous = agentLastScenario;
  if (usePreviousSites && (!previous?.one || !previous.two)) {
    return { ok: false, message: '앞서 비교한 두 후보가 없어요. 각 후보의 위치를 알려주세요.' };
  }
  const sameSites = previous?.one && previous.two
    && (usePreviousSites || (isPoint(point1) && isPoint(point2)
      && agentMeters(point1, previous.one.point) < 2 && agentMeters(point2, previous.two.point) < 2));
  const one = sameSites ? { name: previous.one.name, point: previous.one.point } : { name: label1 || '지정 부지 1', point: point1 };
  const two = sameSites ? { name: previous.two.name, point: previous.two.point } : { name: label2 || '지정 부지 2', point: point2 };
  if (!isPoint(one.point) || !isPoint(two.point)) {
    return { ok: false, message: '두 후보 지점을 각각 [위도, 경도] 형태로 알려주세요.' };
  }
  const model = agentActiveModel();
  const travel = agentTravel();
  if (!model.bounds.contains(one.point) || !model.bounds.contains(two.point)) {
    return { ok: false, message: '후보 지점 중 하나 이상이 관악구 분석 범위 밖이에요.' };
  }
  const { scenarioType, matchedEntry } = agentResolveScenarioType(type);
  if (!scenarioType) return { ok: false, message: '"' + type + '"에 해당하는 시설 유형을 찾지 못했어요.' };

  const existing = facilitiesOfType(model.access, scenarioType).filter(([, entrances]) => entrances.length);
  if (!existing.length) {
    return { ok: false, message: '이 시설 유형은 도로망에 연결된 기존 시설 자료가 없어 비교를 계산할 수 없어요.' };
  }
  const baseline = gridBaseline(model, scenarioType, existing.flatMap(([, entrances]) => entrances));
  const minArea = window.FacilityRecommendation.minimumArea(scenarioType, matchedEntry.group);
  const parcels = await loadParcels();
  if (parcels) recommendationParcels ??= new Map(parcels.map(parcel => [parcel.pnu, parcel]));

  function evaluate(candidate) {
    const { point, name } = candidate;
    const site = agentSiteEvidence(point, minArea, scenarioType);
    const { benefit, grids } = agentCandidateImpact(model, baseline, point);
    return {
      grids,
      result: { name, point, site, beneficiaries: benefit ? {
        districtWideNewlyReachedPopulation: benefit.newlyCovered, ...agentGridSummary(grids),
      } : null },
    };
  }

  const first = evaluate(one);
  const second = evaluate(two);
  const origin = sameSites ? previous.origin : null;
  const mapShown = agentShowOnScenarioMap({ origin, scenarioType, one, two, label: matchedEntry.label, travel, kind: 'comparison' });
  return {
    ok: true,
    facilityType: matchedEntry.label,
    travel: travel.label,
    mapShown,
    found: true,
    candidate1: first.result,
    candidate2: second.result,
    districtComparison: first.result.beneficiaries && second.result.beneficiaries
      ? agentCompareEvidence(first.result, second.result, first.grids, second.grids) : null,
  };
}

window.GwanakAgent.tools = {
  search_place: toolSearchPlace,
  top_priority_grids: toolTopPriorityGrids,
  equity_grids: toolEquityGrids,
  diagnose_grid: toolDiagnoseGrid,
  time_to_nearest: toolTimeToNearest,
  show_route: toolShowRoute,
  category_weakness: toolCategoryWeakness,
  compare_candidates: toolCompareCandidates,
  compare_scenario: toolCompareScenario,
  show_candidates_on_map: toolShowCandidatesOnMap,
  control_screen: toolControlScreen,
  screen_state: toolScreenState,
};

const AGENT_TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'show_route',
      description: '두 지점 사이의 실제 도로망 경로를 계산해 지도에 출발·도착 표시와 경로선을 그린다. 15분이 넘는 경로도 계산한다.',
      parameters: {
        type: 'object',
        properties: {
          origin: { type: 'string', description: '출발지의 시설명·주소·격자 번호·위경도. 사용자가 출발지를 생략하면 이 항목을 보내지 않는다.' },
          destination: { type: 'string', description: '도착지의 시설명·주소·위경도. 학교 등 시설 유형만 보내면 가장 빨리 갈 수 있는 해당 시설을 찾는다.' },
          transport: { type: 'string', description: '사용자가 지정했을 때만 도보 또는 자전거로 설정한다.' },
          avoidStairs: { type: 'boolean', description: '계단 제외는 true, 계단 포함은 false. 사용자가 지정하지 않으면 보내지 않는다.' },
          speed: { type: 'number', description: '사용자가 수치를 지정했을 때만 보낸다. 도보는 m/s, 자전거는 km/h다.' },
          usePreviousOrigin: { type: 'boolean', description: '직전 경로의 출발지를 다시 써 달라고 했을 때만 true.' },
        },
        required: ['destination'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'control_screen',
      description: '지도 시뮬레이터 화면을 직접 조작한다. 사용자가 누를 수 있는 버튼·입력(이동수단, 속도, 계단, 탭, 출발지, 사각지대 시설 종류, 개선안 비교 지역·시설·후보, 자동 추천, 지도 레이어, 전체 보기, CSV 저장)을 바꿀 때 쓴다. 필요한 항목만 넣으면 된다. 결과에 실제로 바뀐 내용(done)과 문제(problems), 현재 화면 상태(screen)가 온다.',
      parameters: {
        type: 'object',
        properties: {
          transport: { type: 'string', description: '이동수단: 도보 또는 자전거' },
          speed: { type: 'number', description: '이동 속도. 도보는 m/s(0.8~1.8), 자전거는 km/h(8~15)' },
          avoidStairs: { type: 'boolean', description: '계단을 피하는 경로로 계산할지' },
          tab: { type: 'string', description: '열 탭: 생활권 탐색, 사각지대, 개선안 비교' },
          reachOrigin: { type: 'string', description: '생활권 탐색 출발지(장소명·주소). 그곳의 15분 범위와 주변 시설을 보여준다' },
          coverageType: { type: 'string', description: '사각지대 지도에 표시할 시설 종류(예: 도서관, 병원, 공원)' },
          coveragePlace: { type: 'string', description: '사각지대 탭에서 진단할 장소명·주소' },
          scenarioOrigin: { type: 'string', description: '개선안 비교 검토 지역(장소명·주소)' },
          scenarioType: { type: 'string', description: '개선안 비교에서 추가할 시설 종류' },
          candidate1: { type: 'string', description: '후보 1로 지정할 장소명·주소' },
          candidate2: { type: 'string', description: '후보 2로 지정할 장소명·주소' },
          clearCandidates: { type: 'boolean', description: '후보 1·2를 지운다' },
          recommend: { type: 'boolean', description: '개선안 비교의 자동 후보 추천 버튼을 누른다' },
          gridLayer: { type: 'boolean', description: '격자(인구) 지도 켜기/끄기' },
          walkLayer: { type: 'boolean', description: '보행 통행량 지도 켜기/끄기' },
          wholeDistrict: { type: 'boolean', description: '관악구 전체가 보이게 지도를 맞춘다' },
          saveCsv: { type: 'boolean', description: '개선안 비교 결과를 CSV로 저장한다' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'screen_state',
      description: '지금 화면의 탭, 이동수단·속도·계단 설정, 출발지, 개선안 비교 조건, 켜진 지도 레이어를 확인한다.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'show_candidates_on_map',
      description: '가장 최근에 추천한 신규 부지 후보를 지도의 개선안 비교 탭에 다시 표시한다. 사용자가 "지도에 보여줘", "개선안 비교에서 보여줘", "위치 보여줘"처럼 방금 추천한 후보를 화면에서 보고 싶어 할 때 사용한다.',
      parameters: { type: 'object', properties: {
        type: { type: 'string', description: '사용자가 요청한 결과의 시설 유형. 최근 결과가 다른 시설이면 표시하지 않는다.' },
      } },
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
          order: { type: 'string', enum: ['population', 'score'], description: '인구 많은 순 population(기본), 점수 낮은 순 score' },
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
          gridId: { type: 'string', description: '출발 격자 ID (다사000000 형식)' },
          rank: { type: 'integer', description: '지도 번호를 물은 경우 최근 지도 목록의 실제 순번. 격자 ID를 추정하지 않는다.' },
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
          rank: { type: 'integer', description: '지도 번호를 물은 경우 최근 지도 목록의 실제 순번' },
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
          gridId: { type: 'string', description: '사용자가 명시했거나 도구가 반환한 거주 격자 번호. 격자 번호와 시설 유형으로 바로 계산할 수 있다.' },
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
      description: '지정한 두 부지에 시설을 추가할 때 신규 도달 인구·수혜 격자·부지·통행량을 비교해 지도에 표시한다. 방금 비교한 두 부지의 시설 유형만 바꾸는 질문은 usePreviousSites=true로 기존 좌표를 재사용한다. 새 부지를 찾는 도구가 아니다.',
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
          usePreviousSites: { type: 'boolean', description: '직전 두 부지를 그대로 사용하면 true. 이 경우 좌표를 전달하지 않는다.' },
          label1: { type: 'string', description: '후보 1의 이름 (선택)' },
          label2: { type: 'string', description: '후보 2의 이름 (선택)' },
          type: { type: 'string', description: '검토할 시설 유형 (기본값: 병원급 진료). 예: 병원, 도서관, 어린이집, 공원' },
        },
        required: ['type'],
      },
    },
  },
];

const AGENT_SYSTEM_PROMPT = [
  '너는 관악구 15분 생활권 시뮬레이터의 분석 비서야. 한국어로 간결하게 답하고, 위치·인구·시설·경로·추천 수치는 도구로 확인해.',
  '관악구 분석과 관계없거나 뜻을 알 수 없는 입력은 무리하게 분석하지 말고 짧게 도움 범위를 안내해.',
  '시간과 경로는 현재 지도의 이동수단·속도·계단 설정으로 계산해. 바뀐 화면의 조건은 시스템이 주는 현재 지도 정보를 사용하고 도보로 단정하지 마.',
  '처음 나온 정확한 장소명은 query로, 명시된 격자 번호는 gridId로 넘겨. "지도 1번" 같은 후속 질문은 rank에 번호만 넘긴다. "대표 격자"는 단지 검색의 대표 격자를 뜻한다.',
  '특정 목적지로 가는 길, 경로를 그려 달라는 요청, 두 장소 사이 길찾기는 반드시 show_route로 계산해. 장소명과 주소는 사용자의 표현을 그대로 전달해. 이동수단·속도·계단도 같은 호출의 인수로 보내. 경로 요청을 사각지대나 15분 도달 범위 표시로 대체하지 마.',
  '여러 시설의 이동시간을 물으면 시설 유형마다 time_to_nearest를 호출해. 분과 초를 재계산하지 말고 도구가 준 시간을 유지해.',
  '생활권 점수는 분석 가능한 분야들의 대표 서비스 중 15분 안에 닿는 비율의 평균이야. 분야별 완전 도달 비율은 해당 분야의 대표 서비스 전부에 도달하는 인구의 비율이야.',
  '인구 조건을 넣은 격자 조회는 equity_grids를 쓰고, 점수가 낮은 순서면 order=score를 지정해. 순번을 다시 매기지 마.',
  '시설 유형을 새로 추천하려면 compare_candidates를 호출해. 이 도구는 명시된 격자 번호와 시설 유형만으로 바로 계산할 수 있어. 특정 격자를 대상으로 한 경우 gridId를 사용해. 유형이 명확하지 않으면 질문해.',
  '같은 두 부지에 다른 시설을 지정하는 경우 compare_scenario에 usePreviousSites=true와 새 시설 유형을 전달해. 좌표를 새로 만들거나 이전 결과를 그리기만 하는 도구로 대체하지 마.',
  '이미 계산한 같은 유형의 후보를 다시 지도에 표시하라고 하면 show_candidates_on_map으로 요청한 시설 유형을 전달한다. 도구의 성공 여부 없이 지도 표시를 주장하지 마.',
  '후보의 수혜 범위(검토 지역 / 관악구 전체), 필지 조건, 100m 내 비교한 도로 구간과 관측 기간을 구분해. 용도지역으로 건립 가능 여부, 유리함, 소유 여부를 추정하지 마.',
  '부지 기준을 통과해 계산한 수와 실제 추천 결과를 구분해. 탈락 필지를 언급할 때는 검토한 표본의 범위만 말해. 후보를 실제 건립 가능하다고 단정하지 마.',
  '도구가 돌려준 순위·시간·시나리오 결과는 화면에서 코드가 원본 그대로 작성한다. 결과를 정리할 때 임의로 수정하거나 순서를 바꾸지 마.',
  '도구가 없는 질문이나 후속 설명에서도 이전 도구 결과와 모순되는 사실을 만들지 마. 자료가 없으면 확인 불가로 표현해.',
  '화면에 내부 도구나 필드 이름은 쓰지 마. 인구는 SGIS 2024년 100m 격자, 필지는 지적도·도시계획·건축물대장, 통행은 CAMUS Lab 보행 추정 통행이라고 표시해.',
  '[화면 조작] 사용자가 이동수단·속도·계단·탭·출발지·레이어·후보·저장처럼 화면을 바꿔 달라고 하면 control_screen을 호출해. 한 번에 여러 항목을 넣어도 돼. 결과의 done에 있는 것만 바꿨다고 말하고, problems가 있으면 그대로 알려. 분석 수치가 필요하면 분석 도구를 따로 써.',
  '부지 추천처럼 근거 설명이 필요한 질문은 control_screen의 recommend 대신 compare_candidates를 써. 지금 화면 설정을 물으면 screen_state를 써.',
].join('\n');

function agentPrompt() {
  const place = state.coverageLocation;
  const representative = place?.cells[0];
  const latest = agentLastScenario;
  const lastScenario = latest?.one && latest.two
    ? '최근 계산한 두 부지 · ' + latest.label + ' · ' + latest.one.name + ' / ' + latest.two.name : '';
  return [AGENT_SYSTEM_PROMPT, '현재 지도 이동 조건 · ' + agentTravel().label,
    '현재 상세 격자 · ' + (state.coverageGrid ?? '선택 없음'),
    representative ? '현재 ' + place.place.name + '의 대표 격자 · ' + representative.grid_id : '',
    agentLastRankedGrids.length ? '최근 지도 순번 · ' + agentLastRankedGrids.map(item => item.rank + '번 ' + item.gridId).join(', ') : '',
    lastScenario,
    agentLastRoute ? '최근 경로 · ' + agentLastRoute.origin.name + ' → ' + agentLastRoute.destination : '',
  ].filter(Boolean).join('\n');
}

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
      systemInstruction: { parts: [{ text: agentPrompt() }] },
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
  show_route: '출발지부터 목적지까지 경로 계산 중',
  category_weakness: '분야별 부족도 집계 중',
  show_candidates_on_map: '지도에 후보 표시 중',
  control_screen: '화면 조작 중',
  screen_state: '화면 상태 확인 중',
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
function agentGridLabel(result) {
  return result.location ? result.location + ' (격자 ' + result.gridId + ')' : '격자 ' + result.gridId;
}

function agentRankReply(result, shown) {
  const sort = result.order === 'score' ? '접근성 점수가 낮은 순, 동점이면 인구가 많은 순'
    : '인구가 많은 순, 동점이면 접근성 점수가 낮은 순';
  const filters = [
    result.minPopulation > 1 ? '인구 ' + people(result.minPopulation) + ' 이상' : '',
    result.maxScore < 100 ? '접근성 점수 ' + result.maxScore + '% 이하' : '',
  ].filter(Boolean);
  const lines = ['**거주 격자 ' + result.rows.length + '곳** · ' + result.travel, '정렬 기준 · ' + sort];
  if (filters.length) lines.push('조회 조건 · ' + filters.join(' · '));
  if (!result.rows.length) return [...lines, '조건을 만족하는 분석 격자가 없어요.'].join('\n');
  for (const row of result.rows) {
    lines.push(row.rank + '. ' + agentGridLabel(row) + ' · ' + people(row.population) + ' · ' + row.scorePercent + '%');
  }
  lines.push('', '점수는 각 분야 대표 시설 중 15분 안에 닿는 비율의 평균이에요. 인구는 SGIS 2024년 100m 격자 기준이에요.');
  if (shown) lines.push('지도 번호는 이 목록과 같은 순서예요. 번호를 눌러 격자 진단을 열 수 있어요.');
  return lines.join('\n');
}

function agentNearestReply(result) {
  const head = '**' + result.label + '** · ' + agentGridLabel(result) + '\n' + result.travel;
  if (result.message) return head + '\n' + result.message;
  return head + '\n' + result.facilityName + '까지 **' + result.time + '** · ' + numberOf(result.distanceMeters)
    + 'm · ' + (result.within15min ? '15분 이내' : '15분 초과');
}

function agentDiagnosisReply(result) {
  const lines = ['**' + agentGridLabel(result) + '** · ' + people(result.population), result.travel];
  if (result.message) return [...lines, result.message].join('\n');
  if (!result.gaps.length && !result.unresolved) lines.push('대표 서비스 모두에 15분 안에 도달할 수 있어요.');
  if (result.unresolved) lines.push('일부 시설 유형은 도로망에 연결된 수록 출입구가 없어 도달 여부를 확인하기 어려워요.');
  for (const gap of result.gaps) {
    lines.push('', '**' + gap.label + '**');
    if (!gap.overBy) {
      lines.push('현재 이동 조건으로 수록 시설까지 이어지는 경로를 확인하지 못했어요.');
      continue;
    }
    lines.push(gap.facilityName + '까지 ' + gap.time + ' · 15분 기준 ' + gap.overBy + ' 초과');
    if (gap.flatTime) lines.push('같은 길을 평지로 계산하면 ' + gap.flatTime + '이에요. ' + WALK_ELEVATION_NOTE);
    if (gap.directDistance) lines.push('직선거리는 ' + gap.directDistance + ', 도로망 경로는 ' + gap.distance + '예요.');
    if (!gap.flatTime && !gap.directDistance) lines.push('가장 빨리 닿는 수록 시설까지 ' + gap.distance + '를 이동해야 해요.');
  }
  return lines.join('\n');
}

function agentSiteReply({ parcel, walk } = {}) {
  const lines = [];
  if (parcel?.found) {
    lines.push('부지 · ' + parcel.address + ' · 지목 ' + (parcel.landUse || '미확인')
      + ' · ' + numberOf(parcel.areaM2) + '㎡ (프로젝트 최소 ' + numberOf(parcel.minimumAreaM2) + '㎡)'
      + ' · 용도지역 ' + (parcel.zones.join(', ') || '미확인')
      + ' · 도로 접면 ' + (Number.isFinite(parcel.roadBoundaryM) ? numberOf(parcel.roadBoundaryM) + 'm' : '미확인')
      + ' · 개발제한구역 ' + (parcel.greenbelt ? '중첩 있음' : '중첩 없음'));
    lines.push('건축물대장 주용도 · ' + (parcel.buildingUses.join(', ') || '미확인'));
    lines.push(parcel.fitsSiteCriteria ? '수록 자료 기준 프로젝트 부지 조건 충족.'
      : '프로젝트 부지 조건에서 확인된 제약 · ' + parcel.siteIssues.join(' · '));
  } else lines.push('부지 · ' + (parcel?.status || '수록 필지 자료 미확인'));
  const road = walk?.nearbyRoads?.[0];
  if (road) {
    const period = walk.period ? ' · ' + walk.period.from + '~' + walk.period.to : '';
    lines.push('보행 통행 · 후보 100m 내 최다 집계 구간 ' + road.road + ' · ' + numberOf(road.trips)
      + '건(도보 추정)' + period);
  } else lines.push('보행 통행 · ' + (walk?.note || '자료 없음'));
  return lines;
}

function agentCandidateReply(candidate, title, includeGrids = true) {
  const lines = ['**' + title + ' · ' + candidate.name + '**'];
  const benefit = candidate.beneficiaries;
  if (benefit) {
    const local = benefit.newlyReachedPopulation;
    lines.push('신규 15분 도달 · ' + (local == null ? '' : '검토 지역 **' + people(local) + '** · ')
      + '관악구 전체 **' + people(benefit.districtWideNewlyReachedPopulation) + '**');
    if (includeGrids) {
      const visible = benefit.grids.slice(0, 3);
      for (const grid of visible) {
        lines.push('• ' + agentGridLabel(grid) + ' · ' + people(grid.population) + ' · '
          + (grid.beforeTime ?? '기존 경로 미확인') + ' → ' + grid.afterTime);
      }
      if (benefit.gridCount > visible.length) lines.push('외 ' + numberOf(benefit.gridCount - visible.length) + '개 격자');
    }
  } else lines.push('신규 15분 도달 · 가상 출입구의 도로망 연결 미확인');
  return [...lines, ...agentSiteReply(candidate.site)].join('\n');
}

function agentOverlapReply(comparison, area) {
  return area + ' 신규 수혜 비교 · 공통 ' + people(comparison.sharedPopulation)
    + ' · 후보 1에서만 ' + people(comparison.candidate1OnlyPopulation)
    + ' · 후보 2에서만 ' + people(comparison.candidate2OnlyPopulation);
}

function agentScenarioReply(result, automatic) {
  const label = result.facilityType ?? result.label;
  const lines = ['**' + (result.place ? result.place + ' · ' : '') + label + '**', result.travel];
  if (result.startNote) lines.push(result.startNote);
  if (!result.found) lines.push(result.message);
  if (result.targetCheck) lines.push(result.targetCheck.summary);
  if (result.candidate1) lines.push('', agentCandidateReply(result.candidate1, '후보 1'));
  if (result.candidate2) lines.push('', agentCandidateReply(result.candidate2, '후보 2'));
  if (result.comparison) lines.push('', agentOverlapReply(result.comparison, '검토 지역'));
  if (result.districtComparison) lines.push(agentOverlapReply(result.districtComparison, '관악구 전체'));
  if (result.excludedCandidate) {
    lines.push('', agentCandidateReply(result.excludedCandidate, '부지 기준으로 제외한 비교 대상', false));
  } else if (automatic && result.found && result.constrainedChecked > 0) {
    lines.push('별도로 계산한 예비 탈락 필지 ' + numberOf(result.constrainedChecked)
      + '곳 중 후보 1보다 검토 지역 신규 수혜가 큰 곳은 확인되지 않았어요.');
  }
  if (automatic && result.candidate1) {
    const a = result.candidate1.beneficiaries;
    const b = result.candidate2?.beneficiaries;
    let basis = '검토 지역의 신규 수혜 인구를 기준으로 조건을 충족한 후보예요.';
    if (b && a.newlyReachedPopulation !== b.newlyReachedPopulation) {
      basis = '검토 지역에서 새로 15분 안에 닿는 주민이 후보 2보다 ' + people(a.newlyReachedPopulation - b.newlyReachedPopulation) + ' 많아요.';
    } else if (b && a.districtWideNewlyReachedPopulation !== b.districtWideNewlyReachedPopulation) {
      basis = '검토 지역의 신규 수혜가 같아 관악구 전체 신규 수혜를 다음 기준으로 비교했어요.';
    } else if (b) {
      const aWalk = result.candidate1.site.walk?.nearbyRoads?.[0]?.trips ?? -1;
      const bWalk = result.candidate2.site.walk?.nearbyRoads?.[0]?.trips ?? -1;
      basis = aWalk > bWalk ? '두 범위의 신규 수혜 인구가 같아 주변 도로의 추정 통행량을 다음 기준으로 봤어요.'
        : '두 후보의 신규 수혜 인구가 같아요. 관측 통행량이 같으면 필지 식별번호 순으로 후보 1을 정해요.';
    }
    lines.push('', '**우선 검토 · ' + result.candidate1.name + '** · ' + basis);
  } else if (!automatic && result.districtComparison?.largerBeneficiary) {
    lines.push('', '관악구 전체 신규 수혜 인구는 후보 ' + result.districtComparison.largerBeneficiary + '이 더 많아요.');
  }
  if (result.candidate1) {
    lines.push('인구는 SGIS 2024년 100m 격자, 부지는 지적도·도시계획·건축물대장, 통행은 CAMUS Lab 자료 기준이에요. 부지 확보와 실제 건립 가능 여부는 추가 확인이 필요해요.');
  }
  if (result.mapShown) {
    lines.push(result.found ? '개선안 비교 지도에 ' + label + ' 후보와 신규 도달 격자를 표시했어요.'
      : '개선안 비교 지도에 ' + label + '의 후보 없음 결과를 반영했어요.');
  } else if (result.found) lines.push('이번 계산 결과의 지도 반영을 확인하지 못했어요.');
  return lines.join('\n');
}

// 화면 조작 결과는 코드가 실제로 바뀐 항목만 그대로 적는다
function agentControlReply(result) {
  const lines = [];
  if (result.done?.length) lines.push('화면을 바꿨어요.\n' + result.done.map(item => '• ' + item).join('\n'));
  if (result.problems?.length) lines.push('바꾸지 못한 것\n' + result.problems.map(item => '• ' + item).join('\n'));
  return lines.join('\n\n') || '바꿀 화면 항목을 찾지 못했어요. 이동수단, 속도, 탭, 출발지 등 바꿀 내용을 알려 주세요.';
}

function agentScreenReply(screen) {
  if (!screen) return null;
  const s = screen.scenario || {};
  const layers = [screen.layers?.gridMap && '격자 지도', screen.layers?.walkVolume && '보행 통행량'].filter(Boolean);
  return [
    '지금 화면 설정이에요.',
    '• 탭: ' + screen.tab,
    '• 이동 조건: ' + screen.transport + ' · ' + screen.speed + ' · ' + (screen.avoidStairs ? '계단 제외' : '계단 포함'),
    '• 생활권 탐색 출발지: ' + (screen.reachOrigin ?? '없음'),
    '• 사각지대 시설 종류: ' + (screen.coverageType ?? '없음'),
    '• 개선안 비교: ' + (s.origin ?? '검토 지역 없음') + ' · ' + (s.facilityType ?? '') + ' · 후보 1 ' + (s.candidate1 ?? '없음') + ' · 후보 2 ' + (s.candidate2 ?? '없음'),
    '• 켜진 레이어: ' + (layers.join(', ') || '일반 지도'),
  ].join('\n');
}

function agentReplyFromResults(results) {
  const rankTools = new Set(['top_priority_grids', 'equity_grids']);
  const visual = [...results].reverse().find(({ name, result }) => result?.ok !== false && (rankTools.has(name) || result?.mapShown
    || ['search_place', 'time_to_nearest', 'diagnose_grid', 'show_candidates_on_map'].includes(name)));
  if (visual && rankTools.has(visual.name) && visual.result.rows) {
    agentLastRankedGrids = visual.result.rows;
    try { visual.shown = agentHighlightGrids(visual.result.rows) > 0; }
    catch (error) { console.warn('[agent] 격자 표시 실패', error); }
  }
  const answers = [];
  const seen = new Set();
  for (const { name, result, shown } of results) {
    let answer;
    if (!result) continue;
    if (name === 'control_screen') answer = agentControlReply(result);
    else if (result.ok === false) answer = result.message;
    else if (rankTools.has(name)) answer = agentRankReply(result, shown);
    else if (name === 'time_to_nearest') answer = agentNearestReply(result);
    else if (name === 'show_route') answer = agentRouteReply(result);
    else if (name === 'diagnose_grid') answer = agentDiagnosisReply(result);
    else if (name === 'compare_candidates' || name === 'compare_scenario') answer = agentScenarioReply(result, name === 'compare_candidates');
    else if (name === 'show_candidates_on_map') {
      const label = result.facilityType;
      answer = result.reason ? label + ' · ' + result.reason
        : '개선안 비교 지도에 ' + label + ' 후보와 신규 도달 격자를 다시 표시했어요.';
    }
    else if (name === 'control_screen') answer = agentControlReply(result);
    else if (name === 'screen_state') answer = agentScreenReply(result.screen);
    if (answer && !seen.has(answer)) {
      seen.add(answer);
      answers.push(answer);
    }
  }
  return answers.length ? answers.join('\n\n') : null;
}

function agentRepresentativeQuery(text) {
  const subject = /대표\s*(?:거주\s*)?격자/.exec(text);
  if (!subject || /[가-힣]{2}\d{6}(?!\d)|지도.{0,8}\d+\s*번/.test(text)) return null;
  const before = normalize(text.slice(0, subject.index));
  let best = null;
  for (const entry of searchPlaces) {
    const osm = entry.osm ?? entry.facility?.id?.match(/^osm-(way|relation)-(\d+)$/)?.slice(1).join('/');
    if (!window.GWANAK_PLACE_GRIDS?.[osm]?.length) continue;
    for (const key of [entry.nameKey, ...entry.aliasKeys]) {
      if (key.length < 3) continue;
      const at = before.lastIndexOf(key);
      if (at < 0) continue;
      const end = at + key.length;
      if (!best || end > best.end || (end === best.end && key.length > best.length)) {
        best = { name: entry.name, end, length: key.length };
      }
    }
  }
  return best?.name ?? null;
}

function agentExplicitGridRecommendation(text) {
  const gridIds = [...new Set([...text.matchAll(/([가-힣]{2}\d{6})(?!\d)/g)].map(match => match[1]))];
  if (gridIds.length !== 1 || /추천하지\s*말/.test(text) || !/추천|후보.+찾아/.test(text) || !/후보|부지|입지/.test(text)) return null;
  const labels = [...SCENARIO_FACILITY_TYPES.values()].map(({ label }) => label).filter(label => text.includes(label));
  const types = labels.filter(label => !labels.some(other => other !== label && other.includes(label)));
  if (!types.length && /병원/.test(text)) types.push(HOSPITAL_CARE_LABEL);
  if (types.length !== 1) return null;
  return { gridId: gridIds[0], type: types[0] };
}

async function agentRunTurn(config, signal, onStatus, models, canSwitch, firstLabel = '질문 이해 중') {
  let content;
  let guard = 0;
  let usedTool = false;
  let turnModel = null;
  const MAX_STEPS = 6;
  let forceTools = false;
  const results = [];
  const userMessage = agentHistory.at(-1)?.parts?.map(part => part.text ?? '').join(' ') ?? '';
  const explicitRecommendation = agentExplicitGridRecommendation(userMessage);
  const representativeQuery = agentRepresentativeQuery(userMessage);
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
      for (const num of userMessage.match(/\d+/g) ?? []) draft = draft.split(num).join('');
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
      onStatus?.(AGENT_TOOL_STATUS[name] ?? '데이터 분석 중');
      let result;
      let inputs = args || {};
      if (name === 'compare_candidates' && explicitRecommendation) inputs = explicitRecommendation;
      if (representativeQuery && (name === 'time_to_nearest' || name === 'diagnose_grid')) {
        inputs = { ...inputs, query: representativeQuery, gridId: undefined, rank: undefined };
      }
      try {
        result = fn
          ? await agentTimed('도구 ' + name, AGENT_TOOL_TIMEOUT_MS, signal, s => fn(inputs, { signal: s, onStatus }))
          : { ok: false, message: '알 수 없는 도구예요: ' + name };
      } catch (err) {
        if (signal?.aborted) throw err; // 사용자가 중지한 경우는 그대로 중단
        result = { ok: false, message: err.name === 'TimeoutError' ? err.message : '도구 호출 중 오류: ' + err.message };
      }
      agentAttachLocations(result);
      results.push({ name, result });
      responseParts.push({ functionResponse: { name, response: { name, content: result } } });
    }
    agentHistory.push({ role: 'user', parts: responseParts });
    usedTool = true;
  }
  if (explicitRecommendation && !results.some(({ name }) => name === 'compare_candidates')) {
    // A fully specified recommendation can run even when the model answers without calling a tool.
    const name = 'compare_candidates';
    onStatus?.(AGENT_TOOL_STATUS[name]);
    const result = await agentTimed('도구 ' + name, AGENT_TOOL_TIMEOUT_MS, signal,
      s => toolCompareCandidates(explicitRecommendation, { signal: s, onStatus }));
    results.push({ name, result: agentAttachLocations(result) });
  }
  const draft = (content?.parts || [])
    .filter(part => typeof part.text === 'string' && !part.thought)
    .map(part => part.text).join('').trim();
  const text = agentReplyFromResults(results) ?? (draft || '응답을 생성하지 못했어요.');
  agentHistory.push({ role: 'model', parts: [{ text }] });
  return text;
}

function agentTrimHistory() {
  // 대화가 길어지면 앞부분을 잘라내되, 도구 호출/응답 쌍이 끊기지 않도록 사용자 질문에서 시작하게 맞춘다.
  if (agentHistory.length > 20) {
    agentHistory.splice(0, agentHistory.length - 20);
    while (agentHistory.length && !(agentHistory[0].role === 'user' && agentHistory[0].parts.some(part => typeof part.text === 'string'))) {
      agentHistory.shift();
    }
  }
}

async function agentAsk(userMessage, { signal, onStatus } = {}) {
  const config = window.GWANAK_AGENT_CONFIG;
  const explicitRoute = agentParseRouteRequest(userMessage);
  if (explicitRoute && !/\d+(?:\.\d+)?\s*(?:m\s*\/\s*s|km\s*\/\s*h|mps|킬로미터|미터\s*속도)|속도/.test(userMessage)) {
    onStatus?.(AGENT_TOOL_STATUS.show_route);
    const result = await agentTimed('도구 show_route', AGENT_TOOL_TIMEOUT_MS, signal, () => toolShowRoute(explicitRoute));
    const reply = agentRouteReply(result);
    agentHistory.push({ role: 'user', parts: [{ text: userMessage }] }, { role: 'model', parts: [{ text: reply }] });
    agentTrimHistory();
    return reply;
  }
  if (!config?.apiKey) {
    return '에이전트 API 키가 설정되지 않았어요. dist/agent-config.js 파일에 발급받은 키를 넣어주세요 (agent-config.example.js 참고).';
  }
  const historyStart = agentHistory.length;
  const askStarted = performance.now();
  agentHistory.push({ role: 'user', parts: [{ text: userMessage }] });
  const order = agentModelOrder(config);
  const canSwitch = model => order.indexOf(model) < order.length - 1;
  let start = 0;
  try {
    for (;;) {
      agentHistory.splice(historyStart + 1); // 다시 시작할 때는 사용자 질문만 남기고 중간 기록은 지운다
      try {
        const text = await agentRunTurn(config, signal, onStatus, order.slice(start), canSwitch,
          start > 0 ? '다른 AI 모델로 다시 질문 중' : '질문 이해 중');
        agentTrimHistory();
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
    .replace(/\b(?:excludedCandidate|excludedCheck|targetCheck|siteIssues|findings|gridId|scorePercent|newlyReachedPopulation|beforeMinutes|afterMinutes|startNote|fitsSiteCriteria|omittedGridCount|overlapRatio|location|done|problems|screen)\b/g, '')
    // control_screen 같은 내부 도구 이름
    .replace(/\b[a-z]+(?:_[a-z]+)+\b/g, '');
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
