-- =====================================================================
--  ODTS — Online Document Tracking System
--  Target : Supabase (PostgreSQL 15+). Everything lives in schema "odts".
--  Run    : once, in Supabase Dashboard → SQL Editor (as postgres).
--  Plan   : works on the Supabase FREE plan (no Storage bucket used —
--           files are kept in the office PC folder or Google Drive).
--  After  : Project Settings → Data API → Exposed schemas → add "odts".
--
--  Design rules
--   • Clients can only READ tables (filtered by RLS). Every state change
--     goes through a SECURITY DEFINER function below, which locks the
--     document row, validates the transition, writes the audit entry and
--     updates the document in ONE transaction.
--   • routing_logs is append-only (UPDATE/DELETE/TRUNCATE blocked) and
--     hash-chained per document, so tampering is detectable.
--   • All API functions return jsonb: {ok:true,...} or
--     {ok:false, code:'...', message:'...'}.
-- =====================================================================
begin;

create extension if not exists pgcrypto with schema extensions;

create schema if not exists odts;
revoke all on schema odts from public, anon;
grant usage on schema odts to authenticated;

-- ---------------------------------------------------------------------
-- 1. Enumerations
-- ---------------------------------------------------------------------
create type odts.user_role      as enum ('admin', 'records_officer', 'division_chief', 'staff');
create type odts.doc_status     as enum ('registered', 'in_transit', 'received', 'under_review',
                                         'returned_for_revision', 'approved', 'completed');
create type odts.priority_level as enum ('low', 'normal', 'high', 'urgent');
create type odts.route_action   as enum ('registered', 'forwarded', 'received', 'recalled',
                                         'status_changed', 'attachment_added');
create type odts.route_purpose  as enum ('for_action', 'for_review', 'for_approval', 'for_signature',
                                         'for_information', 'for_filing', 'return_for_revision');

-- ---------------------------------------------------------------------
-- 2. Reference tables
-- ---------------------------------------------------------------------
create table odts.settings (
  id                boolean primary key default true check (id),      -- single row
  tracking_prefix   text not null default 'DOC' check (tracking_prefix ~ '^[A-Z]{2,8}$'),
  register_roles    odts.user_role[] not null default '{admin,records_officer}',
  pin_max_attempts  smallint not null default 5  check (pin_max_attempts between 3 and 10),
  pin_lock_minutes  smallint not null default 15 check (pin_lock_minutes between 1 and 1440)
);
insert into odts.settings default values;

create table odts.departments (
  id          smallint generated always as identity primary key,
  code        text not null unique check (code ~ '^[A-Z0-9-]{2,15}$'),
  name        text not null unique check (length(trim(name)) between 2 and 150),
  parent_id   smallint references odts.departments(id) on delete restrict,  -- division → office
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  check (parent_id is distinct from id)
);

create table odts.users (
  id              uuid primary key references auth.users(id) on delete restrict, -- deactivate, never delete
  email           text not null,                                  -- copied from the login, for display
  employee_no     text unique,
  full_name       text not null check (length(trim(full_name)) between 2 and 120),
  position_title  text,
  department_id   smallint not null references odts.departments(id) on delete restrict,
  role            odts.user_role not null default 'staff',
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index users_department_idx on odts.users(department_id) where is_active;

-- PINs are kept apart from users so no client grant can ever expose them.
create table odts.user_pins (
  user_id          uuid primary key references odts.users(id) on delete cascade,
  pin_hash         text not null,                       -- bcrypt
  failed_attempts  smallint not null default 0,
  locked_until     timestamptz,
  updated_at       timestamptz not null default now()
);

create table odts.document_types (
  id         smallint generated always as identity primary key,
  code       text not null unique check (code ~ '^[A-Z0-9]{2,10}$'),
  name       text not null unique,
  is_active  boolean not null default true
);

-- Allowed status changes (for odts.update_status). Forward / receive /
-- recall have their own rules inside their functions.
create table odts.status_transitions (
  from_status    odts.doc_status not null,
  to_status      odts.doc_status not null,
  allowed_roles  odts.user_role[] not null default '{admin,records_officer,division_chief,staff}',
  primary key (from_status, to_status),
  check (from_status <> to_status),
  check (to_status not in ('registered', 'in_transit'))
);

create table odts.tracking_counters (
  year     smallint primary key,
  last_no  integer not null default 0
);

-- ---------------------------------------------------------------------
-- 3. Core tables
-- ---------------------------------------------------------------------
create table odts.documents (
  id                    uuid primary key default gen_random_uuid(),
  tracking_no           text not null unique,
  title                 text not null check (length(trim(title)) between 3 and 300),
  subject               text check (length(subject) <= 2000),
  document_type_id      smallint not null references odts.document_types(id),
  origin                text not null check (length(trim(origin)) between 2 and 200), -- sender / origin office
  origin_department_id  smallint references odts.departments(id),                      -- set if internal
  priority              odts.priority_level not null default 'normal',
  status                odts.doc_status not null default 'registered',
  current_holder_id     uuid references odts.users(id),       -- null while in transit
  current_department_id smallint references odts.departments(id),
  open_forward_id       bigint,                               -- FK added below (routing_logs)
  due_date              date,
  registered_by         uuid not null references odts.users(id),
  registered_at         timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  version               integer not null default 1,           -- optimistic-lock token for the UI
  constraint documents_transit_consistency check (
    (status = 'in_transit' and current_holder_id is null and open_forward_id is not null)
    or (status <> 'in_transit' and current_holder_id is not null and open_forward_id is null))
);
create index documents_holder_idx on odts.documents(current_holder_id) where status <> 'completed';
create index documents_dept_idx   on odts.documents(current_department_id, status);
create index documents_reg_idx    on odts.documents(registered_at desc);

create table odts.routing_logs (
  id                  bigint generated always as identity primary key,
  document_id         uuid not null references odts.documents(id) on delete restrict,
  action              odts.route_action not null,
  from_status         odts.doc_status,
  to_status           odts.doc_status not null,
  actor_id            uuid not null references odts.users(id),       -- who performed it
  from_user_id        uuid references odts.users(id),               -- sender
  from_department_id  smallint references odts.departments(id),
  to_user_id          uuid references odts.users(id),               -- receiver
  to_department_id    smallint references odts.departments(id),
  purpose             odts.route_purpose,
  forward_log_id      bigint references odts.routing_logs(id),      -- receipt/recall → its forward row
  remarks             text check (length(remarks) <= 2000),
  ack_method          text check (ack_method in ('pin')),
  ack_hash            text,                                          -- sha256 attestation of the sign-off
  via                 text not null default 'dashboard' check (via in ('dashboard', 'qr_scan', 'system')),
  client_request_id   uuid unique,                                   -- idempotency key from the client
  created_at          timestamptz not null default now(),
  prev_hash           text,
  row_hash            text not null,
  check (action <> 'forwarded' or (to_user_id is not null or to_department_id is not null)),
  check (action not in ('received', 'recalled') or forward_log_id is not null),
  check (action <> 'received' or (ack_method is not null and ack_hash is not null))
);
create index routing_logs_doc_idx     on odts.routing_logs(document_id, id);
create index routing_logs_to_user_idx on odts.routing_logs(to_user_id);
create index routing_logs_to_dept_idx on odts.routing_logs(to_department_id);
-- A forward can be closed exactly once (received OR recalled) — DB-level race guard.
create unique index routing_logs_one_close_per_forward
  on odts.routing_logs(forward_log_id) where action in ('received', 'recalled');

alter table odts.documents
  add constraint documents_open_forward_fk
  foreign key (open_forward_id) references odts.routing_logs(id);

-- Files are NOT uploaded to Supabase (keeps the project on the free plan).
-- Each row points to either a copy saved in the office PC folder
-- (relative path + SHA-256 fingerprint) or a Google Drive / shared link.
create table odts.attachments (
  id             uuid primary key default gen_random_uuid(),
  document_id    uuid not null references odts.documents(id) on delete restrict,
  storage_kind   text not null check (storage_kind in ('pc_folder', 'drive_link')),
  file_name      text not null check (length(file_name) between 1 and 255),
  relative_path  text check (relative_path is null
                            or (length(relative_path) <= 400 and relative_path !~ '(^|/)\.\.(/|$)')),
  external_url   text check (external_url is null
                            or (length(external_url) <= 1000 and external_url ~ '^https://[^\s<>"]+$')),
  size_bytes     bigint check (size_bytes is null or size_bytes >= 0),
  sha256         text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  uploaded_by    uuid not null references odts.users(id),
  uploaded_at    timestamptz not null default now(),
  check ((storage_kind = 'pc_folder'  and relative_path is not null and sha256 is not null)
      or (storage_kind = 'drive_link' and external_url  is not null))
);
create unique index attachments_no_dup_file on odts.attachments(document_id, sha256) where sha256 is not null;
create unique index attachments_no_dup_link on odts.attachments(document_id, external_url) where external_url is not null;

-- ---------------------------------------------------------------------
-- 4. Audit trail protection: append-only + per-document hash chain
-- ---------------------------------------------------------------------
create function odts.tg_routing_logs_chain() returns trigger
language plpgsql set search_path = '' as $$
begin
  select r.row_hash into new.prev_hash
    from odts.routing_logs r
   where r.document_id = new.document_id
   order by r.id desc limit 1;

  new.row_hash := encode(extensions.digest(concat_ws('|',
      coalesce(new.prev_hash, 'GENESIS'), new.id, new.document_id, new.action, new.from_status,
      new.to_status, new.actor_id, new.from_user_id, new.from_department_id, new.to_user_id,
      new.to_department_id, new.purpose, new.forward_log_id, new.remarks, new.ack_hash,
      new.via, to_char(new.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')),
    'sha256'), 'hex');
  return new;
end $$;

create trigger routing_logs_chain before insert on odts.routing_logs
  for each row execute function odts.tg_routing_logs_chain();

create function odts.tg_block_mutation() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'routing_logs is append-only (% blocked)', tg_op using errcode = '42501';
end $$;

create trigger routing_logs_no_update before update or delete on odts.routing_logs
  for each row execute function odts.tg_block_mutation();
create trigger routing_logs_no_truncate before truncate on odts.routing_logs
  for each statement execute function odts.tg_block_mutation();

create function odts.tg_touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin new.updated_at := now(); return new; end $$;
create trigger users_touch before update on odts.users
  for each row execute function odts.tg_touch_updated_at();

-- ---------------------------------------------------------------------
-- 5. Access helpers (used by RLS and the API functions)
-- ---------------------------------------------------------------------
create function odts.my_role() returns odts.user_role
language sql stable security definer set search_path = '' as $$
  select u.role from odts.users u where u.id = auth.uid() and u.is_active
$$;

create function odts.can_view(p_document_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  with me as (select u.id, u.department_id, u.role from odts.users u
               where u.id = auth.uid() and u.is_active)
  select exists (select 1 from me where me.role in ('admin', 'records_officer'))
      or exists (select 1 from odts.documents d, me
                  where d.id = p_document_id
                    and (d.current_holder_id = me.id or d.registered_by = me.id
                         or d.current_department_id = me.department_id
                         or d.origin_department_id = me.department_id))
      or exists (select 1 from odts.routing_logs r, me
                  where r.document_id = p_document_id
                    and (me.id in (r.actor_id, r.from_user_id, r.to_user_id)
                         or me.department_id in (r.from_department_id, r.to_department_id)))
$$;

create function odts.can_attach(p_document_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from odts.documents d join odts.users u on u.id = auth.uid() and u.is_active
     where d.id = p_document_id and d.status <> 'completed'
       and (d.current_holder_id = u.id or d.registered_by = u.id or u.role in ('admin', 'records_officer')))
$$;

create function odts.err(p_code text, p_message text) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('ok', false, 'code', p_code, 'message', p_message)
$$;

-- ---------------------------------------------------------------------
-- 6. API: register a document
--    POST /rest/v1/rpc/register_document   (header: Content-Profile: odts)
-- ---------------------------------------------------------------------
create function odts.register_document(
  p_title                text,
  p_document_type_id     smallint,
  p_origin               text,
  p_subject              text default null,
  p_priority             odts.priority_level default 'normal',
  p_origin_department_id smallint default null,
  p_due_date             date default null,
  p_remarks              text default null,
  p_client_request_id    uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me    odts.users;
  v_set   odts.settings;
  v_year  smallint := extract(year from (now() at time zone 'Asia/Manila'))::smallint;
  v_no    integer;
  v_trk   text;
  v_doc   uuid;
  v_prev  record;
begin
  select * into v_me from odts.users where id = auth.uid() and is_active;
  if not found then return odts.err('not_member', 'Your account has no ODTS access.'); end if;

  select * into v_set from odts.settings;
  if not (v_me.role = any (v_set.register_roles)) then
    return odts.err('forbidden', 'Your role cannot register documents.');
  end if;

  if p_client_request_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_client_request_id::text, 0));
    select r.document_id, d.tracking_no into v_prev
      from odts.routing_logs r join odts.documents d on d.id = r.document_id
     where r.client_request_id = p_client_request_id;
    if found then
      return jsonb_build_object('ok', true, 'replayed', true,
                                'document_id', v_prev.document_id, 'tracking_no', v_prev.tracking_no);
    end if;
  end if;

  if not exists (select 1 from odts.document_types where id = p_document_type_id and is_active) then
    return odts.err('invalid_type', 'Unknown or inactive document type.');
  end if;

  -- Gap-free, race-safe counter: the upsert row-locks this year's counter.
  insert into odts.tracking_counters as c (year, last_no) values (v_year, 1)
  on conflict (year) do update set last_no = c.last_no + 1
  returning last_no into v_no;

  v_trk := format('%s-%s-%s', v_set.tracking_prefix, v_year,
                  case when v_no < 10000 then lpad(v_no::text, 4, '0') else v_no::text end);

  insert into odts.documents (tracking_no, title, subject, document_type_id, origin,
         origin_department_id, priority, status, current_holder_id, current_department_id,
         due_date, registered_by)
  values (v_trk, trim(p_title), nullif(trim(p_subject), ''), p_document_type_id, trim(p_origin),
         p_origin_department_id, coalesce(p_priority, 'normal'), 'registered', v_me.id,
         v_me.department_id, p_due_date, v_me.id)
  returning id into v_doc;

  insert into odts.routing_logs (document_id, action, from_status, to_status, actor_id,
         to_user_id, to_department_id, remarks, client_request_id)
  values (v_doc, 'registered', null, 'registered', v_me.id, v_me.id, v_me.department_id,
         nullif(trim(p_remarks), ''), p_client_request_id);

  return jsonb_build_object('ok', true, 'document_id', v_doc, 'tracking_no', v_trk, 'version', 1);
exception
  when check_violation then
    return odts.err('invalid_input', 'Check the title (3–300 chars) and origin (2–200 chars).');
end $$;

-- ---------------------------------------------------------------------
-- 7. API: forward (dispatch) → status "in_transit"
-- ---------------------------------------------------------------------
create function odts.forward_document(
  p_document_id        uuid,
  p_expected_version   integer,
  p_to_user_id         uuid default null,
  p_to_department_id   smallint default null,
  p_purpose            odts.route_purpose default 'for_action',
  p_remarks            text default null,
  p_client_request_id  uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me    odts.users;
  v_doc   odts.documents;
  v_to    odts.users;
  v_dept  smallint := p_to_department_id;
  v_log   bigint;
begin
  select * into v_me from odts.users where id = auth.uid() and is_active;
  if not found then return odts.err('not_member', 'Your account has no ODTS access.'); end if;

  if p_client_request_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_client_request_id::text, 0));
    select id into v_log from odts.routing_logs where client_request_id = p_client_request_id;
    if found then return jsonb_build_object('ok', true, 'replayed', true, 'log_id', v_log); end if;
  end if;

  -- Serialize every state change on this document.
  select * into v_doc from odts.documents where id = p_document_id for update;
  if not found or not odts.can_view(p_document_id) then
    return odts.err('not_found', 'Document not found.');
  end if;

  if v_doc.status = 'in_transit' then return odts.err('in_transit', 'Document is already in transit.'); end if;
  if v_doc.status = 'completed'  then return odts.err('closed', 'Document is already completed.'); end if;
  if v_doc.current_holder_id <> v_me.id and v_me.role <> 'admin' then
    return odts.err('not_holder', 'Only the current holder can forward this document.');
  end if;
  if p_expected_version is distinct from v_doc.version then
    return odts.err('stale', 'Document changed since you opened it. Refresh and try again.');
  end if;

  if p_to_user_id is null and p_to_department_id is null then
    return odts.err('no_recipient', 'Choose a receiving office or person.');
  end if;
  if p_to_user_id is not null then
    select * into v_to from odts.users where id = p_to_user_id and is_active;
    if not found then return odts.err('bad_recipient', 'Recipient is not an active ODTS user.'); end if;
    if v_to.id = v_doc.current_holder_id then
      return odts.err('bad_recipient', 'Cannot forward a document to its current holder.');
    end if;
    if p_to_department_id is not null and p_to_department_id <> v_to.department_id then
      return odts.err('bad_recipient', 'Recipient does not belong to the selected office.');
    end if;
    v_dept := v_to.department_id;
  elsif not exists (select 1 from odts.departments where id = p_to_department_id and is_active) then
    return odts.err('bad_recipient', 'Receiving office not found or inactive.');
  end if;

  insert into odts.routing_logs (document_id, action, from_status, to_status, actor_id,
         from_user_id, from_department_id, to_user_id, to_department_id, purpose, remarks,
         client_request_id)
  values (v_doc.id, 'forwarded', v_doc.status, 'in_transit', v_me.id,
         v_doc.current_holder_id, v_doc.current_department_id, p_to_user_id, v_dept,
         coalesce(p_purpose, 'for_action'), nullif(trim(p_remarks), ''), p_client_request_id)
  returning id into v_log;

  update odts.documents
     set status = 'in_transit', current_holder_id = null, current_department_id = v_dept,
         open_forward_id = v_log, version = version + 1, updated_at = now()
   where id = v_doc.id;

  return jsonb_build_object('ok', true, 'log_id', v_log, 'status', 'in_transit',
                            'version', v_doc.version + 1);
end $$;

-- ---------------------------------------------------------------------
-- 8. API: receive with PIN sign-off (dashboard button or QR scan)
--    Business failures RETURN (not raise) so the failed-PIN counter commits.
-- ---------------------------------------------------------------------
create function odts.receive_document(
  p_tracking_no        text,
  p_pin                text,
  p_remarks            text default null,
  p_via                text default 'dashboard',
  p_client_request_id  uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me     odts.users;
  v_set    odts.settings;
  v_pin    odts.user_pins;
  v_doc    odts.documents;
  v_fwd    odts.routing_logs;
  v_last   record;
  v_status odts.doc_status;
  v_ack    text;
  v_log    bigint;
  v_at     timestamptz := now();
begin
  select * into v_me from odts.users where id = auth.uid() and is_active;
  if not found then return odts.err('not_member', 'Your account has no ODTS access.'); end if;
  select * into v_set from odts.settings;

  if p_client_request_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_client_request_id::text, 0));
    select id into v_log from odts.routing_logs where client_request_id = p_client_request_id;
    if found then return jsonb_build_object('ok', true, 'replayed', true, 'log_id', v_log); end if;
  end if;

  -- (a) PIN verification with lockout
  select * into v_pin from odts.user_pins where user_id = v_me.id for update;
  if not found then return odts.err('pin_not_set', 'Set your ODTS PIN first.'); end if;
  if v_pin.locked_until is not null and v_pin.locked_until > v_at then
    return odts.err('pin_locked', format('Too many wrong PINs. Try again after %s.',
                    to_char(v_pin.locked_until at time zone 'Asia/Manila', 'HH12:MI AM')));
  end if;
  if p_pin is null or extensions.crypt(p_pin, v_pin.pin_hash) <> v_pin.pin_hash then
    if v_pin.failed_attempts + 1 >= v_set.pin_max_attempts then
      update odts.user_pins set failed_attempts = 0, updated_at = v_at,
             locked_until = v_at + make_interval(mins => v_set.pin_lock_minutes)
       where user_id = v_me.id;
      return odts.err('pin_locked', format('Wrong PIN. Locked for %s minutes.', v_set.pin_lock_minutes));
    end if;
    update odts.user_pins set failed_attempts = failed_attempts + 1, updated_at = v_at
     where user_id = v_me.id;
    return odts.err('pin_invalid', format('Wrong PIN. %s attempt(s) left.',
                    v_set.pin_max_attempts - v_pin.failed_attempts - 1));
  end if;
  if v_pin.failed_attempts > 0 or v_pin.locked_until is not null then
    update odts.user_pins set failed_attempts = 0, locked_until = null, updated_at = v_at
     where user_id = v_me.id;
  end if;

  -- (b) Lock the document. A second receiver waits here, then sees the new state.
  select * into v_doc from odts.documents
   where tracking_no = upper(trim(p_tracking_no)) for update;
  if not found then return odts.err('not_found', 'Tracking number not found.'); end if;

  if v_doc.status <> 'in_transit' then
    select u.full_name, r.created_at into v_last
      from odts.routing_logs r join odts.users u on u.id = r.actor_id
     where r.document_id = v_doc.id and r.action = 'received'
     order by r.id desc limit 1;
    if found then
      return odts.err('already_received', format('Already received by %s on %s.', v_last.full_name,
                      to_char(v_last.created_at at time zone 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM')));
    end if;
    return odts.err('not_in_transit', 'This document is not in transit.');
  end if;

  select * into v_fwd from odts.routing_logs where id = v_doc.open_forward_id;
  -- NULL-safe: named person, or anyone in the office when no person was named.
  if not (v_fwd.to_user_id is not distinct from v_me.id
          or (v_fwd.to_user_id is null and v_fwd.to_department_id is not distinct from v_me.department_id)) then
    return odts.err('not_recipient', 'This document was not routed to you or your office.');
  end if;

  v_status := case when v_fwd.purpose = 'return_for_revision'
                   then 'returned_for_revision' else 'received' end::odts.doc_status;

  -- Attestation: binds who signed, which hop, and when (PIN-verified).
  v_ack := encode(extensions.digest(concat_ws('|', 'PIN-ACK', v_me.id, v_doc.id, v_fwd.id,
             to_char(v_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'sha256'), 'hex');

  insert into odts.routing_logs (document_id, action, from_status, to_status, actor_id,
         from_user_id, from_department_id, to_user_id, to_department_id, purpose,
         forward_log_id, remarks, ack_method, ack_hash, via, client_request_id, created_at)
  values (v_doc.id, 'received', 'in_transit', v_status, v_me.id,
         v_fwd.from_user_id, v_fwd.from_department_id, v_me.id, v_me.department_id, v_fwd.purpose,
         v_fwd.id, nullif(trim(p_remarks), ''), 'pin', v_ack,
         case when p_via in ('dashboard', 'qr_scan') then p_via else 'dashboard' end,
         p_client_request_id, v_at)
  returning id into v_log;

  update odts.documents
     set status = v_status, current_holder_id = v_me.id, current_department_id = v_me.department_id,
         open_forward_id = null, version = version + 1, updated_at = v_at
   where id = v_doc.id;

  return jsonb_build_object('ok', true, 'log_id', v_log, 'document_id', v_doc.id,
                            'tracking_no', v_doc.tracking_no, 'status', v_status,
                            'received_at', v_at, 'ack_hash', v_ack, 'version', v_doc.version + 1);
end $$;

-- ---------------------------------------------------------------------
-- 9. API: recall a forward that has not been received yet
-- ---------------------------------------------------------------------
create function odts.recall_document(
  p_document_id uuid, p_remarks text default null, p_client_request_id uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me  odts.users;
  v_doc odts.documents;
  v_fwd odts.routing_logs;
  v_log bigint;
begin
  select * into v_me from odts.users where id = auth.uid() and is_active;
  if not found then return odts.err('not_member', 'Your account has no ODTS access.'); end if;

  if p_client_request_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_client_request_id::text, 0));
    select id into v_log from odts.routing_logs where client_request_id = p_client_request_id;
    if found then return jsonb_build_object('ok', true, 'replayed', true, 'log_id', v_log); end if;
  end if;

  select * into v_doc from odts.documents where id = p_document_id for update;
  if not found or not odts.can_view(p_document_id) then return odts.err('not_found', 'Document not found.'); end if;
  if v_doc.status <> 'in_transit' then return odts.err('not_in_transit', 'Only documents in transit can be recalled.'); end if;

  select * into v_fwd from odts.routing_logs where id = v_doc.open_forward_id;
  if v_me.id is distinct from v_fwd.from_user_id and v_me.id is distinct from v_fwd.actor_id
     and v_me.role <> 'admin' then
    return odts.err('forbidden', 'Only the sender can recall this document.');
  end if;

  insert into odts.routing_logs (document_id, action, from_status, to_status, actor_id,
         from_user_id, from_department_id, to_user_id, to_department_id, forward_log_id,
         remarks, client_request_id)
  values (v_doc.id, 'recalled', 'in_transit', v_fwd.from_status, v_me.id,
         v_fwd.to_user_id, v_fwd.to_department_id, v_fwd.from_user_id, v_fwd.from_department_id,
         v_fwd.id, nullif(trim(p_remarks), ''), p_client_request_id)
  returning id into v_log;

  update odts.documents
     set status = v_fwd.from_status, current_holder_id = v_fwd.from_user_id,
         current_department_id = v_fwd.from_department_id, open_forward_id = null,
         version = version + 1, updated_at = now()
   where id = v_doc.id;

  return jsonb_build_object('ok', true, 'log_id', v_log, 'status', v_fwd.from_status,
                            'version', v_doc.version + 1);
end $$;

-- ---------------------------------------------------------------------
-- 10. API: holder changes status (Under Review, Approved, Completed, …)
-- ---------------------------------------------------------------------
create function odts.update_status(
  p_document_id uuid, p_expected_version integer, p_to_status odts.doc_status,
  p_remarks text default null, p_client_request_id uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me    odts.users;
  v_doc   odts.documents;
  v_roles odts.user_role[];
  v_log   bigint;
begin
  select * into v_me from odts.users where id = auth.uid() and is_active;
  if not found then return odts.err('not_member', 'Your account has no ODTS access.'); end if;

  if p_client_request_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_client_request_id::text, 0));
    select id into v_log from odts.routing_logs where client_request_id = p_client_request_id;
    if found then return jsonb_build_object('ok', true, 'replayed', true, 'log_id', v_log); end if;
  end if;

  select * into v_doc from odts.documents where id = p_document_id for update;
  if not found or not odts.can_view(p_document_id) then return odts.err('not_found', 'Document not found.'); end if;
  if v_doc.status = 'in_transit' then return odts.err('in_transit', 'Receive the document first.'); end if;
  if v_doc.current_holder_id <> v_me.id and v_me.role <> 'admin' then
    return odts.err('not_holder', 'Only the current holder can change the status.');
  end if;
  if p_expected_version is distinct from v_doc.version then
    return odts.err('stale', 'Document changed since you opened it. Refresh and try again.');
  end if;

  select allowed_roles into v_roles from odts.status_transitions
   where from_status = v_doc.status and to_status = p_to_status;
  if not found then
    return odts.err('bad_transition', format('Cannot change status from %s to %s.', v_doc.status, p_to_status));
  end if;
  if not (v_me.role = any (v_roles)) then
    return odts.err('forbidden', format('Your role cannot set status to %s.', p_to_status));
  end if;

  insert into odts.routing_logs (document_id, action, from_status, to_status, actor_id,
         to_user_id, to_department_id, remarks, client_request_id)
  values (v_doc.id, 'status_changed', v_doc.status, p_to_status, v_me.id,
         v_doc.current_holder_id, v_doc.current_department_id, nullif(trim(p_remarks), ''),
         p_client_request_id)
  returning id into v_log;

  update odts.documents set status = p_to_status, version = version + 1, updated_at = now()
   where id = v_doc.id;

  return jsonb_build_object('ok', true, 'log_id', v_log, 'status', p_to_status,
                            'version', v_doc.version + 1);
end $$;

-- ---------------------------------------------------------------------
-- 11. API: record an attachment (PC-folder copy or Drive link)
-- ---------------------------------------------------------------------
create function odts.add_attachment(
  p_document_id   uuid,
  p_storage_kind  text,
  p_file_name     text,
  p_relative_path text default null,
  p_external_url  text default null,
  p_size_bytes    bigint default null,
  p_sha256        text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me  odts.users;
  v_doc odts.documents;
  v_id  uuid;
begin
  select * into v_me from odts.users where id = auth.uid() and is_active;
  if not found then return odts.err('not_member', 'Your account has no ODTS access.'); end if;

  select * into v_doc from odts.documents where id = p_document_id for update;
  if not found or not odts.can_attach(p_document_id) then
    return odts.err('forbidden', 'You cannot attach files to this document.');
  end if;
  if p_sha256 is not null and exists (select 1 from odts.attachments
                                       where document_id = p_document_id and sha256 = lower(p_sha256)) then
    return odts.err('duplicate', 'This exact file is already attached.');
  end if;
  if p_external_url is not null and exists (select 1 from odts.attachments
                                       where document_id = p_document_id and external_url = trim(p_external_url)) then
    return odts.err('duplicate', 'This link is already attached.');
  end if;

  insert into odts.attachments (document_id, storage_kind, file_name, relative_path, external_url,
         size_bytes, sha256, uploaded_by)
  values (p_document_id, p_storage_kind, trim(p_file_name), nullif(trim(p_relative_path), ''),
         nullif(trim(p_external_url), ''), p_size_bytes, lower(p_sha256), v_me.id)
  returning id into v_id;

  insert into odts.routing_logs (document_id, action, from_status, to_status, actor_id, remarks, via)
  values (p_document_id, 'attachment_added', v_doc.status, v_doc.status, v_me.id,
          'Attached: ' || left(trim(p_file_name), 200), 'system');

  return jsonb_build_object('ok', true, 'attachment_id', v_id);
exception
  when check_violation then
    return odts.err('invalid_file', 'Give a file name, and a PC-folder path with fingerprint or an https:// link.');
end $$;

-- ---------------------------------------------------------------------
-- 12. API: PIN management and admin user management
-- ---------------------------------------------------------------------
create function odts.set_pin(p_new_pin text, p_current_pin text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_pin odts.user_pins;
begin
  if odts.my_role() is null then return odts.err('not_member', 'Your account has no ODTS access.'); end if;
  if p_new_pin is null or p_new_pin !~ '^[0-9]{6}$' then
    return odts.err('weak_pin', 'PIN must be exactly 6 digits.');
  end if;
  if p_new_pin ~ '^(.)\1{5}$' or p_new_pin in ('123456', '654321', '012345') then
    return odts.err('weak_pin', 'Choose a less predictable PIN.');
  end if;

  select * into v_pin from odts.user_pins where user_id = auth.uid() for update;
  if found then
    if v_pin.locked_until is not null and v_pin.locked_until > now() then
      return odts.err('pin_locked', 'PIN is locked. Try again later.');
    end if;
    if p_current_pin is null or extensions.crypt(p_current_pin, v_pin.pin_hash) <> v_pin.pin_hash then
      return odts.err('pin_invalid', 'Current PIN is wrong.');
    end if;
    update odts.user_pins set pin_hash = extensions.crypt(p_new_pin, extensions.gen_salt('bf', 10)),
           failed_attempts = 0, locked_until = null, updated_at = now()
     where user_id = auth.uid();
  else
    insert into odts.user_pins (user_id, pin_hash)
    values (auth.uid(), extensions.crypt(p_new_pin, extensions.gen_salt('bf', 10)));
  end if;
  return jsonb_build_object('ok', true);
end $$;

create function odts.admin_reset_pin(p_user_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if odts.my_role() is distinct from 'admin' then return odts.err('forbidden', 'Admins only.'); end if;
  delete from odts.user_pins where user_id = p_user_id;
  return jsonb_build_object('ok', true);
end $$;

-- The person must first create a login (Supabase Auth); the admin then
-- links that email to an ODTS profile, office and role.
create function odts.admin_upsert_user(
  p_email text, p_full_name text, p_department_id smallint, p_role odts.user_role,
  p_position_title text default null, p_employee_no text default null, p_is_active boolean default true
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid; v_email text;
begin
  if odts.my_role() is distinct from 'admin' then return odts.err('forbidden', 'Admins only.'); end if;

  select id, email into v_uid, v_email from auth.users where lower(email) = lower(trim(p_email));
  if not found then return odts.err('no_login', 'No login exists for that email yet.'); end if;

  -- Never remove the last active admin.
  if v_uid = auth.uid() and (p_role <> 'admin' or not p_is_active)
     and not exists (select 1 from odts.users where role = 'admin' and is_active and id <> v_uid) then
    return odts.err('last_admin', 'You are the last active admin.');
  end if;

  insert into odts.users (id, email, full_name, department_id, role, position_title, employee_no, is_active)
  values (v_uid, v_email, trim(p_full_name), p_department_id, p_role, p_position_title,
          nullif(trim(p_employee_no), ''), p_is_active)
  on conflict (id) do update
     set email = excluded.email, full_name = excluded.full_name, department_id = excluded.department_id, role = excluded.role,
         position_title = excluded.position_title, employee_no = excluded.employee_no,
         is_active = excluded.is_active;
  return jsonb_build_object('ok', true, 'user_id', v_uid);
exception
  when foreign_key_violation then return odts.err('bad_department', 'Office not found.');
  when unique_violation      then return odts.err('duplicate', 'Employee number already used.');
end $$;

-- Integrity check of a document's audit chain (true = untampered).
create function odts.verify_chain(p_document_id uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare r record; v_prev text := null; v_hash text;
begin
  if not odts.can_view(p_document_id) then return null; end if;
  for r in select * from odts.routing_logs where document_id = p_document_id order by id loop
    v_hash := encode(extensions.digest(concat_ws('|',
        coalesce(v_prev, 'GENESIS'), r.id, r.document_id, r.action, r.from_status, r.to_status,
        r.actor_id, r.from_user_id, r.from_department_id, r.to_user_id, r.to_department_id,
        r.purpose, r.forward_log_id, r.remarks, r.ack_hash, r.via,
        to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'sha256'), 'hex');
    if r.prev_hash is distinct from v_prev or r.row_hash <> v_hash then return false; end if;
    v_prev := r.row_hash;
  end loop;
  return true;
end $$;

-- ---------------------------------------------------------------------
-- 13. Read views (security_invoker → caller's RLS applies)
-- ---------------------------------------------------------------------
-- Timeline with turnaround: time_at_desk runs from when someone took
-- possession (registered/received/recalled) until they forwarded it or
-- the document was completed (or until now if they still hold it).
create view odts.v_timeline with (security_invoker = true) as
select r.id, r.document_id, d.tracking_no, r.action, r.from_status, r.to_status, r.purpose,
       r.created_at,
       r.actor_id,           a.full_name  as actor_name,
       r.from_user_id,       fu.full_name as from_user_name, fd.name as from_department,
       r.to_user_id,         tu.full_name as to_user_name,   td.name as to_department,
       r.from_department_id, r.to_department_id, r.forward_log_id,
       r.remarks, r.via, (r.ack_method is not null) as signed_off, r.ack_hash,
       case when r.action in ('registered', 'received', 'recalled') then
         coalesce((select min(n.created_at) from odts.routing_logs n
                    where n.document_id = r.document_id and n.id > r.id
                      and (n.action = 'forwarded' or (n.action = 'status_changed' and n.to_status = 'completed'))),
                  now()) - r.created_at
       end as time_at_desk,
       case when r.action = 'received' then r.created_at - f.created_at end as transit_time
from odts.routing_logs r
join odts.documents d       on d.id = r.document_id
join odts.users a           on a.id = r.actor_id
left join odts.users fu     on fu.id = r.from_user_id
left join odts.users tu     on tu.id = r.to_user_id
left join odts.departments fd on fd.id = r.from_department_id
left join odts.departments td on td.id = r.to_department_id
left join odts.routing_logs f on f.id = r.forward_log_id;

-- Incoming queue: in transit to me, or to my office with no named person.
create view odts.v_my_incoming with (security_invoker = true) as
select d.id, d.tracking_no, d.title, d.priority, d.due_date, f.created_at as forwarded_at,
       f.purpose, f.remarks, s.full_name as sender_name, d.version
from odts.documents d
join odts.routing_logs f on f.id = d.open_forward_id
join odts.users me on me.id = auth.uid()
left join odts.users s on s.id = f.from_user_id
where d.status = 'in_transit'
  and (f.to_user_id = me.id or (f.to_user_id is null and f.to_department_id = me.department_id));

-- ---------------------------------------------------------------------
-- 14. Row Level Security + grants
-- ---------------------------------------------------------------------
alter table odts.settings           enable row level security;
alter table odts.departments        enable row level security;
alter table odts.users              enable row level security;
alter table odts.user_pins          enable row level security;   -- no policies = no client access
alter table odts.document_types     enable row level security;
alter table odts.status_transitions enable row level security;
alter table odts.tracking_counters  enable row level security;   -- no policies = no client access
alter table odts.documents          enable row level security;
alter table odts.routing_logs       enable row level security;
alter table odts.attachments        enable row level security;

create policy members_read on odts.settings           for select to authenticated using (odts.my_role() is not null);
create policy members_read on odts.departments        for select to authenticated using (odts.my_role() is not null);
create policy members_read on odts.users              for select to authenticated using (odts.my_role() is not null);
create policy members_read on odts.document_types     for select to authenticated using (odts.my_role() is not null);
create policy members_read on odts.status_transitions for select to authenticated using (odts.my_role() is not null);
create policy can_view_read on odts.documents    for select to authenticated using (odts.can_view(id));
create policy can_view_read on odts.routing_logs for select to authenticated using (odts.can_view(document_id));
create policy can_view_read on odts.attachments  for select to authenticated using (odts.can_view(document_id));

create policy admin_insert on odts.departments    for insert to authenticated with check (odts.my_role() = 'admin');
create policy admin_update on odts.departments    for update to authenticated using (odts.my_role() = 'admin') with check (odts.my_role() = 'admin');
create policy admin_insert on odts.document_types for insert to authenticated with check (odts.my_role() = 'admin');
create policy admin_update on odts.document_types for update to authenticated using (odts.my_role() = 'admin') with check (odts.my_role() = 'admin');
create policy admin_update on odts.settings       for update to authenticated using (odts.my_role() = 'admin') with check (odts.my_role() = 'admin');

revoke all on all tables    in schema odts from public, anon, authenticated;
revoke all on all sequences in schema odts from public, anon, authenticated;
grant select on odts.settings, odts.departments, odts.users, odts.document_types, odts.status_transitions,
                odts.documents, odts.routing_logs, odts.attachments, odts.v_timeline, odts.v_my_incoming
  to authenticated;
grant insert, update on odts.departments, odts.document_types to authenticated;
grant update on odts.settings to authenticated;

revoke execute on all functions in schema odts from public, anon;
grant execute on function
  odts.my_role(), odts.can_view(uuid), odts.can_attach(uuid),
  odts.register_document(text, smallint, text, text, odts.priority_level, smallint, date, text, uuid),
  odts.forward_document(uuid, integer, uuid, smallint, odts.route_purpose, text, uuid),
  odts.receive_document(text, text, text, text, uuid),
  odts.recall_document(uuid, text, uuid),
  odts.update_status(uuid, integer, odts.doc_status, text, uuid),
  odts.add_attachment(uuid, text, text, text, text, bigint, text),
  odts.set_pin(text, text), odts.admin_reset_pin(uuid),
  odts.admin_upsert_user(text, text, smallint, odts.user_role, text, text, boolean),
  odts.verify_chain(uuid)
  to authenticated;
alter default privileges in schema odts revoke execute on functions from public;

-- ---------------------------------------------------------------------
-- 15. Seed data (edit to match your office)
-- ---------------------------------------------------------------------
insert into odts.document_types (code, name) values
  ('COMM', 'Communication / Letter'), ('MEMO', 'Memorandum'), ('RPT', 'Report'),
  ('TO', 'Travel Order'), ('IR', 'Inspection Report'), ('RES', 'Resolution'),
  ('DV', 'Disbursement Voucher'), ('OTH', 'Other');

insert into odts.status_transitions (from_status, to_status, allowed_roles) values
  ('registered',            'completed',    '{admin,records_officer}'),
  ('received',              'under_review', '{admin,records_officer,division_chief,staff}'),
  ('received',              'approved',     '{admin,division_chief}'),
  ('received',              'completed',    '{admin,records_officer,division_chief,staff}'),
  ('under_review',          'approved',     '{admin,division_chief}'),
  ('under_review',          'completed',    '{admin,records_officer,division_chief,staff}'),
  ('returned_for_revision', 'under_review', '{admin,records_officer,division_chief,staff}'),
  ('returned_for_revision', 'completed',    '{admin,records_officer,division_chief}'),
  ('approved',              'completed',    '{admin,records_officer,division_chief,staff}'),
  ('completed',             'under_review', '{admin}');          -- admin re-open

commit;

-- =====================================================================
--  FIRST ADMIN (run once, after creating your own login in the app):
--
--  insert into odts.departments (code, name) values ('PBDD', 'Program Beneficiaries Development Division');
--  insert into odts.users (id, email, full_name, department_id, role)
--  select id, email, 'Your Full Name', (select id from odts.departments where code = 'PBDD'), 'admin'
--    from auth.users where email = 'you@example.com';
-- =====================================================================
