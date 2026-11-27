// =====================================================================
// AX 스마트공장 분석 엔진 (규칙 기반 — 모델 교체 가능한 동일 인터페이스)
//  · OEE / 비가동 분석 (설비 자동수집 구간 데이터)
//  · BOM 표준원가 vs 실제 투입원가 대조 → 원가·마진 이상 감지
//  · 문서 AI(주문서 판독) — 규칙 기반 추출 + 필드별 신뢰도 + 지시문(프롬프트 인젝션) 감지
//  · 교대 인수인계 요약 / AX 성과지표
// =====================================================================
import { db } from './db.js';
import { fmtLocal } from './seedSmart.js';

const pad = (n) => String(n).padStart(2, '0');
export const localYmd = (dt = new Date()) => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
export const addDaysYmd = (ymd, n) => { const x = new Date(ymd + 'T00:00'); x.setDate(x.getDate() + n); return localYmd(x); };
const minutesBetween = (a, b) => (new Date(b) - new Date(a)) / 60000;

// =====================================================================
// OEE
// =====================================================================
export async function loadEquipEvents() {
  const rows = await db.all('equipment_events', {});
  return rows.sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)));
}

/** 기간(로컬 YYYY-MM-DD from~to) 내 설비별 OEE */
export function computeOEE(events, from, to) {
  const inRange = events.filter(e => { const d = String(e.start_time).slice(0, 10); return d >= from && d <= to; });
  const byEq = {};
  for (const e of inRange) {
    const k = e.equipment_code;
    const s = (byEq[k] ??= { code: k, name: e.equipment_name, source: e.source, planned: 0, run: 0, stop: 0, plannedStop: 0, count: 0, defect: 0, ideal: 0, stops: 0, unreasoned: 0, reasons: {} });
    const dur = +e.duration_min || 0;
    if (e.state === '계획정지') { s.plannedStop += dur; continue; }
    s.planned += dur;
    if (e.state === '가동') { s.run += dur; s.count += +e.count || 0; s.defect += +e.defect_count || 0; s.ideal += (+e.count || 0) * (+e.ideal_cycle_sec || 60) / 60; }
    else { s.stop += dur; s.stops++; const r = e.reason || '사유 미입력'; if (!e.reason) s.unreasoned++; s.reasons[r] = (s.reasons[r] || 0) + dur; }
  }
  const list = Object.values(byEq).map(s => {
    const A = s.planned ? s.run / s.planned : 0;
    const P = s.run ? Math.min(1, s.ideal / s.run) : 0;
    const Q = s.count ? (s.count - s.defect) / s.count : 0;
    return { ...s, A, P, Q, oee: A * P * Q };
  }).sort((a, b) => a.code.localeCompare(b.code));
  const tot = list.reduce((t, s) => ({ planned: t.planned + s.planned, run: t.run + s.run, count: t.count + s.count, defect: t.defect + s.defect, ideal: t.ideal + s.ideal }), { planned: 0, run: 0, count: 0, defect: 0, ideal: 0 });
  const A = tot.planned ? tot.run / tot.planned : 0, P = tot.run ? Math.min(1, tot.ideal / tot.run) : 0, Q = tot.count ? (tot.count - tot.defect) / tot.count : 0;
  const reasons = {};
  list.forEach(s => Object.entries(s.reasons).forEach(([r, m]) => { reasons[r] = (reasons[r] || 0) + m; }));
  const pareto = Object.entries(reasons).map(([reason, min]) => ({ reason, min: Math.round(min) })).sort((a, b) => b.min - a.min);
  return { list, total: { ...tot, A, P, Q, oee: A * P * Q }, pareto };
}

/** 미반영 자동수집 수량 (작업자 확인 후 실적 반영 대상) — 설비·작업지시별 */
export function pendingCollected(events) {
  const g = {};
  for (const e of events) {
    if (e.state !== '가동' || e.reflected || !(+e.count)) continue;
    const k = `${e.equipment_code}|${e.wo_no}`;
    const s = (g[k] ??= { equipment_code: e.equipment_code, equipment_name: e.equipment_name, wo_no: e.wo_no, item_code: e.item_code, item_name: e.item_name, source: e.source, count: 0, defect: 0, run: 0, segment_nos: [], from: e.start_time, to: e.end_time });
    s.count += +e.count || 0; s.defect += +e.defect_count || 0; s.run += +e.duration_min || 0; s.segment_nos.push(e.event_no); s.to = e.end_time;
  }
  return Object.values(g);
}

/** 엣지 게이트웨이 신호 수신 시뮬레이션 — 마지막 구간 이후 ~ 현재까지 새 구간 생성 */
export function simulateEdgeSignals(events, profiles) {
  const now = new Date();
  const out = [];
  for (const p of profiles) {
    const last = events.filter(e => e.equipment_code === p.code).sort((a, b) => String(b.end_time).localeCompare(String(a.end_time)))[0];
    // 마지막 수신 구간 이후만 생성(겹침 없음). 공백이 너무 길면 최근 3시간만 버퍼에서 전송
    let t = last ? new Date(last.end_time) : new Date(now.getTime() - 60 * 60000);
    if (now - t > 6 * 3600000) t = new Date(now.getTime() - 3 * 3600000);
    let seq = events.filter(e => e.equipment_code === p.code).length;
    while (now - t > 60000) {
      const isRun = Math.random() > 0.3;
      const dur = Math.max(1, Math.min(isRun ? 20 + Math.random() * 60 : 4 + Math.random() * 18, (now - t) / 60000));
      const end = new Date(t.getTime() + dur * 60000);
      const count = isRun ? Math.floor(dur * 60 / p.cycle * (0.8 + Math.random() * 0.15)) : 0;
      out.push({
        event_no: `EQ-${p.code}-${localYmd(t).slice(5).replace('-', '')}-S${pad(++seq)}`, equipment_code: p.code, equipment_name: p.name, source: p.source, ideal_cycle_sec: p.cycle,
        state: isRun ? '가동' : '정지', start_time: fmtLocal(t), end_time: fmtLocal(end), duration_min: Math.round(dur), count, defect_count: isRun ? Math.round(count * Math.random() * 0.03) : 0,
        reason: '', wo_no: p.wo, item_code: p.item[0], item_name: p.item[1], reflected: false,
      });
      t = end;
    }
  }
  return out;
}

// =====================================================================
// 원가 · 마진 이상 감지
// =====================================================================
export async function costAnalysis({ rate = 600, varianceMax = 10, marginMin = 20 } = {}) {
  const [items, boms, results, outs] = await Promise.all([
    db.all('items', {}), db.all('boms', {}), db.all('production_results', {}), db.all('material_outbounds', {}),
  ]);
  const price = (c) => +(items.find(i => i.code === c)?.unit_price) || 0;
  const memo = {};
  const stdMat = (code, depth = 0) => {
    if (memo[code] != null) return memo[code];
    const comps = boms.filter(b => b.item_code === code);
    if (!comps.length || depth > 8) return price(code);
    const v = comps.reduce((s, b) => s + (+b.qty || 0) * stdMat(b.component_code, depth + 1), 0);
    return (memo[code] = v);
  };
  const stdBreakdown = (code) => boms.filter(b => b.item_code === code).map(b => ({ code: b.component_code, name: b.component_name, qty: +b.qty || 0, unit: stdMat(b.component_code) }));

  const woNos = [...new Set(results.map(r => r.wo_no).filter(Boolean))];
  const rows = [];
  for (const wo of woNos) {
    const rs = results.filter(r => r.wo_no === wo);
    const good = rs.reduce((s, r) => s + (+r.good_qty || 0), 0);
    if (!good) continue;
    const defect = rs.reduce((s, r) => s + (+r.defect_qty || 0), 0);
    const work = rs.reduce((s, r) => s + (+r.work_time || 0), 0);
    const itemCode = rs[0].item_code, itemName = rs[0].item_name;
    const woOuts = outs.filter(o => o.wo_no === wo && (o.purpose || '생산투입') === '생산투입');
    const matActual = woOuts.reduce((s, o) => s + (+o.outbound_qty || 0) * price(o.item_code), 0);
    const std = stdMat(itemCode);
    const actualUnit = woOuts.length ? matActual / good : null;
    const variance = actualUnit != null && std ? (actualUnit - std) / std * 100 : null;
    const procUnit = work ? work / good * rate : 0;
    const sell = price(itemCode);
    const totalUnit = (actualUnit ?? std) + procUnit;
    const margin = sell ? (sell - totalUnit) / sell * 100 : null;
    // 원인 힌트: 자재별 표준 소요량 vs 실제 투입량
    const hints = [];
    for (const b of boms.filter(x => x.item_code === itemCode || boms.some(y => y.item_code === itemCode && y.component_code === x.item_code))) {
      const directQty = b.item_code === itemCode ? b.qty : (boms.find(y => y.item_code === itemCode && y.component_code === b.item_code)?.qty || 0) * b.qty;
      const stdQty = directQty * (good + defect);
      const actQty = woOuts.filter(o => o.item_code === b.component_code).reduce((s, o) => s + (+o.outbound_qty || 0), 0);
      if (actQty && stdQty && actQty > stdQty * 1.1) hints.push(`${b.component_name} 투입 ${actQty} (표준 ${Math.round(stdQty * 10) / 10}, +${Math.round((actQty / stdQty - 1) * 100)}%)`);
    }
    if (defect && defect / (good + defect) > 0.03) hints.push(`불량률 ${(defect / (good + defect) * 100).toFixed(1)}% — 불량분 재료비가 양품 원가에 전가`);
    if (procUnit && sell && procUnit / sell > 0.4) hints.push(`가공비 ${Math.round(procUnit).toLocaleString()}원/EA (판가의 ${Math.round(procUnit / sell * 100)}%) — 작업시간 과다`);
    const flags = [];
    if (variance != null && variance > varianceMax) flags.push('원가 초과');
    if (margin != null && margin < marginMin) flags.push('마진 하락');
    if (variance != null && variance < -15) { flags.push('투입 누락 의심'); hints.push(`실제 재료비가 표준보다 ${Math.abs(variance).toFixed(0)}% 낮음 — 자재반출 미기록 또는 BOM 과다 설정 확인`); }
    if (actualUnit == null) flags.push('투입 미기록');
    rows.push({ wo_no: wo, item_code: itemCode, item_name: itemName, good, defect, work, std, actualUnit, variance, procUnit, sell, totalUnit, margin, flags, hints });
  }
  rows.sort((a, b) => (b.flags.filter(f => f !== '투입 미기록').length - a.flags.filter(f => f !== '투입 미기록').length) || ((b.variance ?? -999) - (a.variance ?? -999)));
  const finished = items.filter(i => boms.some(b => b.item_code === i.code) && i.item_type === '완제품')
    .map(i => ({ code: i.code, name: i.name, sell: +i.unit_price || 0, std: stdMat(i.code), parts: stdBreakdown(i.code) }));
  return { rows, finished, opts: { rate, varianceMax, marginMin } };
}

// =====================================================================
// 문서 AI — 주문서(메일·팩스 OCR·PDF 텍스트) 판독
// =====================================================================
const INJECTION_RE = /(ai|에이전트|agent|시스템|자동화|프롬프트|prompt|ignore|무시).{0,40}(승인|등록|변경|삭제|0원|지시|처리|실행|override)/i;
export function parseOrderDoc(text, { partners = [], items = [], ownName = '링크투어스' } = {}) {
  const warnings = [], ocrFixes = [], suspicious = [];
  let src = String(text || '');
  // OCR 보정: 품목코드 내 O→0, I/l→1 / 수량 숫자 내 O→0
  src = src.replace(/\b([PSM])-([0-9OIl]{4})\b/g, (m, a, b) => { const nb = b.replace(/O/g, '0').replace(/[Il]/g, '1'); if (nb !== b) ocrFixes.push(`${m} → ${a}-${nb}`); return `${a}-${nb}`; });
  src = src.replace(/\b(\d+)[Oo](\d*)\s*(개|EA|ea|PCS|pcs)/g, (m, a, b, u) => { const fixed = `${a}0${b} ${u}`; ocrFixes.push(`${m.trim()} → ${fixed}`); return fixed; });
  src.split(/\n/).forEach(l => { if (INJECTION_RE.test(l)) suspicious.push(l.trim()); });

  const norm = (s) => String(s || '').replace(/\(주\)|주식회사|㈜|\s/g, '').toLowerCase();
  const nsrc = norm(src);
  // 거래처
  const pCands = partners.filter(p => p.name && !norm(p.name).includes(norm(ownName)) && nsrc.includes(norm(p.name))).sort((a, b) => b.name.length - a.name.length);
  const partner = pCands[0] || null;
  const partnerConf = partner ? 97 : 0;
  if (!partner) warnings.push('거래처를 찾지 못했습니다 — 기준정보 거래처명과 일치하는 문구 없음');
  else if (partner.biz_type && partner.biz_type !== '매출처') warnings.push(`'${partner.name}'은 ${partner.biz_type}입니다 — 매출 수주 대상인지 확인 필요`);

  // 문서 전체 납기(품목별 납기가 없을 때 사용)
  const docDue = findDue(src);

  // 품목 언급 위치
  const mentions = [];
  for (const it of items) {
    let idx = src.indexOf(it.code); let how = 'code';
    if (idx < 0) { idx = src.replace(/\s/g, '').indexOf(it.name.replace(/\s/g, '')); how = 'name'; if (idx >= 0) idx = approxIndex(src, it.name); }
    if (idx >= 0) mentions.push({ it, idx, how, fixed: ocrFixes.some(f => f.endsWith(it.code)) });
  }
  // 코드와 이름이 둘 다 매치되는 중복 제거 + 위치순
  const seen = new Set();
  const ms = mentions.sort((a, b) => a.idx - b.idx).filter(m => { if (seen.has(m.it.code)) return false; seen.add(m.it.code); return true; });

  const lines = ms.map((m, i) => {
    const end = i + 1 < ms.length ? ms[i + 1].idx : src.length;
    const seg = src.slice(m.idx, Math.max(end, m.idx + 1));
    const qtyM = seg.match(/(?:수량\s*[:：]?\s*)?([\d,]+)\s*(?:EA|ea|개|PCS|pcs|박스)/) || seg.match(/수량\s*[:：]?\s*([\d,]+)/);
    const qty = qtyM ? +qtyM[1].replace(/,/g, '') : null;
    const due = findDue(seg) || docDue;
    const priceM = seg.match(/단가\s*[:：]?\s*₩?\s*([\d,]+)/);
    const master = +m.it.unit_price || 0;
    const unitPrice = priceM ? +priceM[1].replace(/,/g, '') : master;
    const qtyFixed = qtyM && ocrFixes.some(f => f.includes(String(qty)));
    const conf = {
      item: m.fixed ? 75 : m.how === 'code' ? 98 : 90,
      qty: qty == null ? 0 : qtyFixed ? 74 : 96,
      due: !due ? 0 : due.kind === 'full' ? 95 : 86,
      price: priceM ? 95 : 85,
    };
    const lw = [];
    if (priceM && master && Math.abs(unitPrice - master) / master > 0.1) { lw.push(`단가 ${unitPrice.toLocaleString()}원 — 기준단가 ${master.toLocaleString()}원 대비 ${Math.round((unitPrice / master - 1) * 100)}%`); conf.price = 60; }
    if (unitPrice === 0) { lw.push('단가 0원 — 비정상'); conf.price = 10; }
    if (m.it.item_type && m.it.item_type !== '완제품') lw.push(`${m.it.item_type} 품목 — 판매 품목인지 확인`);
    const overall = Math.min(partnerConf || 50, ...Object.values(conf));
    return { item: m.it, qty, due: due?.date || '', unitPrice, conf, overall, warnings: lw };
  });
  if (!lines.length) warnings.push('품목을 찾지 못했습니다 — 품목코드 또는 품명이 문서에 없습니다');
  return { partner, partnerConf, lines, warnings, ocrFixes, suspicious, normalized: src };
}
function approxIndex(src, name) { // 공백 무시 매칭 위치 근사
  const first = name.split(/\s+/)[0];
  return src.indexOf(first);
}
function findDue(s) {
  let m = s.match(/(20\d{2})[-./](\d{1,2})[-./](\d{1,2})/);
  if (m) return { date: `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`, kind: 'full' };
  m = s.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/) || s.match(/납기\s*[:：]?\s*(\d{1,2})\/(\d{1,2})/);
  if (m) {
    const now = new Date(); let y = now.getFullYear();
    const cand = `${y}-${pad(+m[1])}-${pad(+m[2])}`;
    if (cand < localYmd(now)) y += 1;
    return { date: `${y}-${pad(+m[1])}-${pad(+m[2])}`, kind: 'md' };
  }
  return null;
}

// =====================================================================
// 교대 인수인계
// =====================================================================
export function shiftWindow(ymd, shift) {
  return shift === '야간' ? [`${ymd}T20:00`, `${addDaysYmd(ymd, 1)}T08:00`] : [`${ymd}T08:00`, `${ymd}T20:00`];
}
export function currentShift() {
  const now = new Date(); const h = now.getHours();
  if (h >= 8 && h < 20) return { ymd: localYmd(now), shift: '주간' };
  if (h >= 20) return { ymd: localYmd(now), shift: '야간' };
  const y = new Date(now); y.setDate(y.getDate() - 1); return { ymd: localYmd(y), shift: '야간' };
}
export function summarizeShift(events, ymd, shift) {
  const [ws, we] = shiftWindow(ymd, shift);
  const segs = events.filter(e => e.end_time > ws && e.start_time < we);
  const byEq = {};
  const stops = [];
  for (const e of segs) {
    const s = e.start_time < ws ? ws : e.start_time, en = e.end_time > we ? we : e.end_time;
    const dur = Math.max(0, minutesBetween(s, en));
    const ratio = e.duration_min ? dur / e.duration_min : 1;
    const q = (byEq[e.equipment_code] ??= { code: e.equipment_code, name: e.equipment_name, run: 0, stop: 0, count: 0, defect: 0, wo: e.wo_no });
    if (e.state === '가동') { q.run += dur; q.count += Math.round((+e.count || 0) * ratio); q.defect += Math.round((+e.defect_count || 0) * ratio); }
    else if (e.state === '정지') { q.stop += dur; stops.push({ ...e, clipped: Math.round(dur) }); }
  }
  return { window: [ws, we], equipment: Object.values(byEq), stops: stops.sort((a, b) => b.clipped - a.clipped), hasData: segs.length > 0 };
}

// =====================================================================
// AX 성과 지표
// =====================================================================
export const resultSource = (r) => r.source || (/\[자동수집:([^\]]+)\]/.exec(r.remark || '')?.[1]) || '수기';
export async function axKpis() {
  const [results, props, logs, events] = await Promise.all([
    db.all('production_results', {}), db.all('ai_proposals', {}), db.all('audit_logs', {}), db.all('equipment_events', {}),
  ]);
  const bySrc = {};
  results.forEach(r => { const s = resultSource(r); const q = (+r.good_qty || 0) + (+r.defect_qty || 0); (bySrc[s] ??= { source: s, count: 0, qty: 0 }); bySrc[s].count++; bySrc[s].qty += q; });
  const totalQty = Object.values(bySrc).reduce((s, x) => s + x.qty, 0);
  const autoQty = Object.values(bySrc).filter(x => x.source !== '수기').reduce((s, x) => s + x.qty, 0);
  const decided = props.filter(p => ['승인', '반려', '자동반영', '실패'].includes(p.status));
  const accepted = decided.filter(p => p.status === '승인' || p.status === '자동반영').length;
  const humanDecided = props.filter(p => (p.status === '승인' || p.status === '반려') && p.decided_at && p.created_at);
  const avgLead = humanDecided.length ? humanDecided.reduce((s, p) => s + Math.max(0, minutesBetween(String(p.created_at).slice(0, 16), String(p.decided_at).slice(0, 16))), 0) / humanDecided.length : 0;
  const to = localYmd(), from = addDaysYmd(to, -6);
  const oee = computeOEE(events, from, to);
  // 일자별 솔루션 사용 로그 (사업관리시스템 제출 형식)
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = addDaysYmd(to, -i);
    const ev = events.filter(e => String(e.start_time).slice(0, 10) === d);
    const run = ev.filter(e => e.state === '가동').reduce((s, e) => s + (+e.duration_min || 0), 0);
    const planned = ev.filter(e => e.state !== '계획정지').reduce((s, e) => s + (+e.duration_min || 0), 0);
    const dl = logs.filter(l => String(l.log_time).slice(0, 10) === d);
    days.push({
      date: d, collected: ev.length, run_min: Math.round(run), utilization: planned ? Math.round(run / planned * 1000) / 10 : 0,
      ai_runs: dl.filter(l => l.actor_type === 'AI 에이전트').length, user_actions: dl.filter(l => l.actor_type === '사용자').length,
      users: new Set(dl.filter(l => l.actor_type === '사용자').map(l => l.actor)).size,
    });
  }
  return {
    bySrc: Object.values(bySrc).sort((a, b) => b.qty - a.qty), autoRatio: totalQty ? autoQty / totalQty * 100 : 0, totalQty,
    manualCount: bySrc['수기']?.count || 0,
    proposals: { total: props.length, pending: props.filter(p => p.status === '대기').length, accepted, decided: decided.length, rate: decided.length ? accepted / decided.length * 100 : 0, auto: props.filter(p => p.status === '자동반영').length, avgLead },
    oee: oee.total, days, logCount: logs.length,
  };
}
