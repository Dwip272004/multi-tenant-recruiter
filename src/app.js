'use strict';
const path = require('node:path');
const express = require('express');
const { tx } = require('./db');
const A = require('./auth');
const { UnipileError } = require('./unipile');

const STATUSES = ['new', 'shortlisted', 'contacted', 'replied', 'interviewing', 'offer', 'hired', 'rejected'];
const ROLES = ['owner', 'admin', 'recruiter', 'viewer'];
const PARAM_TYPES = ['LOCATION', 'JOB_TITLE', 'SKILL', 'COMPANY', 'INDUSTRY', 'SCHOOL', 'JOB_FUNCTION'];

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => new HttpError(400, msg);
const str = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Builds the Express app. `unipile` is a UnipileClient or MockUnipileClient. */
function createApp({ db, unipile, env = process.env }) {
  const app = express();
  const secureCookies = env.COOKIE_SECURE === '1';
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY === '1');
  app.use(express.json({ limit: '200kb' }));
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' https://media.licdn.com data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    });
    next();
  });
  app.use(A.loadUser(db));

  // CSRF: state-changing API calls must be JSON with a custom header (cannot be sent cross-site without CORS).
  app.use('/api', (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.get('x-requested-with') !== 'mtr') return res.status(403).json({ error: 'Missing CSRF header' });
    next();
  });

  /* ---------------- helpers ---------------- */
  const q = {
    workspace: db.prepare('SELECT * FROM workspaces WHERE id = ?'),
    candidate: db.prepare(`SELECT c.*, o.name AS owner_name, a.name AS added_by_name
      FROM candidates c LEFT JOIN users o ON o.id = c.owner_id LEFT JOIN users a ON a.id = c.added_by
      WHERE c.id = ? AND c.workspace_id = ?`),
    candidateByLi: db.prepare('SELECT * FROM candidates WHERE workspace_id = ? AND linkedin_id = ?'),
    log: db.prepare('INSERT INTO activity (workspace_id, user_id, action, detail, candidate_id) VALUES (?, ?, ?, ?, ?)'),
    sentToday: db.prepare(`SELECT COUNT(*) AS n FROM outreach WHERE user_id = ? AND status = 'sent' AND created_at >= datetime('now','start of day')`),
  };
  const log = (req, action, detail = null, candidateId = null) =>
    q.log.run(req.user.workspace_id, req.user.id, action, detail, candidateId);
  const accountOf = (req) => {
    const ws = q.workspace.get(req.user.workspace_id);
    if (!ws.unipile_account_id) throw new HttpError(409, 'No LinkedIn Recruiter account is connected to this workspace yet. Ask a platform admin to bind one.');
    return ws.unipile_account_id;
  };
  const getCandidate = (req, id) => {
    const c = q.candidate.get(Number(id), req.user.workspace_id);
    if (!c) throw new HttpError(404, 'Candidate not found');
    return c;
  };
  const publicUser = (u) => u && {
    id: u.id, name: u.name, email: u.email, role: u.role, is_platform_admin: !!u.is_platform_admin, workspace_id: u.workspace_id,
  };
  const recruiter = A.requireRole('recruiter');
  const viewer = A.requireRole('viewer');
  const admin = A.requireRole('admin');

  const loginAttempts = new Map();
  const throttle = (key) => {
    const now = Date.now();
    const list = (loginAttempts.get(key) || []).filter((t) => now - t < 15 * 60e3);
    list.push(now);
    loginAttempts.set(key, list);
    if (list.length > 10) throw new HttpError(429, 'Too many attempts, try again later');
  };

  /** Extracts the fields we keep from a Recruiter search result / profile. */
  const summarize = (p) => {
    const cur = (p.work_experience || []).find((w) => !w.ended_on) || (p.work_experience || [])[0];
    return {
      linkedin_id: p.id,
      recruiter_candidate_id: p.candidate_id || null,
      public_identifier: p.public_identifier || null,
      name: p.display_name || [p.first_name, p.last_name].filter(Boolean).join(' ') || 'Unknown',
      headline: p.headline || null,
      location: p.location || null,
      current_title: cur?.job_title || null,
      current_company: cur?.company?.name || null,
      profile_url: p.profile_url || null,
      picture_url: p.public_picture_url || null,
      can_send_inmail: p.can_send_inmail === undefined ? null : p.can_send_inmail ? 1 : 0,
      is_open_to_work: !!p.is_open_to_work,
      network_distance: p.network_distance || null,
    };
  };

  /* ---------------- setup & auth ---------------- */
  app.get('/api/bootstrap', (req, res) => {
    const needsSetup = db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
    let workspace = null;
    if (req.user) {
      const ws = q.workspace.get(req.user.workspace_id);
      workspace = { id: ws.id, name: ws.name, connected: !!ws.unipile_account_id, daily_inmail_limit: ws.daily_inmail_limit, default_signature: ws.default_signature };
    }
    res.json({ needsSetup, user: publicUser(req.user), workspace, statuses: STATUSES, mock: unipile.constructor.name === 'MockUnipileClient' });
  });

  app.post('/api/setup', wrap(async (req, res) => {
    const workspaceName = str(req.body.workspace, 120);
    const name = str(req.body.name, 120);
    const email = str(req.body.email, 200).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!workspaceName || !name || !/^\S+@\S+\.\S+$/.test(email)) throw bad('Workspace, name and a valid email are required');
    if (password.length < 10) throw bad('Password must be at least 10 characters');
    const user = tx(db, () => {
      if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) throw new HttpError(409, 'Setup already completed');
      const acct = /^acc_[A-Za-z0-9]+$/.test(env.UNIPILE_ACCOUNT_ID || '') ? env.UNIPILE_ACCOUNT_ID
        : unipile.constructor.name === 'MockUnipileClient' ? 'acc_mock1' : null;
      const ws = db.prepare('INSERT INTO workspaces (name, unipile_account_id) VALUES (?, ?)').run(workspaceName, acct);
      const u = db.prepare(`INSERT INTO users (workspace_id, email, name, password_hash, role, is_platform_admin)
        VALUES (?, ?, ?, ?, 'owner', 1)`).run(ws.lastInsertRowid, email, name, A.hashPassword(password));
      return { id: Number(u.lastInsertRowid), workspace_id: Number(ws.lastInsertRowid) };
    });
    const s = A.createSession(db, user.id);
    res.set('Set-Cookie', A.sessionCookie(s.token, { secure: secureCookies }));
    res.json({ ok: true });
  }));

  app.post('/api/login', wrap(async (req, res) => {
    const email = str(req.body.email, 200).toLowerCase();
    throttle(`${req.ip}|${email}`);
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!u || !u.active || !A.verifyPassword(String(req.body.password || ''), u.password_hash)) {
      throw new HttpError(401, 'Invalid email or password');
    }
    const s = A.createSession(db, u.id);
    res.set('Set-Cookie', A.sessionCookie(s.token, { secure: secureCookies }));
    res.json({ ok: true });
  }));

  app.post('/api/logout', (req, res) => {
    if (req.sessionTokenHash) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(req.sessionTokenHash);
    res.set('Set-Cookie', A.sessionCookie('', { secure: secureCookies, clear: true }));
    res.json({ ok: true });
  });

  app.post('/api/me/password', viewer, wrap(async (req, res) => {
    const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!A.verifyPassword(String(req.body.current || ''), u.password_hash)) throw bad('Current password is wrong');
    const next = String(req.body.next || '');
    if (next.length < 10) throw bad('New password must be at least 10 characters');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(A.hashPassword(next), req.user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(req.user.id, req.sessionTokenHash);
    res.json({ ok: true });
  }));

  /* ---------------- invites & team ---------------- */
  app.get('/api/invites/:token', (req, res) => {
    const inv = db.prepare(`SELECT i.email, i.role, w.name AS workspace FROM invites i JOIN workspaces w ON w.id = i.workspace_id
      WHERE i.token_hash = ? AND i.accepted_at IS NULL AND i.expires_at > ?`).get(A.sha256(req.params.token), new Date().toISOString());
    if (!inv) return res.status(404).json({ error: 'Invite is invalid or expired' });
    res.json(inv);
  });

  app.post('/api/invites/:token/accept', wrap(async (req, res) => {
    const name = str(req.body.name, 120);
    const password = String(req.body.password || '');
    if (!name) throw bad('Name is required');
    if (password.length < 10) throw bad('Password must be at least 10 characters');
    const userId = tx(db, () => {
      const inv = db.prepare('SELECT * FROM invites WHERE token_hash = ? AND accepted_at IS NULL AND expires_at > ?')
        .get(A.sha256(req.params.token), new Date().toISOString());
      if (!inv) throw new HttpError(404, 'Invite is invalid or expired');
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(inv.email)) throw new HttpError(409, 'An account with this email already exists');
      const r = db.prepare('INSERT INTO users (workspace_id, email, name, password_hash, role) VALUES (?, ?, ?, ?, ?)')
        .run(inv.workspace_id, inv.email, name, A.hashPassword(password), inv.role);
      db.prepare("UPDATE invites SET accepted_at = datetime('now') WHERE token_hash = ?").run(inv.token_hash);
      q.log.run(inv.workspace_id, r.lastInsertRowid, 'joined', `${name} joined as ${inv.role}`, null);
      return Number(r.lastInsertRowid);
    });
    const s = A.createSession(db, userId);
    res.set('Set-Cookie', A.sessionCookie(s.token, { secure: secureCookies }));
    res.json({ ok: true });
  }));

  app.get('/api/team', viewer, (req, res) => {
    const members = db.prepare(`SELECT u.id, u.name, u.email, u.role, u.active, u.created_at,
        (SELECT COUNT(*) FROM candidates c WHERE c.owner_id = u.id) AS owned,
        (SELECT COUNT(*) FROM outreach o WHERE o.user_id = u.id AND o.status = 'sent') AS inmails_sent,
        (SELECT COUNT(*) FROM outreach o WHERE o.user_id = u.id AND o.status = 'sent' AND o.created_at >= datetime('now','start of day')) AS inmails_today
      FROM users u WHERE u.workspace_id = ? ORDER BY u.created_at`).all(req.user.workspace_id);
    const invites = A.ROLE_RANK[req.user.role] >= A.ROLE_RANK.admin
      ? db.prepare(`SELECT email, role, expires_at FROM invites WHERE workspace_id = ? AND accepted_at IS NULL AND expires_at > ?`)
        .all(req.user.workspace_id, new Date().toISOString())
      : [];
    res.json({ members, invites });
  });

  app.post('/api/team/invites', admin, wrap(async (req, res) => {
    const email = str(req.body.email, 200).toLowerCase();
    const role = req.body.role;
    if (!/^\S+@\S+\.\S+$/.test(email)) throw bad('Valid email required');
    if (!['admin', 'recruiter', 'viewer'].includes(role)) throw bad('Role must be admin, recruiter or viewer');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'That email already has an account');
    const token = A.randomToken();
    db.prepare('INSERT INTO invites (token_hash, workspace_id, email, role, invited_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(A.sha256(token), req.user.workspace_id, email, role, req.user.id, new Date(Date.now() + 7 * 864e5).toISOString());
    log(req, 'invited', `${email} as ${role}`);
    res.json({ token, path: `/#/invite/${token}` });
  }));

  app.patch('/api/team/:id', admin, wrap(async (req, res) => {
    const target = db.prepare('SELECT * FROM users WHERE id = ? AND workspace_id = ?').get(Number(req.params.id), req.user.workspace_id);
    if (!target) throw new HttpError(404, 'Member not found');
    if (target.id === req.user.id) throw bad('You cannot change your own role or access');
    if (target.role === 'owner' && req.user.role !== 'owner') throw new HttpError(403, 'Only the owner can change the owner');
    if (req.body.role !== undefined) {
      if (!['admin', 'recruiter', 'viewer'].includes(req.body.role)) throw bad('Invalid role');
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(req.body.role, target.id);
    }
    if (req.body.active !== undefined) {
      db.prepare('UPDATE users SET active = ? WHERE id = ?').run(req.body.active ? 1 : 0, target.id);
      if (!req.body.active) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
        db.prepare('UPDATE candidates SET owner_id = NULL WHERE owner_id = ?').run(target.id);
      }
    }
    log(req, 'member_updated', `${target.email}: ${JSON.stringify(req.body)}`);
    res.json({ ok: true });
  }));

  app.patch('/api/workspace', admin, wrap(async (req, res) => {
    const ws = q.workspace.get(req.user.workspace_id);
    const name = req.body.name !== undefined ? str(req.body.name, 120) : ws.name;
    const limit = req.body.daily_inmail_limit !== undefined ? Number(req.body.daily_inmail_limit) : ws.daily_inmail_limit;
    const sig = req.body.default_signature !== undefined ? str(req.body.default_signature, 500) : ws.default_signature;
    if (!name) throw bad('Name required');
    if (!Number.isInteger(limit) || limit < 0 || limit > 500) throw bad('Daily InMail limit must be 0–500');
    db.prepare('UPDATE workspaces SET name = ?, daily_inmail_limit = ?, default_signature = ? WHERE id = ?').run(name, limit, sig, ws.id);
    log(req, 'workspace_updated');
    res.json({ ok: true });
  }));

  /* ---------------- platform admin (multi-tenant) ---------------- */
  app.get('/api/platform/workspaces', A.requirePlatformAdmin, (_req, res) => {
    res.json(db.prepare(`SELECT w.id, w.name, w.unipile_account_id, w.created_at,
      (SELECT COUNT(*) FROM users u WHERE u.workspace_id = w.id) AS members FROM workspaces w ORDER BY w.id`).all());
  });

  app.get('/api/platform/accounts', A.requirePlatformAdmin, wrap(async (_req, res) => {
    const r = await unipile.listAccounts();
    res.json((r.data || []).map((a) => ({
      id: a.id, name: a.name, status: a.status,
      recruiter: a.metadata?.products_connection_status?.recruiter ?? null,
    })));
  }));

  app.post('/api/platform/workspaces', A.requirePlatformAdmin, wrap(async (req, res) => {
    const name = str(req.body.name, 120);
    const ownerEmail = str(req.body.owner_email, 200).toLowerCase();
    if (!name || !/^\S+@\S+\.\S+$/.test(ownerEmail)) throw bad('Workspace name and owner email required');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(ownerEmail)) throw new HttpError(409, 'That email already has an account');
    const token = A.randomToken();
    tx(db, () => {
      const ws = db.prepare('INSERT INTO workspaces (name) VALUES (?)').run(name);
      db.prepare("INSERT INTO invites (token_hash, workspace_id, email, role, invited_by, expires_at) VALUES (?, ?, ?, 'owner', ?, ?)")
        .run(A.sha256(token), ws.lastInsertRowid, ownerEmail, req.user.id, new Date(Date.now() + 7 * 864e5).toISOString());
    });
    res.json({ token, path: `/#/invite/${token}` });
  }));

  app.patch('/api/platform/workspaces/:id', A.requirePlatformAdmin, wrap(async (req, res) => {
    const id = Number(req.params.id);
    const acct = req.body.unipile_account_id || null;
    if (acct !== null && !/^acc_[A-Za-z0-9]+$/.test(acct)) throw bad('Account id must look like acc_xxx');
    if (acct) {
      const other = db.prepare('SELECT id FROM workspaces WHERE unipile_account_id = ? AND id != ?').get(acct, id);
      if (other) throw new HttpError(409, 'That LinkedIn account is already bound to another workspace');
      await unipile.getAccount(acct); // confirms the API key can reach it
    }
    const r = db.prepare('UPDATE workspaces SET unipile_account_id = ? WHERE id = ?').run(acct, id);
    if (!r.changes) throw new HttpError(404, 'Workspace not found');
    res.json({ ok: true });
  }));

  /* ---------------- LinkedIn Recruiter (via Unipile) ---------------- */
  app.get('/api/linkedin/status', viewer, wrap(async (req, res) => {
    const acct = accountOf(req);
    const [account, credits] = await Promise.allSettled([unipile.getAccount(acct), unipile.inmailCredits(acct)]);
    const ws = q.workspace.get(req.user.workspace_id);
    res.json({
      account: account.status === 'fulfilled'
        ? { id: account.value.id, name: account.value.name, status: account.value.status }
        : { id: acct, error: account.reason.message },
      inmail_credits: credits.status === 'fulfilled' ? credits.value.credits?.recruiter ?? null : null,
      my_inmails_today: q.sentToday.get(req.user.id).n,
      daily_inmail_limit: ws.daily_inmail_limit,
    });
  }));

  app.get('/api/linkedin/parameters', viewer, wrap(async (req, res) => {
    const type = String(req.query.type || '');
    if (!PARAM_TYPES.includes(type)) throw bad('Unsupported parameter type');
    const r = await unipile.searchParameters(accountOf(req), type, str(req.query.q, 100));
    res.json((r.data || []).map((p) => ({ id: p.id, name: p.name })));
  }));

  /** Translates the UI's filter form into a Unipile Recruiter people-search body. */
  const buildSearchBody = (f = {}) => {
    const body = {};
    const ids = (arr) => (Array.isArray(arr) ? arr.filter((x) => x && typeof x.id === 'string').slice(0, 20) : []);
    if (str(f.keywords, 500)) body.keywords = str(f.keywords, 500);
    const loc = ids(f.locations);
    if (loc.length) body.location = loc.map((l) => ({ id: l.id }));
    const titles = ids(f.job_titles);
    if (titles.length) body.job_title = titles.map((t) => ({ id: t.id, name: str(t.name, 200), preferences: f.current_title_only ? 'CURRENT' : 'CURRENT_OR_PAST' }));
    const skills = ids(f.skills);
    if (skills.length) body.skills = skills.map((s) => ({ id: s.id, name: str(s.name, 200) }));
    const companies = ids(f.companies);
    if (companies.length) body.company = companies.map((c) => ({ id: c.id, name: str(c.name, 200), preferences: f.current_company_only ? 'CURRENT' : 'CURRENT_OR_PAST' }));
    const yMin = Number(f.years_min); const yMax = Number(f.years_max);
    if (f.years_min !== '' && f.years_min != null && f.years_max !== '' && f.years_max != null && yMin >= 0 && yMax <= 30 && yMin <= yMax) {
      body.years_of_experience = { min: yMin, max: yMax };
    }
    const sen = ['ENTRY', 'SENIOR', 'MANAGER', 'DIRECTOR', 'VP', 'CXO', 'PARTNER', 'OWNER', 'TRAINING', 'UNPAID'];
    if (Array.isArray(f.seniority)) {
      const s = f.seniority.filter((x) => sen.includes(x));
      if (s.length) body.seniority = s;
    }
    const spots = ['OPEN_TO_WORK', 'ACTIVE_TALENT', 'REDISCOVERED_CANDIDATES', 'INTERNAL_CANDIDATES', 'INTERESTED_IN_YOUR_COMPANY', 'HAVE_COMPANY_CONNECTIONS'];
    if (Array.isArray(f.spotlights)) {
      const s = f.spotlights.filter((x) => spots.includes(x));
      if (s.length) body.spotlights = s;
    }
    if (Array.isArray(f.workplace_type)) {
      const w = f.workplace_type.filter((x) => ['ON_SITE', 'HYBRID', 'REMOTE'].includes(x));
      if (w.length) body.workplace_type = w;
    }
    if (f.hide_viewed && ['PAST_MONTH', 'PAST_3_MONTHS', 'PAST_6_MONTHS', 'PAST_YEAR'].includes(f.hide_viewed)) {
      body.hide_previously_viewed = { timespan: f.hide_viewed };
    }
    return body;
  };

  app.post('/api/linkedin/search', viewer, wrap(async (req, res) => {
    const body = buildSearchBody(req.body.filters);
    if (!Object.keys(body).length) throw bad('Add at least one search filter');
    const cursor = typeof req.body.cursor === 'string' ? req.body.cursor.slice(0, 2000) : undefined;
    const r = await unipile.searchPeople(accountOf(req), body, { cursor, limit: 25 });
    const results = (r.data || []).map((p) => {
      const s = summarize(p);
      const known = q.candidateByLi.get(req.user.workspace_id, s.linkedin_id);
      let team = null;
      if (known) {
        const owner = known.owner_id ? db.prepare('SELECT name FROM users WHERE id = ?').get(known.owner_id) : null;
        team = { id: known.id, status: known.status, owner_name: owner?.name || null };
      }
      return { ...s, team, raw: p };
    });
    if (!cursor) log(req, 'searched', JSON.stringify(body).slice(0, 500));
    res.json({ results, total: r.total_count ?? null, next_cursor: r.next_cursor || null });
  }));

  app.get('/api/linkedin/profile/:id', viewer, wrap(async (req, res) => {
    res.json(await unipile.getProfile(accountOf(req), req.params.id));
  }));

  app.get('/api/linkedin/projects', viewer, wrap(async (req, res) => {
    const r = await unipile.listProjects(accountOf(req));
    res.json((r.data || []).map((p) => ({ id: p.id, name: p.name, archived: p.archived, visibility: p.visibility })));
  }));

  app.get('/api/linkedin/projects/:id', viewer, wrap(async (req, res) => {
    const p = await unipile.getProject(accountOf(req), req.params.id);
    res.json({ id: p.id, name: p.name, stages: (p.pipeline?.stages || []).map((s) => ({ id: s.id, name: s.name, count: s.candidates_count, accepts: s.accepts_candidates })) });
  }));

  /* ---------------- shared candidate database ---------------- */
  app.get('/api/candidates', viewer, (req, res) => {
    const where = ['c.workspace_id = ?'];
    const args = [req.user.workspace_id];
    if (STATUSES.includes(req.query.status)) { where.push('c.status = ?'); args.push(req.query.status); }
    if (req.query.owner === 'me') { where.push('c.owner_id = ?'); args.push(req.user.id); }
    else if (req.query.owner === 'none') where.push('c.owner_id IS NULL');
    else if (/^\d+$/.test(req.query.owner || '')) { where.push('c.owner_id = ?'); args.push(Number(req.query.owner)); }
    const term = str(req.query.q, 100);
    if (term) {
      where.push("(c.name LIKE ? ESCAPE '\\' OR c.headline LIKE ? ESCAPE '\\' OR c.current_company LIKE ? ESCAPE '\\' OR c.location LIKE ? ESCAPE '\\')");
      const like = `%${term.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
      args.push(like, like, like, like);
    }
    const rows = db.prepare(`SELECT c.id, c.name, c.headline, c.location, c.current_title, c.current_company, c.picture_url,
        c.profile_url, c.status, c.owner_id, o.name AS owner_name, c.updated_at,
        (SELECT COUNT(*) FROM notes n WHERE n.candidate_id = c.id) AS notes_count,
        (SELECT MAX(created_at) FROM outreach x WHERE x.candidate_id = c.id AND x.status = 'sent') AS last_contacted
      FROM candidates c LEFT JOIN users o ON o.id = c.owner_id
      WHERE ${where.join(' AND ')} ORDER BY c.updated_at DESC LIMIT 500`).all(...args);
    const counts = db.prepare('SELECT status, COUNT(*) AS n FROM candidates WHERE workspace_id = ? GROUP BY status').all(req.user.workspace_id);
    res.json({ candidates: rows, counts: Object.fromEntries(counts.map((r) => [r.status, r.n])) });
  });

  app.post('/api/candidates', recruiter, wrap(async (req, res) => {
    const p = req.body.profile;
    if (!p || typeof p.id !== 'string' || !p.id) throw bad('profile with id required');
    const s = summarize(p);
    const status = STATUSES.includes(req.body.status) ? req.body.status : 'shortlisted';
    const existing = q.candidateByLi.get(req.user.workspace_id, s.linkedin_id);
    if (existing) return res.json({ id: existing.id, existed: true });
    const r = db.prepare(`INSERT INTO candidates (workspace_id, linkedin_id, recruiter_candidate_id, public_identifier, name, headline, location,
        current_title, current_company, profile_url, picture_url, can_send_inmail, status, owner_id, added_by, snapshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      req.user.workspace_id, s.linkedin_id, s.recruiter_candidate_id, s.public_identifier, s.name, s.headline, s.location,
      s.current_title, s.current_company, s.profile_url, s.picture_url, s.can_send_inmail, status,
      req.body.claim ? req.user.id : null, req.user.id, JSON.stringify(p).slice(0, 100_000));
    const id = Number(r.lastInsertRowid);
    log(req, 'saved_candidate', s.name, id);
    res.json({ id, existed: false });
  }));

  app.get('/api/candidates/:id', viewer, (req, res) => {
    const c = getCandidate(req, req.params.id);
    const notes = db.prepare(`SELECT n.id, n.body, n.created_at, u.name AS author FROM notes n LEFT JOIN users u ON u.id = n.user_id
      WHERE n.candidate_id = ? ORDER BY n.id DESC`).all(c.id);
    const outreach = db.prepare(`SELECT x.id, x.subject, x.body, x.status, x.error, x.created_at, u.name AS sender FROM outreach x
      LEFT JOIN users u ON u.id = x.user_id WHERE x.candidate_id = ? ORDER BY x.id DESC`).all(c.id);
    const history = db.prepare(`SELECT a.action, a.detail, a.created_at, u.name AS user FROM activity a LEFT JOIN users u ON u.id = a.user_id
      WHERE a.candidate_id = ? ORDER BY a.id DESC LIMIT 50`).all(c.id);
    let snapshot = null;
    try { snapshot = JSON.parse(c.snapshot || 'null'); } catch { /* ignore */ }
    delete c.snapshot;
    res.json({ candidate: c, snapshot, notes, outreach, history });
  });

  app.patch('/api/candidates/:id', recruiter, wrap(async (req, res) => {
    const c = getCandidate(req, req.params.id);
    const isAdmin = A.ROLE_RANK[req.user.role] >= A.ROLE_RANK.admin;
    const changes = [];
    if (req.body.status !== undefined) {
      if (!STATUSES.includes(req.body.status)) throw bad('Invalid status');
      if (c.owner_id && c.owner_id !== req.user.id && !isAdmin) throw new HttpError(403, `Owned by ${c.owner_name}; only they or an admin can change the stage`);
      db.prepare("UPDATE candidates SET status = ?, updated_at = datetime('now') WHERE id = ?").run(req.body.status, c.id);
      changes.push(`stage → ${req.body.status}`);
    }
    if (req.body.owner !== undefined) {
      let newOwner = null;
      if (req.body.owner === 'me') newOwner = req.user.id;
      else if (req.body.owner !== null) {
        if (!isAdmin) throw new HttpError(403, 'Only admins can assign candidates to someone else');
        const u = db.prepare('SELECT id FROM users WHERE id = ? AND workspace_id = ? AND active = 1').get(Number(req.body.owner), req.user.workspace_id);
        if (!u) throw bad('Unknown member');
        newOwner = u.id;
      }
      if (c.owner_id && c.owner_id !== req.user.id && !isAdmin) throw new HttpError(403, `Already owned by ${c.owner_name}`);
      // Conditional update so two recruiters claiming at once can't both win.
      const r = db.prepare("UPDATE candidates SET owner_id = ?, updated_at = datetime('now') WHERE id = ? AND owner_id IS ?").run(newOwner, c.id, c.owner_id);
      if (!r.changes) throw new HttpError(409, 'Ownership changed meanwhile, reload and try again');
      changes.push(newOwner ? `owner → ${newOwner === req.user.id ? req.user.name : 'user #' + newOwner}` : 'released');
    }
    if (changes.length) log(req, 'candidate_updated', changes.join(', '), c.id);
    res.json({ ok: true });
  }));

  app.delete('/api/candidates/:id', admin, (req, res) => {
    const c = getCandidate(req, req.params.id);
    db.prepare('DELETE FROM candidates WHERE id = ?').run(c.id);
    log(req, 'candidate_deleted', c.name);
    res.json({ ok: true });
  });

  app.post('/api/candidates/:id/notes', recruiter, (req, res) => {
    const c = getCandidate(req, req.params.id);
    const body = str(req.body.body, 5000);
    if (!body) throw bad('Note is empty');
    db.prepare('INSERT INTO notes (candidate_id, user_id, body) VALUES (?, ?, ?)').run(c.id, req.user.id, body);
    db.prepare("UPDATE candidates SET updated_at = datetime('now') WHERE id = ?").run(c.id);
    log(req, 'note_added', null, c.id);
    res.json({ ok: true });
  });

  app.post('/api/candidates/:id/pipeline', recruiter, wrap(async (req, res) => {
    const c = getCandidate(req, req.params.id);
    const projectId = str(req.body.project_id, 200);
    const stageId = str(req.body.stage_id, 200);
    if (!projectId || !stageId) throw bad('project_id and stage_id required');
    await unipile.saveToPipeline(accountOf(req), projectId, c.recruiter_candidate_id || c.linkedin_id, stageId);
    log(req, 'saved_to_pipeline', `${str(req.body.project_name, 200) || projectId} / ${str(req.body.stage_name, 200) || stageId}`, c.id);
    res.json({ ok: true });
  }));

  /** Sends a Recruiter InMail. Enforces ownership + the per-user daily cap, and claims the candidate. */
  app.post('/api/candidates/:id/inmail', recruiter, wrap(async (req, res) => {
    const c = getCandidate(req, req.params.id);
    const isAdmin = A.ROLE_RANK[req.user.role] >= A.ROLE_RANK.admin;
    if (c.owner_id && c.owner_id !== req.user.id && !isAdmin) throw new HttpError(403, `${c.owner_name} owns this candidate. Ask them or an admin before reaching out.`);
    const subject = str(req.body.subject, 200);
    const text = str(req.body.body, 8000);
    const ws = q.workspace.get(req.user.workspace_id);
    const signature = str(req.body.signature, 500) || ws.default_signature || req.user.name;
    if (!subject || !text) throw bad('Subject and message are required');
    if (q.sentToday.get(req.user.id).n >= ws.daily_inmail_limit) throw new HttpError(429, `Daily InMail limit (${ws.daily_inmail_limit}) reached for you today`);
    const recent = db.prepare(`SELECT u.name, x.created_at FROM outreach x LEFT JOIN users u ON u.id = x.user_id
      WHERE x.candidate_id = ? AND x.status = 'sent' AND x.created_at >= datetime('now','-7 days') ORDER BY x.id DESC LIMIT 1`).get(c.id);
    if (recent && !req.body.force) throw new HttpError(409, `${recent.name} already messaged this candidate on ${recent.created_at} UTC. Resend with force to override.`);

    const acct = accountOf(req);
    let result;
    try {
      result = await unipile.sendInmail(acct, { userId: c.linkedin_id, subject, text, signature });
    } catch (e) {
      db.prepare("INSERT INTO outreach (workspace_id, candidate_id, user_id, subject, body, status, error) VALUES (?, ?, ?, ?, ?, 'failed', ?)")
        .run(req.user.workspace_id, c.id, req.user.id, subject, text, String(e.message).slice(0, 500));
      log(req, 'inmail_failed', e.message, c.id);
      throw e;
    }
    tx(db, () => {
      db.prepare("INSERT INTO outreach (workspace_id, candidate_id, user_id, subject, body, status, chat_id) VALUES (?, ?, ?, ?, ?, 'sent', ?)")
        .run(req.user.workspace_id, c.id, req.user.id, subject, text, result?.chat_id || null);
      db.prepare(`UPDATE candidates SET owner_id = COALESCE(owner_id, ?),
          status = CASE WHEN status IN ('new','shortlisted') THEN 'contacted' ELSE status END, updated_at = datetime('now') WHERE id = ?`)
        .run(req.user.id, c.id);
    });
    log(req, 'inmail_sent', subject, c.id);
    res.json({ ok: true, chat_id: result?.chat_id || null });
  }));

  /* ---------------- templates, saved searches, activity ---------------- */
  app.get('/api/templates', viewer, (req, res) => {
    res.json(db.prepare(`SELECT t.id, t.name, t.subject, t.body, u.name AS author FROM templates t LEFT JOIN users u ON u.id = t.created_by
      WHERE t.workspace_id = ? ORDER BY t.name`).all(req.user.workspace_id));
  });
  app.post('/api/templates', recruiter, (req, res) => {
    const name = str(req.body.name, 120); const subject = str(req.body.subject, 200); const body = str(req.body.body, 8000);
    if (!name || !subject || !body) throw bad('Name, subject and body are required');
    const r = db.prepare('INSERT INTO templates (workspace_id, name, subject, body, created_by) VALUES (?, ?, ?, ?, ?)')
      .run(req.user.workspace_id, name, subject, body, req.user.id);
    log(req, 'template_created', name);
    res.json({ id: Number(r.lastInsertRowid) });
  });
  app.delete('/api/templates/:id', recruiter, (req, res) => {
    const t = db.prepare('SELECT * FROM templates WHERE id = ? AND workspace_id = ?').get(Number(req.params.id), req.user.workspace_id);
    if (!t) throw new HttpError(404, 'Template not found');
    if (t.created_by !== req.user.id && A.ROLE_RANK[req.user.role] < A.ROLE_RANK.admin) throw new HttpError(403, 'Only the author or an admin can delete');
    db.prepare('DELETE FROM templates WHERE id = ?').run(t.id);
    res.json({ ok: true });
  });

  app.get('/api/searches', viewer, (req, res) => {
    res.json(db.prepare(`SELECT s.id, s.name, s.filters, s.shared, s.user_id, u.name AS author FROM saved_searches s LEFT JOIN users u ON u.id = s.user_id
      WHERE s.workspace_id = ? AND (s.user_id = ? OR s.shared = 1) ORDER BY s.name`).all(req.user.workspace_id, req.user.id)
      .map((s) => ({ ...s, filters: JSON.parse(s.filters) })));
  });
  app.post('/api/searches', viewer, (req, res) => {
    const name = str(req.body.name, 120);
    if (!name || typeof req.body.filters !== 'object') throw bad('Name and filters required');
    const r = db.prepare('INSERT INTO saved_searches (workspace_id, user_id, name, filters, shared) VALUES (?, ?, ?, ?, ?)')
      .run(req.user.workspace_id, req.user.id, name, JSON.stringify(req.body.filters).slice(0, 20000), req.body.shared ? 1 : 0);
    res.json({ id: Number(r.lastInsertRowid) });
  });
  app.delete('/api/searches/:id', viewer, (req, res) => {
    db.prepare('DELETE FROM saved_searches WHERE id = ? AND workspace_id = ? AND user_id = ?').run(Number(req.params.id), req.user.workspace_id, req.user.id);
    res.json({ ok: true });
  });

  app.get('/api/activity', viewer, (req, res) => {
    res.json(db.prepare(`SELECT a.id, a.action, a.detail, a.created_at, a.candidate_id, u.name AS user, c.name AS candidate
      FROM activity a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN candidates c ON c.id = a.candidate_id
      WHERE a.workspace_id = ? ORDER BY a.id DESC LIMIT 200`).all(req.user.workspace_id));
  });

  /* ---------------- static & errors ---------------- */
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err instanceof UnipileError) {
      const status = err.status === 401 || err.status === 403 ? 502 : err.status >= 400 && err.status < 500 ? err.status : 502;
      return res.status(status).json({ error: `LinkedIn/Unipile: ${err.message}` });
    }
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    console.error(err);
    res.status(500).json({ error: 'Internal error' });
  });

  return app;
}

module.exports = { createApp, STATUSES, ROLES };
