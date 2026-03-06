'use strict';
/**
 * Lever Job Board Handler
 *
 * Lever application forms use a straightforward structure:
 *  - input[name="name"]
 *  - input[name="email"]
 *  - input[name="phone"]
 *  - input[name="org"] (current company)
 *  - input[name="urls[LinkedIn]"]
 *  - textarea[name="comments"] (cover letter / additional info)
 *  - input[type="file"] (resume)
 *  - Custom questions as .application-question blocks
 *
 * URL pattern: jobs.lever.co/company/job-id
 */

const fs   = require('fs');
const path = require('path');
const { humanDelay, humanType, humanClick, logger } = require('../utils');
const { generateAnswer, generateCoverLetter }       = require('../ai_engine');

/**
 * @param {import('playwright').Page} page
 * @param {object} job
 * @param {object} profile
 * @param {object} opts
 */
async function applyLever(page, job, profile, opts = {}) {
  const { dryRun = false, resumePath } = opts;
  logger.step(`[Lever] Filling application for ${job.company} — ${job.title}`);

  await page.waitForLoadState('domcontentloaded');
  await humanDelay(800, 1500);

  // ── Standard fields ──────────────────────────────────────────────────────────
  await fillByName(page, 'name',           `${profile.first_name} ${profile.last_name}`);
  await fillByName(page, 'email',          profile.email);
  await fillByName(page, 'phone',          profile.phone);
  await fillByName(page, 'org',            profile.experience?.[0]?.company || '');
  await fillByName(page, 'urls[LinkedIn]', profile.linkedin);
  await fillByName(page, 'urls[GitHub]',   profile.github);
  await fillByName(page, 'urls[Portfolio]', profile.portfolio);

  // ── Resume upload ────────────────────────────────────────────────────────────
  const rp = resumePath || profile.resume_path;
  if (rp && fs.existsSync(path.resolve(rp))) {
    const fileInput = await page.$('input[type="file"]');
    if (fileInput) {
      await fileInput.setInputFiles(path.resolve(rp));
      logger.info('[Lever] Resume uploaded');
      await humanDelay(800, 1500);
    }
  } else {
    logger.warn('[Lever] resume.pdf not found — skipping upload');
  }

  // ── Custom questions ─────────────────────────────────────────────────────────
  const questionCards = await page.$$('.application-question, [data-qa="additional-cards"] .application-answer');
  for (const card of questionCards) {
    const label = await card.$eval(
      '.application-label, label, .field-label',
      (el) => el.textContent.trim()
    ).catch(() => '');

    if (!label) continue;
    if (/resume|cover.letter|name|email|phone/i.test(label)) continue;

    const textarea = await card.$('textarea');
    const input    = await card.$('input[type="text"]');
    const select   = await card.$('select');

    if (textarea || input) {
      const el = textarea || input;
      const answer = await generateAnswer(label, job, profile);
      const sel    = await getElementSelector(el);
      if (sel) {
        await humanType(page, sel, answer);
        logger.info(`[Lever] Answered: "${label.slice(0, 60)}"`);
      }
      await humanDelay(400, 800);
    } else if (select) {
      const options = await select.$$eval('option', (opts) => opts.map((o) => ({ v: o.value, t: o.textContent.trim() })));
      const val = pickDropdownValue(options, label, profile);
      if (val) await select.selectOption(val);
    }
  }

  // ── Cover letter / comments ───────────────────────────────────────────────────
  const commentsField = await page.$('textarea[name="comments"], textarea[id="comments"]');
  if (commentsField) {
    const letter = await generateCoverLetter(job, profile);
    const sel    = await getElementSelector(commentsField);
    if (sel) await humanType(page, sel, letter);
    logger.info('[Lever] Cover letter / comments filled');
  }

  // ── Submit ────────────────────────────────────────────────────────────────────
  await humanDelay(1500, 2500);

  if (dryRun) {
    logger.warn('[Lever] DRY RUN — not submitting');
    return { success: true, dryRun: true };
  }

  const submitSel = 'button[type="submit"], input[type="submit"], .btn-primary[type="submit"]';
  const submitBtn = await page.$(submitSel);
  if (submitBtn) {
    await humanClick(page, submitSel);
    await page.waitForLoadState('networkidle').catch(() => {});
    await humanDelay(2000, 4000);
    logger.success('[Lever] Application submitted!');
    return { success: true };
  }

  logger.warn('[Lever] Submit button not found');
  return { success: false, reason: 'submit button not found' };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function fillByName(page, name, value) {
  if (!value) return;
  try {
    const el = await page.$(`input[name="${name}"], textarea[name="${name}"]`);
    if (el) await humanType(page, `[name="${name}"]`, String(value));
  } catch { /* field absent */ }
}

async function getElementSelector(el) {
  try {
    const id = await el.getAttribute('id');
    if (id) return `#${id}`;
    const name = await el.getAttribute('name');
    if (name) return `[name="${name}"]`;
  } catch {}
  return null;
}

function pickDropdownValue(options, label, profile) {
  const l = label.toLowerCase();
  const nonEmpty = options.filter((o) => o.v && o.v !== 'default');

  if (/sponsor/i.test(l)) {
    const answer = profile.require_sponsorship?.toLowerCase() || 'no';
    return nonEmpty.find((o) => o.t.toLowerCase().startsWith(answer))?.v;
  }
  if (/authorized|eligible.*(work|us)/i.test(l)) {
    return nonEmpty.find((o) => /yes/i.test(o.t))?.v;
  }
  if (/relocat/i.test(l)) {
    const answer = profile.willing_to_relocate?.toLowerCase() || 'yes';
    return nonEmpty.find((o) => o.t.toLowerCase().startsWith(answer))?.v;
  }

  return null;
}

module.exports = { applyLever };
