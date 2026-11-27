// =====================================================================
// 업무 객체 · 업무 액션 계층 (ISA-95 기반)
// ---------------------------------------------------------------------
//  · AI·외부연동·사용자는 테이블을 직접 바꾸지 않고, 여기 정의된 "업무 액션"만 호출
//  · 실행 순서: 권한 확인 → 실행 전 감사로그 → 실행 → 결과 감사로그 (추가 전용, 수정 없음)
//  · AI 제안은 propose() → 자동반영 정책 통과 시 즉시 실행, 아니면 검수 큐(ai_proposals)
// =====================================================================
import { db } from './db.js';
import { nextDocNo, todayStr } from './format.js';
import { getCurrentUser } from './auth.js';
import { fmtLocal } from './seedSmart.js';

// ---------- 업무 객체 (ISA-95 매핑) ----------
export const BUSINESS_OBJECTS = {
  '수주': { isa95: 'Operations Request (Order)', table: 'sales_orders' },
  '작업지시': { isa95: 'Job Order', table: 'work_orders' },
  '생산실적': { isa95: 'Job Response / Production Performance', table: 'production_results' },
  '설비': { isa95: 'Equipment (Hierarchy)', table: 'equipment_events' },
  '자재': { isa95: 'Material Lot / Material Definition', table: 'material_inbounds' },
  '원가': { isa95: 'Production Performance (Cost)', table: '-' },
  '교대': { isa95: 'Personnel / Work Schedule', table: '-' },
  '사업관리': { isa95: '- (외부 보고)', table: '-' },
};

// ---------- 권한 ----------
// role: admin / manager / user (users.role). 쓰기 액션은 minRole 이상만 실행
const ROLE_RANK = { user: 1, manager: 2, admin: 3 };

// ---------- 업무 액션 정의 ----------
export const ACTIONS = {
  'work_order.read': { label: '작업지시 조회', object: '작업지시', mode: '조회', minRole: 'user',
    run: async (p = {}) => { const rows = await db.all('work_orders', { filters: p.status ? { status: p.status } : {} }); return { message: `${rows.length}건 조회`, data: rows, target: p.status || '전체' }; } },
  'production.read': { label: '생산실적 조회', object: '생산실적', mode: '조회', minRole: 'user',
    run: async () => { const rows = await db.all('production_results', {}); return { message: `${rows.length}건 조회`, data: rows, target: '전체' }; } },
  'inventory.read': { label: '재고 조회', object: '자재', mode: '조회', minRole: 'user',
    run: async () => { const rows = await db.all('material_stocks', {}); return { message: `${rows.length}건 조회`, data: rows, target: '전체' }; } },

  'production_result.register': { label: '생산실적 등록', object: '생산실적', mode: '등록', minRole: 'user', autoAllowed: true,
    run: async (p) => {
      const existing = await db.all('production_results', {});
      const row = {
        result_no: nextDocNo('PR', existing.map(r => r.result_no)), result_date: todayStr(),
        wo_no: p.wo_no, item_code: p.item_code, item_name: p.item_name, process: p.process || '', equipment: p.equipment || '', worker: p.worker || '',
        good_qty: +p.good_qty || 0, defect_qty: +p.defect_qty || 0, work_time: +p.work_time || 0, status: '완료',
        source: p.source || '수기', confidence: p.confidence ?? null,
        remark: `[자동수집:${p.source || '수기'}]${p.confidence != null ? ` 신뢰도 ${p.confidence}%` : ''}`,
      };
      let saved;
      try { saved = await db.insert('production_results', row); }
      catch (e) { // source/confidence 컬럼 미생성(Supabase 마이그레이션 전) → remark 태그로 대체 저장
        if (!/source|confidence|column/i.test(e.message || '')) throw e;
        const { source, confidence, ...rest } = row; saved = await db.insert('production_results', rest);
      }
      if (p.vision_event_no) await patchBy('vision_events', 'event_no', p.vision_event_no, { status: p._approved ? '승인' : '자동반영', result_no: row.result_no });
      if (p.segment_nos?.length) for (const no of p.segment_nos) await patchBy('equipment_events', 'event_no', no, { reflected: true });
      return { message: `${row.result_no} 양품 ${row.good_qty}EA 등록`, target: p.wo_no, data: saved };
    } },
  'equipment_event.register': { label: '설비 이벤트 등록', object: '설비', mode: '등록', minRole: 'user', autoAllowed: true,
    run: async (p) => { const saved = await db.insert('equipment_events', p); return { message: `${p.equipment_code} ${p.state} ${p.duration_min}분`, target: p.equipment_code, data: saved }; } },
  'equipment.downtime_reason': { label: '비가동 사유 입력', object: '설비', mode: '등록', minRole: 'user',
    run: async (p) => { await patchBy('equipment_events', 'event_no', p.event_no, { reason: p.reason }); return { message: `${p.event_no} → ${p.reason}`, target: p.event_no }; } },
  'sales_order.create': { label: '수주 등록', object: '수주', mode: '등록', minRole: 'manager',
    run: async (p) => {
      const existing = await db.all('sales_orders', {});
      const row = { order_no: nextDocNo('SO', existing.map(r => r.order_no)), order_date: todayStr(), partner: p.partner, item_code: p.item_code, item_name: p.item_name, spec: p.spec || '', unit: p.unit || 'EA', order_qty: +p.order_qty || 0, unit_price: +p.unit_price || 0, amount: (+p.order_qty || 0) * (+p.unit_price || 0), due_date: p.due_date || null, status: '접수', remark: `[문서AI] ${p.doc_ref || ''}`.trim() };
      const saved = await db.insert('sales_orders', row);
      return { message: `${row.order_no} 수주 등록 (${row.item_name} ${row.order_qty}EA)`, target: row.order_no, data: saved };
    } },
  'purchase_request.create': { label: '자재 발주요청', object: '자재', mode: '등록', minRole: 'manager',
    run: async (p) => {
      const existing = await db.all('material_inbounds', {});
      const row = { inbound_no: nextDocNo('MI', existing.map(r => r.inbound_no)), inbound_date: p.due_date || todayStr(), partner: p.partner || '', item_code: p.item_code, item_name: p.item_name, spec: p.spec || '', unit: p.unit || 'EA', inbound_qty: +p.qty || 0, unit_price: +p.unit_price || 0, amount: (+p.qty || 0) * (+p.unit_price || 0), warehouse: '자재창고1', status: '입고예정', remark: '[AI 발주제안 승인]' };
      const saved = await db.insert('material_inbounds', row);
      return { message: `${row.inbound_no} 입고예정 등록 (${row.item_name} ${row.inbound_qty}EA)`, target: row.item_code, data: saved };
    } },
  'work_order.hold': { label: '작업지시 보류', object: '작업지시', mode: '변경', minRole: 'manager',
    run: async (p) => {
      const wo = (await db.all('work_orders', { filters: { wo_no: p.wo_no } }))[0];
      if (!wo) throw new Error(`작업지시 ${p.wo_no} 없음`);
      if (wo.status === '완료') throw new Error(`${p.wo_no}는 이미 완료되어 보류할 수 없습니다`);
      await db.update('work_orders', wo.id, { status: '중단', remark: `[보류] ${p.reason || ''}` });
      return { message: `${p.wo_no} ${wo.status} → 중단(보류)`, target: p.wo_no };
    } },
  'cost.review_request': { label: '원가 검토요청', object: '원가', mode: '등록', minRole: 'manager',
    run: async (p) => ({ message: `${p.wo_no || p.item_code} 원가 검토 요청 (구매·생산팀)`, target: p.wo_no || p.item_code }) },
  'shift.handover': { label: '교대 인수 확인', object: '교대', mode: '등록', minRole: 'user',
    run: async (p) => ({ message: p.note || '교대 인수 확인', target: p.shift }) },
  'gov_log.submit': { label: '사업관리시스템 로그 제출', object: '사업관리', mode: '외부전송', minRole: 'manager',
    run: async (p) => ({ message: `${p.period} 솔루션 로그 ${p.records}건 제출(시뮬레이션 — 실제 전송 없음)`, target: p.period }) },
};

async function patchBy(table, key, value, patch) {
  const row = (await db.all(table, { filters: { [key]: value } }))[0];
  if (row) await db.update(table, row.id, patch);
  return row;
}

// ---------- 감사 로그 (추가 전용) ----------
let logSeq = 0;
export async function audit(entry) {
  const row = {
    log_no: `AL-${Date.now().toString(36).toUpperCase()}${(logSeq++ % 100).toString().padStart(2, '0')}`,
    log_time: fmtLocal(new Date()), actor_type: '사용자', actor: '', action_id: '', action_label: '', object: '', target: '',
    result: '', message: '', approved_by: '', connection: '', proposal_no: '', ...entry,
  };
  try { return await db.insert('audit_logs', row); } catch (e) { console.warn('audit log 실패', e); return row; }
}

/**
 * 업무 액션 실행
 * ctx: { actorType: '사용자'|'AI 에이전트'|'외부연동', actor, approvedBy, connection(연결 객체), proposalNo }
 */
export async function execute(actionId, payload = {}, ctx = {}) {
  const a = ACTIONS[actionId];
  if (!a) throw new Error(`정의되지 않은 업무 액션: ${actionId}`);
  const me = getCurrentUser() || { name: '사용자', role: 'user' };
  const actorType = ctx.actorType || '사용자';
  const actor = ctx.actor || me.name;
  const base = { actor_type: actorType, actor, action_id: actionId, action_label: a.label, object: a.object, target: payload.wo_no || payload.item_code || payload.event_no || payload.shift || payload.period || '', approved_by: ctx.approvedBy || '', connection: ctx.connection?.code || '', proposal_no: ctx.proposalNo || '' };

  // 1) 권한 확인 — 연결별 허용 액션 / 사용자 역할
  let denied = '';
  if (ctx.connection) {
    const allowed = ctx.connection.allowed_actions || [];
    if (!allowed.includes(actionId)) denied = `연결 권한표에 없는 액션 (${ctx.connection.name}: ${allowed.map(x => ACTIONS[x]?.label || x).join(', ') || '없음'})`;
  } else if (actorType === '사용자' && a.mode !== '조회') {
    if ((ROLE_RANK[me.role] || 1) < (ROLE_RANK[a.minRole] || 1)) denied = `권한 부족: '${a.label}'은 ${a.minRole === 'manager' ? '매니저' : '관리자'} 이상`;
  } else if (actorType === 'AI 에이전트' && a.mode !== '조회' && !a.autoAllowed && !ctx.approvedBy) {
    denied = 'AI는 승인 없이 이 액션을 직접 실행할 수 없습니다 (검수 큐 경유 필요)';
  }
  if (denied) { await audit({ ...base, result: '차단', message: denied }); throw new Error(denied); }

  // 2) 실행 전 로그 → 3) 실행 → 4) 결과 로그
  if (a.mode !== '조회') await audit({ ...base, result: '실행요청', message: '실행 전 기록' });
  try {
    const res = await a.run(payload, ctx);
    await audit({ ...base, target: res?.target || base.target, result: '성공', message: res?.message || '완료' });
    return res;
  } catch (e) {
    await audit({ ...base, result: '실패', message: e.message || String(e) });
    throw e;
  }
}

// ---------- 자동반영 정책 / 정지 규칙 (브라우저별 설정) ----------
const POLICY_KEY = 'mes_ai_policy', HALT_KEY = 'mes_ai_halted';
export const DEFAULT_POLICY = { minConfidence: 95, maxAmount: 1000000, auto: { '비전': true, '설비': true, '문서AI': false, '에이전트': false }, stopAfter: 3 };
export function getPolicy() { try { return { ...DEFAULT_POLICY, ...JSON.parse(localStorage.getItem(POLICY_KEY) || '{}') }; } catch { return { ...DEFAULT_POLICY }; } }
export function setPolicy(p) { localStorage.setItem(POLICY_KEY, JSON.stringify(p)); }
export function haltedAgents() { try { return JSON.parse(localStorage.getItem(HALT_KEY) || '[]'); } catch { return []; } }
export function resumeAgent(name) { localStorage.setItem(HALT_KEY, JSON.stringify(haltedAgents().filter(n => n !== name))); }
function haltAgent(name) { const h = haltedAgents(); if (!h.includes(name)) { h.push(name); localStorage.setItem(HALT_KEY, JSON.stringify(h)); } }

/** 자동반영 가능 여부 + 사유 */
export function autoDecision(p, policy = getPolicy()) {
  const a = ACTIONS[p.action_id];
  if (!a?.autoAllowed) return { auto: false, why: `'${a?.label || p.action_id}'은 항상 사람 승인 필요` };
  if (!policy.auto[p.source]) return { auto: false, why: `${p.source} 출처는 자동반영 꺼짐` };
  if ((p.confidence ?? 0) < policy.minConfidence) return { auto: false, why: `신뢰도 ${p.confidence}% < 기준 ${policy.minConfidence}%` };
  if ((p.amount || 0) > policy.maxAmount) return { auto: false, why: `금액 ${Number(p.amount).toLocaleString()}원 > 기준` };
  return { auto: true, why: '정책 기준 충족' };
}

/** AI 제안 등록 — 정책 통과 시 자동반영, 아니면 검수 큐 */
export async function propose(p) {
  if (haltedAgents().includes(p.agent)) throw new Error(`'${p.agent}'은 반복 실패로 정지 상태입니다. 검수 큐에서 재개하세요.`);
  const all = await db.all('ai_proposals', {});
  const proposal_no = p.proposal_no || nextDocNo('AP', all.map(x => x.proposal_no));
  const dec = autoDecision(p);
  const row = { proposal_no, created_at: fmtLocal(new Date()), source: p.source, agent: p.agent, action_id: p.action_id, title: p.title, summary: p.summary || '', payload: p.payload, confidence: p.confidence ?? null, amount: p.amount || 0, reason: dec.auto ? '' : (p.reason ? `${p.reason} · ${dec.why}` : dec.why), status: '대기', ref_no: p.ref_no || '' };
  if (dec.auto) {
    try {
      await execute(p.action_id, p.payload, { actorType: 'AI 에이전트', actor: p.agent, approvedBy: '자동반영 정책', proposalNo: proposal_no });
      const saved = await db.insert('ai_proposals', { ...row, status: '자동반영', decided_by: '자동반영 정책', decided_at: fmtLocal(new Date()) });
      return { ...saved, auto: true };
    } catch (e) {
      const saved = await db.insert('ai_proposals', { ...row, status: '실패', decision_note: e.message });
      await checkStopRule(p.agent);
      return { ...saved, auto: true, error: e.message };
    }
  }
  const saved = await db.insert('ai_proposals', row);
  notifyChange();
  await audit({ actor_type: 'AI 에이전트', actor: p.agent, action_id: p.action_id, action_label: ACTIONS[p.action_id]?.label, object: ACTIONS[p.action_id]?.object, target: p.ref_no || '', result: '제안', message: `검수 큐 등록 (${dec.why})`, proposal_no });
  return { ...saved, auto: false };
}

/** 검수 큐 승인 → 업무 액션 실행 */
export async function approve(prop, note = '') {
  const me = getCurrentUser() || { name: '사용자' };
  try {
    await execute(prop.action_id, { ...prop.payload, _approved: true }, { actorType: '사용자', actor: me.name, approvedBy: me.name, proposalNo: prop.proposal_no });
    await db.update('ai_proposals', prop.id, { status: '승인', decided_by: me.name, decided_at: fmtLocal(new Date()), decision_note: note });
    notifyChange();
  } catch (e) {
    const permission = /권한/.test(e.message || '');
    if (!permission) {
      await db.update('ai_proposals', prop.id, { status: '실패', decided_by: me.name, decided_at: fmtLocal(new Date()), decision_note: e.message });
      await checkStopRule(prop.agent);
    }
    throw e;
  }
}
export async function reject(prop, note = '') {
  const me = getCurrentUser() || { name: '사용자' };
  await db.update('ai_proposals', prop.id, { status: '반려', decided_by: me.name, decided_at: fmtLocal(new Date()), decision_note: note });
  notifyChange();
  await audit({ actor_type: '사용자', actor: me.name, action_id: prop.action_id, action_label: ACTIONS[prop.action_id]?.label, object: ACTIONS[prop.action_id]?.object, target: prop.ref_no || '', result: '반려', message: note || '반려', proposal_no: prop.proposal_no });
  if (prop.source === '비전' && prop.payload?.vision_event_no) await patchBy('vision_events', 'event_no', prop.payload.vision_event_no, { status: '반려' });
}

// 같은 에이전트가 연속 N회 실패하면 정지하고 담당자에게 알림
async function checkStopRule(agent) {
  const { stopAfter } = getPolicy();
  const list = (await db.all('ai_proposals', { filters: { agent } }))
    .filter(x => ['승인', '실패', '자동반영'].includes(x.status))
    .sort((a, b) => String(b.decided_at || b.created_at).localeCompare(String(a.decided_at || a.created_at)));
  let streak = 0; for (const x of list) { if (x.status === '실패') streak++; else break; }
  if (streak >= stopAfter) {
    haltAgent(agent);
    await audit({ actor_type: '시스템', actor: '정지 규칙', action_id: 'agent.halt', action_label: '에이전트 정지', object: 'AI', target: agent, result: '정지', message: `연속 ${streak}회 실패 — 담당자 확인 전까지 정지` });
  }
}

// 검수 큐 변경 알림 (상단 배지 갱신용)
function notifyChange() { try { window.dispatchEvent(new Event('mes:proposals')); } catch { /* noop */ } }

/** 검수 대기 건수 (상단 알림 배지) */
export async function pendingCount() {
  try { return (await db.all('ai_proposals', { filters: { status: '대기' } })).length; } catch { return 0; }
}
