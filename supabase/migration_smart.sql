-- =====================================================================
-- AX 스마트공장 모듈 마이그레이션
-- ---------------------------------------------------------------------
-- 설비 자동수집·OEE / 비전 실적 / 문서 AI / AI 검수 큐 / 감사 로그 / 연동 권한표
-- 실행 전에는 앱이 이 테이블들만 브라우저 샘플 데이터로 대체 표시합니다.
-- 실행 후 각 화면의 [샘플 데이터 생성] 버튼으로 예시 데이터를 넣을 수 있습니다.
-- 실행: Supabase 대시보드 > SQL Editor 에 붙여넣고 실행 (재실행 안전)
-- =====================================================================

-- 생산실적 출처(수기/설비/비전) · 자동수집 신뢰도
alter table production_results add column if not exists source text default '수기';
alter table production_results add column if not exists confidence numeric;

-- 설비 상태 구간 (엣지 게이트웨이/센서 자동 수집)
create table if not exists equipment_events (
  id              uuid primary key default uuid_generate_v4(),
  event_no        text unique,
  equipment_code  text,
  equipment_name  text,
  source          text,                 -- 엣지게이트웨이(PLC/OPC UA/Modbus) / 전류센서(노후설비)
  ideal_cycle_sec numeric default 60,   -- 이상 사이클타임(초/EA) — OEE 성능 산출
  state           text,                 -- 가동 / 정지 / 계획정지
  start_time      timestamp,
  end_time        timestamp,
  duration_min    numeric default 0,
  count           numeric default 0,    -- 구간 생산수량(카운터)
  defect_count    numeric default 0,
  reason          text,                 -- 정지 사유 (현장 확인 입력)
  wo_no           text,
  item_code       text,
  item_name       text,
  reflected       boolean default false,-- 생산실적 반영 여부
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);
create index if not exists idx_equipment_events_eq on equipment_events(equipment_code, start_time);

-- 비전 실적 카운팅
create table if not exists vision_events (
  id           uuid primary key default uuid_generate_v4(),
  event_no     text unique,
  event_time   timestamp,
  camera       text,
  location     text,
  wo_no        text,
  item_code    text,
  item_name    text,
  count        numeric default 0,
  expected     numeric default 0,
  confidence   numeric,
  uncertain    integer default 0,
  status       text,                    -- 자동반영 / 검수대기 / 승인 / 반려
  note         text,
  proposal_no  text,
  result_no    text,
  created_at   timestamptz default now(),
  updated_at   timestamptz default now()
);

-- AI 제안 (검수 큐)
create table if not exists ai_proposals (
  id            uuid primary key default uuid_generate_v4(),
  proposal_no   text unique,
  source        text,                   -- 비전 / 설비 / 문서AI / 에이전트
  agent         text,
  action_id     text,                   -- 업무 액션 ID (js/lib/actions.js)
  title         text,
  summary       text,
  payload       jsonb,
  confidence    numeric,
  amount        numeric default 0,
  reason        text,                   -- 검수 사유
  status        text default '대기',    -- 대기 / 자동반영 / 승인 / 반려 / 실패
  decided_by    text,
  decided_at    timestamp,
  decision_note text,
  ref_no        text,
  created_at    timestamptz default now(),
  updated_at    timestamptz default now()
);
create index if not exists idx_ai_proposals_status on ai_proposals(status);

-- 감사 로그 (추가 전용)
create table if not exists audit_logs (
  id            uuid primary key default uuid_generate_v4(),
  log_no        text,
  log_time      timestamp default now(),
  actor_type    text,                   -- 사용자 / AI 에이전트 / 외부연동 / 시스템
  actor         text,
  action_id     text,
  action_label  text,
  object        text,
  target        text,
  result        text,                   -- 실행요청 / 성공 / 실패 / 차단 / 제안 / 반려 / 정지
  message       text,
  approved_by   text,
  connection    text,
  proposal_no   text,
  created_at    timestamptz default now(),
  updated_at    timestamptz default now()
);
create index if not exists idx_audit_logs_time on audit_logs(log_time);

-- 연동 권한표
create table if not exists integration_connections (
  id              uuid primary key default uuid_generate_v4(),
  code            text unique,
  name            text,
  conn_type       text,                 -- ERP / MCP / 비전 / 엣지 / 공공
  endpoint        text,
  auth            text,
  allowed_actions jsonb default '[]'::jsonb,
  status          text,
  last_sync       timestamp,
  remark          text,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);

-- updated_at 트리거
do $$
declare t text;
begin
  for t in select unnest(array['equipment_events','vision_events','ai_proposals','audit_logs','integration_connections'])
  loop
    execute format('drop trigger if exists trg_%I_updated on %I;', t, t);
    execute format('create trigger trg_%I_updated before update on %I for each row execute function set_updated_at();', t, t);
  end loop;
end $$;

-- RLS (개발 단계: anon 허용. 감사 로그는 조회·추가만 허용 — 수정·삭제 불가)
do $$
declare t text;
begin
  for t in select unnest(array['equipment_events','vision_events','ai_proposals','integration_connections'])
  loop
    execute format('alter table %I enable row level security;', t);
    execute format('drop policy if exists "allow_all" on %I;', t);
    execute format('create policy "allow_all" on %I for all using (true) with check (true);', t);
  end loop;
end $$;
alter table audit_logs enable row level security;
drop policy if exists "audit_select" on audit_logs;
drop policy if exists "audit_insert" on audit_logs;
create policy "audit_select" on audit_logs for select using (true);
create policy "audit_insert" on audit_logs for insert with check (true);
