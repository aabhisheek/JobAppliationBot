'use strict';
/**
 * AI Engine — powered by Claude claude-opus-4-6.
 *
 * Provides three core capabilities:
 *  1. generateAnswer   — Answer a custom application question
 *  2. generateCoverLetter — Write a tailored cover letter
 *  3. assessRelevance  — Score how well a job matches the candidate's profile
 */

const Anthropic = require('@anthropic-ai/sdk');
const fs = require('fs');
const path = require('path');

let _client = null;

function getClient() {
  if (!_client) {
    _client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return _client;
}

// ── Prompt builders ───────────────────────────────────────────────────────────

function buildCandidateContext(profile) {
  return `
Candidate: ${profile.first_name} ${profile.last_name}
Role: ${profile.current_title}
Skills: ${(profile.skills || []).join(', ')}
Experience: ${profile.experience_years} years
Summary: ${profile.summary}
Education: ${profile.education?.degree} from ${profile.education?.school} (${profile.education?.graduation_year})
Location: ${profile.location}
Work authorization: ${profile.work_authorization}, Sponsorship required: ${profile.require_sponsorship}
`.trim();
}

function buildJobContext(job) {
  return `
Company: ${job.company || 'Unknown'}
Role: ${job.title || 'Unknown'}
${job.description ? `Description (excerpt): ${job.description.slice(0, 800)}` : ''}
`.trim();
}

// ── Core functions ────────────────────────────────────────────────────────────

/**
 * Generate a professional answer to a custom application question.
 * Uses streaming to handle lengthy answers without timeout.
 *
 * @param {string} question  - The question text from the application form
 * @param {object} job       - { company, title, description }
 * @param {object} profile   - Candidate profile from profile.json
 * @returns {Promise<string>} - The generated answer text
 */
async function generateAnswer(question, job, profile) {
  const client = getClient();

  const prompt = `You are helping a software engineer fill out a job application.

${buildCandidateContext(profile)}

${buildJobContext(job)}

Answer the following application question truthfully and professionally.
Keep the answer concise (2–4 sentences) unless the question explicitly asks for more detail.
Write in first person. Do NOT include any preamble like "Here is an answer:" — just the answer itself.

Question: ${question}`;

  const stream = client.messages.stream({
    model: 'claude-opus-4-6',
    max_tokens: 600,
    thinking: { type: 'adaptive' },
    messages: [{ role: 'user', content: prompt }],
  });

  let answer = '';
  for await (const event of stream) {
    if (
      event.type === 'content_block_delta' &&
      event.delta.type === 'text_delta'
    ) {
      answer += event.delta.text;
    }
  }

  return answer.trim();
}

/**
 * Generate a tailored cover letter for a specific job.
 *
 * @param {object} job     - { company, title, description }
 * @param {object} profile - Candidate profile
 * @returns {Promise<string>} - Cover letter text
 */
async function generateCoverLetter(job, profile) {
  const client = getClient();

  // Load base template if it exists
  let templateHint = '';
  const templatePath = path.join(__dirname, '..', 'cover_letter_template.txt');
  if (fs.existsSync(templatePath)) {
    templateHint = `\nUse this as a structural reference (do not copy verbatim):\n${fs.readFileSync(templatePath, 'utf8')}`;
  }

  const prompt = `Write a concise, professional cover letter for a job application.

${buildCandidateContext(profile)}

${buildJobContext(job)}
${templateHint}

Requirements:
- 3 short paragraphs, under 250 words total
- Opening: express enthusiasm for the specific role and company
- Middle: highlight 2-3 concrete, relevant achievements
- Closing: call to action
- Professional tone, no clichés
- Do NOT include "Dear Hiring Manager," or signature — output only the body paragraphs`;

  const stream = client.messages.stream({
    model: 'claude-opus-4-6',
    max_tokens: 500,
    thinking: { type: 'adaptive' },
    messages: [{ role: 'user', content: prompt }],
  });

  let letter = '';
  for await (const event of stream) {
    if (
      event.type === 'content_block_delta' &&
      event.delta.type === 'text_delta'
    ) {
      letter += event.delta.text;
    }
  }

  // Wrap with proper salutation and signature
  const full = [
    'Dear Hiring Manager,',
    '',
    letter.trim(),
    '',
    `Best regards,`,
    `${profile.first_name} ${profile.last_name}`,
    `${profile.email} | ${profile.phone}`,
    profile.linkedin || '',
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  return full;
}

/**
 * Score how relevant a job is to the candidate's profile (0–100).
 * Jobs below a configurable threshold are skipped.
 *
 * @param {object} job     - { company, title, description }
 * @param {object} profile - Candidate profile
 * @returns {Promise<number>} - Score between 0 and 100
 */
async function assessRelevance(job, profile) {
  const client = getClient();

  const prompt = `Rate how relevant this job is to the candidate's background on a scale of 0–100.
Reply with ONLY a JSON object: {"score": <number>, "reason": "<one sentence>"}

${buildCandidateContext(profile)}

${buildJobContext(job)}`;

  const response = await client.messages.create({
    model: 'claude-opus-4-6',
    max_tokens: 150,
    messages: [{ role: 'user', content: prompt }],
  });

  try {
    const text = response.content[0]?.text || '{"score":50,"reason":""}';
    // Extract JSON even if there's surrounding text
    const match = text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : text);
    return { score: Math.min(100, Math.max(0, parsed.score || 50)), reason: parsed.reason || '' };
  } catch {
    return { score: 50, reason: 'Could not parse relevance score' };
  }
}

/**
 * Given a list of form field labels/names, determine which profile field
 * maps to each, using Claude for unknown fields.
 *
 * @param {Array<{label:string, name:string, type:string}>} fields
 * @param {object} profile
 * @returns {Promise<object>} - { fieldName: value }
 */
async function mapFormFields(fields, profile, job) {
  const client = getClient();

  // Fast-path: known field → profile value mappings
  const KNOWN_PATTERNS = {
    first_name:        profile.first_name,
    firstname:         profile.first_name,
    last_name:         profile.last_name,
    lastname:          profile.last_name,
    full_name:         `${profile.first_name} ${profile.last_name}`,
    fullname:          `${profile.first_name} ${profile.last_name}`,
    name:              `${profile.first_name} ${profile.last_name}`,
    email:             profile.email,
    email_address:     profile.email,
    phone:             profile.phone,
    phone_number:      profile.phone,
    mobile:            profile.phone,
    linkedin:          profile.linkedin,
    linkedin_profile:  profile.linkedin,
    github:            profile.github,
    portfolio:         profile.portfolio,
    website:           profile.portfolio || profile.github,
    city:              profile.city,
    location:          profile.location,
    address:           profile.location,
    state:             profile.state,
    zip:               profile.zip,
    zipcode:           profile.zip,
    postal:            profile.zip,
    country:           profile.country,
    salary:            profile.desired_salary,
    salary_expectation: profile.desired_salary,
    expected_salary:   profile.desired_salary,
    current_company:   profile.experience?.[0]?.company || '',
    current_title:     profile.current_title,
    years_experience:  profile.experience_years,
    experience_years:  profile.experience_years,
    school:            profile.education?.school,
    university:        profile.education?.school,
    degree:            profile.education?.degree,
    graduation_year:   profile.education?.graduation_year,
    gpa:               profile.education?.gpa,
  };

  const result = {};
  const unknownFields = [];

  for (const field of fields) {
    // Try to match by field name (lowercased, stripped of special chars)
    const key = (field.name || field.label || '')
      .toLowerCase()
      .replace(/[\s\-]/g, '_')
      .replace(/[^a-z0-9_]/g, '');

    if (KNOWN_PATTERNS[key] !== undefined) {
      result[field.name || field.label] = KNOWN_PATTERNS[key];
    } else {
      unknownFields.push(field);
    }
  }

  // For fields that couldn't be auto-mapped, ask Claude
  if (unknownFields.length > 0) {
    const prompt = `A job application form has these fields that need to be filled.
Return a JSON object mapping each field name to the appropriate value.

Candidate profile:
${JSON.stringify(profile, null, 2)}

Job: ${job?.title} at ${job?.company}

Fields to fill (name, label, type):
${JSON.stringify(unknownFields, null, 2)}

Rules:
- For demographic questions (veteran, disability, gender, ethnicity), use the values from the profile
- For salary, use the desired_salary from the profile
- For open-ended questions, write a 1-2 sentence professional answer
- If a field should be skipped, set its value to null
- Reply with ONLY valid JSON: {"fieldName": "value", ...}`;

    try {
      const response = await client.messages.create({
        model: 'claude-opus-4-6',
        max_tokens: 800,
        messages: [{ role: 'user', content: prompt }],
      });
      const text = response.content[0]?.text || '{}';
      const match = text.match(/\{[\s\S]*\}/);
      const mapped = JSON.parse(match ? match[0] : '{}');
      Object.assign(result, mapped);
    } catch (err) {
      // Fall through — we'll leave unknown fields empty
    }
  }

  return result;
}

module.exports = {
  generateAnswer,
  generateCoverLetter,
  assessRelevance,
  mapFormFields,
};
