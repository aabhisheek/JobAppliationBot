'use strict';
/**
 * LinkedIn Easy Apply Handler
 *
 * LinkedIn Easy Apply uses a multi-step modal dialog.
 * Steps vary by job but commonly include:
 *  1. Contact Info  (pre-filled from LinkedIn profile)
 *  2. Resume        (upload or use existing)
 *  3. Screening Questions (yes/no, text, numeric)
 *  4. Additional Questions
 *  5. Review & Submit
 *
 * Requires active LinkedIn session (logged in via scraper or manually).
 */

const fs   = require('fs');
const path = require('path');
const { humanDelay, humanType, humanClick, logger, screenshot } = require('../utils');
const { generateAnswer }                                         = require('../ai_engine');

async function applyLinkedIn(page, job, profile, opts = {}) {
  const { dryRun = false, resumePath } = opts;
  logger.step(`[LinkedIn] Starting Easy Apply for ${job.company} — ${job.title}`);

  await page.waitForLoadState('domcontentloaded');
  await humanDelay(1500, 2500);

  // Click the Easy Apply button
  const easyApplyBtn = await page.$(
    'button.jobs-apply-button--top-card, ' +
    '.jobs-s-apply button, ' +
    'button[aria-label*="Easy Apply"]'
  );

  if (!easyApplyBtn) {
    // Try navigating to job detail page
    const jobLink = await page.$('a.job-card-list__title, a.job-card-container__link');
    if (jobLink) {
      await jobLink.click();
      await humanDelay(2000, 3000);
    }
  }

  const applyBtn = await page.$('button.jobs-apply-button, button[aria-label*="Easy Apply"]');
  if (!applyBtn) {
    logger.warn('[LinkedIn] Easy Apply button not found — may require external application');
    return { success: false, reason: 'Easy Apply not available' };
  }

  await applyBtn.click();
  await humanDelay(1500, 2500);

  // Iterate through modal steps
  let step = 0;
  const MAX_STEPS = 8;

  while (step < MAX_STEPS) {
    step++;
    await humanDelay(800, 1500);
    await screenshot(page, `linkedin-step-${step}`);

    // Check for the modal
    const modal = await page.$('[data-test-modal], .jobs-easy-apply-modal, [role="dialog"]');
    if (!modal) break;

    // Fill current step's fields
    await fillLinkedInStep(page, job, profile, resumePath);

    // Check for submit / review button
    const submitBtn = await page.$('button[aria-label*="Submit application"], button:has-text("Submit application")');
    if (submitBtn) {
      if (dryRun) {
        logger.warn('[LinkedIn] DRY RUN — not submitting');
        // Close the modal
        const closeBtn = await page.$('button[aria-label="Dismiss"], button[data-test-modal-close-btn]');
        if (closeBtn) await closeBtn.click();
        return { success: true, dryRun: true };
      }
      await submitBtn.click();
      await humanDelay(2000, 3000);
      // Dismiss "Applied!" confirmation
      const doneBtn = await page.$('button:has-text("Done"), button[aria-label*="done" i]');
      if (doneBtn) await doneBtn.click();
      logger.success('[LinkedIn] Application submitted!');
      return { success: true };
    }

    // Click "Next" or "Review"
    const nextBtn = await page.$(
      'button[aria-label*="Continue"], ' +
      'button:has-text("Next"), ' +
      'button[aria-label="Review your application"]'
    );

    if (!nextBtn) {
      logger.warn('[LinkedIn] No Next/Submit button found');
      break;
    }

    // Check for validation errors before proceeding
    const errors = await page.$$('.artdeco-inline-feedback--error, [data-test-form-error]');
    if (errors.length > 0) {
      logger.warn(`[LinkedIn] ${errors.length} validation error(s) on step ${step}`);
      await fillLinkedInStep(page, job, profile, resumePath); // retry filling
      await humanDelay(500, 1000);
    }

    await nextBtn.click();
    await humanDelay(1000, 2000);
  }

  return { success: false, reason: 'max steps reached' };
}

// ── Step Filler ───────────────────────────────────────────────────────────────

async function fillLinkedInStep(page, job, profile, resumePath) {
  // Contact info fields (often pre-filled, but verify)
  await fillInputByLabel(page, /^phone/i, profile.phone);
  await fillInputByLabel(page, /mobile/i, profile.phone);
  await fillInputByLabel(page, /city/i,   profile.city);

  // Resume upload
  const fileInput = await page.$('input[type="file"]');
  const rp = resumePath || profile.resume_path;
  if (fileInput && rp && fs.existsSync(path.resolve(rp))) {
    try {
      await fileInput.setInputFiles(path.resolve(rp));
      logger.info('[LinkedIn] Resume uploaded');
      await humanDelay(1000, 2000);
    } catch {}
  }

  // Answer all visible text/textarea questions
  const questionBlocks = await page.$$('.jobs-easy-apply-form-section__grouping, [data-test-single-line-text-form-component], [data-test-multiline-text-form-component]');

  for (const block of questionBlocks) {
    const labelEl = await block.$('label, legend, .fb-form-element-label');
    if (!labelEl) continue;

    const label = await labelEl.textContent().then((t) => t?.trim() || '').catch(() => '');
    if (!label) continue;

    const textarea  = await block.$('textarea');
    const textInput = await block.$('input[type="text"], input:not([type]), input[type="tel"], input[type="number"]');
    const select    = await block.$('select');
    const radios    = await block.$$('input[type="radio"]');

    if (textarea || textInput) {
      const el  = textarea || textInput;
      const cur = await el.inputValue().catch(() => '');
      if (cur) continue; // Already has a value

      let value = profileValueForLabel(label, profile);
      if (!value) value = await generateAnswer(label, job, profile);

      try {
        await el.fill('');
        await el.type(String(value), { delay: 50 });
        logger.info(`[LinkedIn] Filled: "${label.slice(0, 60)}"`);
      } catch {}
      await humanDelay(300, 600);

    } else if (select) {
      const opts = await select.$$eval('option', (o) => o.map((x) => ({ v: x.value, t: x.textContent.trim() })));
      const val  = pickLinkedInOption(opts, label, profile);
      if (val) {
        try { await select.selectOption(val); } catch {}
      }
    } else if (radios.length > 0) {
      await handleRadioGroup(page, block, label, profile, job);
    }
  }

  // Handle numeric questions (years experience, etc.)
  const numericInputs = await page.$$('input[type="number"]');
  for (const input of numericInputs) {
    const cur = await input.inputValue().catch(() => '');
    if (cur) continue;
    const labelFor = await page.$(`label[for="${await input.getAttribute('id')}"]`);
    const labelText = labelFor ? await labelFor.textContent() : '';
    if (/year/i.test(labelText || '')) {
      await input.fill(String(profile.experience_years || '3'));
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function fillInputByLabel(page, labelPattern, value) {
  if (!value) return;
  try {
    const labels = await page.$$('label');
    for (const label of labels) {
      const text = await label.textContent().catch(() => '');
      if (!labelPattern.test(text)) continue;
      const forAttr = await label.getAttribute('for');
      if (forAttr) {
        const input = await page.$(`#${forAttr}`);
        if (input) {
          const cur = await input.inputValue().catch(() => '');
          if (!cur) await input.fill(String(value));
        }
      }
    }
  } catch {}
}

function profileValueForLabel(label, profile) {
  const l = label.toLowerCase();
  if (/phone|mobile/i.test(l))                return profile.phone;
  if (/linkedin/i.test(l))                    return profile.linkedin;
  if (/github/i.test(l))                      return profile.github;
  if (/portfolio|website/i.test(l))           return profile.portfolio;
  if (/first\s*name/i.test(l))               return profile.first_name;
  if (/last\s*name/i.test(l))                return profile.last_name;
  if (/email/i.test(l))                       return profile.email;
  if (/city/i.test(l))                        return profile.city;
  if (/salary|compensation/i.test(l))         return profile.desired_salary;
  if (/year.*experience|experience.*year/i.test(l)) return profile.experience_years;
  return null;
}

async function handleRadioGroup(page, block, label, profile, job) {
  const l = label.toLowerCase();
  const radios = await block.$$('input[type="radio"]');
  if (!radios.length) return;

  // Get radio labels
  const radioData = [];
  for (const r of radios) {
    const id  = await r.getAttribute('id');
    const lab = id ? await page.$eval(`label[for="${id}"]`, (el) => el.textContent.trim()).catch(() => '') : '';
    radioData.push({ el: r, label: lab });
  }

  // Pick the right option
  let targetLabel = null;
  if (/sponsor/i.test(l))      targetLabel = /^no/i;
  if (/authorized/i.test(l))   targetLabel = /^yes/i;
  if (/relocat/i.test(l))      targetLabel = profile.willing_to_relocate === 'Yes' ? /^yes/i : /^no/i;
  if (/remote/i.test(l))       targetLabel = /yes|remote/i;
  if (/veteran/i.test(l))      targetLabel = /no|not a veteran/i;
  if (/disability/i.test(l))   targetLabel = /no|don.*wish|decline/i;

  if (targetLabel) {
    const match = radioData.find((r) => targetLabel.test(r.label));
    if (match) {
      try { await match.el.click(); } catch {}
      return;
    }
  }

  // Default: ask AI
  const options = radioData.map((r) => r.label).filter(Boolean);
  if (options.length > 0) {
    const answer = await generateAnswer(
      `For the question "${label}", choose one of: ${options.join(', ')}. Reply with just the option text.`,
      job, profile
    );
    const match = radioData.find((r) => r.label.toLowerCase().includes(answer.toLowerCase().slice(0, 20)));
    if (match) {
      try { await match.el.click(); } catch {}
    }
  }
}

function pickLinkedInOption(options, label, profile) {
  const l = label.toLowerCase();
  const nonEmpty = options.filter((o) => o.v && o.v !== '');
  if (/sponsor/i.test(l))    return nonEmpty.find((o) => /^no/i.test(o.t))?.v;
  if (/authorized/i.test(l)) return nonEmpty.find((o) => /^yes/i.test(o.t))?.v;
  if (/relocat/i.test(l))    return nonEmpty.find((o) => /^yes/i.test(o.t))?.v;
  if (/veteran/i.test(l))    return nonEmpty.find((o) => /no|not/i.test(o.t))?.v;
  return null;
}

module.exports = { applyLinkedIn };
