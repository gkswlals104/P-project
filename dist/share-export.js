'use strict';

/*
 * 결과 저장과 재현 — '개선안 비교' 결과를
 *   1) 링크(재현 코드)로 복사하고,
 *   2) 분석 조건·데이터 기준·집계 제외 인구와 함께 CSV로 저장하고,
 *   3) 그 CSV(또는 링크)를 다시 불러와 같은 조건으로 재계산한다.
 * app.js 다음에 로드되어 app.js의 최상위 바인딩(scenario, state, renderScenario 등)을 그대로 쓴다.
 */

const SHARE_VERSION = 1;
const SHARE_CODE_LABEL = '재현 코드';

function shareStatus(text) {
  const node = byId('shareStatus');
  if (!node) return;
  node.textContent = text;
  node.hidden = !text;
}

function shareRound(point) {
  return point ? [Number(point[0].toFixed(7)), Number(point[1].toFixed(7))] : null;
}

// 현재 화면의 분석 조건 → 재현에 필요한 최소 정보
function shareSnapshot() {
  if (!scenario.origin) return null;
  const place = slot => scenario[slot] ? { name: scenario[slot].name, point: shareRound(scenario[slot].point) } : null;
  const auto = !!recommendationReport && recommendationContext === recommendationKey();
  return {
    v: SHARE_VERSION,
    origin: { name: scenario.origin.name, point: shareRound(scenario.origin.point), gridId: scenario.origin.gridId ?? null },
    type: scenario.type,
    one: place('one'),
    two: place('two'),
    auto, // 자동(또는 AI) 추천 결과면, 불러올 때 같은 추천을 다시 계산한다
    transport: state.transport,
    speed: state.speeds[state.transport],
    avoidStairs: state.avoidStairs,
  };
}

function shareEncode(snapshot) {
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function shareDecode(code) {
  const base64 = code.trim().replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '==='.slice((base64.length + 3) % 4));
  const snapshot = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, ch => ch.charCodeAt(0))));
  if (snapshot?.v !== SHARE_VERSION || !snapshot.origin?.point) throw new Error('지원하지 않는 재현 코드예요.');
  return snapshot;
}

function shareLink(code) {
  return location.href.split('#')[0] + '#s=' + code;
}

async function shareCopyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    return ok;
  }
}

// ---- 집계에서 제외된 인구: 도로망에 연결되지 않은 거주 격자 ----
function shareExcludedPopulation() {
  try {
    const model = activeRouting();
    gridAccess ??= window.GridAccess.create(routing, getGridCells(), MAX_TIME, ORIGIN_SNAP_M);
    let population = 0, grids = 0;
    for (const cell of getGridCells()) {
      if (!(cell.population > 0)) continue;
      if (!gridAccess.originFor(model, cell.grid_id)) { population += cell.population; grids++; }
    }
    return { population, grids };
  } catch {
    return null;
  }
}

// ---- 화면에 보이는 결과를 그대로 표로 옮긴다 ----
function shareLeafTexts(element) {
  return [...element.querySelectorAll('*')]
    .filter(node => !node.children.length && node.textContent.trim())
    .map(node => node.textContent.trim());
}

function shareCellText(cell) {
  const parts = [];
  for (const node of cell.childNodes) {
    const text = node.textContent.trim();
    if (text) parts.push(text);
  }
  return parts.join(' / ');
}

function shareCsvValue(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function shareBuildCsv(snapshot, code) {
  const rows = [];
  const add = (...cells) => rows.push(cells.map(shareCsvValue).join(','));
  const typeLabel = SCENARIO_FACILITY_TYPES.get(snapshot.type)?.label ?? snapshot.type;
  const profile = profiles[snapshot.transport];
  const coord = point => point ? point[0] + ', ' + point[1] : '';
  const excluded = shareExcludedPopulation();
  const populationYear = window.GWANAK_POPULATION?.features?.[0]?.properties?.year ?? '';

  add('관악구 15분 생활권 · 개선안 비교 결과');
  add('저장 시각', new Date().toLocaleString('ko-KR'));
  add('');
  add('[분석 조건]');
  add('검토 지역', snapshot.origin.name, coord(snapshot.origin.point) + (snapshot.origin.gridId ? ' · 격자 ' + snapshot.origin.gridId : ''));
  add('추가할 시설 유형', typeLabel);
  add('후보 1', snapshot.one?.name ?? '없음', coord(snapshot.one?.point));
  add('후보 2', snapshot.two?.name ?? '없음', coord(snapshot.two?.point));
  add('후보 선정 방식', snapshot.auto ? '자동 추천(면적·용도지역·도로 접면 기준 적용)' : '사용자 지정');
  add('이동 조건', profile.name + ' · ' + snapshot.speed.toFixed(profile.digits) + ' ' + profile.unit + ' · ' + (snapshot.avoidStairs ? '계단 제외' : '계단 포함'));
  add('생활권 기준', Math.round(MAX_TIME / 60) + '분');
  add('');
  add('[데이터 기준]');
  add('인구', `SGIS ${populationYear} 총인구 100m 격자 (한국에스리 공개 레이어)`);
  add('보행 통행량', 'CAMUS Lab 보행 추정 통행' + (walkVolume ? ' · ' + walkPeriod() : ''));
  add('필지·부지', '지적도 · 도시계획(용도지역) · 건축물대장');
  add('시설', 'OpenStreetMap · P-실무 시설·출입구 조사 · 심평원 의료시설 (시설별 기준일은 지도 시설 상세 참고)');
  add('집계 제외 인구', excluded
    ? `${excluded.population.toLocaleString('ko-KR')}명 (도로망에 연결되지 않은 거주 격자 ${excluded.grids.toLocaleString('ko-KR')}곳, 접근성 집계에서 제외)`
    : '산출 불가');
  add('');

  add('[시설 추가 전후 비교]');
  for (const item of byId('scenarioResults')?.querySelectorAll('li') ?? []) add(...shareLeafTexts(item));
  add('');

  const impact = byId('populationImpact');
  if (impact?.children.length) {
    add('[15분 도달 인구]');
    const terms = [...impact.querySelectorAll('dt')];
    if (terms.length) for (const dt of terms) add(dt.textContent.trim(), dt.nextElementSibling?.textContent.trim() ?? '');
    else add(...shareLeafTexts(impact));
    const note = byId('populationImpactNote')?.textContent.trim();
    if (note) add('참고', note);
    add('');
  }

  const table = byId('candidateComparison')?.querySelector('table');
  if (table) {
    add('[후보별 입지 비교]');
    for (const row of table.rows) add(...[...row.cells].map(shareCellText));
    const note = byId('candidateEvidenceNote')?.textContent.trim();
    if (note) add('참고', note);
    add('');
  }

  add('[재현]');
  add(SHARE_CODE_LABEL, code);
  add('불러오는 방법', '지도 앱의 개선안 비교 탭에서 "CSV 불러오기"로 이 파일을 열면 같은 조건으로 다시 계산돼요.');
  return '﻿' + rows.join('\r\n'); // 엑셀 한글 깨짐 방지(BOM)
}

function shareDownload(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function shareFilename(snapshot) {
  const typeLabel = SCENARIO_FACILITY_TYPES.get(snapshot.type)?.label ?? '시설';
  const safe = text => String(text).replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 30);
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
    + `-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  return `관악구 개선안 비교 ${safe(snapshot.origin.name)} ${safe(typeLabel)} ${stamp}.csv`;
}

// ---- 불러오기: 조건을 화면에 다시 적용하고 재계산 ----
function shareSamePoint(a, b) {
  return !!a && !!b && Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
}

async function shareApply(snapshot) {
  if (snapshot.transport && snapshot.transport !== state.transport) {
    document.querySelector(`[data-transport="${snapshot.transport}"]`)?.click();
  }
  if (Number.isFinite(snapshot.speed)) {
    state.speeds[state.transport] = snapshot.speed;
    byId('speed').value = snapshot.speed;
  }
  state.avoidStairs = byId('avoidStairs').checked = !!snapshot.avoidStairs;
  showSpeed();

  clearRecommendation();
  if (SCENARIO_FACILITY_TYPES.has(snapshot.type)) scenario.type = byId('scenarioType').value = snapshot.type;
  scenario.origin = { name: snapshot.origin.name, point: snapshot.origin.point, ...(snapshot.origin.gridId ? { gridId: snapshot.origin.gridId } : {}) };
  setPlaceInput('scenarioOrigin', scenario.origin);
  scenario.one = scenario.two = null;
  scenario.effect = 'both';
  setScenarioTarget('one');
  setMode('scenario');

  if (snapshot.auto) {
    await recommendCandidates();
    const same = shareSamePoint(scenario.one?.point, snapshot.one?.point)
      && (snapshot.two ? shareSamePoint(scenario.two?.point, snapshot.two.point) : !scenario.two);
    if (same) return '저장된 조건으로 자동 추천을 다시 계산했어요. 저장 당시와 같은 후보가 나왔어요.';
  }
  scenario.one = snapshot.one ? { name: snapshot.one.name, point: snapshot.one.point, fromMap: true } : null;
  scenario.two = snapshot.two ? { name: snapshot.two.name, point: snapshot.two.point, fromMap: true } : null;
  renderScenario(true);
  return snapshot.auto
    ? '자동 추천 결과가 저장 당시와 달라(데이터 변경 가능성) 저장된 후보 위치로 다시 계산했어요.'
    : '저장된 조건과 후보 위치로 다시 계산했어요.';
}

async function shareApplyCode(code, source) {
  try {
    const message = await shareApply(shareDecode(code));
    shareStatus(source + ' ' + message);
  } catch (err) {
    console.warn('[share] 재현 실패', err);
    shareStatus(source + ' 재현 코드를 읽지 못했어요. 이 앱에서 저장한 링크나 CSV인지 확인해 주세요.');
  }
}

function shareSetup() {
  const copyButton = byId('shareLink');
  const exportButton = byId('exportCsv');
  const importButton = byId('importCsv');
  const fileInput = byId('importCsvFile');
  if (!exportButton || !importButton || !fileInput) return;

  // 링크 복사: 사이트를 웹에 올리면 index.html에 id="shareLink" 버튼만 다시 넣으면 동작한다
  copyButton?.addEventListener('click', async () => {
    const snapshot = shareSnapshot();
    if (!snapshot) return shareStatus('먼저 검토할 지역을 정해 주세요.');
    const code = shareEncode(snapshot);
    const link = shareLink(code);
    history.replaceState(null, '', '#s=' + code);
    const copied = await shareCopyText(link);
    shareStatus(copied
      ? '분석 링크를 복사했어요. 같은 주소의 지도에서 열면 같은 조건으로 다시 계산돼요.'
      : '자동 복사가 막혀 있어요. 주소창의 링크를 직접 복사해 주세요.');
  });

  exportButton.addEventListener('click', () => {
    const snapshot = shareSnapshot();
    if (!snapshot) return shareStatus('먼저 검토할 지역을 정해 주세요.');
    if (!snapshot.one && !snapshot.two) return shareStatus('비교할 후보가 없어요. 후보 추천을 누르거나 지도에서 후보를 찍어 주세요.');
    try {
      shareDownload(shareFilename(snapshot), shareBuildCsv(snapshot, shareEncode(snapshot)));
    } catch (error) {
      console.warn('[share] CSV 저장 실패', error);
      return shareStatus('CSV를 만들지 못했어요. 잠시 후 다시 눌러 주세요.');
    }
    shareStatus('결과를 CSV로 저장했어요. 분석 조건·데이터 기준·재현 코드가 함께 들어 있어요.');
    // 저장에 성공하면 3초 동안 버튼을 초록색 '저장 완료'로 바꾼다
    clearTimeout(exportButton.savedTimer);
    exportButton.dataset.label ??= exportButton.textContent;
    exportButton.textContent = '✓ 저장 완료';
    exportButton.classList.add('is-saved');
    exportButton.savedTimer = setTimeout(() => {
      exportButton.classList.remove('is-saved');
      exportButton.textContent = exportButton.dataset.label;
    }, 3000);
  });

  importButton.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    const text = await file.text();
    const line = text.split(/\r?\n/).find(row => row.replace(/^﻿/, '').startsWith(SHARE_CODE_LABEL + ','));
    if (!line) return shareStatus('이 CSV에서 재현 코드를 찾지 못했어요.');
    shareApplyCode(line.slice(SHARE_CODE_LABEL.length + 1).replace(/^"|"$/g, ''), `"${file.name}"을 불러왔어요.`);
  });

  // 링크로 열었으면(#s=...) 바로 재현
  const match = location.hash.match(/^#s=([\w-]+)/);
  if (match) setTimeout(() => shareApplyCode(match[1], '링크의 분석 조건을 불러왔어요.'), 0);
}

shareSetup();
