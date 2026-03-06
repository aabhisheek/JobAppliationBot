'use strict';
/**
 * Shared utilities: logging, human-like delays, screenshot helpers.
 */

const fs   = require('fs');
const path = require('path');

// ── Logging ───────────────────────────────────────────────────────────────────

// Attempt to load chalk; fall back to plain text if not installed yet
let chalk;
try {
  chalk = require('chalk');
} catch {
  chalk = { green: (s) => s, red: (s) => s, yellow: (s) => s, blue: (s) => s, gray: (s) => s, bold: (s) => s, cyan: (s) => s };
}

const LOG_FILE = path.join(__dirname, '..', 'applications.log');

function log(level, msg, ...args) {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level.toUpperCase()}] ${msg} ${args.map((a) => JSON.stringify(a)).join(' ')}`.trim();

  // Write to log file
  fs.appendFileSync(LOG_FILE, line + '\n');

  // Print to console with color
  switch (level) {
    case 'success': console.log(chalk.green('✔ ' + msg), ...args); break;
    case 'error':   console.error(chalk.red('✖ ' + msg), ...args); break;
    case 'warn':    console.warn(chalk.yellow('⚠ ' + msg), ...args);  break;
    case 'info':    console.log(chalk.blue('ℹ ' + msg), ...args);  break;
    case 'step':    console.log(chalk.cyan('→ ' + msg), ...args);  break;
    default:        console.log(chalk.gray(msg), ...args);
  }
}

const logger = {
  success: (m, ...a) => log('success', m, ...a),
  error:   (m, ...a) => log('error',   m, ...a),
  warn:    (m, ...a) => log('warn',    m, ...a),
  info:    (m, ...a) => log('info',    m, ...a),
  step:    (m, ...a) => log('step',    m, ...a),
  debug:   (m, ...a) => log('debug',   m, ...a),
};

// ── Human-like delays ─────────────────────────────────────────────────────────

/**
 * Wait for a random duration between min and max milliseconds.
 * Simulates human reaction time to avoid bot detection.
 */
function humanDelay(minMs = 300, maxMs = 1200) {
  const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Type text character-by-character with realistic delays.
 * @param {import('playwright').Page} page
 * @param {string} selector - CSS selector for the input
 * @param {string} text     - Text to type
 */
async function humanType(page, selector, text) {
  await page.click(selector);
  await page.fill(selector, ''); // clear first
  await humanDelay(100, 300);
  await page.type(selector, String(text), { delay: Math.floor(Math.random() * 80) + 30 });
}

/**
 * Click an element with a short pause before and after.
 */
async function humanClick(page, selector) {
  await humanDelay(200, 500);
  await page.click(selector);
  await humanDelay(200, 600);
}

// ── Screenshots ───────────────────────────────────────────────────────────────

const SCREENSHOT_DIR = path.join(__dirname, '..', 'screenshots');

async function screenshot(page, label) {
  try {
    if (!fs.existsSync(SCREENSHOT_DIR)) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    }
    const name = `${Date.now()}-${label.replace(/[^a-z0-9]/gi, '_')}.png`;
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), fullPage: false });
  } catch {
    // Non-critical — don't crash if screenshot fails
  }
}

// ── URL helpers ───────────────────────────────────────────────────────────────

/**
 * Detect which job board a URL belongs to.
 * Returns: 'greenhouse' | 'lever' | 'workday' | 'linkedin' | 'icims' | 'successfactors' | 'generic'
 */
function detectBoard(url = '') {
  const u = url.toLowerCase();
  if (u.includes('greenhouse.io'))           return 'greenhouse';
  if (u.includes('lever.co'))                return 'lever';
  if (u.includes('myworkdayjobs.com'))        return 'workday';
  if (u.includes('wd1.myworkdayjobs') || u.includes('wd3.myworkdayjobs')) return 'workday';
  if (u.includes('linkedin.com'))            return 'linkedin';
  if (u.includes('icims.com'))               return 'icims';
  if (u.includes('successfactors.com'))      return 'successfactors';
  if (u.includes('taleo.net'))               return 'taleo';
  if (u.includes('smartrecruiters.com'))     return 'smartrecruiters';
  if (u.includes('ashbyhq.com'))             return 'ashby';
  if (u.includes('rippling.com'))            return 'rippling';
  return 'generic';
}

module.exports = { logger, humanDelay, humanType, humanClick, screenshot, detectBoard };
