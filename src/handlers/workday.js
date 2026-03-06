'use strict';
/**
 * Workday Job Board Handler
 *
 * Workday forms are complex Angular/React SPAs with non-standard selectors.
 * This handler uses label-text matching and a step-by-step navigation strategy.
 *
 * Common structure:
 *  1. My Information  — name, contact, address
 *  2. My Experience   — work history, education
 *  3. Application Questions — custom questions
 *  4. Self Identification — EEO questions
 *  5. Review & Submit
 *
 * URL pattern: {company}.myworkdayjobs.com/{tenant}/jobs/{id}
 */

const fs   = require('fs');
const path = require('path');
const { humanDelay, humanType, humanClick, logger, screenshot } = require('../utils');
const { generateAnswer }                                         = require('../ai_engine');

async function applyWorkday(page, job, profile, opts = {}) {
  const { dryRun = false, resumePath } = opts;
  logger.step(`[Workday] Starting multi-step application for ${job.company}`);

  await page.waitForLoadState('domcontentloaded');
  await humanDelay(2000, 3500);

  // Workday requires clicking "Apply" button first
  const applyBtn = await page.$('a[data-automation-id="applyNowButton"], button[data-automation-id="apply"]');
  if (applyBtn) {
    await humanClick(page, '[data-automation-id="applyNowButton"], [data-automation-id="apply"]');
    await humanDelay(2000, 4000);
  }

  // Handle "Sign In" or "Create Account" — we use guest apply if available
  const guestApply = await page.$('[data-automation-id="createAccountLink"], button:has-text("Apply Manually")');
  if (guestApply) {
    await guestApply.click();
    await humanDelay(1500, 2500);
  }

  // ── Iterate through form steps ────────────────────────────────────────────────
  let step = 0;
  const MAX_STEPS = 10;

  while (step < MAX_STEPS) {
    step++;
    await humanDelay(1000, 2000);

    // Detect current section heading
    const sectionTitle = await page.$eval(
      'h2[data-automation-id="sectionTitle"], .css-zzolfu, [data-automation-id="formHeader"]',
      (el) => el?.textContent?.trim() || ''
    ).catch(() => '');

    logger.info(`[Workday] Step ${step}: "${sectionTitle}"`);
    await screenshot(page, `workday-step-${step}`);

    // Fill fields based on section
    const sectionLow = sectionTitle.toLowerCase();

    if (sectionLow.includes('information') || sectionLow.includes('contact') || step === 1) {
      await fillWorkdaySection(page, profile, job);
    }

    if (sectionLow.includes('experience') || sectionLow.includes('resume')) {
      await uploadResumeWorkday(page, resumePath || profile.resume_path);
    }

    if (sectionLow.includes('question')) {
      await answerWorkdayQuestions(page, job, profile);
    }

    if (sectionLow.includes('self') || sectionLow.includes('eeo') || sectionLow.includes('identification')) {
      await fillEEOSection(page, profile);
    }

    if (sectionLow.includes('review') || sectionLow.includes('submit')) {
      if (dryRun) {
        logger.warn('[Workday] DRY RUN — stopping before submit');
        return { success: true, dryRun: true };
      }
      const submitBtn = await page.$('[data-automation-id="bottom-navigation-next-button"], button:has-text("Submit")');
      if (submitBtn) {
        await submitBtn.click();
        await humanDelay(3000, 5000);
        logger.success('[Workday] Application submitted!');
        return { success: true };
      }
    }

    // Click "Next" / "Save and Continue"
    const nextBtn = await page.$(
      '[data-automation-id="bottom-navigation-next-button"], ' +
      '[data-automation-id="saveAndContinueButton"], ' +
      'button:has-text("Next"), button:has-text("Save and Continue")'
    );

    if (!nextBtn) {
      logger.warn('[Workday] Could not find Next button — stopping');
      break;
    }

    await nextBtn.click();
    await humanDelay(2000, 4000);

    // Check if we're on the same page (validation errors)
    const errors = await page.$$('[data-automation-id="errorMessage"], .css-1b7e0n0');
    if (errors.length > 0) {
      logger.warn(`[Workday] Validation errors on step ${step} — attempting to resolve`);
      await resolveValidationErrors(page, profile, job);
      await humanDelay(1000, 2000);
    }
  }

  return { success: false, reason: 'max steps reached' };
}

// ── Section Fillers ───────────────────────────────────────────────────────────

async function fillWorkdaySection(page, profile, job) {
  // Workday uses [data-automation-id] attributes
  const FIELD_MAP = {
    'legalNameSection_firstName':   profile.first_name,
    'legalNameSection_lastName':    profile.last_name,
    'addressSection_city':          profile.city,
    'addressSection_addressLine1':  profile.location,
    'phone-number':                 profile.phone,
    'email':                        profile.email,
  };

  for (const [automation_id, value] of Object.entries(FIELD_MAP)) {
    if (!value) continue;
    try {
      const el = await page.$(`[data-automation-id="${automation_id}"] input, [data-automation-id="${automation_id}"]`);
      if (el) {
        const tagName = await el.evaluate((n) => n.tagName.toLowerCase());
        if (tagName === 'input') {
          await humanType(page, `[data-automation-id="${automation_id}"] input, [data-automation-id="${automation_id}"]`, String(value));
        }
      }
    } catch { /* field absent */ }
  }

  // How did you hear about this job?
  await tryFillByLabel(page, 'How did you hear', 'LinkedIn');

  // Phone type dropdown
  try {
    const phoneType = await page.$('[data-automation-id="phone-device-type"] select, [aria-label*="phone type" i] select');
    if (phoneType) await phoneType.selectOption({ label: /mobile/i });
  } catch {}

  // Country dropdown — usually already set
  try {
    const country = await page.$('[data-automation-id="country"] select, [aria-label*="country" i] select');
    if (country) await country.selectOption({ label: /united states/i });
  } catch {}
}

async function uploadResumeWorkday(page, resumePath) {
  if (!resumePath || !require('fs').existsSync(require('path').resolve(resumePath))) {
    logger.warn('[Workday] No resume file found');
    return;
  }
  const fileInput = await page.$('input[type="file"]');
  if (fileInput) {
    await fileInput.setInputFiles(require('path').resolve(resumePath));
    logger.info('[Workday] Resume uploaded');
    await humanDelay(2000, 4000);

    // Wait for parsing to complete
    await page.waitForSelector('[data-automation-id="file-upload-filename"]', { timeout: 15000 }).catch(() => {});
  }
}

async function answerWorkdayQuestions(page, job, profile) {
  // Find all question containers
  const questions = await page.$$('[data-automation-id$="formField"], .css-lvrFib');
  for (const q of questions) {
    const label = await q.$eval('label, .css-1lvcte', (el) => el?.textContent?.trim() || '').catch(() => '');
    if (!label) continue;

    const textarea = await q.$('textarea');
    const input    = await q.$('input[type="text"]');
    const select   = await q.$('select');

    if (textarea || (input && !['checkbox', 'radio', 'file'].includes(await input.getAttribute('type') || ''))) {
      const answer = await generateAnswer(label, job, profile);
      const el = textarea || input;
      try {
        await el.fill('');
        await el.type(answer, { delay: 50 });
        logger.info(`[Workday] Answered: "${label.slice(0, 60)}"`);
      } catch {}
      await humanDelay(300, 700);
    } else if (select) {
      const opts = await select.$$eval('option', (o) => o.map((x) => ({ v: x.value, t: x.textContent.trim() })));
      const val  = pickWorkdayOption(opts, label, profile);
      if (val) await select.selectOption(val);
    }
  }
}

async function fillEEOSection(page, profile) {
  // Self-identification — select appropriate options
  const dropdowns = await page.$$('[data-automation-id$="formField"] select, [aria-label*="gender" i], [aria-label*="race" i], [aria-label*="ethnicity" i], [aria-label*="veteran" i], [aria-label*="disability" i]');

  for (const sel of dropdowns) {
    const label = await sel.getAttribute('aria-label') || '';
    const opts  = await sel.$$eval('option', (o) => o.map((x) => ({ v: x.value, t: x.textContent.trim() })));

    if (/veteran/i.test(label)) {
      const match = opts.find((o) => /not a veteran|no/i.test(o.t));
      if (match) await sel.selectOption(match.v);
    } else if (/disability/i.test(label)) {
      const match = opts.find((o) => /don.*t wish|prefer not|decline/i.test(o.t));
      if (match) await sel.selectOption(match.v);
    } else if (/gender/i.test(label)) {
      const val   = profile.gender?.toLowerCase() || 'male';
      const match = opts.find((o) => o.t.toLowerCase().includes(val));
      if (match) await sel.selectOption(match.v);
    } else if (/race|ethnicity/i.test(label)) {
      const val   = profile.ethnicity?.toLowerCase() || 'asian';
      const match = opts.find((o) => o.t.toLowerCase().includes(val));
      if (match) await sel.selectOption(match.v);
    }
  }
}

async function resolveValidationErrors(page, profile, job) {
  // Re-attempt filling required fields that may have been missed
  const requiredFields = await page.$$('[aria-required="true"]:not([value]), [required]:not([value])');
  for (const field of requiredFields) {
    const tagName = await field.evaluate((el) => el.tagName.toLowerCase());
    if (tagName === 'input') {
      const name = await field.getAttribute('name') || '';
      const placeholder = await field.getAttribute('placeholder') || name;
      const val  = await generateAnswer(`Please provide your ${placeholder}`, job, profile);
      await field.fill(String(val));
    }
  }
}

async function tryFillByLabel(page, labelText, value) {
  try {
    const inputs = await page.$$('input');
    for (const input of inputs) {
      const id = await input.getAttribute('id');
      if (!id) continue;
      const label = await page.$(`label[for="${id}"]`);
      if (!label) continue;
      const text = await label.textContent();
      if (text && text.toLowerCase().includes(labelText.toLowerCase())) {
        await input.fill(String(value));
        return;
      }
    }
  } catch {}
}

function pickWorkdayOption(options, label, profile) {
  const l = label.toLowerCase();
  const nonEmpty = options.filter((o) => o.v);
  if (/sponsor/i.test(l))   return nonEmpty.find((o) => /no/i.test(o.t))?.v;
  if (/authorized/i.test(l)) return nonEmpty.find((o) => /yes/i.test(o.t))?.v;
  if (/relocat/i.test(l))    return nonEmpty.find((o) => /yes/i.test(o.t))?.v;
  return null;
}

module.exports = { applyWorkday };
