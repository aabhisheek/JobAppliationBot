'use strict';
/**
 * Generic Form Filler
 *
 * Used for unknown job boards. Strategy:
 *  1. Scan all visible input/textarea/select elements
 *  2. Extract labels from: name, id, placeholder, aria-label, adjacent <label>
 *  3. Map fields to profile using fast pattern matching
 *  4. Use Claude for unmapped fields
 *  5. Upload resume to any file input
 *  6. Submit the form
 */

const fs   = require('fs');
const path = require('path');
const { humanDelay, humanType, logger } = require('../utils');
const { mapFormFields, generateCoverLetter } = require('../ai_engine');

async function applyGeneric(page, job, profile, opts = {}) {
  const { dryRun = false, resumePath } = opts;
  logger.step(`[Generic] Scanning form at ${job.url}`);

  await page.waitForLoadState('domcontentloaded');
  await humanDelay(1000, 2000);

  // ── Detect all form fields ────────────────────────────────────────────────────
  const rawFields = await page.$$eval(
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]), textarea, select',
    (elements) =>
      elements.map((el) => {
        const label = document.querySelector(`label[for="${el.id}"]`);
        return {
          tag:         el.tagName.toLowerCase(),
          type:        el.type || '',
          name:        el.name || '',
          id:          el.id || '',
          placeholder: el.placeholder || '',
          ariaLabel:   el.getAttribute('aria-label') || '',
          labelText:   label ? label.textContent.trim() : '',
          visible:     el.offsetParent !== null,
        };
      }).filter((f) => f.visible)
  );

  // Compute a readable "label" for each field
  const fields = rawFields.map((f) => ({
    ...f,
    label: f.labelText || f.ariaLabel || f.placeholder || f.name || f.id,
  }));

  logger.info(`[Generic] Found ${fields.length} form fields`);

  // ── Map fields to profile values ──────────────────────────────────────────────
  const mapping = await mapFormFields(fields, profile, job);

  // ── Fill each field ───────────────────────────────────────────────────────────
  for (const field of fields) {
    const key   = field.id || field.name;
    const value = mapping[field.name] || mapping[field.id] || mapping[field.label];
    if (!value) continue;

    let selector;
    if (field.id)   selector = `#${field.id}`;
    else if (field.name) selector = `[name="${field.name}"]`;
    else continue;

    try {
      if (field.tag === 'select') {
        await page.selectOption(selector, String(value)).catch(() => {});
      } else {
        await humanType(page, selector, String(value));
      }
      logger.debug(`[Generic] Filled "${field.label}" = "${String(value).slice(0, 40)}"`);
      await humanDelay(200, 500);
    } catch { /* Field may not be interactable */ }
  }

  // ── Handle checkboxes ─────────────────────────────────────────────────────────
  const checkboxes = await page.$$('input[type="checkbox"]');
  for (const cb of checkboxes) {
    const id = await cb.getAttribute('id');
    const labelEl = id ? await page.$(`label[for="${id}"]`) : null;
    const labelText = labelEl ? await labelEl.textContent() : '';
    // Auto-check "agree to terms" / consent checkboxes
    if (/agree|terms|consent|acknowledge|certify/i.test(labelText)) {
      const checked = await cb.isChecked();
      if (!checked) await cb.click().catch(() => {});
    }
  }

  // ── Cover letter textarea ─────────────────────────────────────────────────────
  const coverSelectors = [
    'textarea[name*="cover"]',
    'textarea[id*="cover"]',
    'textarea[placeholder*="cover letter" i]',
    'textarea[aria-label*="cover letter" i]',
  ];
  for (const sel of coverSelectors) {
    const el = await page.$(sel);
    if (el) {
      const letter = await generateCoverLetter(job, profile);
      await humanType(page, sel, letter);
      logger.info('[Generic] Cover letter filled');
      break;
    }
  }

  // ── Resume upload ─────────────────────────────────────────────────────────────
  const rp = resumePath || profile.resume_path;
  if (rp && fs.existsSync(path.resolve(rp))) {
    const fileInputs = await page.$$('input[type="file"]');
    for (const fi of fileInputs) {
      const accept = await fi.getAttribute('accept') || '';
      if (!accept || /pdf|doc|resume/i.test(accept)) {
        await fi.setInputFiles(path.resolve(rp));
        logger.info('[Generic] Resume uploaded');
        await humanDelay(800, 1500);
        break;
      }
    }
  }

  // ── Submit ────────────────────────────────────────────────────────────────────
  await humanDelay(1500, 2500);

  if (dryRun) {
    logger.warn('[Generic] DRY RUN — not submitting');
    return { success: true, dryRun: true };
  }

  const submitSelectors = [
    'button[type="submit"]',
    'input[type="submit"]',
    'button:has-text("Submit")',
    'button:has-text("Apply")',
    'button:has-text("Send Application")',
    '.submit-btn',
    '#submit',
  ];

  for (const sel of submitSelectors) {
    try {
      const btn = await page.$(sel);
      if (btn) {
        await btn.click();
        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        await humanDelay(2000, 3000);
        logger.success('[Generic] Form submitted!');
        return { success: true };
      }
    } catch {}
  }

  logger.warn('[Generic] Submit button not found');
  return { success: false, reason: 'submit button not found' };
}

module.exports = { applyGeneric };
