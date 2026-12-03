-- =====================================================================
--  ODTS update 01 — typed (outside-ODTS) recipients + DAR Pangasinan offices
--  Run ONCE in Supabase SQL Editor, AFTER odts_schema.sql.
--  Safe for existing data: old audit entries still verify.
--
--  Adds
--   • Forward to anyone by typing a name/office. If it is not a registered
--     ODTS office/user, the document is logged as sent "outside ODTS" and
--     the sender later confirms who received it and when.
--   • Standard DAR Provincial Office units (skipped if already present).
-- =====================================================================
begin;

-- ---------- 1. New columns ----------
alter table odts.routing_logs
  add column to_external          text check (length(trim(to_external)) between 2 and 200),
  add column received_by_name     text check (length(trim(received_by_name)) between 2 and 200),
  add column external_received_at timestamptz;

alter table odts.documents
  add column external_holder text check (length(external_holder) <= 200);

-- Replace the two unnamed checks that assumed every receipt is PIN-signed
-- and every forward goes to a registered office/user.
do $$
declare c record;
begin
  for c in select conname from pg_constraint
            where conrelid = 'odts.routing_logs'::regclass and contype = 'c'
              and (pg_get_constraintdef(oid) like '%''forwarded''%'
                   or pg_get_constraintdef(oid) like '%ack_method%')
  loop
    execute format('alter table odts.routing_logs drop constraint %I', c.conname);
  end loop;
end $$;

alter table odts.routing_logs
  add constraint routing_logs_ack_method_valid check (ack_method in ('pin', 'manual')),
  add constraint routing_logs_forward_has_recipient check (
    action <> 'forwarded' or to_user_id is not null or to_department_id is not null or to_external is not null),
  add constraint routing_logs_receipt_acknowledged check (
    action <> 'received' or (ack_method is not null and ack_hash is not null)),
  add constraint routing_logs_manual_receipt_named check (
    ack_method is distinct from 'manual' or received_by_name is not null);

-- ---------- 2. Hash chain: new fields appended (NULLs are skipped by
-- concat_ws, so entries written before this update hash exactly as before)
create or replace function odts.tg_routing_logs_chain() returns trigger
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
      new.via, to_char(new.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
      new.to_external, new.received_by_name,
      to_char(new.external_received_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')),
    'sha256'), 'hex');
  return new;
end $$;

create or replace function odts.verify_chain(p_document_id uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare r record; v_prev text := null; v_hash text;
begin
  if not odts.can_view(p_document_id) then return null; end if;
  for r in select * from odts.routing_logs where document_id = p_document_id order by id loop
    v_hash := encode(extensions.digest(concat_ws('|',
        coalesce(v_prev, 'GENESIS'), r.id, r.document_id, r.action, r.from_status, r.to_status,
        r.actor_id, r.from_user_id, r.from_department_id, r.to_user_id, r.to_department_id,
        r.purpose, r.forward_log_id, r.remarks, r.ack_hash, r.via,
        to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
        r.to_external, r.received_by_name,
        to_char(r.external_received_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'sha256'), 'hex');
    if r.prev_hash is distinct from v_prev or r.row_hash <> v_hash then return false; end if;
    v_prev := r.row_hash;
  end loop;
  return true;
end $$;

-- ---------- 3. Forward: registered office/user OR typed recipient ----------
drop function odts.forward_document(uuid, integer, uuid, smallint, odts.route_purpose, text, uuid);

create function odts.forward_document(
  p_document_id        uuid,
  p_expected_version   integer,
  p_to_user_id         uuid default null,
  p_to_department_id   smallint default null,
  p_purpose            odts.route_purpose default 'for_action',
  p_remarks            text default null,
  p_client_request_id  uuid default null,
  p_to_external        text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me    odts.users;
  v_doc   odts.documents;
  v_to    odts.users;
  v_dept  smallint := p_to_department_id;
  v_ext   text := nullif(trim(p_to_external), '');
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

  if p_to_user_id is null and p_to_department_id is null and v_ext is null then
    return odts.err('no_recipient', 'Type or choose who will receive the document.');
  end if;
  if v_ext is not null and (p_to_user_id is not null or p_to_department_id is not null) then
    return odts.err('bad_recipient', 'Choose a registered recipient or type an outside one, not both.');
  end if;
  if v_ext is not null and length(v_ext) not between 2 and 200 then
    return odts.err('bad_recipient', 'Recipient name must be 2–200 characters.');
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
  elsif p_to_department_id is not null
        and not exists (select 1 from odts.departments where id = p_to_department_id and is_active) then
    return odts.err('bad_recipient', 'Receiving office not found or inactive.');
  end if;

  insert into odts.routing_logs (document_id, action, from_status, to_status, actor_id,
         from_user_id, from_department_id, to_user_id, to_department_id, to_external, purpose,
         remarks, client_request_id)
  values (v_doc.id, 'forwarded', v_doc.status, 'in_transit', v_me.id,
         v_doc.current_holder_id, v_doc.current_department_id, p_to_user_id, v_dept, v_ext,
         coalesce(p_purpose, 'for_action'), nullif(trim(p_remarks), ''), p_client_request_id)
  returning id into v_log;

  update odts.documents
     set status = 'in_transit', current_holder_id = null, current_department_id = v_dept,
         external_holder = null, open_forward_id = v_log, version = version + 1, updated_at = now()
   where id = v_doc.id;

  return jsonb_build_object('ok', true, 'log_id', v_log, 'status', 'in_transit',
                            'external', v_ext is not null, 'version', v_doc.version + 1);
end $$;

-- ---------- 4. Sender confirms receipt by an outside recipient ----------
create function odts.confirm_external_receipt(
  p_document_id        uuid,
  p_received_by_name   text,
  p_received_at        timestamptz default null,   -- per receiving copy; defaults to now
  p_remarks            text default null,
  p_client_request_id  uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me   odts.users;
  v_doc  odts.documents;
  v_fwd  odts.routing_logs;
  v_name text := nullif(trim(p_received_by_name), '');
  v_when timestamptz := coalesce(p_received_at, now());
  v_ack  text;
  v_log  bigint;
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
  if v_doc.status <> 'in_transit' then return odts.err('not_in_transit', 'This document is not in transit.'); end if;

  select * into v_fwd from odts.routing_logs where id = v_doc.open_forward_id;
  if v_fwd.to_external is null then
    return odts.err('not_external', 'This document was sent to an ODTS user. They must receive it with their PIN.');
  end if;
  if v_me.id is distinct from v_fwd.from_user_id and v_me.id is distinct from v_fwd.actor_id
     and v_me.role not in ('admin', 'records_officer') then
    return odts.err('forbidden', 'Only the sender or the Records Officer can confirm this receipt.');
  end if;
  if v_name is null or length(v_name) not between 2 and 200 then
    return odts.err('invalid_input', 'Enter the name of the person who received it.');
  end if;
  if v_when < v_fwd.created_at or v_when > now() + interval '5 minutes' then
    return odts.err('invalid_input', 'Date received must be between the date sent and now.');
  end if;

  v_ack := encode(extensions.digest(concat_ws('|', 'MANUAL-ACK', v_me.id, v_doc.id, v_fwd.id, v_name,
             to_char(v_when at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'sha256'), 'hex');

  -- The confirming staff stays accountable as holder; the outside party is shown as "With".
  insert into odts.routing_logs (document_id, action, from_status, to_status, actor_id,
         from_user_id, from_department_id, to_user_id, to_department_id, to_external, purpose,
         forward_log_id, remarks, ack_method, ack_hash, received_by_name, external_received_at,
         client_request_id)
  values (v_doc.id, 'received', 'in_transit', 'received', v_me.id,
         v_fwd.from_user_id, v_fwd.from_department_id, v_me.id, v_me.department_id, v_fwd.to_external,
         v_fwd.purpose, v_fwd.id, nullif(trim(p_remarks), ''), 'manual', v_ack, v_name, v_when,
         p_client_request_id)
  returning id into v_log;

  update odts.documents
     set status = 'received', current_holder_id = v_me.id, current_department_id = v_me.department_id,
         external_holder = v_fwd.to_external, open_forward_id = null,
         version = version + 1, updated_at = now()
   where id = v_doc.id;

  return jsonb_build_object('ok', true, 'log_id', v_log, 'status', 'received', 'version', v_doc.version + 1);
end $$;

-- Status changes and recalls bring the document back under ODTS custody.
create or replace function odts.tg_clear_external_holder() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status is distinct from old.status and new.status <> 'received' then
    new.external_holder := null;
  end if;
  return new;
end $$;
create trigger documents_clear_external before update on odts.documents
  for each row execute function odts.tg_clear_external_holder();

-- ---------- 5. Views: expose the new fields (appended columns) ----------
create or replace view odts.v_timeline with (security_invoker = true) as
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
       case when r.action = 'received' then r.created_at - f.created_at end as transit_time,
       r.to_external, r.received_by_name, r.external_received_at, r.ack_method
from odts.routing_logs r
join odts.documents d       on d.id = r.document_id
join odts.users a           on a.id = r.actor_id
left join odts.users fu     on fu.id = r.from_user_id
left join odts.users tu     on tu.id = r.to_user_id
left join odts.departments fd on fd.id = r.from_department_id
left join odts.departments td on td.id = r.to_department_id
left join odts.routing_logs f on f.id = r.forward_log_id;

-- ---------- 6. Grants ----------
revoke execute on all functions in schema odts from public, anon;
grant execute on function
  odts.forward_document(uuid, integer, uuid, smallint, odts.route_purpose, text, uuid, text),
  odts.confirm_external_receipt(uuid, text, timestamptz, text, uuid),
  odts.verify_chain(uuid)
  to authenticated;
grant select on odts.v_timeline to authenticated;

-- ---------- 7. DAR Provincial Office units (per DAR directory) ----------
-- Existing codes/names are left untouched. Add MAROs and sections
-- (Admin, Finance, Records…) from the Admin page using your office's names.
insert into odts.departments (code, name) values
  ('OPARPO2', 'Office of the PARPO II'),
  ('OPARPO1', 'Office of the PARPO I'),
  ('PARAD',   'Office of the Provincial Agrarian Reform Adjudicator (PARAD)'),
  ('LTID',    'Land Tenure Improvement Division'),
  ('PBDD',    'Program Beneficiaries Development Division'),
  ('LEGAL',   'Legal Division')
on conflict do nothing;

commit;
