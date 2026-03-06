'use strict';
/**
 * Job Scraper
 *
 * Scrapes job listings from:
 *  - LinkedIn Jobs (via Playwright)
 *  - CSV file (manual import)
 *
 * Returns an array of job objects ready to be stored in the DB.
 *
 * Note: LinkedIn actively detects bots. We implement:
 *  - Realistic viewport and user-agent
 *  - Human-like delays between actions
 *  - Cookie/session reuse
 *  - Respectful rate limiting
 */

const { chromium }   = require('playwright');
const fs             = require('fs');
const path           = require('path');
const { parse }      = require('csv-parse/sync');
const { logger, humanDelay, detectBoard } = require('./utils');

// ── LinkedIn Scraper ──────────────────────────────────────────────────────────

/**
 * Log into LinkedIn and scrape job listings.
 *
 * @param {object} opts
 * @param {string} opts.keywords   - Job search keywords e.g. "Software Engineer"
 * @param {string} opts.location   - Location e.g. "San Francisco, CA"
 * @param {number} opts.count      - Max number of jobs to scrape (default: 25)
 * @param {boolean} opts.headless  - Run headless (default: false)
 * @returns {Promise<Array>}        - Array of job objects
 */
async function scrapeLinkedIn({ keywords = 'Software Engineer', location = 'United States', count = 25, headless = false } = {}) {
  const email    = process.env.LINKEDIN_EMAIL;
  const password = process.env.LINKEDIN_PASSWORD;

  if (!email || !password) {
    logger.warn('LINKEDIN_EMAIL / LINKEDIN_PASSWORD not set — skipping LinkedIn scrape');
    return [];
  }

  logger.info(`Scraping LinkedIn: "${keywords}" in "${location}" (up to ${count} jobs)`);

  const browser = await chromium.launch({
    headless,
    args: ['--disable-blink-features=AutomationControlled'],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    locale: 'en-US',
  });

  const page = await context.newPage();

  try {
    // ── Login ────────────────────────────────────────────────────────────────
    logger.step('Logging into LinkedIn…');
    await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded' });
    await humanDelay(1000, 2000);

    await page.fill('#username', email);
    await humanDelay(300, 700);
    await page.type('#password', password, { delay: 60 });
    await humanDelay(500, 1000);
    await page.click('[data-litms-control-urn="login-submit"]');

    await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    await humanDelay(1500, 3000);

    // Check for CAPTCHA / verification challenge
    if (page.url().includes('checkpoint')) {
      logger.warn('LinkedIn CAPTCHA detected — please solve it manually in the browser window');
      await page.waitForURL('**/feed**', { timeout: 120000 });
    }

    // ── Navigate to Jobs ─────────────────────────────────────────────────────
    logger.step('Searching for jobs…');
    const searchUrl = `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(keywords)}&location=${encodeURIComponent(location)}&f_AL=true&sortBy=DD`;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
    await humanDelay(2000, 4000);

    // ── Scroll and collect job cards ─────────────────────────────────────────
    const jobs = [];
    let attempts = 0;
    const maxScrolls = Math.ceil(count / 25) + 2;

    while (jobs.length < count && attempts < maxScrolls) {
      attempts++;

      // Collect visible job cards
      const cards = await page.$$eval(
        'div.job-search-card, li.jobs-search-results__list-item',
        (els) =>
          els.map((el) => {
            const link    = el.querySelector('a.job-card-list__title, a.job-card-container__link');
            const company = el.querySelector('.job-card-container__company-name, .artdeco-entity-lockup__subtitle');
            const loc     = el.querySelector('.job-card-container__metadata-wrapper, .artdeco-entity-lockup__caption');
            return {
              url:     link?.href || '',
              title:   link?.textContent?.trim() || '',
              company: company?.textContent?.trim() || '',
              location: loc?.textContent?.trim() || '',
            };
          })
      );

      for (const card of cards) {
        if (!card.url || jobs.some((j) => j.url === card.url)) continue;
        jobs.push({
          ...card,
          source: 'linkedin',
          board:  'linkedin',
          status: 'new',
        });
        if (jobs.length >= count) break;
      }

      if (jobs.length >= count) break;

      // Scroll down to load more
      await page.evaluate(() => window.scrollBy(0, window.innerHeight * 2));
      await humanDelay(1500, 3000);

      // Click "See more jobs" button if present
      const seeMore = await page.$('button.infinite-scroller__show-more-button');
      if (seeMore) {
        await seeMore.click();
        await humanDelay(1500, 3000);
      }
    }

    logger.success(`Found ${jobs.length} LinkedIn jobs`);
    return jobs.slice(0, count);

  } catch (err) {
    logger.error('LinkedIn scrape error:', err.message);
    return [];
  } finally {
    await browser.close();
  }
}

// ── CSV Loader ────────────────────────────────────────────────────────────────

/**
 * Load jobs from a CSV file.
 * Expected columns: company, title, url, source (optional)
 *
 * @param {string} filepath - Path to CSV file
 * @returns {Array} - Array of job objects
 */
function loadFromCSV(filepath) {
  const resolved = path.resolve(filepath);
  if (!fs.existsSync(resolved)) {
    logger.error(`CSV file not found: ${resolved}`);
    return [];
  }

  const content = fs.readFileSync(resolved, 'utf8');
  const records = parse(content, { columns: true, skip_empty_lines: true, trim: true });

  const jobs = records
    .filter((r) => r.url)
    .map((r) => ({
      url:      r.url.trim(),
      company:  r.company?.trim() || '',
      title:    r.title?.trim() || '',
      location: r.location?.trim() || '',
      source:   r.source?.trim() || 'csv',
      board:    detectBoard(r.url),
      status:   'new',
    }));

  logger.success(`Loaded ${jobs.length} jobs from ${filepath}`);
  return jobs;
}

// ── Single URL Loader ─────────────────────────────────────────────────────────

/**
 * Create a job entry from a single URL.
 * Attempts to extract title/company from the page.
 *
 * @param {string} url
 * @param {object} [meta] - Optional { company, title }
 * @param {boolean} headless
 */
async function loadFromURL(url, meta = {}, headless = false) {
  const base = {
    url,
    company:  meta.company || '',
    title:    meta.title || '',
    source:   'manual',
    board:    detectBoard(url),
    status:   'new',
  };

  if (base.company && base.title) return base;

  // Fetch page to extract title/company
  const browser = await chromium.launch({ headless: true });
  const page    = await (await browser.newContext()).newPage();

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });

    const title = await page.title();
    base.title   = base.title   || title;
    base.company = base.company || '';

  } catch {
    // Use URL as fallback
  } finally {
    await browser.close();
  }

  return base;
}

module.exports = { scrapeLinkedIn, loadFromCSV, loadFromURL };
