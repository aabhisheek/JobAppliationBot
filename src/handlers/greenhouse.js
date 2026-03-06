'use strict';
/**
 * Greenhouse Job Board Handler
 *
 * Greenhouse forms follow a consistent structure:
 *  - #first_name, #last_name, #email, #phone
 *  - #resume (file input)
 *  - #cover_letter (file or textarea)
 *  - Custom questions rendered as .field--input or .field--textarea
 *
 * URL pattern: job-boards.greenhouse.io/{company}/jobs/{id}
 */

const fs = require('fs');
const path = require('path');
const { humanDelay, humanType, humanClick, logger } = require('../utils');
const { generateAnswer, generateCoverLetter }       = require('../ai_engine');

/**
 * @param {import('playwright').Page} page
 * @param {object} job     - { company, title, description, url }
 * @param {object} profile - Candidate profile
 * @param {object} opts    - { dryRun, resumePath }
 */
async function applyGreenhouse(page, job, profile, opts = {}) {
  const { dryRun = false, resumePath } = opts;
  logger.step(`[Greenhouse] Filling application for ${job.company} — ${job.title}`);

  await page.waitForLoadState('domcontentloaded');
  await humanDelay(1000, 2000);

  // ── Basic fields ────────────────────────────────────────────────────────────
  await fillIfExists(page, '#first_name', profile.first_name);
  await fillIfExists(page, '#last_name', profile.last_name);
  await fillIfExists(page, '#email', profile.email);
  await fillIfExists(page, '#phone', profile.phone);

  // Location / city
  await fillIfExists(page, '#location', profile.location);

  // LinkedIn / URLs
  await fillIfExists(page, '#job_application_answers_attributes_0_text_value',  profile.linkedin);
  const linkedinInput = await page.$('input[name*="linkedin"]');
  if (linkedinInput) await humanType(page, 'input[name*="linkedin"]', profile.linkedin);

  // ── Resume upload ────────────────────────────────────────────────────────────
  const rp = resumePath || profile.resume_path;
  if (rp && fs.existsSync(path.resolve(rp))) {
    const fileInput = await page.$('input#resume, input[name="resume"], input[type="file"][id*="resume"]');
    if (fileInput) {
      await fileInput.setInputFiles(path.resolve(rp));
      logger.info('[Greenhouse] Resume uploaded');
      await humanDelay(800, 1500);
    }
  } else {
    logger.warn('[Greenhouse] resume.pdf not found — skipping upload');
  }

  // ── Custom questions ─────────────────────────────────────────────────────────
  // Greenhouse renders extra questions as .field elements
  const questionBlocks = await page.$$('.field');
  for (const block of questionBlocks) {
    const label = await block.$eval('label', (el) => el.textContent.trim()).catch(() => '');
    if (!label) continue;

    // Skip fields we already filled
    if (/first.name|last.name|email|phone|resume|cover.letter/i.test(label)) continue;

    const textarea = await block.$('textarea');
    const input    = await block.$('input[type="text"]');
    const select   = await block.$('select');
    const checkbox = await block.$('input[type="checkbox"]');

    if (textarea || input) {
      const el = textarea || input;
      const answer = await generateAnswer(label, job, profile);
      const selector = await getSelector(page, el);
      if (selector) await humanType(page, selector, answer);
      logger.info(`[Greenhouse] Answered: "${label.slice(0, 60)}"`);
      await humanDelay(400, 900);
    } else if (select) {
      // For dropdowns, pick the first non-empty option or try to match profile
      const options = await select.$$eval('option', (opts) => opts.map((o) => ({ v: o.value, t: o.textContent.trim() })));
      const preferred = pickOption(options, label, profile);
      if (preferred) await select.selectOption(preferred);
    } else if (checkbox) {
      await handleCheckbox(page, block, label, profile);
    }
  }

  // ── Cover letter ─────────────────────────────────────────────────────────────
  const coverTextarea = await page.$('textarea#cover_letter, textarea[name*="cover_letter"]');
  if (coverTextarea) {
    const letter = await generateCoverLetter(job, profile);
    const sel    = await getSelector(page, coverTextarea);
    if (sel) await humanType(page, sel, letter);
    logger.info('[Greenhouse] Cover letter filled');
  }

  // Cover letter file upload
  const coverFileInput = await page.$('input[type="file"][id*="cover_letter"], input[type="file"][name*="cover"]');
  if (coverFileInput && rp && fs.existsSync(path.resolve(rp))) {
    // Greenhouse sometimes accepts PDF as cover letter — reuse resume as fallback
    await coverFileInput.setInputFiles(path.resolve(rp));
    await humanDelay(600, 1200);
  }

  // ── Submit ───────────────────────────────────────────────────────────────────
  await humanDelay(1000, 2000);

  if (dryRun) {
    logger.warn('[Greenhouse] DRY RUN — not submitting');
    return { success: true, dryRun: true };
  }

  const submitBtn = await page.$('button#submit_app, input[type="submit"], button[type="submit"]');
  if (submitBtn) {
    await humanClick(page, 'button#submit_app, input[type="submit"], button[type="submit"]');
    await page.waitForLoadState('networkidle').catch(() => {});
    await humanDelay(2000, 3000);
    logger.success('[Greenhouse] Application submitted!');
    return { success: true };
  }

  logger.warn('[Greenhouse] Submit button not found');
  return { success: false, reason: 'submit button not found' };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function fillIfExists(page, selector, value) {
  try {
    const el = await page.$(selector);
    if (el && value) {
      await humanType(page, selector, String(value));
    }
  } catch { /* field not present */ }
}

async function getSelector(page, el) {
  try {
    const id   = await el.getAttribute('id');
    if (id) return `#${id}`;
    const name = await el.getAttribute('name');
    if (name) return `[name="${name}"]`;
  } catch {}
  return null;
}

function pickOption(options, label, profile) {
  // Try profile-driven choices for known label types
  const l = label.toLowerCase();
  const nonEmpty = options.filter((o) => o.v);

  if (/veteran|military/i.test(l)) {
    const match = nonEmpty.find((o) => /not a veteran|no|n\/a/i.test(o.t));
    return match?.v || nonEmpty[0]?.v;
  }
  if (/disability/i.test(l)) {
    const match = nonEmpty.find((o) => /don.*t wish|decline|prefer not/i.test(o.t));
    return match?.v || nonEmpty[0]?.v;
  }
  if (/gender/i.test(l)) {
    const val = profile.gender?.toLowerCase();
    const match = nonEmpty.find((o) => o.t.toLowerCase().includes(val));
    return match?.v || nonEmpty[0]?.v;
  }
  if (/ethnicity|race/i.test(l)) {
    const val = profile.ethnicity?.toLowerCase();
    const match = nonEmpty.find((o) => o.t.toLowerCase().includes(val));
    return match?.v || nonEmpty[0]?.v;
  }
  if (/authorized|work authorization|eligible/i.test(l)) {
    const match = nonEmpty.find((o) => /yes|authorized/i.test(o.t));
    return match?.v;
  }
  if (/sponsor/i.test(l)) {
    const answer = profile.require_sponsorship?.toLowerCase() || 'no';
    const match  = nonEmpty.find((o) => o.t.toLowerCase().startsWith(answer));
    return match?.v;
  }

  return null;
}

async function handleCheckbox(page, block, label, profile) {
  const l = label.toLowerCase();
  // Uncheck by default; only check if profile data suggests it
  if (/veteran/i.test(l) && /\byes\b/i.test(label)) return;
  if (/disability/i.test(l) && /\byes\b/i.test(label)) return;
  // Click if it's an "I agree" or consent checkbox
  if (/agree|consent|acknowledge/i.test(l)) {
    try { await block.$eval('input[type="checkbox"]', (el) => el.click()); } catch {}
  }
}

module.exports = { applyGreenhouse };
