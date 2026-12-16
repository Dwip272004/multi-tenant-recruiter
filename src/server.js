'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Tiny .env loader (no dependency). Existing environment variables win.
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const { openDb } = require('./db');
const { createUnipileClient } = require('./unipile');
const { createApp } = require('./app');

const db = openDb(process.env.DATABASE_PATH || './data/recruiter.db');
const unipile = createUnipileClient(process.env);
const app = createApp({ db, unipile });

// Drop expired sessions hourly.
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date().toISOString()), 3600e3).unref();

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  console.log(`Recruiter workspace on http://localhost:${port}${unipile.constructor.name === 'MockUnipileClient' ? '  (MOCK Unipile data)' : ''}`);
});
