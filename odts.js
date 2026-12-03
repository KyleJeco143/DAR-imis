// ODTS — Online Document Tracking System (PBDD · DAR Pangasinan)
// Front end for the "odts" schema in Supabase. All state changes go through
// the database functions (register/forward/receive/recall/update_status),
// which lock the document row and write the audit trail. This page only
// reads tables (filtered by Row Level Security) and calls those functions.
(() => {
  'use strict';

  // Publishable key: safe to ship in the page. Data is protected by RLS.
  const CONFIG = {
    url: 'https://btktxpwogocltkshepjy.supabase.co',
    key: 'sb_publishable_IH8Bgy-gQKPHtfBq9VND-A_W3O8t-hO',
  };

  const STATUS = {
    registered: 'Registered', in_transit: 'In Transit', received: 'Received', under_review: 'Under Review',
    returned_for_revision: 'Returned for Revision', approved: 'Approved', completed: 'Completed / Archived',
  };
  const PURPOSE = {
    for_action: 'For action', for_review: 'For review', for_approval: 'For approval', for_signature: 'For signature',
    for_information: 'For information', for_filing: 'For filing', return_for_revision: 'Return for revision',
  };
  const ROLE = { admin: 'Admin', records_officer: 'Records Officer', division_chief: 'Division Chief', staff: 'Staff' };
  const DOC_COLS = 'id,tracking_no,title,subject,document_type_id,origin,origin_department_id,priority,status,' +
    'current_holder_id,current_department_id,open_forward_id,due_date,registered_by,registered_at,updated_at,version,external_holder';
  const TIMELINE_COLS = 'id,action,from_status,to_status,purpose,created_at,actor_id,actor_name,from_user_id,' +
    'from_user_name,from_department,to_user_id,to_user_name,to_department,from_department_id,to_department_id,' +
    'forward_log_id,remarks,via,signed_off,ack_hash,to_external,received_by_name,external_received_at,ack_method';
  const IN_FRAME = window.self !== window.top;
  const FOLDER_API = typeof window.showDirectoryPicker === 'function';

  const state = {
    me: null, settings: null, depts: [], types: [], users: [], transitions: [],
    docs: [], incoming: [], view: null, current: null,
    folder: null, folderStatus: FOLDER_API ? 'none' : 'unsupported',
  };
  let sb = null;
  let db = null;

  // ------------------------------------------------------------------ utils
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
    : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
      (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
  const dtFmt = new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric',
    year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const dFmt = new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', year: 'numeric' });
  const fmtDT = (iso) => (iso ? dtFmt.format(new Date(iso)) : '');
  const fmtD = (ymd) => (ymd ? dFmt.format(new Date(`${ymd}T00:00:00+08:00`)) : '');
  function duration(ms) {
    if (!(ms >= 0)) return '';
    const mins = Math.floor(ms / 60000);
    if (mins < 1) return 'under 1 min';
    const d = Math.floor(mins / 1440); const h = Math.floor((mins % 1440) / 60); const m = mins % 60;
    return [d && `${d}d`, h && `${h}h`, !d && m && `${m}m`].filter(Boolean).join(' ');
  }
  const userName = (id) => state.users.find((u) => u.id === id)?.full_name || '—';
  const deptName = (id) => state.depts.find((d) => d.id === id)?.name || '—';
  const typeName = (id) => state.types.find((t) => t.id === id)?.name || '—';
  const statusChip = (s) => `<span class="status s-${esc(s)}">${esc(STATUS[s] || s)}</span>`;
  const prioTag = (p) => `<span class="prio p-${esc(p)}">${esc(p)}</span>`;
  function normalizeTracking(raw) {
    let v = String(raw || '').trim();
    try { const u = new URL(v); v = u.searchParams.get('t') || v; } catch { /* not a URL */ }
    return v.toUpperCase().replace(/\s+/g, '');
  }
  function trackUrl(no) {
    const u = new URL('odts.html', window.location.href);
    u.search = `?t=${encodeURIComponent(no)}`;
    u.hash = '';
    return u.toString();
  }
  function qrSvg(text) {
    if (typeof window.qrcode !== 'function') return '<p class="muted small">QR library not loaded</p>';
    const qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  }

  let toastTimer = null;
  function toast(msg, isError = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.toggle('error', isError);
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 3500);
  }

  // -------------------------------------------------------------- data access
  async function q(builder) {
    const { data, error } = await builder;
    if (error) throw new Error(error.message || 'Database request failed');
    return data;
  }
  async function rpc(name, params) {
    const { data, error } = await db.rpc(name, params);
    if (error) throw new Error(error.message || 'Request failed');
    if (!data || data.ok !== true) {
      const err = new Error(data?.message || 'Request failed');
      err.code = data?.code;
      throw err;
    }
    return data;
  }

  async function loadReference() {
    const [settings, depts, types, users, transitions] = await Promise.all([
      q(db.from('settings').select('tracking_prefix,register_roles')),
      q(db.from('departments').select('id,code,name,is_active').order('name')),
      q(db.from('document_types').select('id,code,name,is_active').order('name')),
      q(db.from('users').select('id,email,full_name,department_id,role,is_active,position_title').order('full_name')),
      q(db.from('status_transitions').select('from_status,to_status,allowed_roles')),
    ]);
    state.settings = settings[0] || { register_roles: [] };
    Object.assign(state, { depts, types, users, transitions });
  }
  async function loadDocs() {
    state.docs = await q(db.from('documents').select(DOC_COLS).order('registered_at', { ascending: false }).limit(1000));
  }
  async function loadIncoming() {
    state.incoming = await q(db.from('v_my_incoming')
      .select('id,tracking_no,title,priority,due_date,forwarded_at,purpose,remarks,sender_name,version')
      .order('forwarded_at', { ascending: true }));
    const b = $('#incoming-badge');
    b.textContent = state.incoming.length;
    b.classList.toggle('hidden', state.incoming.length === 0);
  }
  async function refreshAll() {
    await Promise.all([loadDocs(), loadIncoming()]);
    renderView();
    writeLocalLog().catch((e) => console.warn('ODTS log not written:', e));
  }

  // ------------------------------------------------------------------- boot
  async function init() {
    if (!window.supabase?.createClient) {
      $('#boot').textContent = 'Could not load the Supabase library. Check your internet connection and reload.';
      return;
    }
    sb = window.supabase.createClient(CONFIG.url, CONFIG.key);
    db = sb.schema('odts');
    wireStaticEvents();
    sb.auth.onAuthStateChange((event) => { if (event === 'SIGNED_OUT') showOnly('view-login'); });

    const { data: { session } } = await sb.auth.getSession();
    if (!session) { showOnly('view-login'); return; }
    await start(session);
  }

  async function start(session) {
    try {
      await loadReference();
    } catch (e) {
      $('#boot').textContent = `Could not load ODTS: ${e.message}`;
      showOnly('boot');
      return;
    }
    state.me = state.users.find((u) => u.id === session.user.id && u.is_active) || null;
    if (!state.me) {
      $('#gate-email').textContent = session.user.email || session.user.id;
      showOnly('view-gate');
      $('#btn-signout').classList.toggle('hidden', IN_FRAME);
      return;
    }
    $('#user-chip').innerHTML = `<i class="fa-solid fa-user"></i> ${esc(state.me.full_name)} · ${esc(ROLE[state.me.role])}`;
    $('#user-chip').classList.remove('hidden');
    $('#btn-pin').classList.remove('hidden');
    $('#btn-signout').classList.toggle('hidden', IN_FRAME);
    $('#tabs').classList.remove('hidden');
    $('#tab-register').classList.toggle('hidden', !canRegister());
    $('#tab-admin').classList.toggle('hidden', state.me.role !== 'admin');
    if ('BarcodeDetector' in window) $('#btn-scan').classList.remove('hidden');
    fillSelects();
    await initFolder();

    await Promise.all([loadDocs(), loadIncoming()]);
    // Respect a tab the user already tapped while the lists were loading.
    const t = new URLSearchParams(window.location.search).get('t');
    if (state.view) renderView();
    else if (t) await openDoc(t);
    else setView(state.incoming.length ? 'incoming' : 'desk');
    writeLocalLog().catch(() => {});
    setInterval(() => { if (!document.hidden) loadIncoming().then(() => { if (state.view === 'incoming') renderIncoming(); }).catch(() => {}); }, 60000);
  }

  const canRegister = () => (state.settings?.register_roles || []).includes(state.me?.role);

  function showOnly(id) {
    $$('#app > section, #boot').forEach((el) => el.classList.toggle('hidden', el.id !== id));
  }

  function setView(view) {
    state.view = view;
    showOnly(`view-${view}`);
    $$('#tabs .tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === view)));
    if (view !== 'track') {
      const u = new URL(window.location.href);
      if (u.searchParams.has('t')) { u.searchParams.delete('t'); history.replaceState(null, '', u); }
    }
    renderView();
  }

  function renderView() {
    ({ incoming: renderIncoming, desk: renderDesk, all: renderAll, admin: renderAdmin }[state.view] || (() => {}))();
  }

  function fillSelects() {
    const activeTypes = state.types.filter((t) => t.is_active);
    const activeDepts = state.depts.filter((d) => d.is_active);
    $('#r-type').innerHTML = activeTypes.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('');
    $('#r-origin-dept').innerHTML = '<option value="">External</option>' +
      activeDepts.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('');
    $('#origin-list').innerHTML = activeDepts.map((d) => `<option value="${esc(d.name)}">`).join('');
    $('#u-dept').innerHTML = activeDepts.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('');
    $('#f-status').innerHTML = '<option value="">All</option>' +
      Object.entries(STATUS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
    $('#f-type').innerHTML = '<option value="">All</option>' +
      state.types.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('');
    const y = new Date().getFullYear();
    $('#f-year').innerHTML = '<option value="">All</option>' +
      [y, y - 1, y - 2].map((v) => `<option value="${v}">${v}</option>`).join('');
    $('#r-file-hint').textContent = FOLDER_API
      ? 'A copy is saved in the linked PC folder and recorded in ODTS.'
      : 'Saving files to the PC folder works in Chrome or Edge on a computer. On a phone, paste a Drive link instead.';
  }

  // -------------------------------------------------------------- incoming
  function renderIncoming() {
    const list = $('#incoming-list');
    if (!state.incoming.length) { list.innerHTML = '<div class="empty">Nothing waiting for you.</div>'; return; }
    list.innerHTML = state.incoming.map((d) => `
      <article class="card ${d.priority === 'urgent' ? 'urgent' : ''}">
        <div class="row" style="justify-content:space-between"><span class="mono">${esc(d.tracking_no)}</span>${prioTag(d.priority)}</div>
        <h3>${esc(d.title)}</h3>
        <div class="small">From <b>${esc(d.sender_name || '—')}</b> · ${esc(PURPOSE[d.purpose] || '')}</div>
        <div class="small muted">Sent ${esc(fmtDT(d.forwarded_at))} (${esc(duration(Date.now() - new Date(d.forwarded_at)))} ago)</div>
        ${d.remarks ? `<div class="small" style="margin-top:6px">“${esc(d.remarks)}”</div>` : ''}
        <div class="actions">
          <button class="btn primary sm" data-receive="${esc(d.tracking_no)}" type="button"><i class="fa-solid fa-signature"></i> Receive</button>
          <button class="btn sm" data-open="${esc(d.tracking_no)}" type="button">View</button>
        </div>
      </article>`).join('');
  }

  // ---------------------------------------------------------------- my desk
  async function renderDesk() {
    const me = state.me;
    const mine = state.docs.filter((d) => d.current_holder_id === me.id && d.status !== 'completed');
    const transit = state.docs.filter((d) => d.status === 'in_transit');
    const [poss, fwds] = await Promise.all([
      mine.length ? q(db.from('routing_logs').select('document_id,created_at')
        .in('document_id', mine.map((d) => d.id)).in('action', ['registered', 'received', 'recalled'])
        .order('id', { ascending: false })) : [],
      transit.length ? q(db.from('routing_logs').select('id,document_id,from_user_id,actor_id,to_user_id,to_department_id,to_external,created_at')
        .in('id', transit.map((d) => d.open_forward_id))) : [],
    ]).catch((e) => { toast(e.message, true); return [[], []]; });
    const since = {};
    poss.forEach((p) => { if (!since[p.document_id]) since[p.document_id] = p.created_at; });

    $('#desk-body').innerHTML = mine.length ? mine.map((d) => `
      <tr class="clickable" data-open="${esc(d.tracking_no)}">
        <td class="mono">${esc(d.tracking_no)}</td><td>${esc(d.title)}${d.external_holder ? `<div class="muted small">With ${esc(d.external_holder)} (outside ODTS)</div>` : ''}</td><td class="hide-sm">${esc(typeName(d.document_type_id))}</td>
        <td>${statusChip(d.status)}</td><td class="hide-sm">${prioTag(d.priority)}</td>
        <td>${since[d.id] ? esc(duration(Date.now() - new Date(since[d.id]))) : ''}</td></tr>`).join('')
      : '<tr><td colspan="6" class="empty">No documents on your desk.</td></tr>';

    const sent = fwds.filter((f) => f.from_user_id === me.id || f.actor_id === me.id);
    $('#sent-body').innerHTML = sent.length ? sent.map((f) => {
      const d = transit.find((x) => x.id === f.document_id);
      const to = f.to_external ? `${f.to_external} (outside ODTS — confirm receipt when delivered)`
        : f.to_user_id ? userName(f.to_user_id) : `${deptName(f.to_department_id)} (any)`;
      return `<tr class="clickable" data-open="${esc(d.tracking_no)}"><td class="mono">${esc(d.tracking_no)}</td>
        <td>${esc(d.title)}</td><td>${esc(to)}</td><td>${esc(duration(Date.now() - new Date(f.created_at)))}</td></tr>`;
    }).join('') : '<tr><td colspan="4" class="empty">Nothing in transit from you.</td></tr>';
  }

  // ---------------------------------------------------------- all documents
  function filteredDocs() {
    const s = $('#f-search').value.trim().toLowerCase();
    const st = $('#f-status').value; const ty = $('#f-type').value; const yr = $('#f-year').value;
    return state.docs.filter((d) => (!st || d.status === st)
      && (!ty || String(d.document_type_id) === ty)
      && (!yr || d.tracking_no.split('-')[1] === yr)
      && (!s || `${d.tracking_no} ${d.title} ${d.origin} ${d.subject || ''}`.toLowerCase().includes(s)));
  }
  function holderText(d) {
    if (d.status === 'in_transit') return `In transit → ${d.current_department_id ? deptName(d.current_department_id) : 'outside ODTS'}`;
    return d.external_holder ? `With ${d.external_holder} (tracked by ${userName(d.current_holder_id)})` : userName(d.current_holder_id);
  }
  function renderAll() {
    const rows = filteredDocs();
    $('#all-count').textContent = `${rows.length} of ${state.docs.length} document(s) you can view`;
    $('#all-body').innerHTML = rows.length ? rows.map((d) => `
      <tr class="clickable" data-open="${esc(d.tracking_no)}">
        <td class="mono">${esc(d.tracking_no)}</td><td>${esc(fmtD(d.registered_at.slice(0, 10)))}</td><td>${esc(d.title)}</td>
        <td class="hide-sm">${esc(typeName(d.document_type_id))}</td><td class="hide-sm">${esc(d.origin)}</td>
        <td>${statusChip(d.status)}</td><td class="hide-sm">${esc(holderText(d))}</td></tr>`).join('')
      : '<tr><td colspan="7" class="empty">No matching documents.</td></tr>';
  }

  // ------------------------------------------------------- document / track
  async function openDoc(raw) {
    const no = normalizeTracking(raw);
    setView('track');
    $('#track-input').value = no;
    const view = $('#doc-view');
    if (!no) { view.innerHTML = ''; return; }
    const u = new URL(window.location.href); u.searchParams.set('t', no); history.replaceState(null, '', u);
    view.innerHTML = '<div class="empty">Loading…</div>';
    try {
      const docs = await q(db.from('documents').select(DOC_COLS).eq('tracking_no', no));
      if (!docs.length) {
        view.innerHTML = `<div class="panel empty">No document <b class="mono">${esc(no)}</b> found, or it was not routed to you or your office.</div>`;
        state.current = null;
        return;
      }
      const doc = docs[0];
      const [timeline, atts] = await Promise.all([
        q(db.from('v_timeline').select(TIMELINE_COLS).eq('document_id', doc.id).order('id')),
        q(db.from('attachments').select('id,storage_kind,file_name,relative_path,external_url,size_bytes,uploaded_by,uploaded_at')
          .eq('document_id', doc.id).order('uploaded_at')),
      ]);
      state.current = { doc, timeline, atts };
      renderDoc();
    } catch (e) {
      view.innerHTML = `<div class="panel empty">${esc(e.message)}</div>`;
    }
  }

  function possessionPeriods(timeline, doc) {
    const out = {};
    timeline.forEach((r, i) => {
      if (!['registered', 'received', 'recalled'].includes(r.action)) return;
      const end = timeline.slice(i + 1).find((n) => n.action === 'forwarded'
        || (n.action === 'status_changed' && n.to_status === 'completed'));
      out[r.id] = { ms: (end ? new Date(end.created_at) : Date.now()) - new Date(r.created_at), open: !end };
    });
    const last = Object.keys(out).map(Number).sort((a, b) => b - a)[0];
    Object.keys(out).forEach((k) => { out[k].current = Number(k) === last && out[k].open && doc.status !== 'in_transit' && doc.status !== 'completed'; });
    return out;
  }

  function availableActions(doc, timeline) {
    const me = state.me;
    const admin = me.role === 'admin';
    const acts = [];
    if (doc.status === 'in_transit') {
      const f = timeline.find((r) => r.id === doc.open_forward_id);
      if (f && (f.to_user_id === me.id || (!f.to_user_id && f.to_department_id === me.department_id))) acts.push('receive');
      if (f && f.to_external && (f.from_user_id === me.id || f.actor_id === me.id || admin || me.role === 'records_officer')) acts.push('confirm');
      if (f && (f.from_user_id === me.id || f.actor_id === me.id || admin)) acts.push('recall');
    } else if (doc.status !== 'completed' && (doc.current_holder_id === me.id || admin)) {
      acts.push('forward');
      if (nextStatuses(doc).length) acts.push('status');
    }
    if (doc.status !== 'completed' && (doc.current_holder_id === me.id || doc.registered_by === me.id
      || admin || me.role === 'records_officer')) acts.push('attach');
    return acts;
  }
  function nextStatuses(doc) {
    return state.transitions.filter((t) => t.from_status === doc.status && t.allowed_roles.includes(state.me.role))
      .map((t) => t.to_status);
  }

  function timelineText(r) {
    const to = r.to_user_name || (r.to_department ? `${r.to_department} (anyone in the office)` : '—');
    switch (r.action) {
      case 'registered': return `Registered by ${esc(r.actor_name)}`;
      case 'forwarded': return r.to_external
        ? `Forwarded by ${esc(r.actor_name)} to ${esc(r.to_external)} <span class="tag">Outside ODTS</span> <span class="tag">${esc(PURPOSE[r.purpose] || '')}</span>`
        : `Forwarded by ${esc(r.actor_name)} to ${esc(to)} <span class="tag">${esc(PURPOSE[r.purpose] || '')}</span>`;
      case 'received': return r.ack_method === 'manual'
        ? `Received by ${esc(r.received_by_name)} (${esc(r.to_external)}) <span class="tag signed" title="Confirmation code ${esc(r.ack_hash)}"><i class="fa-solid fa-check"></i> Confirmed by ${esc(r.actor_name)}</span>`
        : `Received by ${esc(r.actor_name)} from ${esc(r.from_user_name || '—')}`
        + ` <span class="tag signed" title="Sign-off code ${esc(r.ack_hash)}"><i class="fa-solid fa-check"></i> PIN signed</span>`
        + (r.via === 'qr_scan' ? ' <span class="tag">via QR</span>' : '');
      case 'recalled': return `Recalled by ${esc(r.actor_name)} (not received)`;
      case 'status_changed': return `${esc(r.actor_name)} set status to ${statusChip(r.to_status)}`;
      case 'attachment_added': return `File added by ${esc(r.actor_name)}`;
      default: return esc(r.action);
    }
  }

  function renderDoc() {
    const { doc, timeline, atts } = state.current;
    const periods = possessionPeriods(timeline, doc);
    const fwd = timeline.find((r) => r.id === doc.open_forward_id);
    const end = doc.status === 'completed' ? new Date(timeline[timeline.length - 1]?.created_at) : Date.now();
    const handoffs = timeline.filter((r) => r.action === 'received').length;
    const acts = availableActions(doc, timeline);
    const holder = doc.status === 'in_transit' && fwd?.to_external
      ? `<b>In transit</b> to ${esc(fwd.to_external)} <span class="tag">Outside ODTS</span> — sent by ${esc(fwd.from_user_name || '—')}
         ${esc(duration(Date.now() - new Date(fwd.created_at)))} ago. The sender confirms receipt once delivered.`
      : doc.external_holder
      ? `With <b>${esc(doc.external_holder)}</b> <span class="tag">Outside ODTS</span> · tracked by ${esc(userName(doc.current_holder_id))}`
      : doc.status === 'in_transit'
      ? `<b>In transit</b> to ${esc(fwd?.to_user_name || `${fwd?.to_department || deptName(doc.current_department_id)} (anyone in the office)`)}
         — sent by ${esc(fwd?.from_user_name || '—')} ${esc(duration(Date.now() - new Date(fwd?.created_at)))} ago`
      : `Held by <b>${esc(userName(doc.current_holder_id))}</b> · ${esc(deptName(doc.current_department_id))}`;

    const transitOf = (r) => {
      const f = r.forward_log_id && timeline.find((x) => x.id === r.forward_log_id);
      return f ? duration(new Date(r.created_at) - new Date(f.created_at)) : '';
    };

    $('#doc-view').innerHTML = `
      <div class="panel">
        <div class="doc-head">
          <div class="info">
            <div class="row" style="gap:8px;align-items:center"><span class="mono" style="font-size:16px;font-weight:700">${esc(doc.tracking_no)}</span>
              ${statusChip(doc.status)} ${prioTag(doc.priority)}</div>
            <div class="doc-title">${esc(doc.title)}</div>
            ${doc.subject ? `<div style="white-space:pre-wrap">${esc(doc.subject)}</div>` : ''}
            <dl class="kv">
              <dt>Type</dt><dd>${esc(typeName(doc.document_type_id))}</dd>
              <dt>Origin</dt><dd>${esc(doc.origin)}</dd>
              <dt>Registered</dt><dd>${esc(fmtDT(doc.registered_at))} by ${esc(userName(doc.registered_by))}</dd>
              ${doc.due_date ? `<dt>Due</dt><dd>${esc(fmtD(doc.due_date))}</dd>` : ''}
            </dl>
            <div class="holder-box">${holder}</div>
          </div>
          <div class="qr" title="Scan to track or receive">${qrSvg(trackUrl(doc.tracking_no))}</div>
        </div>
        <div class="doc-actions">
          ${acts.includes('receive') ? '<button class="btn primary" data-act="receive" type="button"><i class="fa-solid fa-signature"></i> Receive</button>' : ''}
          ${acts.includes('forward') ? '<button class="btn primary" data-act="forward" type="button"><i class="fa-solid fa-share"></i> Forward</button>' : ''}
          ${acts.includes('status') ? '<button class="btn" data-act="status" type="button"><i class="fa-solid fa-flag"></i> Update status</button>' : ''}
          ${acts.includes('confirm') ? '<button class="btn primary" data-act="confirm" type="button"><i class="fa-solid fa-clipboard-check"></i> Confirm receipt</button>' : ''}
          ${acts.includes('recall') ? '<button class="btn danger" data-act="recall" type="button"><i class="fa-solid fa-rotate-left"></i> Recall</button>' : ''}
          ${acts.includes('attach') ? '<button class="btn" data-act="attach" type="button"><i class="fa-solid fa-paperclip"></i> Add file</button>' : ''}
          <button class="btn" data-act="print" type="button"><i class="fa-solid fa-print"></i> Print QR slip</button>
        </div>
      </div>

      <div class="panel">
        <h2>Files</h2>
        ${atts.length ? `<ul>${atts.map((a) => `<li>${a.storage_kind === 'drive_link'
          ? `<a href="${esc(a.external_url)}" target="_blank" rel="noopener noreferrer">${esc(a.file_name)}</a> <span class="tag">Link</span>`
          : `${esc(a.file_name)} <span class="tag">PC folder</span> <span class="muted small mono">${esc(a.relative_path)}</span>`}
          <span class="muted small"> · ${esc(userName(a.uploaded_by))}, ${esc(fmtDT(a.uploaded_at))}</span></li>`).join('')}</ul>`
          : '<p class="muted">No files recorded.</p>'}
      </div>

      <div class="panel">
        <h2>Routing history</h2>
        <div class="stats">
          <div class="stat"><span class="muted small">Total time</span><b>${esc(duration(end - new Date(doc.registered_at)))}</b></div>
          <div class="stat"><span class="muted small">Hand-offs received</span><b>${handoffs}</b></div>
          <div class="stat"><span class="muted small">Steps logged</span><b>${timeline.length}</b></div>
        </div>
        <ol class="timeline">
          ${timeline.map((r) => {
            const p = periods[r.id];
            return `<li class="${esc(r.action)} ${p?.current ? 'current' : ''}">
              <div class="when">${esc(fmtDT(r.created_at))}</div>
              <div class="what">${timelineText(r)}</div>
              ${r.external_received_at ? `<div class="small muted">Date received (per receiving copy): ${esc(fmtDT(r.external_received_at))}</div>` : ''}
              ${p ? `<div class="small">${p.current ? '<b>Still holding</b> · ' : ''}${r.ack_method === 'manual' ? 'With recipient' : 'At desk'}: <b>${esc(duration(p.ms))}</b></div>` : ''}
              ${r.action === 'received' && transitOf(r) ? `<div class="small muted">In transit: ${esc(transitOf(r))}</div>` : ''}
              ${r.remarks ? `<div class="remarks">${esc(r.remarks)}</div>` : ''}
            </li>`;
          }).join('')}
        </ol>
      </div>`;
  }

  // ------------------------------------------------------------------ modals
  function modal(title, bodyHtml, submitLabel, onSubmit) {
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<form class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2>${bodyHtml}
      <div class="foot"><button type="button" class="btn" data-close>Cancel</button>
      ${submitLabel ? `<button type="submit" class="btn primary">${esc(submitLabel)}</button>` : ''}</div></form>`;
    const close = () => { bg.remove(); document.removeEventListener('keydown', onKey); bg.dispatchEvent(new Event('closed')); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) close(); });
    const form = bg.querySelector('form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      try { if (await onSubmit(form) !== false) close(); }
      catch (err) { toast(err.message, true); handleError(err, close); }
      finally { btn.disabled = false; }
    });
    document.body.appendChild(bg);
    setTimeout(() => form.querySelector('input,select,textarea')?.focus(), 30);
    return { bg, form, close };
  }

  function handleError(err, close) {
    if (err.code === 'pin_not_set') { close(); openPinModal(); }
    if (['stale', 'in_transit', 'already_received', 'not_in_transit', 'closed'].includes(err.code)) {
      close();
      refreshAll().then(() => state.current && openDoc(state.current.doc.tracking_no));
    }
  }

  async function afterChange(msg, trackingNo) {
    toast(msg);
    await refreshAll();
    if (trackingNo) await openDoc(trackingNo);
  }

  // Recipients can be typed. A registered office or person (matched by name
  // or office code) receives with their PIN; anyone else is logged as an
  // outside recipient whose receipt the sender confirms later.
  function resolveRecipient(officeText, personText, holderId) {
    const o = officeText.trim(); const p = personText.trim();
    const lo = o.toLowerCase(); const lp = p.toLowerCase();
    const dept = lo ? state.depts.find((d) => d.is_active && (d.name.toLowerCase() === lo || d.code.toLowerCase() === lo)) : null;
    if (!o && !p) return { kind: 'none' };
    if (p) {
      const matches = state.users.filter((u) => u.is_active && u.id !== holderId && u.full_name.toLowerCase() === lp);
      const user = dept ? matches.find((u) => u.department_id === dept.id) : (!o ? matches[0] : null);
      if (user) return { kind: 'user', user };
      return { kind: 'external', text: [p, o].filter(Boolean).join(', ') };
    }
    if (dept) return { kind: 'dept', dept };
    return { kind: 'external', text: o };
  }

  function openForwardModal(doc) {
    const reqId = uuid();
    const depts = state.depts.filter((d) => d.is_active);
    const m = modal(`Forward ${doc.tracking_no}`, `
      <div class="field"><label for="fw-office">Office / division</label>
        <input id="fw-office" type="text" list="fw-office-list" maxlength="150" autocomplete="off" placeholder="Type or pick — e.g. LTID, Legal Division, LGU Tayug">
        <datalist id="fw-office-list">${depts.map((d) => `<option value="${esc(d.name)}">${esc(d.code)}</option>`).join('')}</datalist></div>
      <div class="field"><label for="fw-person">Person</label>
        <input id="fw-person" type="text" list="fw-person-list" maxlength="120" autocomplete="off" placeholder="Leave blank for anyone in the office">
        <datalist id="fw-person-list"></datalist></div>
      <div id="fw-hint" class="note info">Type who will receive the document.</div>
      <div class="field"><label for="fw-purpose">Purpose</label>
        <select id="fw-purpose">${Object.entries(PURPOSE).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></div>
      <div class="field"><label for="fw-remarks">Remarks / instructions</label><textarea id="fw-remarks" maxlength="2000"></textarea></div>`,
    'Forward', async (f) => {
      const r = resolveRecipient($('#fw-office', f).value, $('#fw-person', f).value, doc.current_holder_id);
      if (r.kind === 'none') throw new Error('Type or choose who will receive the document.');
      const res = await rpc('forward_document', {
        p_document_id: doc.id, p_expected_version: doc.version,
        p_to_user_id: r.kind === 'user' ? r.user.id : null,
        p_to_department_id: r.kind === 'dept' ? r.dept.id : null,
        p_to_external: r.kind === 'external' ? r.text : null,
        p_purpose: $('#fw-purpose', f).value, p_remarks: $('#fw-remarks', f).value || null,
        p_client_request_id: reqId,
      });
      await afterChange(res.replayed ? 'Already forwarded.'
        : r.kind === 'external' ? 'Forwarded outside ODTS. Confirm receipt once delivered.' : 'Forwarded. Status is now In Transit.', doc.tracking_no);
    });
    const office = $('#fw-office', m.form); const person = $('#fw-person', m.form); const hint = $('#fw-hint', m.form);
    const update = () => {
      const lo = office.value.trim().toLowerCase();
      const dept = state.depts.find((d) => d.name.toLowerCase() === lo || d.code.toLowerCase() === lo);
      $('#fw-person-list', m.form).innerHTML = state.users
        .filter((u) => u.is_active && u.id !== doc.current_holder_id && (!dept || u.department_id === dept.id))
        .map((u) => `<option value="${esc(u.full_name)}">${esc([u.position_title, deptName(u.department_id)].filter(Boolean).join(' · '))}</option>`).join('');
      const r = resolveRecipient(office.value, person.value, doc.current_holder_id);
      hint.className = `note ${r.kind === 'external' ? '' : 'info'}`;
      hint.innerHTML = {
        none: () => 'Type who will receive the document.',
        user: () => `<i class="fa-solid fa-circle-check"></i> <b>${esc(r.user.full_name)}</b> (${esc(deptName(r.user.department_id))}) is in ODTS — they receive it with their PIN.`,
        dept: () => `<i class="fa-solid fa-circle-check"></i> Anyone in <b>${esc(r.dept.name)}</b> can receive it with their PIN.`,
        external: () => `<i class="fa-solid fa-arrow-up-right-from-square"></i> <b>${esc(r.text)}</b> is not in ODTS. It will be logged as an outside recipient — after delivery, tap <b>Confirm receipt</b> and enter who received it.`,
      }[r.kind]();
    };
    office.addEventListener('input', update);
    person.addEventListener('input', update);
    update();
  }

  function openConfirmModal(doc) {
    const reqId = uuid();
    const fwd = state.current.timeline.find((r) => r.id === doc.open_forward_id);
    modal(`Confirm receipt — ${doc.tracking_no}`, `
      <p class="small">Sent to <b>${esc(fwd?.to_external)}</b> on ${esc(fmtDT(fwd?.created_at))}.</p>
      <div class="field"><label for="cf-name" class="req">Received by</label>
        <input id="cf-name" type="text" maxlength="200" required placeholder="Name of the person who received it"></div>
      <div class="field"><label for="cf-when">Date &amp; time received (per receiving copy)</label><input id="cf-when" type="datetime-local"></div>
      <div class="field"><label for="cf-remarks">Remarks</label><textarea id="cf-remarks" maxlength="2000" placeholder="e.g. Receiving copy stamped and filed"></textarea></div>
      <div class="note info">Leave the date blank to use the current time. This is recorded under your name.</div>`,
    'Confirm receipt', async (f) => {
      const when = $('#cf-when', f).value;
      await rpc('confirm_external_receipt', {
        p_document_id: doc.id, p_received_by_name: $('#cf-name', f).value,
        p_received_at: when ? `${when}:00+08:00` : null,
        p_remarks: $('#cf-remarks', f).value || null, p_client_request_id: reqId,
      });
      await afterChange('Receipt confirmed.', doc.tracking_no);
    });
  }

  function openReceiveModal(trackingNo, via = 'dashboard') {
    const reqId = uuid();
    const inc = state.incoming.find((d) => d.tracking_no === trackingNo);
    modal(`Receive ${trackingNo}`, `
      ${inc ? `<p><b>${esc(inc.title)}</b><br><span class="small">From ${esc(inc.sender_name || '—')} · ${esc(PURPOSE[inc.purpose] || '')}</span></p>` : ''}
      <div class="field"><label for="rc-pin" class="req">Your 6-digit PIN</label>
        <input id="rc-pin" class="pin-input" type="password" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="off" required></div>
      <div class="field"><label for="rc-remarks">Remarks</label><textarea id="rc-remarks" maxlength="2000"></textarea></div>
      <div class="note info">Entering your PIN records that you personally received this document, with the exact date and time.</div>`,
    'Confirm receipt', async (f) => {
      const r = await rpc('receive_document', {
        p_tracking_no: trackingNo, p_pin: $('#rc-pin', f).value,
        p_remarks: $('#rc-remarks', f).value || null, p_via: via, p_client_request_id: reqId,
      }).catch((e) => { $('#rc-pin', f).value = ''; throw e; });
      await afterChange(r.replayed ? 'Already received.' : `Received ${trackingNo}.`, trackingNo);
    });
  }

  function openStatusModal(doc) {
    const reqId = uuid();
    const opts = nextStatuses(doc);
    modal(`Update status — ${doc.tracking_no}`, `
      <p class="small">Current: ${statusChip(doc.status)}</p>
      <div class="field"><label for="st-to" class="req">New status</label>
        <select id="st-to" required>${opts.map((s) => `<option value="${s}">${esc(STATUS[s])}</option>`).join('')}</select></div>
      <div class="field"><label for="st-remarks">Remarks</label><textarea id="st-remarks" maxlength="2000"></textarea></div>
      <p class="muted small">To return a document for revision, use <b>Forward</b> with purpose “Return for revision”.</p>`,
    'Save', async (f) => {
      await rpc('update_status', {
        p_document_id: doc.id, p_expected_version: doc.version, p_to_status: $('#st-to', f).value,
        p_remarks: $('#st-remarks', f).value || null, p_client_request_id: reqId,
      });
      await afterChange('Status updated.', doc.tracking_no);
    });
  }

  function openRecallModal(doc) {
    const reqId = uuid();
    modal(`Recall ${doc.tracking_no}?`, `
      <p>The document has not been received yet. Recalling returns it to the sender's desk.</p>
      <div class="field"><label for="rl-remarks">Reason</label><input id="rl-remarks" type="text" maxlength="2000"></div>`,
    'Recall', async (f) => {
      await rpc('recall_document', { p_document_id: doc.id, p_remarks: $('#rl-remarks', f).value || null, p_client_request_id: reqId });
      await afterChange('Recalled.', doc.tracking_no);
    });
  }

  function openAttachModal(doc) {
    const pcBox = FOLDER_API ? `
      <div class="field"><label for="at-file">File → saved to the PC folder</label><input id="at-file" type="file"></div>
      ${state.folderStatus !== 'ready' ? '<div class="note">Link the PC folder first (top right), or use a Drive link below.</div>' : ''}`
      : '<div class="note">Saving to the PC folder needs Chrome or Edge on a computer. Paste a shared link instead.</div>';
    modal(`Add file — ${doc.tracking_no}`, `${pcBox}
      <div class="field"><label for="at-name">Link name</label><input id="at-name" type="text" maxlength="255" placeholder="e.g. Signed travel order"></div>
      <div class="field"><label for="at-url">Google Drive / shared link</label><input id="at-url" type="url" placeholder="https://drive.google.com/…"></div>`,
    'Save', async (f) => {
      const file = $('#at-file', f)?.files?.[0];
      const url = $('#at-url', f).value.trim();
      if (!file && !url) throw new Error('Choose a file or paste a link.');
      if (file) await attachFile(doc, file);
      if (url) await attachLink(doc, $('#at-name', f).value.trim() || 'Shared link', url);
      await afterChange('File recorded.', doc.tracking_no);
    });
  }

  function openPinModal() {
    modal('My ODTS PIN', `
      <p class="small">Your PIN is your sign-off when you receive documents. Never share it.</p>
      <div class="field"><label for="pn-cur">Current PIN (leave blank if setting it for the first time)</label>
        <input id="pn-cur" class="pin-input" type="password" inputmode="numeric" maxlength="6" autocomplete="off"></div>
      <div class="field"><label for="pn-new" class="req">New 6-digit PIN</label>
        <input id="pn-new" class="pin-input" type="password" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="off" required></div>
      <div class="field"><label for="pn-new2" class="req">Repeat new PIN</label>
        <input id="pn-new2" class="pin-input" type="password" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="off" required></div>`,
    'Save PIN', async (f) => {
      if ($('#pn-new', f).value !== $('#pn-new2', f).value) throw new Error('The new PINs do not match.');
      await rpc('set_pin', { p_new_pin: $('#pn-new', f).value, p_current_pin: $('#pn-cur', f).value || null });
      toast('PIN saved.');
    });
  }

  // ------------------------------------------------------- QR print + scan
  function printSlip(doc) {
    const slip = $('#print-slip');
    slip.innerHTML = `<div style="font-size:10px;letter-spacing:.08em">DAR PANGASINAN · PBDD · DOCUMENT TRACKING</div>
      <div style="display:flex;gap:4mm;align-items:center;margin-top:2mm">${qrSvg(trackUrl(doc.tracking_no))}
      <div><div style="font:700 15px monospace">${esc(doc.tracking_no)}</div>
      <div style="font-size:11px;margin-top:1mm">${esc(doc.title)}</div>
      <div style="font-size:9px;margin-top:1mm">${esc(typeName(doc.document_type_id))} · ${esc(doc.origin)}</div>
      <div style="font-size:9px">Registered ${esc(fmtDT(doc.registered_at))}</div></div></div>
      <div style="font-size:9px;margin-top:2mm">Scan to track or receive this document.</div>`;
    window.print();
  }

  async function openScanner() {
    let stream = null; let timer = null;
    const m = modal('Scan document QR', '<video id="scan-video" playsinline muted></video><p class="muted small">Point the camera at the QR slip.</p>', null, () => {});
    const stop = () => { clearInterval(timer); stream?.getTracks().forEach((t) => t.stop()); };
    m.bg.addEventListener('closed', stop);
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      const video = $('#scan-video', m.form);
      video.srcObject = stream;
      await video.play();
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      timer = setInterval(async () => {
        const codes = await detector.detect(video).catch(() => []);
        if (!codes.length) return;
        const no = normalizeTracking(codes[0].rawValue);
        m.close();
        await openDoc(no);
        const d = state.current?.doc;
        if (d && availableActions(d, state.current.timeline).includes('receive')) openReceiveModal(no, 'qr_scan');
      }, 350);
    } catch (e) {
      m.close();
      toast(`Camera not available: ${e.message}`, true);
    }
  }

  // ------------------------------------------------- PC folder (desktop only)
  const idb = {
    open() {
      return new Promise((res, rej) => {
        const r = indexedDB.open('odts', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    },
    async get(k) {
      const d = await this.open();
      return new Promise((res, rej) => { const r = d.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    },
    async set(k, v) {
      const d = await this.open();
      return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
    },
  };

  async function initFolder() {
    if (!FOLDER_API) { renderFolderChip(); return; }
    try {
      const h = await idb.get('pcFolder');
      if (h) {
        state.folder = h;
        state.folderStatus = (await h.queryPermission({ mode: 'readwrite' })) === 'granted' ? 'ready' : 'reconnect';
      }
    } catch { state.folderStatus = 'none'; }
    renderFolderChip();
  }
  function renderFolderChip() {
    const c = $('#folder-chip');
    if (state.folderStatus === 'unsupported') { c.classList.add('hidden'); return; }
    c.classList.remove('hidden');
    c.className = `chip ${state.folderStatus === 'ready' ? 'ok' : 'warn'}`;
    c.innerHTML = {
      none: '<i class="fa-solid fa-folder"></i> PC folder: not linked <button type="button" data-folder="link">Link</button>',
      reconnect: '<i class="fa-solid fa-folder"></i> PC folder needs permission <button type="button" data-folder="reconnect">Reconnect</button>',
      ready: `<i class="fa-solid fa-folder-open"></i> PC folder: ${esc(state.folder?.name)} <button type="button" data-folder="link">Change</button>`,
    }[state.folderStatus];
  }
  async function folderAction(kind) {
    try {
      if (kind === 'reconnect' && state.folder) {
        if ((await state.folder.requestPermission({ mode: 'readwrite' })) === 'granted') state.folderStatus = 'ready';
      } else {
        const h = await window.showDirectoryPicker({ id: 'odts-folder', mode: 'readwrite' });
        await idb.set('pcFolder', h);
        state.folder = h;
        state.folderStatus = 'ready';
      }
      renderFolderChip();
      if (state.folderStatus === 'ready') { await writeLocalLog(); toast('PC folder linked. The log file ODTS_LOG.csv is saved there.'); }
    } catch (e) {
      if (e.name !== 'AbortError') toast(`PC folder: ${e.message}`, true);
    }
  }

  function safeName(name, max = 120) {
    let n = String(name || '').normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').replace(/\s+/g, ' ').trim();
    n = n.replace(/[. ]+$/, '');
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = `_${n}`;
    if (n.length > max) {
      const dot = n.lastIndexOf('.');
      const ext = dot > 0 && n.length - dot <= 10 ? n.slice(dot) : '';
      n = n.slice(0, max - ext.length).trim() + ext;
    }
    return n || 'file';
  }
  async function exists(dir, name) {
    try { await dir.getFileHandle(name); return true; } catch { return false; }
  }
  async function sha256Hex(file) {
    const buf = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function attachFile(doc, file) {
    if (state.folderStatus !== 'ready') throw new Error('Link the PC folder first (top right), then add the file again.');
    if (file.size > 200 * 1024 * 1024) throw new Error('File is larger than 200 MB.');
    const hash = await sha256Hex(file);
    const year = doc.tracking_no.split('-')[1] || String(new Date().getFullYear());
    const dirs = [year, safeName(typeName(doc.document_type_id), 60), safeName(`${doc.tracking_no} - ${doc.title}`, 80)];
    let dir = state.folder;
    for (const d of dirs) dir = await dir.getDirectoryHandle(d, { create: true });
    let name = safeName(file.name);
    const dot = name.lastIndexOf('.');
    for (let i = 2; await exists(dir, name); i += 1) {
      name = dot > 0 ? `${safeName(file.name).slice(0, dot)} (${i})${safeName(file.name).slice(dot)}` : `${safeName(file.name)} (${i})`;
    }
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(file);
    await w.close();
    try {
      await rpc('add_attachment', {
        p_document_id: doc.id, p_storage_kind: 'pc_folder', p_file_name: name,
        p_relative_path: [...dirs, name].join('/'), p_size_bytes: file.size, p_sha256: hash,
      });
    } catch (e) {
      await dir.removeEntry(name).catch(() => {});   // keep folder and log consistent
      throw e;
    }
  }
  async function attachLink(doc, name, url) {
    if (!/^https:\/\/\S+$/i.test(url)) throw new Error('The link must start with https://');
    await rpc('add_attachment', { p_document_id: doc.id, p_storage_kind: 'drive_link', p_file_name: name, p_external_url: url });
  }

  // CSV (also used for ODTS_LOG.csv in the PC folder). Cells that start with
  // = + - @ are prefixed so Excel does not run them as formulas.
  function csvCell(v) {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  function buildCsv(docs, files = []) {
    const head = ['Tracking No', 'Registered', 'Title', 'Type', 'Origin', 'Priority', 'Status', 'Current holder',
      'Current office', 'Due date', 'Last update', 'Files'];
    const rows = docs.map((d) => [d.tracking_no, fmtDT(d.registered_at), d.title, typeName(d.document_type_id), d.origin,
      d.priority, STATUS[d.status], holderText(d),
      deptName(d.current_department_id), d.due_date || '', fmtDT(d.updated_at),
      files.filter((f) => f.document_id === d.id).map((f) => f.relative_path || f.external_url).join(' | ')]);
    return `﻿${[head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
  }
  async function writeLocalLog() {
    if (state.folderStatus !== 'ready' || !state.folder) return;
    const files = await q(db.from('attachments').select('document_id,relative_path,external_url'));
    const fh = await state.folder.getFileHandle('ODTS_LOG.csv', { create: true });
    const w = await fh.createWritable();
    await w.write(new Blob([buildCsv(state.docs, files)], { type: 'text/csv' }));
    await w.close();
  }
  function exportCsv() {
    const blob = new Blob([buildCsv(filteredDocs())], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ODTS_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // --------------------------------------------------------------- register
  async function submitRegister(e) {
    e.preventDefault();
    const btn = $('#r-submit');
    const file = $('#r-file').files[0];
    const link = $('#r-link').value.trim();
    if (file && state.folderStatus !== 'ready') { toast('Link the PC folder first (top right), or remove the file.', true); return; }
    if (link && !/^https:\/\/\S+$/i.test(link)) { toast('The link must start with https://', true); return; }
    btn.disabled = true;
    const form = e.target;
    form.dataset.req = form.dataset.req || uuid();     // same id if the user retries after an error
    try {
      const r = await rpc('register_document', {
        p_title: $('#r-title').value, p_document_type_id: Number($('#r-type').value), p_origin: $('#r-origin').value,
        p_subject: $('#r-subject').value || null, p_priority: $('#r-priority').value,
        p_origin_department_id: Number($('#r-origin-dept').value) || null, p_due_date: $('#r-due').value || null,
        p_remarks: $('#r-remarks').value || null, p_client_request_id: form.dataset.req,
      });
      delete form.dataset.req;
      const doc = { id: r.document_id, tracking_no: r.tracking_no, title: $('#r-title').value.trim(),
        document_type_id: Number($('#r-type').value), origin: $('#r-origin').value.trim(), registered_at: new Date().toISOString() };
      const warnings = [];
      if (file) await attachFile(doc, file).catch((err) => warnings.push(`File not saved: ${err.message}`));
      if (link) await attachLink(doc, 'Shared link', link).catch((err) => warnings.push(`Link not saved: ${err.message}`));
      form.reset();
      await refreshAll();
      $('#register-result').innerHTML = `
        <div class="panel"><div class="doc-head"><div class="info">
          <div class="muted small">Registered</div><div class="mono" style="font-size:22px;font-weight:700">${esc(r.tracking_no)}</div>
          <div>${esc(doc.title)}</div>
          ${warnings.map((w) => `<div class="note">${esc(w)}</div>`).join('')}
          <div class="doc-actions"><button class="btn primary" type="button" data-open="${esc(r.tracking_no)}">Open &amp; forward</button>
          <button class="btn" type="button" data-print-new="${esc(r.tracking_no)}"><i class="fa-solid fa-print"></i> Print QR slip</button></div>
        </div><div class="qr">${qrSvg(trackUrl(r.tracking_no))}</div></div></div>`;
      state.lastRegistered = doc;
      toast(`Registered ${r.tracking_no}`, warnings.length > 0);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  // ------------------------------------------------------------------ admin
  function renderAdmin() {
    $('#users-body').innerHTML = state.users.map((u) => `<tr>
      <td>${esc(u.full_name)}${u.position_title ? `<div class="muted small">${esc(u.position_title)}</div>` : ''}</td>
      <td>${esc(u.email)}</td><td>${esc(deptName(u.department_id))}</td><td>${esc(ROLE[u.role])}</td>
      <td>${u.is_active ? 'Active' : '<span class="muted">Inactive</span>'}</td>
      <td style="white-space:nowrap"><button class="btn sm" type="button" data-edit-user="${esc(u.id)}">Edit</button>
        <button class="btn sm danger" type="button" data-reset-pin="${esc(u.id)}">Reset PIN</button></td></tr>`).join('');
    $('#dept-list').innerHTML = state.depts.map((d) => `<li style="margin:4px 0"><b>${esc(d.code)}</b> — ${esc(d.name)}${d.is_active ? '' : ' <span class="muted">(inactive)</span>'}
      <button class="btn sm" type="button" data-edit-dept="${d.id}">Edit</button></li>`).join('');
    $('#type-list').innerHTML = state.types.map((t) => `<li><b>${esc(t.code)}</b> — ${esc(t.name)}</li>`).join('');
  }
  async function adminReload(msg) {
    await loadReference();
    fillSelects();
    renderAdmin();
    toast(msg);
  }

  // ------------------------------------------------------------------ events
  function wireStaticEvents() {
    $('#tabs').addEventListener('click', (e) => {
      const b = e.target.closest('.tab');
      if (!b) return;
      if (b.dataset.view === 'track' && state.current) openDoc(state.current.doc.tracking_no);
      else setView(b.dataset.view);
    });
    $('#login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button');
      btn.disabled = true;
      const { data, error } = await sb.auth.signInWithPassword({ email: $('#login-email').value.trim(), password: $('#login-password').value });
      btn.disabled = false;
      if (error) { toast(error.message, true); return; }
      $('#login-password').value = '';
      await start(data.session);
    });
    $('#btn-signout').addEventListener('click', async () => { await sb.auth.signOut(); window.location.reload(); });
    $('#btn-pin').addEventListener('click', openPinModal);
    $('#btn-scan').addEventListener('click', openScanner);
    $('#btn-export').addEventListener('click', exportCsv);
    ['#f-search', '#f-status', '#f-type', '#f-year'].forEach((s) => $(s).addEventListener('input', renderAll));
    $('#track-form').addEventListener('submit', (e) => { e.preventDefault(); openDoc($('#track-input').value); });
    $('#register-form').addEventListener('submit', submitRegister);
    $('#folder-chip').addEventListener('click', (e) => { const b = e.target.closest('[data-folder]'); if (b) folderAction(b.dataset.folder); });

    $('#user-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await rpc('admin_upsert_user', {
          p_email: $('#u-email').value.trim(), p_full_name: $('#u-name').value.trim(),
          p_department_id: Number($('#u-dept').value), p_role: $('#u-role').value,
          p_position_title: $('#u-position').value.trim() || null, p_is_active: $('#u-active').value === 'true',
        });
        e.target.reset();
        await adminReload('User saved.');
      } catch (err) { toast(err.message, true); }
    });
    $('#dept-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await q(db.from('departments').insert({ code: $('#d-code').value.trim().toUpperCase(), name: $('#d-name').value.trim() }));
        e.target.reset();
        await adminReload('Office added.');
      } catch (err) { toast(err.message, true); }
    });
    $('#type-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await q(db.from('document_types').insert({ code: $('#t-code').value.trim().toUpperCase(), name: $('#t-name').value.trim() }));
        e.target.reset();
        await adminReload('Document type added.');
      } catch (err) { toast(err.message, true); }
    });

    // Delegated buttons inside rendered content
    document.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-open],[data-receive],[data-act],[data-action],[data-print-new],[data-edit-user],[data-reset-pin],[data-edit-dept]');
      if (!t || t.closest('.modal')) return;
      if (t.dataset.receive) return openReceiveModal(t.dataset.receive);
      if (t.dataset.open) return openDoc(t.dataset.open);
      if (t.dataset.action === 'refresh') { await refreshAll().catch((err) => toast(err.message, true)); return; }
      if (t.dataset.printNew) return printSlip(state.lastRegistered);
      if (t.dataset.editUser) {
        const u = state.users.find((x) => x.id === t.dataset.editUser);
        Object.entries({ '#u-email': u.email, '#u-name': u.full_name, '#u-dept': u.department_id, '#u-role': u.role,
          '#u-position': u.position_title || '', '#u-active': String(u.is_active) }).forEach(([s, v]) => { $(s).value = v; });
        $('#u-email').scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      if (t.dataset.editDept) {
        const d = state.depts.find((x) => String(x.id) === t.dataset.editDept);
        modal(`Edit office ${d.code}`, `
          <div class="field"><label for="ed-code" class="req">Code</label><input id="ed-code" type="text" maxlength="15" required value="${esc(d.code)}"></div>
          <div class="field"><label for="ed-name" class="req">Name</label><input id="ed-name" type="text" maxlength="150" required value="${esc(d.name)}"></div>
          <div class="field"><label for="ed-active">Status</label><select id="ed-active"><option value="true"${d.is_active ? ' selected' : ''}>Active</option><option value="false"${d.is_active ? '' : ' selected'}>Inactive (hidden from lists)</option></select></div>`,
        'Save', async (f) => {
          await q(db.from('departments').update({ code: $('#ed-code', f).value.trim().toUpperCase(), name: $('#ed-name', f).value.trim(),
            is_active: $('#ed-active', f).value === 'true' }).eq('id', d.id));
          await adminReload('Office updated.');
        });
        return;
      }
      if (t.dataset.resetPin) {
        const u = state.users.find((x) => x.id === t.dataset.resetPin);
        modal(`Reset PIN of ${u.full_name}?`, '<p>They will need to set a new PIN before receiving documents.</p>', 'Reset PIN', async () => {
          await rpc('admin_reset_pin', { p_user_id: u.id });
          toast('PIN reset.');
        });
        return;
      }
      const doc = state.current?.doc;
      if (!doc) return;
      ({
        receive: () => openReceiveModal(doc.tracking_no),
        forward: () => openForwardModal(doc),
        status: () => openStatusModal(doc),
        recall: () => openRecallModal(doc),
        confirm: () => openConfirmModal(doc),
        attach: () => openAttachModal(doc),
        print: () => printSlip(doc),
      }[t.dataset.act] || (() => {}))();
    });
  }

  init().catch((e) => {
    console.error(e);
    $('#boot').textContent = `ODTS failed to start: ${e.message}`;
  });
})();
