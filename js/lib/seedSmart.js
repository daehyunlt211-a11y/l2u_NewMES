// =====================================================================
// AX 스마트공장 데모 데이터 (임의 생성 샘플)
//  · equipment_events : 엣지 게이트웨이/센서가 자동 수집한 설비 상태 구간(가동·정지·계획정지)+수량
//  · vision_events    : 비전 카메라 실적 카운팅 결과(신뢰도 포함)
//  · ai_proposals     : AI 제안 → 검수 큐(사람 승인) 이력
//  · audit_logs       : 조회·실행·승인 감사 로그(추가 전용)
//  · integration_connections : 외부 연동별 허용 액션(권한표)
// 동일 입력 → 동일 결과가 나오도록 의사난수 시드 사용
// =====================================================================
const pad = (n) => String(n).padStart(2, '0');
export const fmtLocal = (dt) => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
const dayAt = (off, hh = 0, mm = 0) => { const x = new Date(); x.setDate(x.getDate() + off); x.setHours(hh, mm, 0, 0); return x; };
const ts = (off, hh, mm) => fmtLocal(dayAt(off, hh, mm));
const ymd = (off) => ts(off, 0, 0).slice(0, 10);
// 금일 데이터는 '현재 시각 기준 N분 전'으로 생성 (미래 시각 방지)
const ago = (min) => fmtLocal(new Date(Date.now() - min * 60000));
const plus1 = (s) => fmtLocal(new Date(new Date(s).getTime() + 60000));

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// 설비별 수집 프로파일 (노후 설비 PKG-01은 통신포트 없음 → 전류센서 간접 수집)
export const EQUIP_PROFILES = [
  { code: 'CNC-01', name: 'MCT 머시닝센터 1호기', source: '엣지게이트웨이(PLC)', cycle: 100, shifts: 2, stopProb: 0.5, item: ['P-1001', '브라켓 ASSY'], wo: 'WO-2406-001' },
  { code: 'CNC-02', name: 'MCT 머시닝센터 2호기', source: '엣지게이트웨이(PLC)', cycle: 110, shifts: 2, stopProb: 0.6, item: ['P-1001', '브라켓 ASSY'], wo: 'WO-2406-001' },
  { code: 'ASSY-01', name: '조립스테이션 1호', source: '엣지게이트웨이(OPC UA)', cycle: 60, shifts: 1, stopProb: 0.45, item: ['P-1001', '브라켓 ASSY'], wo: 'WO-2406-001' },
  { code: 'CMM-01', name: '3차원측정기', source: '엣지게이트웨이(Modbus)', cycle: 150, shifts: 1, stopProb: 0.75, item: ['P-1001', '브라켓 ASSY'], wo: 'WO-2406-001' },
  { code: 'PKG-01', name: '자동포장기', source: '전류센서(노후설비)', cycle: 30, shifts: 1, stopProb: 0.4, item: ['P-1001', '브라켓 ASSY'], wo: 'WO-2406-001' },
];
export const STOP_REASONS = ['자재 대기', '공구 교체', '셋업(품종교체)', '품질 확인', '설비 고장', '작업자 부재'];

function genEquipmentEvents() {
  const out = [];
  const now = new Date();
  EQUIP_PROFILES.forEach((p, pi) => {
    let seq = 0;
    for (let off = -6; off <= 0; off++) {
      const r = rng(1000 * (pi + 1) + off + 7);
      const base = dayAt(off, 8, 0);
      const totalMin = (p.shifts === 2 ? 24 : 12) * 60;
      // 금일은 45분 전까지만 시드 → 그 이후 구간은 엣지 게이트웨이 버퍼에서 [엣지 신호 수신]으로 전송(store-and-forward)
      const limit = off === 0 ? Math.min(totalMin, Math.floor((now - base) / 60000) - 45) : totalMin;
      if (limit <= 0) continue;
      const breaks = [[240, 300]]; // 12:00~13:00 점심
      if (p.shifts === 2) breaks.push([960, 1000]); // 00:00~00:40 야간 식사
      const push = (state, s, e, extra = {}) => {
        const dur = Math.round(e - s);
        if (dur <= 0) return;
        out.push({
          event_no: `EQ-${p.code}-${ymd(off).slice(5).replace('-', '')}-${pad(++seq)}`,
          equipment_code: p.code, equipment_name: p.name, source: p.source, ideal_cycle_sec: p.cycle,
          state, start_time: fmtLocal(new Date(base.getTime() + s * 60000)), end_time: fmtLocal(new Date(base.getTime() + e * 60000)),
          duration_min: dur, count: 0, defect_count: 0, reason: '', wo_no: p.wo, item_code: p.item[0], item_name: p.item[1],
          reflected: off < 0, ...extra,
        });
      };
      let t = 0;
      while (t < limit) {
        const br = breaks.find(b => t >= b[0] && t < b[1]);
        if (br) { push('계획정지', t, Math.min(br[1], limit), { reason: br[0] === 240 ? '점심 휴식' : '야간 식사' }); t = br[1]; continue; }
        const nextBreak = breaks.filter(b => b[0] > t).map(b => b[0])[0] ?? totalMin;
        const run = Math.min(40 + r() * 110, nextBreak - t, limit - t);
        const perf = p.code === 'CMM-01' ? 0.62 + r() * 0.15 : 0.8 + r() * 0.15;
        const count = Math.floor(run * 60 / p.cycle * perf);
        push('가동', t, t + run, { count, defect_count: Math.round(count * (0.004 + r() * 0.03)) });
        t += run;
        if (t >= limit || t >= nextBreak) continue;
        if (r() < p.stopProb) {
          const isFault = p.code === 'CMM-01' && r() < 0.5;
          const stop = Math.min(isFault ? 30 + r() * 60 : 5 + r() * 35, nextBreak - t, limit - t);
          const reason = isFault ? '설비 고장' : STOP_REASONS[Math.floor(r() * STOP_REASONS.length)];
          push('정지', t, t + stop, { reason: off === 0 && r() < 0.6 ? '' : reason }); // 금일 일부는 사유 미입력(현장 확인 대상)
          t += stop;
        }
      }
    }
  });
  return out;
}

// 비전 카운팅 — 포장라인 카메라가 박스 적재 수량을 판독 (정위치·정방향 적재 기준 48박스/팔레트)
function genVisionEvents() {
  const rows = [];
  const plan = [
    [-3, 9, 40, 48, 99.1, '자동반영'], [-3, 14, 10, 48, 98.4, '자동반영'], [-2, 10, 5, 48, 98.6, '자동반영'],
    [-2, 15, 30, 47, 93.8, '승인'], [-1, 9, 20, 48, 99.3, '자동반영'], [-1, 11, 45, 44, 72.5, '반려'],
    [-1, 16, 0, 48, 97.9, '자동반영'], [0, 150, 0, 48, 98.8, '자동반영'], [0, 70, 0, 46, 81.2, '검수대기'], [0, 25, 0, 45, 77.9, '검수대기'],
  ];
  plan.forEach(([off, hh, mm, count, conf, status], i) => {
    const uncertain = conf < 95 ? Math.max(1, Math.round((100 - conf) / 7)) : 0;
    rows.push({
      event_no: `VS-${ymd(off).slice(2).replace(/-/g, '')}-${pad(i + 1)}`, event_time: off === 0 ? ago(hh) : ts(off, hh, mm), camera: 'CAM-PKG-01', location: '포장라인',
      wo_no: 'WO-2406-001', item_code: 'P-1001', item_name: '브라켓 ASSY', count, expected: 48, confidence: conf, uncertain,
      status, note: conf < 95 ? (i % 2 ? '박스 겹침으로 일부 인식 불확실' : '조명 반사로 상단 박스 경계 불명확') : '',
      proposal_no: status === '자동반영' ? '' : `AP-V${pad(i + 1)}`,
    });
  });
  return rows;
}

const VISION = genVisionEvents();
const vp = (v) => ({
  wo_no: v.wo_no, item_code: v.item_code, item_name: v.item_name, process: '포장', equipment: 'PKG-01', worker: '비전 카메라',
  good_qty: v.count, defect_qty: 0, work_time: 0, source: '비전', confidence: v.confidence, vision_event_no: v.event_no,
});

export const SMART_SEED = {
  equipment_events: genEquipmentEvents(),
  vision_events: VISION,
  ai_proposals: [
    // ---- 대기 (검수 큐)
    { proposal_no: 'AP-V09', created_at: plus1(VISION[8].event_time), source: '비전', agent: '비전 실적 카운팅', action_id: 'production_result.register', title: '비전 실적 46EA 등록 (WO-2406-001)', summary: `카메라 판독 46박스 / 기준 48박스. 신뢰도 81.2% — 자동반영 기준(95%) 미달`, payload: vp(VISION[8]), confidence: 81.2, amount: 0, reason: '박스 겹침으로 일부 인식 불확실', status: '대기', ref_no: VISION[8].event_no },
    { proposal_no: 'AP-V10', created_at: plus1(VISION[9].event_time), source: '비전', agent: '비전 실적 카운팅', action_id: 'production_result.register', title: '비전 실적 45EA 등록 (WO-2406-001)', summary: `카메라 판독 45박스 / 기준 48박스. 신뢰도 77.9% — 자동반영 기준(95%) 미달`, payload: vp(VISION[9]), confidence: 77.9, amount: 0, reason: '조명 반사로 상단 박스 경계 불명확', status: '대기', ref_no: VISION[9].event_no },
    { proposal_no: 'AP-D001', created_at: ago(130), source: '문서AI', agent: '문서 AI 판독', action_id: 'sales_order.create', title: '수주 등록: (주)현대정밀 · 기어박스 ASSY 80EA', summary: '이메일 주문서 판독 결과. 처음 주문되는 품목(기어박스 ASSY) → 사람 확인 필요', payload: { partner: '(주)현대정밀', item_code: 'P-1003', item_name: '기어박스 ASSY', spec: 'GB-200', unit: 'EA', order_qty: 80, unit_price: 45000, due_date: ymd(24), doc_ref: 'MAIL-1127-03' }, confidence: 91.0, amount: 3600000, reason: '처음 보는 거래처-품목 조합', status: '대기', ref_no: 'MAIL-1127-03' },
    { proposal_no: 'AP-A001', created_at: ago(160), source: '에이전트', agent: '자재 발주 에이전트', action_id: 'purchase_request.create', title: '발주요청: 베어링 6204 600EA', summary: '기어박스 수주 예정분 + 안전재고(500) 대비 재고 0 → 소진 상태. 리드타임 5일 고려 발주 제안', payload: { partner: '대성머티리얼', item_code: 'M-4005', item_name: '베어링 6204', spec: '6204ZZ', unit: 'EA', qty: 600, unit_price: 3200, due_date: ymd(5) }, confidence: 88.0, amount: 1920000, reason: '금액 100만원 초과 → 승인 필요', status: '대기', ref_no: 'M-4005' },
    { proposal_no: 'AP-E001', created_at: ts(-1, 17, 10), source: '에이전트', agent: '설계변경 전파 에이전트', action_id: 'work_order.hold', title: '작업지시 보류: WO-2406-002 (도면 Rev.C 개정)', summary: 'P-1001 도면 Rev.B → Rev.C 개정 감지(홀 위치 Ø6.8 → Ø7.0). 구버전 기준 대기 작업지시 보류 제안. 생산·구매·외주 공지 대상 3팀', payload: { wo_no: 'WO-2406-002', reason: '도면 Rev.C 개정 — 구버전 작업지시 보류' }, confidence: 96.5, amount: 0, reason: '생산 중단 영향 → 반드시 사람 승인', status: '대기', ref_no: 'DWG-P1001-RevC' },
    // ---- 처리 이력 (승인률·소요시간 지표용)
    { proposal_no: 'AP-V04', created_at: ts(-2, 15, 31), source: '비전', agent: '비전 실적 카운팅', action_id: 'production_result.register', title: '비전 실적 47EA 등록 (WO-2406-001)', summary: '신뢰도 93.8%', payload: vp(VISION[3]), confidence: 93.8, amount: 0, reason: '자동반영 기준 미달', status: '승인', decided_by: '박생산', decided_at: ts(-2, 15, 48), ref_no: VISION[3].event_no },
    { proposal_no: 'AP-V06', created_at: ts(-1, 11, 46), source: '비전', agent: '비전 실적 카운팅', action_id: 'production_result.register', title: '비전 실적 44EA 등록 (WO-2406-001)', summary: '신뢰도 72.5%', payload: vp(VISION[5]), confidence: 72.5, amount: 0, reason: '자동반영 기준 미달', status: '반려', decided_by: '박생산', decided_at: ts(-1, 12, 30), decision_note: '실물 확인 결과 48박스 — 수기 정정 등록', ref_no: VISION[5].event_no },
    { proposal_no: 'AP-D000', created_at: ts(-4, 9, 12), source: '문서AI', agent: '문서 AI 판독', action_id: 'sales_order.create', title: '수주 등록: 삼우테크 · 커버 하우징 300EA', summary: '팩스 주문서 판독', payload: { partner: '삼우테크', item_code: 'P-1002', item_name: '커버 하우징', spec: 'Ø95 H40', unit: 'EA', order_qty: 300, unit_price: 18500, due_date: ymd(14), doc_ref: 'FAX-1123-01' }, confidence: 94.0, amount: 5550000, reason: '금액 기준 초과', status: '승인', decided_by: '이영업', decided_at: ts(-4, 9, 40), ref_no: 'FAX-1123-01' },
    { proposal_no: 'AP-A000', created_at: ts(-5, 7, 30), source: '에이전트', agent: '자재 발주 에이전트', action_id: 'purchase_request.create', title: '발주요청: 볼트 M6x20 5,000EA', summary: '안전재고 1,000 대비 부족 예상', payload: { partner: '대성머티리얼', item_code: 'M-4001', item_name: '볼트 M6x20', spec: 'M6x20', unit: 'EA', qty: 5000, unit_price: 80, due_date: ymd(-3) }, confidence: 90.0, amount: 400000, reason: '', status: '승인', decided_by: '정자재', decided_at: ts(-5, 8, 5), ref_no: 'M-4001' },
    { proposal_no: 'AP-C000', created_at: ts(-3, 18, 0), source: '에이전트', agent: '원가 감시 에이전트', action_id: 'cost.review_request', title: '원가 검토요청: WO-2405-001 재료비 +43%', summary: 'BOM 표준 대비 판재 투입 과다', payload: { wo_no: 'WO-2405-001', item_code: 'P-1001', item_name: '브라켓 ASSY', variance_pct: 42.9, margin_pct: 55.0, note: '판재 투입 34장(표준 24장)' }, confidence: 85.0, amount: 0, reason: '', status: '승인', decided_by: '관리자', decided_at: ts(-3, 18, 40), ref_no: 'WO-2405-001' },
    { proposal_no: 'AP-A00X', created_at: ts(-6, 7, 30), source: '에이전트', agent: '자재 발주 에이전트', action_id: 'purchase_request.create', title: '발주요청: 절삭유 40EA', summary: '소비 추세 기반', payload: { partner: '대성머티리얼', item_code: 'M-5001', item_name: '절삭유', spec: '20L', unit: 'EA', qty: 40, unit_price: 55000, due_date: ymd(-1) }, confidence: 70.0, amount: 2200000, reason: '', status: '반려', decided_by: '정자재', decided_at: ts(-6, 9, 0), decision_note: '재고실사 결과 여유 있음 — 소비추세 과대추정', ref_no: 'M-5001' },
  ],
  audit_logs: [
    { log_no: 'AL-0001', log_time: ts(-6, 9, 0), actor_type: '사용자', actor: '정자재', action_id: 'purchase_request.create', action_label: '자재 발주요청', object: '자재', target: 'M-5001', result: '반려', message: '재고실사 결과 여유 있음', approved_by: '', proposal_no: 'AP-A00X' },
    { log_no: 'AL-0002', log_time: ts(-5, 8, 5), actor_type: '사용자', actor: '정자재', action_id: 'purchase_request.create', action_label: '자재 발주요청', object: '자재', target: 'M-4001', result: '성공', message: '발주요청 등록(승인)', approved_by: '정자재', proposal_no: 'AP-A000' },
    { log_no: 'AL-0003', log_time: ts(-4, 9, 40), actor_type: '사용자', actor: '이영업', action_id: 'sales_order.create', action_label: '수주 등록', object: '수주', target: 'FAX-1123-01', result: '성공', message: '문서AI 제안 승인 → 수주 등록', approved_by: '이영업', proposal_no: 'AP-D000' },
    { log_no: 'AL-0004', log_time: ts(-3, 9, 41), actor_type: 'AI 에이전트', actor: '비전 실적 카운팅', action_id: 'production_result.register', action_label: '생산실적 등록', object: '생산실적', target: 'WO-2406-001', result: '성공', message: '신뢰도 99.1% 자동반영', approved_by: '자동반영 정책', proposal_no: '' },
    { log_no: 'AL-0005', log_time: ts(-3, 10, 2), actor_type: '외부연동', actor: '더존 ERP 커넥터', action_id: 'inventory.read', action_label: '재고 조회', object: '자재', target: '전체', result: '성공', message: '17건 조회', approved_by: '', connection: 'CONN-ERP' },
    { log_no: 'AL-0006', log_time: ts(-3, 10, 3), actor_type: '외부연동', actor: '더존 ERP 커넥터', action_id: 'production_result.register', action_label: '생산실적 등록', object: '생산실적', target: '-', result: '차단', message: '연결 권한표에 없는 액션 (조회 전용 연결)', approved_by: '', connection: 'CONN-ERP' },
    { log_no: 'AL-0007', log_time: ts(-3, 18, 40), actor_type: '사용자', actor: '관리자', action_id: 'cost.review_request', action_label: '원가 검토요청', object: '원가', target: 'WO-2405-001', result: '성공', message: '구매·생산팀 검토 요청 발송', approved_by: '관리자', proposal_no: 'AP-C000' },
    { log_no: 'AL-0008', log_time: ts(-2, 10, 6), actor_type: 'AI 에이전트', actor: '비전 실적 카운팅', action_id: 'production_result.register', action_label: '생산실적 등록', object: '생산실적', target: 'WO-2406-001', result: '성공', message: '신뢰도 98.6% 자동반영', approved_by: '자동반영 정책' },
    { log_no: 'AL-0009', log_time: ts(-2, 15, 48), actor_type: '사용자', actor: '박생산', action_id: 'production_result.register', action_label: '생산실적 등록', object: '생산실적', target: 'WO-2406-001', result: '성공', message: '비전 제안 승인(47EA)', approved_by: '박생산', proposal_no: 'AP-V04' },
    { log_no: 'AL-0010', log_time: ts(-1, 12, 30), actor_type: '사용자', actor: '박생산', action_id: 'production_result.register', action_label: '생산실적 등록', object: '생산실적', target: 'WO-2406-001', result: '반려', message: '실물 확인 결과 48박스 — 수기 정정 등록', approved_by: '', proposal_no: 'AP-V06' },
    { log_no: 'AL-0011', log_time: ts(-1, 20, 2), actor_type: '사용자', actor: '박생산', action_id: 'shift.handover', action_label: '교대 인수 확인', object: '교대', target: `${ymd(-1)} 주간`, result: '성공', message: '야간조 인수 확인', approved_by: '' },
    { log_no: 'AL-0012', log_time: ago(160), actor_type: 'AI 에이전트', actor: '자재 발주 에이전트', action_id: 'purchase_request.create', action_label: '자재 발주요청', object: '자재', target: 'M-4005', result: '제안', message: '검수 큐 등록 (금액 기준 초과)', approved_by: '', proposal_no: 'AP-A001' },
    { log_no: 'AL-0013', log_time: ago(130), actor_type: 'AI 에이전트', actor: '문서 AI 판독', action_id: 'sales_order.create', action_label: '수주 등록', object: '수주', target: 'MAIL-1127-03', result: '제안', message: '검수 큐 등록 (처음 보는 조합)', approved_by: '', proposal_no: 'AP-D001' },
    { log_no: 'AL-0014', log_time: plus1(VISION[7].event_time), actor_type: 'AI 에이전트', actor: '비전 실적 카운팅', action_id: 'production_result.register', action_label: '생산실적 등록', object: '생산실적', target: 'WO-2406-001', result: '성공', message: '신뢰도 98.8% 자동반영', approved_by: '자동반영 정책' },
    { log_no: 'AL-0015', log_time: plus1(VISION[8].event_time), actor_type: 'AI 에이전트', actor: '비전 실적 카운팅', action_id: 'production_result.register', action_label: '생산실적 등록', object: '생산실적', target: 'WO-2406-001', result: '제안', message: '검수 큐 등록 (신뢰도 81.2%)', approved_by: '', proposal_no: 'AP-V09' },
    { log_no: 'AL-0016', log_time: ago(40), actor_type: '외부연동', actor: '외부 AI 에이전트(MCP)', action_id: 'work_order.read', action_label: '작업지시 조회', object: '작업지시', target: '작업중', result: '성공', message: '1건 조회', approved_by: '', connection: 'CONN-MCP' },
  ],
  integration_connections: [
    { code: 'CONN-ERP', name: '더존 ERP 커넥터', conn_type: 'ERP', endpoint: 'iCUBE API (사내망)', auth: '비밀금고 주입', allowed_actions: ['inventory.read', 'production.read'], status: '연결됨', last_sync: ago(180), remark: '회계·재고 동기화. 쓰기 불가(조회 전용)' },
    { code: 'CONN-MCP', name: '외부 AI 에이전트(MCP)', conn_type: 'MCP', endpoint: 'mcp://mes/tools', auth: '에이전트 전용 서비스계정', allowed_actions: ['work_order.read', 'production.read', 'inventory.read'], status: '연결됨', last_sync: ago(40), remark: '쓰기는 검수 큐 제안만 허용' },
    { code: 'CONN-VISION', name: '포장라인 비전 카메라', conn_type: '비전', endpoint: 'CAM-PKG-01 (RTSP)', auth: '디바이스 인증서', allowed_actions: ['production_result.register'], status: '연결됨', last_sync: ago(25), remark: '신뢰도 95% 이상만 자동반영' },
    { code: 'CONN-EDGE', name: '엣지 게이트웨이 #1', conn_type: '엣지', endpoint: 'OPC UA / Modbus / PLC', auth: '디바이스 인증서', allowed_actions: ['equipment_event.register'], status: '연결됨', last_sync: ago(45), remark: '네트워크 단절 시 저장 후 전송(store-and-forward)' },
    { code: 'CONN-GOV', name: '스마트공장 사업관리시스템', conn_type: '공공', endpoint: 'smart-factory.kr (로그 연동)', auth: '공급기업 API 키(금고)', allowed_actions: ['gov_log.submit'], status: '미연결', last_sync: '', remark: '완료 후 3년간 솔루션 로그 제출 의무' },
  ],
};
