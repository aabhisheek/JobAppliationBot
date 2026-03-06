'use strict';
/**
 * Application Orchestrator
 *
 * Coordinates the full apply workflow:
 *  1. Load jobs from DB (or CSV)
 *  2. Assess relevance via AI (skip low-scoring jobs)
 *  3. Open job page in Playwright
 *  4. Detect job board type
 *  5. Dispatch to the appropriate handler
 *  6. Track status in the DB
 *  7. Human-like delays between applications
 */

const { chromium }           = require('playwright');
const db                     = require('./db');
const { assessRelevance }    = require('./ai_engine');
const { applyGreenhouse }    = require('./handlers/greenhouse');
const { applyLever }         = require('./handlers/lever');
const { applyWorkday }       = require('./handlers/workday');
const { applyLinkedIn }      = require('./handlers/linkedin');
const { applyGeneric }       = require('./handlers/generic');
const { logger, humanDelay, detectBoard, screenshot } = require('./utils');

const MIN_RELEVANCE = parseInt(process.env.MIN_RELEVANCE_SCORE || '60', 10);

// ── Main entry point ──────────────────────────────────────────────────────────

/**
 * Apply to a list of jobs.
 *
 * @param {object} opts
 * @param {object}  opts.profile    - Candidate profile
 * @param {number}  [opts.limit]    - Max applications to submit
 * @param {boolean} [opts.dryRun]   - Fill but don't submit
 * @param {boolean} [opts.headless] - Run browser headless
 * @param {boolean} [opts.skipFilter] - Skip relevance filtering
 * @param {string}  [opts.status]   - Only apply to jobs with this DB status (default: 'new')
 */
async function applyToAll(opts = {}) {
  const {
    profile,
    limit     = 999,
    dryRun    = process.env.DRY_RUN === 'true',
    headless  = process.env.HEADLESS === 'true',
    skipFilter = false,
    status    = 'new',
  } = opts;

  if (!profile) throw new Error('profile is required');

  const jobs = db.getJobs({ status, limit });

  if (jobs.length === 0) {
    logger.warn('No jobs in queue. Run `node index.js scrape` or add jobs via `node index.js add <url>`.');
    return;
  }

  logger.info(`Processing ${jobs.length} job(s) (limit: ${limit}, dryRun: ${dryRun})`);

  let applied = 0, skipped = 0, failed = 0;

  for (const job of jobs) {
    logger.info(`\n──── ${job.company || 'Unknown'} — ${job.title || 'Unknown'} ────`);
    logger.info(`URL: ${job.url}`);

    // ── Relevance check ────────────────────────────────────────────────────────
    if (!skipFilter && job.relevance === null) {
      logger.step('Assessing job relevance…');
      const { score, reason } = await assessRelevance(job, profile);
      db.updateJobRelevance(job.id, score);
      logger.info(`Relevance score: ${score}/100 — ${reason}`);

      if (score < MIN_RELEVANCE) {
        logger.warn(`Skipping (score ${score} < threshold ${MIN_RELEVANCE})`);
        db.updateJobStatus(job.id, 'skipped', `Low relevance: ${score}/100`);
        skipped++;
        continue;
      }
    } else if (!skipFilter && job.relevance < MIN_RELEVANCE) {
      logger.warn(`Skipping (cached score ${job.relevance} < ${MIN_RELEVANCE})`);
      db.updateJobStatus(job.id, 'skipped', `Low relevance: ${job.relevance}/100`);
      skipped++;
      continue;
    }

    // ── Mark as in-progress ────────────────────────────────────────────────────
    db.updateJobStatus(job.id, 'in_progress');

    // ── Launch browser ─────────────────────────────────────────────────────────
    const browser = await chromium.launch({
      headless,
      args: ['--disable-blink-features=AutomationControlled'],
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();

    let result = { success: false, reason: 'unknown' };

    try {
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await humanDelay(1500, 2500);
      await screenshot(page, `before-apply-${job.id}`);

      const board = job.board || detectBoard(job.url);
      const applyOpts = { dryRun, resumePath: profile.resume_path };

      logger.step(`Dispatching to handler: ${board}`);

      switch (board) {
        case 'greenhouse':
          result = await applyGreenhouse(page, job, profile, applyOpts);
          break;
        case 'lever':
          result = await applyLever(page, job, profile, applyOpts);
          break;
        case 'workday':
          result = await applyWorkday(page, job, profile, applyOpts);
          break;
        case 'linkedin':
          result = await applyLinkedIn(page, job, profile, applyOpts);
          break;
        default:
          result = await applyGeneric(page, job, profile, applyOpts);
      }

      await screenshot(page, `after-apply-${job.id}`);

    } catch (err) {
      result = { success: false, reason: err.message };
      logger.error(`Error applying to ${job.url}:`, err.message);
      await screenshot(page, `error-${job.id}`);
    } finally {
      await browser.close();
    }

    // ── Update DB status ───────────────────────────────────────────────────────
    if (result.success) {
      const status = result.dryRun ? 'dry_run' : 'applied';
      db.updateJobStatus(job.id, status, result.dryRun ? 'Dry run — not submitted' : '');
      applied++;
      logger.success(`Status: ${status}`);
    } else {
      db.updateJobStatus(job.id, 'failed', result.reason || '');
      failed++;
      logger.error(`Status: failed — ${result.reason}`);
    }

    // ── Respect rate limits ────────────────────────────────────────────────────
    if (applied + failed < jobs.length) {
      const delay = parseInt(process.env.APPLY_DELAY_MS || '3000', 10);
      const jitter = Math.floor(Math.random() * 2000);
      logger.info(`Waiting ${(delay + jitter) / 1000}s before next application…`);
      await humanDelay(delay, delay + jitter);
    }
  }

  // ── Summary ────────────────────────────────────────────────────────────────
  logger.info('\n════════════════════════════════');
  logger.success(`Applied:  ${applied}`);
  logger.warn(`Skipped:  ${skipped}`);
  logger.error(`Failed:   ${failed}`);
  logger.info('════════════════════════════════\n');
}

/**
 * Apply to a single job URL (ad-hoc, without DB).
 *
 * @param {string} url
 * @param {object} profile
 * @param {object} opts
 */
async function applyToURL(url, profile, opts = {}) {
  const {
    dryRun   = false,
    headless = false,
    company  = '',
    title    = '',
  } = opts;

  const job = { url, company, title, board: detectBoard(url), description: '' };

  const browser = await chromium.launch({ headless, args: ['--disable-blink-features=AutomationControlled'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page    = await context.newPage();

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await humanDelay(1500, 2500);

    const applyOpts = { dryRun, resumePath: profile.resume_path };

    switch (job.board) {
      case 'greenhouse': return await applyGreenhouse(page, job, profile, applyOpts);
      case 'lever':      return await applyLever(page, job, profile, applyOpts);
      case 'workday':    return await applyWorkday(page, job, profile, applyOpts);
      case 'linkedin':   return await applyLinkedIn(page, job, profile, applyOpts);
      default:           return await applyGeneric(page, job, profile, applyOpts);
    }
  } finally {
    await browser.close();
  }
}

module.exports = { applyToAll, applyToURL };
