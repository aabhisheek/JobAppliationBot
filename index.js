#!/usr/bin/env node
'use strict';
/**
 * Job Application Bot — CLI
 *
 * Commands:
 *   scrape    Scrape jobs from LinkedIn (or load from CSV)
 *   apply     Apply to jobs in the database
 *   add       Add a single job URL to the queue
 *   status    Show application statistics
 *
 * Examples:
 *   node index.js scrape --keywords "Software Engineer" --location "San Francisco" --count 50
 *   node index.js scrape --csv jobs.csv
 *   node index.js apply --limit 10 --dry-run
 *   node index.js apply --headless
 *   node index.js add https://job-boards.greenhouse.io/acme/jobs/12345
 *   node index.js status
 */

require('dotenv').config();

const { program }    = require('commander');
const path           = require('path');
const fs             = require('fs');
const chalk          = require('chalk');
const db             = require('./src/db');
const { applyToAll, applyToURL } = require('./src/apply');
const { scrapeLinkedIn, loadFromCSV, loadFromURL } = require('./src/scraper');
const { detectBoard, logger } = require('./src/utils');

// ── Load profile ──────────────────────────────────────────────────────────────

function loadProfile() {
  const profilePath = path.join(__dirname, 'profile.json');
  if (!fs.existsSync(profilePath)) {
    console.error(chalk.red('profile.json not found. Please create it from the example.'));
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(profilePath, 'utf8'));
}

// ── CLI Setup ─────────────────────────────────────────────────────────────────

program
  .name('job-bot')
  .description('AI-powered job application bot — powered by Claude claude-opus-4-6 + Playwright')
  .version('1.0.0');

// ── scrape ────────────────────────────────────────────────────────────────────

program
  .command('scrape')
  .description('Scrape job listings and save to database')
  .option('-k, --keywords <keywords>', 'Job search keywords', 'Software Engineer')
  .option('-l, --location <location>', 'Job location', 'United States')
  .option('-n, --count <number>',      'Number of jobs to scrape', '25')
  .option('--csv <filepath>',          'Load jobs from a CSV file instead of scraping')
  .option('--headless',                'Run browser headless', false)
  .action(async (opts) => {
    console.log(chalk.bold.blue('\n🤖 Job Application Bot — Scraper\n'));

    let jobs = [];

    if (opts.csv) {
      jobs = loadFromCSV(opts.csv);
    } else {
      if (!process.env.LINKEDIN_EMAIL || !process.env.LINKEDIN_PASSWORD) {
        console.log(chalk.yellow('⚠  LinkedIn credentials not set in .env — using CSV mode only'));
        console.log(chalk.gray('   Add LINKEDIN_EMAIL and LINKEDIN_PASSWORD to .env to enable live scraping\n'));
      }
      jobs = await scrapeLinkedIn({
        keywords: opts.keywords,
        location: opts.location,
        count:    parseInt(opts.count, 10),
        headless: opts.headless,
      });
    }

    if (jobs.length === 0) {
      console.log(chalk.yellow('No jobs found.'));
      return;
    }

    const added = db.addJobs(jobs);
    console.log(chalk.green(`✔ Added ${added} new job(s) to the queue (${jobs.length - added} already tracked)`));
    printStats();
  });

// ── apply ─────────────────────────────────────────────────────────────────────

program
  .command('apply')
  .description('Apply to jobs in the database')
  .option('-n, --limit <number>',  'Max number of applications to submit', '10')
  .option('--dry-run',             'Fill forms but do NOT submit', false)
  .option('--headless',            'Run browser headless', false)
  .option('--skip-filter',         'Apply to all jobs regardless of relevance score', false)
  .option('--status <status>',     'Apply to jobs with this status', 'new')
  .option('--csv <filepath>',      'Load jobs from CSV and apply immediately (bypasses DB)')
  .action(async (opts) => {
    console.log(chalk.bold.blue('\n🤖 Job Application Bot — Auto Apply\n'));

    if (!process.env.ANTHROPIC_API_KEY) {
      console.error(chalk.red('✖ ANTHROPIC_API_KEY not set in .env'));
      process.exit(1);
    }

    const profile = loadProfile();

    // Load from CSV first if provided
    if (opts.csv) {
      const jobs = loadFromCSV(opts.csv);
      db.addJobs(jobs);
    }

    await applyToAll({
      profile,
      limit:      parseInt(opts.limit, 10),
      dryRun:     opts.dryRun || process.env.DRY_RUN === 'true',
      headless:   opts.headless || process.env.HEADLESS === 'true',
      skipFilter: opts.skipFilter,
      status:     opts.status,
    });

    printStats();
  });

// ── add ───────────────────────────────────────────────────────────────────────

program
  .command('add <url>')
  .description('Add a single job URL to the queue')
  .option('--company <name>', 'Company name')
  .option('--title <title>',  'Job title')
  .action(async (url, opts) => {
    const job = await loadFromURL(url, { company: opts.company, title: opts.title });
    const id  = db.addJob(job);
    if (id) {
      console.log(chalk.green(`✔ Job added (id: ${id})`));
      console.log(chalk.gray(`  Board: ${job.board} | ${job.company || 'Unknown'} — ${job.title || url}`));
    } else {
      console.log(chalk.yellow('Job already in queue'));
    }
  });

// ── apply-one ────────────────────────────────────────────────────────────────

program
  .command('apply-one <url>')
  .description('Immediately apply to a single job URL (does not use DB)')
  .option('--dry-run',         'Fill form but do NOT submit', false)
  .option('--headless',        'Run browser headless', false)
  .option('--company <name>',  'Company name')
  .option('--title <title>',   'Job title')
  .action(async (url, opts) => {
    console.log(chalk.bold.blue('\n🤖 Job Application Bot — Single Apply\n'));

    if (!process.env.ANTHROPIC_API_KEY) {
      console.error(chalk.red('✖ ANTHROPIC_API_KEY not set in .env'));
      process.exit(1);
    }

    const profile = loadProfile();
    const result  = await applyToURL(url, profile, {
      dryRun:  opts.dryRun,
      headless: opts.headless,
      company: opts.company,
      title:   opts.title,
    });

    if (result?.success) {
      console.log(chalk.green(result.dryRun ? '✔ Dry run complete — form filled, not submitted' : '✔ Application submitted!'));
    } else {
      console.log(chalk.red(`✖ Application failed: ${result?.reason || 'unknown error'}`));
    }
  });

// ── status ────────────────────────────────────────────────────────────────────

program
  .command('status')
  .description('Show application statistics')
  .option('--list <status>', 'List jobs with given status (e.g. applied, failed, new)')
  .action((opts) => {
    printStats();
    if (opts.list) {
      const jobs = db.getJobs({ status: opts.list, limit: 50 });
      console.log(chalk.bold(`\n${opts.list.toUpperCase()} jobs (${jobs.length}):\n`));
      for (const job of jobs) {
        console.log(
          chalk.cyan(`  [${job.id}] ${job.company || 'Unknown'} — ${job.title || 'Unknown'}`) +
          chalk.gray(`\n       ${job.url}`) +
          (job.applied_at ? chalk.green(`\n       Applied: ${job.applied_at}`) : '') +
          (job.notes ? chalk.yellow(`\n       Notes: ${job.notes}`) : '') + '\n'
        );
      }
    }
  });

// ── reset ─────────────────────────────────────────────────────────────────────

program
  .command('reset <id>')
  .description('Reset a job status to "new" so it can be applied again')
  .action((id) => {
    db.updateJobStatus(parseInt(id, 10), 'new', '');
    console.log(chalk.green(`✔ Job ${id} reset to "new"`));
  });

// ── Helpers ───────────────────────────────────────────────────────────────────

function printStats() {
  const stats = db.getStats();
  console.log(chalk.bold('\n📊 Application Stats:'));
  console.log(chalk.gray('  Total:    ') + chalk.white(stats.total || 0));
  console.log(chalk.gray('  New:      ') + chalk.cyan(stats.new || 0));
  console.log(chalk.gray('  Applied:  ') + chalk.green(stats.applied || 0));
  console.log(chalk.gray('  Dry run:  ') + chalk.blue(stats.dry_run || 0));
  console.log(chalk.gray('  Skipped:  ') + chalk.yellow(stats.skipped || 0));
  console.log(chalk.gray('  Failed:   ') + chalk.red(stats.failed || 0));
  console.log(chalk.gray('  In prog:  ') + chalk.magenta(stats.in_progress || 0));
  console.log();
}

// ── Parse & run ───────────────────────────────────────────────────────────────

program.parseAsync(process.argv).catch((err) => {
  console.error(chalk.red('Fatal error:'), err.message);
  process.exit(1);
});
