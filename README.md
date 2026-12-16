# Multi-tenant LinkedIn Recruiter workspace (Unipile)

A small web app that lets a **team of recruiters share one LinkedIn Recruiter seat**, connected through
[Unipile API v2](https://developer.unipile.com/v2.0/docs/welcome). Each person gets their own login. The
LinkedIn session and the Unipile API key stay on the server and are never shown to team members.

## What it does

| Area | Features |
|---|---|
| **Search** | LinkedIn Recruiter people search with keywords (boolean), locations, job titles, skills, companies (typeahead from Recruiter's own filters), years of experience, seniority, spotlights (open to work, active talent…), workplace type, and "hide previously viewed". Results are paged. Saved searches can be personal or shared with the team. |
| **Shared candidate DB** | Save people from search into the team database. Each search result shows whether a teammate already has that person, their stage, and who owns them. |
| **Ownership** | A recruiter can claim a candidate. Only the owner or an admin can then message them or change their stage, so two recruiters don't contact the same person. Claims are race-safe. |
| **InMail** | Sends a Recruiter InMail from the shared seat after you confirm it. Templates support `{{first_name}}`, `{{name}}`, `{{company}}` and `{{title}}`. Each user has a daily InMail limit. If someone messaged the candidate in the last 7 days, you are warned before it sends again. Every send is logged. |
| **Pipeline** | Push a candidate into a LinkedIn Recruiter hiring project and pipeline stage. |
| **Team** | Invite links (7 days, single use), roles (`owner`, `admin`, `recruiter`, `viewer`), turning a member off (this signs them out and releases their candidates), and per-user stats. |
| **Audit** | Activity feed for the whole workspace and a history for each candidate. |
| **Multi-tenant** | A platform admin can create more workspaces (for example one per client or agency) and bind each one to a different Unipile LinkedIn account. Workspaces are fully isolated, and one account can't be bound to two workspaces. |

All LinkedIn calls for an account go through one queue with a minimum gap between them
(`UNIPILE_MIN_INTERVAL_MS`). Ten recruiters clicking at once therefore don't burst requests at LinkedIn.

## Run it

Requires Node.js ≥ 22.5. It uses the built-in `node:sqlite`, so there is nothing native to compile.

```bash
npm install
```

```bash
cp .env.example .env
```

Then edit `.env`:

```
UNIPILE_API_KEY=your-unipile-v2-api-key
UNIPILE_ACCOUNT_ID=acc_xxxxxxxxxxxxxxxxxxxxxxxx    # your LinkedIn account in Unipile
```

```bash
npm start
```

Open http://localhost:3000. The first visit asks you to create a workspace. You become its owner and
the platform admin, and the workspace is bound to `UNIPILE_ACCOUNT_ID`. Invite your recruiters from
**Team**.

To try it without touching LinkedIn:

```bash
npm run dev
```

This uses mock data (`UNIPILE_MOCK=1`).

Run the tests:

```bash
npm test
```

### Production notes
- Serve it over HTTPS and set `COOKIE_SECURE=1`. Set `TRUST_PROXY=1` when it runs behind a reverse proxy.
- Back up `DATABASE_PATH` (a single SQLite file).
- Keep the daily InMail limit sensible. LinkedIn limits accounts that send too much.

## Unipile v2 routes used

All requests send the header `X-API-KEY` to `https://api.unipile.com`:

- `GET  /v2/accounts/`, `GET /v2/accounts/{account_id}`
- `POST /v2/{account_id}/linkedin/recruiter/search/parameters`
- `POST /v2/{account_id}/linkedin/recruiter/search/people`
- `GET  /v2/{account_id}/users/{user_id}?variant=linkedin_recruiter`
- `GET  /v2/{account_id}/linkedin/inmail-credits?service=recruiter`
- `GET  /v2/{account_id}/linkedin/recruiter/projects` and `/projects/{project_id}`
- `POST /v2/{account_id}/linkedin/recruiter/projects/{project_id}/pipeline/candidate/save`
- `POST /v2/{account_id}/chats/send` with `specifics.linkedin.recruiter` (subject, signature, `send_as: INMAIL`)

## Layout

```
src/server.js    entry point (.env loading, DB, listen)
src/app.js       Express API: auth, tenancy, roles, candidates, InMail, Unipile proxy
src/unipile.js   Unipile v2 client + per-account request queue + mock client
src/db.js        SQLite schema
src/auth.js      scrypt passwords, sessions, role checks
public/          single-page UI (vanilla JS, strict CSP)
test/            end-to-end API tests against the mock client
```
