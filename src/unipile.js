'use strict';
/**
 * Minimal Unipile API v2 client for the LinkedIn Recruiter routes this app uses.
 * Routes and payloads follow the official @unipile/sdk (v2) definitions.
 *
 * Every call for a given LinkedIn account goes through a per-account FIFO queue with a
 * minimum gap between calls, so many team members can share one Recruiter seat without
 * bursting LinkedIn with parallel requests.
 */

class UnipileError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

class AccountQueue {
  constructor(minIntervalMs) {
    this.minIntervalMs = minIntervalMs;
    this.tail = Promise.resolve();
    this.last = 0;
  }
  run(fn) {
    const job = this.tail.then(async () => {
      const wait = this.last + this.minIntervalMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try {
        return await fn();
      } finally {
        this.last = Date.now();
      }
    });
    this.tail = job.catch(() => {});
    return job;
  }
}

class UnipileClient {
  constructor({ apiKey, baseUrl = 'https://api.unipile.com', minIntervalMs = 1200, fetchImpl = fetch } = {}) {
    if (!apiKey) throw new Error('UNIPILE_API_KEY is not set');
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.minIntervalMs = minIntervalMs;
    this.fetch = fetchImpl;
    this.queues = new Map();
  }

  queue(accountId) {
    if (!this.queues.has(accountId)) this.queues.set(accountId, new AccountQueue(this.minIntervalMs));
    return this.queues.get(accountId);
  }

  async request(method, path, { query, body } = {}) {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
      else url.searchParams.set(k, String(v));
    }
    const res = await this.fetch(url, {
      method,
      headers: {
        'X-API-KEY': this.apiKey,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const msg = (data && (data.detail || data.title || data.message)) || `Unipile ${res.status}`;
      throw new UnipileError(String(msg), res.status, data);
    }
    return data;
  }

  /** Account-scoped call, serialized per account. */
  acct(accountId, method, path, opts) {
    if (!/^acc_[A-Za-z0-9]+$/.test(accountId || '')) throw new UnipileError('Workspace has no valid LinkedIn account bound', 400);
    return this.queue(accountId).run(() => this.request(method, `/v2/${accountId}${path}`, opts));
  }

  listAccounts() {
    return this.request('GET', '/v2/accounts/', { query: { provider: 'linkedin', limit: '100' } });
  }
  getAccount(accountId) {
    return this.request('GET', `/v2/accounts/${encodeURIComponent(accountId)}`);
  }
  inmailCredits(accountId) {
    return this.acct(accountId, 'GET', '/linkedin/inmail-credits', { query: { service: 'recruiter' } });
  }
  searchParameters(accountId, type, keywords) {
    return this.acct(accountId, 'POST', '/linkedin/recruiter/search/parameters', {
      query: { limit: 10 },
      body: { source: 'SEARCH', type, ...(keywords ? { keywords } : {}) },
    });
  }
  searchPeople(accountId, filters, { cursor, limit = 25 } = {}) {
    return this.acct(accountId, 'POST', '/linkedin/recruiter/search/people', { query: { cursor, limit }, body: filters });
  }
  getProfile(accountId, userId) {
    return this.acct(accountId, 'GET', `/users/${encodeURIComponent(userId)}`, {
      query: { variant: 'linkedin_recruiter', with_sections: ['linkedin_*_preview'] },
    });
  }
  listProjects(accountId) {
    return this.acct(accountId, 'GET', '/linkedin/recruiter/projects', { query: { status: ['ACTIVE'], sort_by: 'LAST_USED_BY_ME', limit: 50 } });
  }
  getProject(accountId, projectId) {
    return this.acct(accountId, 'GET', `/linkedin/recruiter/projects/${encodeURIComponent(projectId)}`);
  }
  saveToPipeline(accountId, projectId, candidateId, stageId) {
    return this.acct(accountId, 'POST', `/linkedin/recruiter/projects/${encodeURIComponent(projectId)}/pipeline/candidate/save`, {
      body: { candidate_id: candidateId, stage_id: stageId },
    });
  }
  /** Starts a Recruiter InMail conversation. */
  sendInmail(accountId, { userId, subject, text, signature }) {
    return this.acct(accountId, 'POST', '/chats/send', {
      body: {
        users_ids: userId,
        text,
        specifics: { linkedin: { recruiter: { subject, signature, send_as: 'INMAIL' } } },
      },
    });
  }
}

/* ------------------------------------------------------------------ */
/* Mock client: same surface, fake data. Used with UNIPILE_MOCK=1 and in tests. */

const MOCK_PEOPLE = [
  ['Asha Verma', 'Senior Backend Engineer · Go, Kubernetes', 'Bengaluru, India', 'Senior Backend Engineer', 'Flipkart'],
  ['Daniel Okafor', 'Staff Software Engineer at Stripe', 'London, United Kingdom', 'Staff Software Engineer', 'Stripe'],
  ['Mei Lin', 'Engineering Manager · Payments', 'Singapore', 'Engineering Manager', 'Grab'],
  ['Rohan Mehta', 'Full-stack Developer (React/Node)', 'Pune, India', 'Full-stack Developer', 'Razorpay'],
  ['Sofia Rossi', 'ML Engineer · NLP', 'Milan, Italy', 'Machine Learning Engineer', 'Bending Spoons'],
  ['Liam Carter', 'DevOps Lead', 'Austin, Texas, United States', 'DevOps Lead', 'Dell Technologies'],
  ['Priya Nair', 'Data Engineer · Spark, dbt', 'Hyderabad, India', 'Data Engineer', 'Microsoft'],
  ['Jonas Weber', 'iOS Engineer', 'Berlin, Germany', 'iOS Engineer', 'N26'],
].map(([name, headline, location, title, company], i) => ({
  object: 'PeopleSearchResult',
  id: `AEMAAMOCK${i}`,
  display_name: name,
  product: 'recruiter',
  visibility: 'full',
  candidate_id: String(1000 + i),
  is_hidden_candidate: false,
  is_open_to_work: i % 3 === 0,
  headline,
  location,
  public_identifier: name.toLowerCase().replace(/\s+/g, '-'),
  profile_url: `https://www.linkedin.com/in/${name.toLowerCase().replace(/\s+/g, '-')}`,
  can_send_inmail: true,
  network_distance: 'THIRD_DEGREE',
  work_experience: [{ company: { id: String(500 + i), name: company }, job_title: title, started_on: '01/01/2022' }],
  skills: [{ name: 'Leadership' }, { name: 'System Design' }],
  education: [],
}));

class MockUnipileClient {
  constructor() { this.sent = []; this.saved = []; }
  async listAccounts() {
    return { object: 'Accounts', data: [{ object: 'Account', id: 'acc_mock1', name: 'Mock Recruiter Seat', provider: 'linkedin', status: 'running' }] };
  }
  async getAccount(id) { return { object: 'Account', id, name: 'Mock Recruiter Seat', provider: 'linkedin', status: 'running' }; }
  async inmailCredits() { return { object: 'InmailCredits', credits: { recruiter: 150 - this.sent.length } }; }
  async searchParameters(_a, type, keywords) {
    const pool = {
      LOCATION: ['India', 'Bengaluru, Karnataka, India', 'London, England, United Kingdom', 'United States'],
      JOB_TITLE: ['Software Engineer', 'Senior Software Engineer', 'Engineering Manager', 'Data Engineer'],
      SKILL: ['Python', 'Go', 'Kubernetes', 'React', 'Machine Learning'],
      COMPANY: ['Google', 'Microsoft', 'Stripe', 'Flipkart'],
    }[type] || [];
    const k = String(keywords || '').toLowerCase();
    return { data: pool.filter((n) => n.toLowerCase().includes(k)).map((name, i) => ({ object: 'SearchParameter', id: `${type}-${i}`, name })) };
  }
  async searchPeople(_a, filters, { cursor } = {}) {
    const k = String(filters.keywords || '').toLowerCase();
    const all = MOCK_PEOPLE.filter((p) => !k || `${p.display_name} ${p.headline}`.toLowerCase().includes(k));
    const start = Number(cursor || 0);
    const page = all.slice(start, start + 5);
    return { data: page, total_count: all.length, next_cursor: start + 5 < all.length ? String(start + 5) : undefined };
  }
  async getProfile(_a, userId) {
    const p = MOCK_PEOPLE.find((x) => x.id === userId);
    if (!p) throw new UnipileError('User not found', 404);
    return { object: 'UserProfile', ...p, summary: `${p.display_name} is a seasoned professional.` };
  }
  async listProjects() {
    return { data: [{ object: 'HiringProject', id: 'proj_1', name: 'Backend Hiring Q1', archived: false, visibility: 'SHARED' }] };
  }
  async getProject(_a, id) {
    return {
      object: 'HiringProject', id, name: 'Backend Hiring Q1',
      pipeline: { stages: [
        { id: 'st_uncontacted', name: 'Uncontacted', candidates_count: 3, accepts_candidates: true },
        { id: 'st_contacted', name: 'Contacted', candidates_count: 1, accepts_candidates: true },
      ] },
    };
  }
  async saveToPipeline(_a, projectId, candidateId, stageId) {
    this.saved.push({ projectId, candidateId, stageId });
    return { object: 'CandidateSaved' };
  }
  async sendInmail(_a, msg) {
    this.sent.push(msg);
    return { object: 'ChatStarted', chat_id: `chat_mock_${this.sent.length}`, message_id: `msg_mock_${this.sent.length}` };
  }
}

function createUnipileClient(env = process.env) {
  if (env.UNIPILE_MOCK === '1' || env.UNIPILE_API_KEY === 'mock') return new MockUnipileClient();
  return new UnipileClient({
    apiKey: env.UNIPILE_API_KEY,
    baseUrl: env.UNIPILE_BASE_URL || 'https://api.unipile.com',
    minIntervalMs: Number(env.UNIPILE_MIN_INTERVAL_MS || 1200),
  });
}

module.exports = { UnipileClient, MockUnipileClient, UnipileError, createUnipileClient };
