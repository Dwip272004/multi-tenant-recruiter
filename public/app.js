'use strict';
/* Recruiter Workspace — single-page front end. No inline scripts (strict CSP). */

const $ = (sel, root = document) => root.querySelector(sel);
const view = $('#view');
const state = { me: null, workspace: null, statuses: [], search: { filters: emptyFilters(), results: [], next: null, total: null } };

/* ---------- html escaping ---------- */
class Raw { constructor(s) { this.s = s; } }
const raw = (s) => new Raw(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function h(strings, ...vals) {
  return raw(strings.reduce((out, s, i) => {
    if (i === 0) return s;
    const v = vals[i - 1];
    const piece = v instanceof Raw ? v.s : Array.isArray(v) ? v.map((x) => (x instanceof Raw ? x.s : esc(x))).join('') : esc(v);
    return out + piece + s;
  }, ''));
}
const render = (tpl) => { view.innerHTML = tpl.s; };
const safeUrl = (u) => (/^https:\/\//.test(u || '') ? u : '');

/* ---------- api ---------- */
async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-requested-with': 'mtr' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = isError ? 'error' : ''; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, 4500);
}
const fail = (e) => toast(e.message, true);
const canEdit = () => ['owner', 'admin', 'recruiter'].includes(state.me?.role);
const isAdmin = () => ['owner', 'admin'].includes(state.me?.role);
const fmtDate = (s) => (s ? new Date(s.replace(' ', 'T') + (s.includes('Z') || s.includes('+') ? '' : 'Z')).toLocaleString() : '');
const initials = (n) => String(n || '?').split(/\s+/).map((x) => x[0]).slice(0, 2).join('').toUpperCase();
const avatar = (url, name) => (safeUrl(url) ? h`<img class="avatar" src="${safeUrl(url)}" alt="">` : h`<div class="avatar">${initials(name)}</div>`);
const statusBadge = (s) => h`<span class="badge st-${s}">${s}</span>`;
const fill = (tpl, c) => String(tpl || '').replace(/\{\{\s*(first_name|name|company|title)\s*\}\}/g, (_, k) => ({
  first_name: String(c.name || '').split(' ')[0], name: c.name || '', company: c.current_company || '', title: c.current_title || '',
}[k]));

function emptyFilters() {
  return { keywords: '', locations: [], job_titles: [], skills: [], companies: [], seniority: [], spotlights: [], workplace_type: [],
    years_min: '', years_max: '', current_title_only: false, current_company_only: false, hide_viewed: '' };
}

/* ---------- modal ---------- */
function openModal(tpl) { $('#modal-body').innerHTML = tpl.s; $('#modal').showModal(); }
function closeModal() { $('#modal').close(); }
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal' || e.target.dataset.action === 'close-modal') closeModal(); });

/* ---------- boot & routing ---------- */
async function boot() {
  const b = await api('GET', '/api/bootstrap');
  state.me = b.user; state.workspace = b.workspace; state.statuses = b.statuses;
  const authed = !!b.user;
  $('#topbar').hidden = !authed;
  if (authed) {
    $('#ws-name').textContent = b.workspace.name;
    $('#me-name').textContent = `${b.user.name} · ${b.user.role}`;
    $('#nav-platform').hidden = !b.user.is_platform_admin;
    const banner = $('#banner');
    if (!b.workspace.connected) { banner.textContent = 'No LinkedIn Recruiter account is connected to this workspace yet. A platform admin can bind one under Platform.'; banner.hidden = false; }
    else if (b.mock) { banner.textContent = 'Demo mode: showing mock LinkedIn data (UNIPILE_MOCK=1). Nothing is sent to LinkedIn.'; banner.hidden = false; }
    else banner.hidden = true;
  }
  return b;
}

async function route() {
  const hash = location.hash.replace(/^#\/?/, '');
  const [name, arg] = hash.split('/');
  let b;
  try { b = await boot(); } catch (e) { view.textContent = `Cannot reach server: ${e.message}`; return; }
  if (name === 'invite' && arg) return viewInvite(arg);
  if (!b.user) return b.needsSetup ? viewSetup() : viewLogin();
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === (name || 'search')));
  const routes = { search: viewSearch, candidates: viewCandidates, candidate: viewCandidate, templates: viewTemplates,
    team: viewTeam, activity: viewActivity, settings: viewSettings, platform: viewPlatform };
  try { await (routes[name] || viewSearch)(arg); } catch (e) { render(h`<div class="card">${e.message}</div>`); }
}
window.addEventListener('hashchange', route);
$('#logout').addEventListener('click', async () => { await api('POST', '/api/logout'); location.hash = '#/'; route(); });

/* ---------- auth views ---------- */
function viewSetup() {
  render(h`<div class="card narrow"><h1>Create your workspace</h1>
    <p class="muted">You'll be the owner and platform admin. Team members join by invite link.</p>
    <form id="f"><label>Workspace / agency name</label><input type="text" name="workspace" required>
    <label>Your name</label><input type="text" name="name" required>
    <label>Email</label><input type="email" name="email" required>
    <label>Password (10+ characters)</label><input type="password" name="password" minlength="10" required>
    <p><button>Create workspace</button></p></form></div>`);
  $('#f').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('POST', '/api/setup', Object.fromEntries(new FormData(e.target))); location.hash = '#/search'; route(); } catch (err) { fail(err); }
  });
}
function viewLogin() {
  render(h`<div class="card narrow"><h1>Sign in</h1><form id="f">
    <label>Email</label><input type="email" name="email" required autocomplete="username">
    <label>Password</label><input type="password" name="password" required autocomplete="current-password">
    <p><button>Sign in</button></p></form></div>`);
  $('#f').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('POST', '/api/login', Object.fromEntries(new FormData(e.target))); route(); } catch (err) { fail(err); }
  });
}
async function viewInvite(token) {
  $('#topbar').hidden = true;
  let inv;
  try { inv = await api('GET', `/api/invites/${encodeURIComponent(token)}`); } catch (e) { return render(h`<div class="card narrow">${e.message}</div>`); }
  render(h`<div class="card narrow"><h1>Join ${inv.workspace}</h1><p class="muted">${inv.email} · role: ${inv.role}</p>
    <form id="f"><label>Your name</label><input type="text" name="name" required>
    <label>Choose a password (10+ characters)</label><input type="password" name="password" minlength="10" required>
    <p><button>Join workspace</button></p></form></div>`);
  $('#f').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('POST', `/api/invites/${encodeURIComponent(token)}/accept`, Object.fromEntries(new FormData(e.target))); location.hash = '#/search'; }
    catch (err) { fail(err); }
  });
}

/* ---------- search ---------- */
const TA = [
  ['locations', 'LOCATION', 'Locations'], ['job_titles', 'JOB_TITLE', 'Job titles'],
  ['skills', 'SKILL', 'Skills'], ['companies', 'COMPANY', 'Companies'],
];
const SENIORITY = ['ENTRY', 'SENIOR', 'MANAGER', 'DIRECTOR', 'VP', 'CXO', 'OWNER'];
const SPOTLIGHTS = [['OPEN_TO_WORK', 'Open to work'], ['ACTIVE_TALENT', 'Active talent'], ['INTERESTED_IN_YOUR_COMPANY', 'Interested in your company'], ['HAVE_COMPANY_CONNECTIONS', 'Have company connections'], ['REDISCOVERED_CANDIDATES', 'Rediscovered']];

async function viewSearch() {
  const f = state.search.filters;
  const status = api('GET', '/api/linkedin/status').catch(() => null);
  const saved = api('GET', '/api/searches').catch(() => []);
  render(h`<div class="grid2">
    <div>
      <div class="card" id="status-card"><span class="muted small">Loading seat status…</span></div>
      <div class="card"><h2>Filters</h2>
        <label>Keywords (boolean OK)</label><input type="text" id="kw" value="${f.keywords}" placeholder='e.g. "backend" AND (Go OR Rust)'>
        ${TA.map(([key, type, label]) => h`<label>${label}</label><div class="typeahead"><input type="text" data-ta="${key}" data-type="${type}" placeholder="Type to search…" autocomplete="off"><div class="suggest" hidden></div></div><div class="chips" data-chips="${key}"></div>`)}
        <div class="checks"><label><input type="checkbox" id="cur-title" ${f.current_title_only ? 'checked' : ''}> Current title only</label>
        <label><input type="checkbox" id="cur-co" ${f.current_company_only ? 'checked' : ''}> Current company only</label></div>
        <label>Years of experience</label><div class="row"><input type="number" id="ymin" min="0" max="30" value="${f.years_min}" placeholder="min"><input type="number" id="ymax" min="0" max="30" value="${f.years_max}" placeholder="max"></div>
        <label>Seniority</label><div class="checks">${SENIORITY.map((s) => h`<label><input type="checkbox" data-sen="${s}" ${f.seniority.includes(s) ? 'checked' : ''}> ${s[0] + s.slice(1).toLowerCase()}</label>`)}</div>
        <label>Spotlights</label><div class="checks">${SPOTLIGHTS.map(([v, l]) => h`<label><input type="checkbox" data-spot="${v}" ${f.spotlights.includes(v) ? 'checked' : ''}> ${l}</label>`)}</div>
        <label>Workplace</label><div class="checks">${['ON_SITE', 'HYBRID', 'REMOTE'].map((w) => h`<label><input type="checkbox" data-wp="${w}" ${f.workplace_type.includes(w) ? 'checked' : ''}> ${w.replace('_', '-').toLowerCase()}</label>`)}</div>
        <label>Hide profiles viewed in</label><select id="hide"><option value="">Don't hide</option>${['PAST_MONTH', 'PAST_3_MONTHS', 'PAST_6_MONTHS', 'PAST_YEAR'].map((v) => h`<option value="${v}" ${f.hide_viewed === v ? 'selected' : ''}>${v.replace(/_/g, ' ').toLowerCase()}</option>`)}</select>
        <p class="row"><button id="go">Search</button><button class="ghost" id="reset">Reset</button><button class="ghost" id="save-search">Save</button></p>
      </div>
      <div class="card" id="saved-card"><h3>Saved searches</h3><div id="saved-list" class="small muted">Loading…</div></div>
    </div>
    <div class="card"><div class="row"><h2 class="grow" id="res-title">Results</h2></div><div id="results"></div><div id="more"></div></div>
  </div>`);

  const chipsFor = (key) => {
    $(`[data-chips="${key}"]`).innerHTML = f[key].map((x, i) => h`<span class="chip">${x.name}<button data-rm="${key}:${i}" title="Remove">×</button></span>`.s).join('');
  };
  TA.forEach(([key]) => chipsFor(key));
  view.addEventListener('click', (e) => {
    const rm = e.target.dataset.rm;
    if (rm) { const [k, i] = rm.split(':'); f[k].splice(Number(i), 1); chipsFor(k); }
  });
  document.querySelectorAll('[data-ta]').forEach((input) => {
    const box = input.nextElementSibling; let t;
    input.addEventListener('input', () => {
      clearTimeout(t);
      const v = input.value.trim();
      if (v.length < 2) { box.hidden = true; return; }
      t = setTimeout(async () => {
        try {
          const opts = await api('GET', `/api/linkedin/parameters?type=${input.dataset.type}&q=${encodeURIComponent(v)}`);
          box.innerHTML = opts.length ? opts.map((o) => h`<div data-id="${o.id}" data-name="${o.name}">${o.name}</div>`.s).join('') : '<div class="muted">No matches</div>';
          box.hidden = false;
        } catch (err) { fail(err); }
      }, 350);
    });
    box.addEventListener('click', (e) => {
      const d = e.target.closest('[data-id]'); if (!d) return;
      const key = input.dataset.ta;
      if (!f[key].some((x) => x.id === d.dataset.id)) f[key].push({ id: d.dataset.id, name: d.dataset.name });
      chipsFor(key); input.value = ''; box.hidden = true;
    });
    input.addEventListener('blur', () => setTimeout(() => { box.hidden = true; }, 200));
  });

  const collect = () => {
    f.keywords = $('#kw').value; f.current_title_only = $('#cur-title').checked; f.current_company_only = $('#cur-co').checked;
    f.years_min = $('#ymin').value; f.years_max = $('#ymax').value; f.hide_viewed = $('#hide').value;
    f.seniority = [...document.querySelectorAll('[data-sen]:checked')].map((x) => x.dataset.sen);
    f.spotlights = [...document.querySelectorAll('[data-spot]:checked')].map((x) => x.dataset.spot);
    f.workplace_type = [...document.querySelectorAll('[data-wp]:checked')].map((x) => x.dataset.wp);
  };
  const run = async (cursor) => {
    collect();
    const btn = $('#go'); btn.disabled = true;
    if (!cursor) $('#results').innerHTML = '<div class="empty">Searching LinkedIn Recruiter…</div>';
    try {
      const r = await api('POST', '/api/linkedin/search', { filters: f, cursor });
      state.search.results = cursor ? state.search.results.concat(r.results) : r.results;
      state.search.next = r.next_cursor; state.search.total = r.total;
      drawResults();
    } catch (err) { fail(err); if (!cursor) $('#results').innerHTML = ''; } finally { btn.disabled = false; }
  };
  $('#kw').addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
  $('#go').addEventListener('click', () => run());
  $('#reset').addEventListener('click', () => { state.search = { filters: emptyFilters(), results: [], next: null, total: null }; viewSearch(); });
  $('#save-search').addEventListener('click', () => {
    collect();
    openModal(h`<h2>Save search</h2><label>Name</label><input type="text" id="ss-name"><div class="checks"><label><input type="checkbox" id="ss-shared"> Share with my team</label></div>
      <p class="row"><button id="ss-ok">Save</button><button class="ghost" data-action="close-modal">Cancel</button></p>`);
    $('#ss-ok').addEventListener('click', async () => {
      try { await api('POST', '/api/searches', { name: $('#ss-name').value, filters: f, shared: $('#ss-shared').checked }); closeModal(); toast('Search saved'); drawSaved(await api('GET', '/api/searches')); } catch (err) { fail(err); }
    });
  });

  function drawResults() {
    const { results, total, next } = state.search;
    $('#res-title').textContent = total != null ? `Results · ${Number(total).toLocaleString()} people` : 'Results';
    $('#results').innerHTML = results.length ? results.map((p, i) => h`<div class="person">
      ${avatar(p.picture_url, p.name)}
      <div class="grow">
        <div class="name">${safeUrl(p.profile_url) ? h`<a href="${safeUrl(p.profile_url)}" target="_blank" rel="noopener">${p.name}</a>` : p.name}
          ${p.is_open_to_work ? h`<span class="badge ok">Open to work</span>` : ''}
          ${p.network_distance ? h`<span class="badge">${p.network_distance.replace('_DEGREE', '').toLowerCase()}</span>` : ''}</div>
        <div>${p.headline || ''}</div>
        <div class="muted small">${[p.current_title, p.current_company].filter(Boolean).join(' @ ')} ${p.location ? '· ' + p.location : ''}</div>
        ${p.team ? h`<div class="small" style="margin-top:4px">In team DB: ${statusBadge(p.team.status)} ${p.team.owner_name ? h`· owned by <b>${p.team.owner_name}</b>` : '· unowned'} · <a href="#/candidate/${p.team.id}">open</a></div>` : ''}
      </div>
      <div class="row" style="align-items:flex-start">
        <button class="small ghost" data-view="${i}">Profile</button>
        ${canEdit() && !p.team ? h`<button class="small" data-save="${i}">Save</button><button class="small ghost" data-claim="${i}">Save &amp; claim</button>` : ''}
      </div></div>`.s).join('') : '<div class="empty">No results yet. Add filters and search.</div>';
    $('#more').innerHTML = next ? '<p><button class="ghost" id="more-btn">Load more</button></p>' : '';
    if (next) $('#more-btn').addEventListener('click', () => run(next));
  }
  $('#results').addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const idx = Number(b.dataset.save ?? b.dataset.claim ?? b.dataset.view);
    const p = state.search.results[idx]; if (!p) return;
    if (b.dataset.view !== undefined) return showProfile(p.linkedin_id);
    b.disabled = true;
    try {
      const r = await api('POST', '/api/candidates', { profile: p.raw, claim: b.dataset.claim !== undefined });
      p.team = { id: r.id, status: 'shortlisted', owner_name: b.dataset.claim !== undefined ? state.me.name : null };
      toast(r.existed ? 'Already in team database' : 'Saved to team database'); drawResults();
    } catch (err) { fail(err); b.disabled = false; }
  });
  function drawSaved(list) {
    $('#saved-list').innerHTML = list.length ? list.map((s) => h`<div class="row small"><a href="#" data-load="${s.id}" class="grow">${s.name}</a>${s.shared ? h`<span class="badge">shared · ${s.author}</span>` : ''}${s.user_id === state.me.id ? h`<button class="small ghost" data-del="${s.id}">×</button>` : ''}</div>`.s).join('') : 'None yet.';
    $('#saved-list').onclick = async (e) => {
      if (e.target.dataset.load) {
        e.preventDefault();
        const s = list.find((x) => String(x.id) === e.target.dataset.load);
        state.search.filters = { ...emptyFilters(), ...s.filters }; state.search.results = []; await viewSearch(); $('#go').click();
      } else if (e.target.dataset.del) {
        await api('DELETE', `/api/searches/${e.target.dataset.del}`); drawSaved(await api('GET', '/api/searches'));
      }
    };
  }
  if (state.search.results.length) drawResults(); else $('#results').innerHTML = '<div class="empty">Add filters and search LinkedIn Recruiter.</div>';
  saved.then(drawSaved);
  status.then((s) => {
    $('#status-card').innerHTML = s ? h`<div class="stats">
      <div><div class="stat">${s.inmail_credits ?? '—'}</div><div class="muted small">Recruiter InMail credits (shared)</div></div>
      <div><div class="stat">${s.my_inmails_today}/${s.daily_inmail_limit}</div><div class="muted small">My InMails today</div></div></div>
      <div class="small muted" style="margin-top:8px">Seat: ${s.account.name || s.account.id} ${s.account.status ? h`<span class="badge ${s.account.status === 'running' ? 'ok' : 'warn'}">${s.account.status}</span>` : ''}</div>`.s
      : '<span class="muted small">Seat status unavailable.</span>';
  });
}

async function showProfile(linkedinId) {
  openModal(h`<div class="empty">Loading profile…</div>`);
  try {
    const p = await api('GET', `/api/linkedin/profile/${encodeURIComponent(linkedinId)}`);
    openModal(profileHtml(p));
  } catch (e) { openModal(h`<p>${e.message}</p><button data-action="close-modal">Close</button>`); }
}
function profileHtml(p) {
  const exp = p.work_experience || []; const edu = p.education || []; const skills = p.skills || [];
  return h`<div class="row">${avatar(p.public_picture_url, p.display_name)}<div class="grow"><h2 style="margin:0">${p.display_name || ''}</h2><div>${p.headline || ''}</div><div class="muted small">${p.location || ''}</div></div><button class="ghost small" data-action="close-modal">Close</button></div>
    ${p.summary ? h`<h3 style="margin-top:16px">About</h3><pre class="msg">${p.summary}</pre>` : ''}
    ${exp.length ? h`<h3 style="margin-top:16px">Experience</h3>${exp.slice(0, 8).map((w) => h`<div style="margin-bottom:8px"><b>${w.job_title || ''}</b> · ${w.company?.name || ''}<div class="muted small">${w.started_on || ''} – ${w.ended_on || 'present'} ${w.location ? '· ' + w.location : ''}</div></div>`)}` : ''}
    ${edu.length ? h`<h3>Education</h3>${edu.slice(0, 5).map((e) => h`<div class="small">${e.school?.name || ''} ${e.degree ? '· ' + e.degree : ''}</div>`)}` : ''}
    ${skills.length ? h`<h3 style="margin-top:12px">Skills</h3><div class="chips">${skills.slice(0, 30).map((s) => h`<span class="chip">${s.name}</span>`)}</div>` : ''}
    ${safeUrl(p.profile_url) ? h`<p><a href="${safeUrl(p.profile_url)}" target="_blank" rel="noopener">Open on LinkedIn ↗</a></p>` : ''}`;
}

/* ---------- candidates ---------- */
async function viewCandidates() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const status = params.get('status') || ''; const owner = params.get('owner') || ''; const qs = params.get('q') || '';
  const [data, team] = await Promise.all([
    api('GET', `/api/candidates?${new URLSearchParams({ status, owner, q: qs })}`),
    api('GET', '/api/team'),
  ]);
  const link = (o) => '#/candidates?' + new URLSearchParams({ status, owner, q: qs, ...o });
  const total = Object.values(data.counts).reduce((a, b) => a + b, 0);
  render(h`<h1>Team candidates</h1>
    <div class="tabs"><a href="${link({ status: '' })}" class="${!status ? 'active' : ''}">All · ${total}</a>
      ${state.statuses.map((s) => h`<a href="${link({ status: s })}" class="${status === s ? 'active' : ''}">${s} · ${data.counts[s] || 0}</a>`)}</div>
    <div class="card"><div class="row">
      <input type="text" id="q" class="grow" placeholder="Search name, headline, company, location" value="${qs}" style="max-width:360px">
      <select id="owner"><option value="">Any owner</option><option value="me" ${owner === 'me' ? 'selected' : ''}>Mine</option><option value="none" ${owner === 'none' ? 'selected' : ''}>Unowned</option>
        ${team.members.map((m) => h`<option value="${m.id}" ${owner === String(m.id) ? 'selected' : ''}>${m.name}</option>`)}</select></div>
    ${data.candidates.length ? h`<table><thead><tr><th></th><th>Candidate</th><th>Stage</th><th>Owner</th><th>Last InMail</th><th>Updated</th></tr></thead><tbody>
      ${data.candidates.map((c) => h`<tr><td style="width:56px">${avatar(c.picture_url, c.name)}</td>
        <td><a href="#/candidate/${c.id}"><b>${c.name}</b></a><div class="small">${c.headline || ''}</div><div class="muted small">${c.location || ''}</div></td>
        <td>${statusBadge(c.status)}</td><td>${c.owner_name || h`<span class="muted">—</span>`}</td>
        <td class="small">${fmtDate(c.last_contacted) || '—'}</td><td class="small muted">${fmtDate(c.updated_at)}</td></tr>`)}
      </tbody></table>` : h`<div class="empty">No candidates here. Save people from Search.</div>`}</div>`);
  let t;
  $('#q').addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { location.hash = link({ q: e.target.value }); }, 400); });
  $('#owner').addEventListener('change', (e) => { location.hash = link({ owner: e.target.value }); });
}

async function viewCandidate(id) {
  const [d, team, templates] = await Promise.all([api('GET', `/api/candidates/${id}`), api('GET', '/api/team'), api('GET', '/api/templates')]);
  const c = d.candidate;
  const mine = c.owner_id === state.me.id;
  const mayAct = canEdit() && (!c.owner_id || mine || isAdmin());
  render(h`<p><a href="#/candidates">← Candidates</a></p>
  <div class="grid2"><div>
    <div class="card"><div class="row">${avatar(c.picture_url, c.name)}<div class="grow"><h2 style="margin:0">${c.name}</h2><div class="small">${c.headline || ''}</div></div></div>
      <p class="muted small">${[c.current_title, c.current_company].filter(Boolean).join(' @ ')}<br>${c.location || ''}</p>
      ${safeUrl(c.profile_url) ? h`<p><a href="${safeUrl(c.profile_url)}" target="_blank" rel="noopener">LinkedIn profile ↗</a> · <a href="#" id="full">Full profile</a></p>` : ''}
      <label>Stage</label><select id="status" ${mayAct ? '' : 'disabled'}>${state.statuses.map((s) => h`<option ${s === c.status ? 'selected' : ''}>${s}</option>`)}</select>
      <label>Owner</label>
      <div class="row"><span class="grow">${c.owner_name || h`<span class="muted">Unowned</span>`}</span>
        ${canEdit() && !c.owner_id ? h`<button class="small" id="claim">Claim</button>` : ''}
        ${canEdit() && (mine || (isAdmin() && c.owner_id)) ? h`<button class="small ghost" id="release">Release</button>` : ''}</div>
      ${isAdmin() ? h`<label>Assign to</label><select id="assign"><option value="">—</option>${team.members.filter((m) => m.active).map((m) => h`<option value="${m.id}" ${m.id === c.owner_id ? 'selected' : ''}>${m.name}</option>`)}</select>` : ''}
      <p class="muted small">Added by ${c.added_by_name || '—'} · ${fmtDate(c.created_at)}</p>
      ${isAdmin() ? h`<button class="small danger" id="delete">Delete from team DB</button>` : ''}
    </div>
    ${canEdit() ? h`<div class="card"><h3>Add to Recruiter project pipeline</h3><select id="proj"><option value="">Loading projects…</option></select><select id="stage" style="margin-top:6px" disabled><option value="">Stage</option></select><p><button class="small" id="pipe" disabled>Save to pipeline</button></p></div>` : ''}
  </div>
  <div>
    ${mayAct ? h`<div class="card"><h2>Send Recruiter InMail</h2>
      ${templates.length ? h`<label>Template</label><select id="tpl"><option value="">— none —</option>${templates.map((t) => h`<option value="${t.id}">${t.name}</option>`)}</select>` : ''}
      <label>Subject</label><input type="text" id="subj" maxlength="200">
      <label>Message</label><textarea id="body" maxlength="8000"></textarea>
      <label>Signature</label><input type="text" id="sig" value="${state.workspace.default_signature || state.me.name}">
      <p class="row"><button id="send">Review &amp; send</button><span class="muted small">Uses one shared InMail credit. Sending claims the candidate for you.</span></p></div>`
      : h`<div class="card muted">${c.owner_id ? `Owned by ${c.owner_name}. Only they or an admin can contact or move this candidate.` : 'Viewers cannot contact candidates.'}</div>`}
    <div class="card"><h2>Notes</h2>${canEdit() ? h`<textarea id="note" placeholder="Share context with your team" style="min-height:70px"></textarea><p><button class="small" id="add-note">Add note</button></p>` : ''}
      ${d.notes.map((n) => h`<div style="border-top:1px solid var(--line);padding:8px 0"><b>${n.author || '—'}</b> <span class="muted small">${fmtDate(n.created_at)}</span><pre class="msg">${n.body}</pre></div>`)}</div>
    <div class="card"><h2>Outreach</h2>${d.outreach.length ? d.outreach.map((o) => h`<div style="border-top:1px solid var(--line);padding:8px 0"><b>${o.subject}</b> <span class="badge ${o.status === 'sent' ? 'ok' : 'warn'}">${o.status}</span> <span class="muted small">by ${o.sender || '—'} · ${fmtDate(o.created_at)}</span>${o.error ? h`<div class="small" style="color:var(--warn)">${o.error}</div>` : ''}<pre class="msg">${o.body}</pre></div>`) : h`<p class="muted">No InMails sent yet.</p>`}</div>
    <div class="card"><h2>History</h2>${d.history.map((a) => h`<div class="small"><span class="muted">${fmtDate(a.created_at)}</span> · <b>${a.user || '—'}</b> ${a.action.replace(/_/g, ' ')} ${a.detail ? '· ' + a.detail : ''}</div>`)}</div>
  </div></div>`);

  const reload = () => viewCandidate(id);
  const patch = async (body) => { try { await api('PATCH', `/api/candidates/${c.id}`, body); toast('Updated'); reload(); } catch (e) { fail(e); reload(); } };
  $('#full')?.addEventListener('click', (e) => { e.preventDefault(); showProfile(c.linkedin_id); });
  $('#status')?.addEventListener('change', (e) => patch({ status: e.target.value }));
  $('#claim')?.addEventListener('click', () => patch({ owner: 'me' }));
  $('#release')?.addEventListener('click', () => patch({ owner: null }));
  $('#assign')?.addEventListener('change', (e) => e.target.value && patch({ owner: Number(e.target.value) }));
  $('#delete')?.addEventListener('click', async () => {
    if (!confirm(`Delete ${c.name} and all notes/outreach history from the team database?`)) return;
    try { await api('DELETE', `/api/candidates/${c.id}`); location.hash = '#/candidates'; } catch (e) { fail(e); }
  });
  $('#add-note')?.addEventListener('click', async () => {
    try { await api('POST', `/api/candidates/${c.id}/notes`, { body: $('#note').value }); reload(); } catch (e) { fail(e); }
  });
  $('#tpl')?.addEventListener('change', (e) => {
    const t = templates.find((x) => String(x.id) === e.target.value);
    if (t) { $('#subj').value = fill(t.subject, c); $('#body').value = fill(t.body, c); }
  });
  $('#send')?.addEventListener('click', () => {
    const msg = { subject: $('#subj').value.trim(), body: $('#body').value.trim(), signature: $('#sig').value.trim() };
    if (!msg.subject || !msg.body) return toast('Subject and message are required', true);
    if (/\{\{.*?\}\}/.test(msg.subject + msg.body)) return toast('Message still has an unfilled {{placeholder}}', true);
    const send = async (force) => {
      $('#confirm-send').disabled = true;
      try { await api('POST', `/api/candidates/${c.id}/inmail`, { ...msg, force }); closeModal(); toast('InMail sent'); reload(); }
      catch (e) {
        if (e.status === 409 && !force && confirm(`${e.message}\n\nSend anyway?`)) return send(true);
        fail(e); $('#confirm-send').disabled = false;
      }
    };
    openModal(h`<h2>Send this InMail to ${c.name}?</h2><p class="muted small">From the shared LinkedIn Recruiter seat. This cannot be undone.</p>
      <p><b>${msg.subject}</b></p><pre class="msg">${msg.body}\n\n${msg.signature}</pre>
      <p class="row"><button id="confirm-send">Send InMail</button><button class="ghost" data-action="close-modal">Cancel</button></p>`);
    $('#confirm-send').addEventListener('click', () => send(false));
  });
  if ($('#proj')) {
    api('GET', '/api/linkedin/projects').then((ps) => {
      $('#proj').innerHTML = h`<option value="">Choose project</option>${ps.filter((p) => !p.archived).map((p) => h`<option value="${p.id}">${p.name}</option>`)}`.s;
    }).catch((e) => { $('#proj').innerHTML = h`<option>${e.message}</option>`.s; });
    $('#proj').addEventListener('change', async (e) => {
      $('#stage').disabled = true; $('#pipe').disabled = true;
      if (!e.target.value) return;
      try {
        const p = await api('GET', `/api/linkedin/projects/${encodeURIComponent(e.target.value)}`);
        $('#stage').innerHTML = p.stages.filter((s) => s.accepts !== false).map((s) => h`<option value="${s.id}">${s.name} (${s.count ?? 0})</option>`.s).join('');
        $('#stage').disabled = false; $('#pipe').disabled = false;
      } catch (err) { fail(err); }
    });
    $('#pipe').addEventListener('click', async () => {
      const proj = $('#proj'); const st = $('#stage');
      try {
        await api('POST', `/api/candidates/${c.id}/pipeline`, { project_id: proj.value, stage_id: st.value,
          project_name: proj.selectedOptions[0].text, stage_name: st.selectedOptions[0].text });
        toast('Saved to Recruiter pipeline'); reload();
      } catch (e) { fail(e); }
    });
  }
}

/* ---------- templates ---------- */
async function viewTemplates() {
  const list = await api('GET', '/api/templates');
  render(h`<h1>Message templates</h1>
    ${canEdit() ? h`<div class="card"><h2>New template</h2><p class="muted small">Placeholders: {{first_name}}, {{name}}, {{company}}, {{title}}</p>
      <label>Name</label><input type="text" id="t-name"><label>Subject</label><input type="text" id="t-subj">
      <label>Body</label><textarea id="t-body">Hi {{first_name}},\n\n</textarea><p><button id="t-add">Add template</button></p></div>` : ''}
    ${list.map((t) => h`<div class="card"><div class="row"><h3 class="grow">${t.name}</h3><span class="muted small">by ${t.author || '—'}</span>${canEdit() ? h`<button class="small danger" data-del="${t.id}">Delete</button>` : ''}</div><b>${t.subject}</b><pre class="msg">${t.body}</pre></div>`)}
    ${list.length ? '' : h`<div class="empty">No templates yet.</div>`}`);
  $('#t-add')?.addEventListener('click', async () => {
    try { await api('POST', '/api/templates', { name: $('#t-name').value, subject: $('#t-subj').value, body: $('#t-body').value }); viewTemplates(); } catch (e) { fail(e); }
  });
  view.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Delete this template?')) return;
    try { await api('DELETE', `/api/templates/${b.dataset.del}`); viewTemplates(); } catch (e) { fail(e); }
  }));
}

/* ---------- team ---------- */
async function viewTeam() {
  const t = await api('GET', '/api/team');
  render(h`<h1>Team</h1>
    ${isAdmin() ? h`<div class="card"><h2>Invite a recruiter</h2><div class="row"><input type="email" id="inv-email" placeholder="email@company.com" class="grow" style="max-width:320px">
      <select id="inv-role" style="width:auto"><option value="recruiter">Recruiter</option><option value="viewer">Viewer (read-only)</option><option value="admin">Admin</option></select><button id="inv">Create invite link</button></div><div id="inv-out"></div>
      ${t.invites.length ? h`<p class="muted small">Pending: ${t.invites.map((i) => `${i.email} (${i.role})`).join(', ')}</p>` : ''}</div>` : ''}
    <div class="card"><table><thead><tr><th>Member</th><th>Role</th><th>Owned candidates</th><th>InMails today / total</th><th>Status</th></tr></thead><tbody>
    ${t.members.map((m) => h`<tr><td><b>${m.name}</b><div class="muted small">${m.email}</div></td>
      <td>${isAdmin() && m.id !== state.me.id && m.role !== 'owner' ? h`<select data-role="${m.id}" style="width:auto">${['admin', 'recruiter', 'viewer'].map((r) => h`<option ${r === m.role ? 'selected' : ''}>${r}</option>`)}</select>` : m.role}</td>
      <td><a href="#/candidates?owner=${m.id}">${m.owned}</a></td><td>${m.inmails_today} / ${m.inmails_sent}</td>
      <td>${m.active ? h`<span class="badge ok">active</span>` : h`<span class="badge warn">disabled</span>`}
        ${isAdmin() && m.id !== state.me.id && m.role !== 'owner' ? h` <button class="small ghost" data-toggle="${m.id}" data-active="${m.active ? 0 : 1}">${m.active ? 'Disable' : 'Enable'}</button>` : ''}</td></tr>`)}
    </tbody></table><p class="muted small">Disabling a member signs them out and releases their candidates back to the team.</p></div>`);
  $('#inv')?.addEventListener('click', async () => {
    try {
      const r = await api('POST', '/api/team/invites', { email: $('#inv-email').value, role: $('#inv-role').value });
      $('#inv-out').innerHTML = h`<p class="small">Send this one-time link (valid 7 days):</p><div class="copy">${location.origin + r.path}</div>`.s;
    } catch (e) { fail(e); }
  });
  view.querySelectorAll('[data-role]').forEach((s) => s.addEventListener('change', async () => {
    try { await api('PATCH', `/api/team/${s.dataset.role}`, { role: s.value }); toast('Role updated'); } catch (e) { fail(e); viewTeam(); }
  }));
  view.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
    try { await api('PATCH', `/api/team/${b.dataset.toggle}`, { active: b.dataset.active === '1' }); viewTeam(); } catch (e) { fail(e); }
  }));
}

/* ---------- activity ---------- */
async function viewActivity() {
  const list = await api('GET', '/api/activity');
  render(h`<h1>Team activity</h1><div class="card">${list.length ? list.map((a) => h`<div class="small" style="padding:6px 0;border-bottom:1px solid var(--line)">
    <span class="muted">${fmtDate(a.created_at)}</span> · <b>${a.user || '—'}</b> ${a.action.replace(/_/g, ' ')}
    ${a.candidate ? h` · <a href="#/candidate/${a.candidate_id}">${a.candidate}</a>` : ''} ${a.detail && a.action !== 'searched' ? '· ' + a.detail : ''}</div>`) : h`<div class="empty">Nothing yet.</div>`}</div>`);
}

/* ---------- settings ---------- */
function viewSettings() {
  const ws = state.workspace;
  render(h`<h1>Settings</h1>
    ${isAdmin() ? h`<div class="card"><h2>Workspace</h2><label>Name</label><input type="text" id="ws-n" value="${ws.name}">
      <label>Daily InMail limit per recruiter</label><input type="number" id="ws-l" min="0" max="500" value="${ws.daily_inmail_limit}">
      <p class="muted small">Protects the shared Recruiter seat from overuse and LinkedIn restrictions.</p>
      <label>Default InMail signature</label><input type="text" id="ws-s" value="${ws.default_signature}">
      <p><button id="ws-save">Save</button></p></div>` : ''}
    <div class="card"><h2>Change password</h2><label>Current</label><input type="password" id="pw-c"><label>New (10+ characters)</label><input type="password" id="pw-n">
      <p><button id="pw-save">Update password</button></p></div>`);
  $('#ws-save')?.addEventListener('click', async () => {
    try { await api('PATCH', '/api/workspace', { name: $('#ws-n').value, daily_inmail_limit: Number($('#ws-l').value), default_signature: $('#ws-s').value }); toast('Saved'); route(); } catch (e) { fail(e); }
  });
  $('#pw-save').addEventListener('click', async () => {
    try { await api('POST', '/api/me/password', { current: $('#pw-c').value, next: $('#pw-n').value }); toast('Password updated'); $('#pw-c').value = ''; $('#pw-n').value = ''; } catch (e) { fail(e); }
  });
}

/* ---------- platform (multi-tenant admin) ---------- */
async function viewPlatform() {
  const [wss, accounts] = await Promise.all([api('GET', '/api/platform/workspaces'), api('GET', '/api/platform/accounts').catch((e) => ({ error: e.message }))]);
  const accs = Array.isArray(accounts) ? accounts : [];
  render(h`<h1>Platform</h1>
    <div class="card"><h2>Workspaces</h2><p class="muted small">Each workspace (team / client) is isolated and bound to one LinkedIn Recruiter account connected in Unipile.</p>
    ${accounts.error ? h`<p style="color:var(--warn)">Could not list Unipile accounts: ${accounts.error}</p>` : ''}
    <table><thead><tr><th>Workspace</th><th>Members</th><th>LinkedIn account</th></tr></thead><tbody>
    ${wss.map((w) => h`<tr><td><b>${w.name}</b></td><td>${w.members}</td><td><select data-ws="${w.id}"><option value="">— not connected —</option>
      ${accs.map((a) => h`<option value="${a.id}" ${a.id === w.unipile_account_id ? 'selected' : ''}>${a.name || a.id} (${a.id}) · recruiter: ${a.recruiter || 'n/a'}</option>`)}
      ${w.unipile_account_id && !accs.some((a) => a.id === w.unipile_account_id) ? h`<option selected value="${w.unipile_account_id}">${w.unipile_account_id}</option>` : ''}</select></td></tr>`)}
    </tbody></table></div>
    <div class="card"><h2>New workspace</h2><div class="row"><input type="text" id="nw-name" placeholder="Workspace name" style="max-width:260px"><input type="email" id="nw-owner" placeholder="Owner email" style="max-width:260px"><button id="nw">Create &amp; invite owner</button></div><div id="nw-out"></div></div>`);
  view.querySelectorAll('[data-ws]').forEach((s) => s.addEventListener('change', async () => {
    try { await api('PATCH', `/api/platform/workspaces/${s.dataset.ws}`, { unipile_account_id: s.value || null }); toast('Account binding updated'); route(); } catch (e) { fail(e); viewPlatform(); }
  }));
  $('#nw').addEventListener('click', async () => {
    try {
      const r = await api('POST', '/api/platform/workspaces', { name: $('#nw-name').value, owner_email: $('#nw-owner').value });
      $('#nw-out').innerHTML = h`<p class="small">Owner invite link (valid 7 days):</p><div class="copy">${location.origin + r.path}</div>`.s;
    } catch (e) { fail(e); }
  });
}

route();
