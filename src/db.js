'use strict';
/**
 * SQLite database layer.
 * Tracks scraped jobs and their application statuses.
 */

const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, '..', 'jobs.db');

let _db = null;

function getDb() {
  if (_db) return _db;

  _db = new Database(DB_PATH);
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');

  _db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      url         TEXT    NOT NULL UNIQUE,
      company     TEXT    NOT NULL DEFAULT '',
      title       TEXT    NOT NULL DEFAULT '',
      location    TEXT    DEFAULT '',
      description TEXT    DEFAULT '',
      source      TEXT    DEFAULT 'manual',
      board       TEXT    DEFAULT 'generic',
      status      TEXT    NOT NULL DEFAULT 'new',
      relevance   INTEGER DEFAULT NULL,
      created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
      applied_at  TEXT    DEFAULT NULL,
      notes       TEXT    DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS applications (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id     INTEGER NOT NULL REFERENCES jobs(id),
      status     TEXT    NOT NULL DEFAULT 'pending',
      cover_letter TEXT  DEFAULT '',
      answers    TEXT    DEFAULT '{}',
      created_at TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );
  `);

  return _db;
}

// ── Jobs ────────────────────────────────────────────────────────────────────

function addJob(job) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO jobs (url, company, title, location, description, source, board, status, relevance)
    VALUES (@url, @company, @title, @location, @description, @source, @board, @status, @relevance)
  `);
  const info = stmt.run({
    url:         job.url || '',
    company:     job.company || '',
    title:       job.title || '',
    location:    job.location || '',
    description: job.description || '',
    source:      job.source || 'manual',
    board:       job.board || 'generic',
    status:      job.status || 'new',
    relevance:   job.relevance || null,
  });
  return info.lastInsertRowid;
}

function addJobs(jobs) {
  const db = getDb();
  const insert = db.transaction((jobs) => {
    let count = 0;
    for (const job of jobs) {
      const info = addJob(job);
      if (info) count++;
    }
    return count;
  });
  return insert(jobs);
}

function getJobs({ status, limit, offset } = {}) {
  const db = getDb();
  let query = 'SELECT * FROM jobs';
  const params = [];
  if (status) {
    query += ' WHERE status = ?';
    params.push(status);
  }
  query += ' ORDER BY created_at DESC';
  if (limit) {
    query += ` LIMIT ${parseInt(limit, 10)}`;
    if (offset) query += ` OFFSET ${parseInt(offset, 10)}`;
  }
  return db.prepare(query).all(...params);
}

function getJobByUrl(url) {
  return getDb().prepare('SELECT * FROM jobs WHERE url = ?').get(url);
}

function getJobById(id) {
  return getDb().prepare('SELECT * FROM jobs WHERE id = ?').get(id);
}

function updateJobStatus(id, status, notes = '') {
  const db = getDb();
  const applied_at = status === 'applied' ? new Date().toISOString() : null;
  db.prepare(`
    UPDATE jobs
    SET status = ?, notes = ?, applied_at = COALESCE(?, applied_at)
    WHERE id = ?
  `).run(status, notes, applied_at, id);
}

function updateJobRelevance(id, score) {
  getDb().prepare('UPDATE jobs SET relevance = ? WHERE id = ?').run(score, id);
}

function getStats() {
  const db = getDb();
  const rows = db.prepare(`
    SELECT status, COUNT(*) as count FROM jobs GROUP BY status
  `).all();
  const stats = {};
  for (const row of rows) stats[row.status] = row.count;
  stats.total = db.prepare('SELECT COUNT(*) as c FROM jobs').get().c;
  return stats;
}

// ── Applications ─────────────────────────────────────────────────────────────

function saveApplication({ job_id, cover_letter, answers }) {
  const db = getDb();
  return db.prepare(`
    INSERT INTO applications (job_id, cover_letter, answers)
    VALUES (?, ?, ?)
  `).run(job_id, cover_letter || '', JSON.stringify(answers || {}));
}

module.exports = {
  getDb,
  addJob,
  addJobs,
  getJobs,
  getJobByUrl,
  getJobById,
  updateJobStatus,
  updateJobRelevance,
  getStats,
  saveApplication,
};
