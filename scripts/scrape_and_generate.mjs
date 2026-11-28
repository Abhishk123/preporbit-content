#!/usr/bin/env node
/**
 * PrepOrbit Content Scraper & Gemini Structured Extractor.
 * Zero external npm dependencies (Node.js >= 18).
 *
 * Supports two output kinds:
 *   --kind exam   -> MCQ question packs (registry.json + packs/<id>.json)
 *   --kind learn  -> Study guides with copyable code blocks (learn_registry.json + packs/<id>.json)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PACKS_DIR = path.join(ROOT_DIR, 'packs');

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      args[key] = argv[++i];
    } else {
      args[key] = true;
    }
  }
  return args;
}

function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^\w\s]/g, '')
    .trim();
}

function shortHash(text) {
  return crypto
    .createHash('sha256')
    .update(normalizeText(text))
    .digest('hex')
    .slice(0, 12);
}

function htmlToCleanText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function validateExamItem(raw, index, packId) {
  const question = String(raw.question ?? '').trim();
  const options = Array.isArray(raw.options)
    ? raw.options.map((o) => String(o).trim()).filter(Boolean)
    : [];
  const correctIndex = Number.isInteger(raw.correctIndex) ? raw.correctIndex : -1;

  if (!question || options.length < 2 || correctIndex < 0 || correctIndex >= options.length) {
    return null;
  }

  return {
    id: raw.id ?? `${packId}_${String(index + 1).padStart(3, '0')}`,
    topic: String(raw.topic ?? 'General').trim(),
    ...(raw.code ? { code: String(raw.code).trim() } : {}),
    states: Array.isArray(raw.states) && raw.states.length > 0 ? raw.states : ['All'],
    question,
    options,
    correctIndex,
    explanation: String(raw.explanation ?? 'Review the concept and try again.').trim(),
    hash: shortHash(question),
  };
}

function validateLearnLesson(raw, index, moduleId) {
  const title = String(raw.title ?? '').trim();
  const summary = String(raw.summary ?? '').trim();
  if (!title || !summary) return null;

  const bullets = Array.isArray(raw.bullets)
    ? raw.bullets.map((b) => String(b).trim()).filter(Boolean)
    : [];
  const code = raw.code ? String(raw.code).trim() : null;
  const codeLanguage = raw.codeLanguage ? String(raw.codeLanguage).trim() : 'javascript';

  return {
    id: raw.id ?? `${moduleId}_${String(index + 1).padStart(3, '0')}`,
    section: String(raw.section ?? 'Core Concepts').trim(),
    title,
    summary,
    bullets,
    ...(code ? { code, codeLanguage } : {}),
    hash: shortHash(`${title}:${summary}`),
  };
}

async function resolveGeminiModel(apiKey) {
  if (process.env.GEMINI_MODEL) return process.env.GEMINI_MODEL;

  const listUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(listUrl);
  if (!res.ok) {
    throw new Error(`Gemini ListModels HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  const available = (data.models ?? [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter(Boolean);

  if (available.length === 0) {
    throw new Error('No Gemini models supporting generateContent are available for this API key.');
  }

  const preferences = [
    (n) => /^gemini-3.*flash/i.test(n),
    (n) => /^gemini-2\.5-flash/i.test(n),
    (n) => /^gemini-2\.0-flash/i.test(n),
    (n) => /flash/i.test(n) && !/lite|8b/i.test(n),
    (n) => /flash/i.test(n),
    (n) => /^gemini/i.test(n),
  ];

  for (const match of preferences) {
    const found = available.find(match);
    if (found) return found;
  }
  return available[0];
}

async function callGemini({ kind, id, contentText, topic }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY environment variable is required for --gemini.');
  }

  const model = await resolveGeminiModel(apiKey);
  console.log(`Using Gemini model: ${model}`);
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const sourceBlock = contentText
    ? `Source content:\n${contentText.slice(0, 24000)}`
    : `Topic to generate accurate educational content for: "${topic}"`;

  const prompt =
    kind === 'exam'
      ? `Generate or extract high-accuracy multiple-choice questions for exam "${id}".
Return ONLY a JSON array of objects with exact keys:
- "topic": string (short category name)
- "question": string
- "options": array of 4 concise strings
- "correctIndex": integer (0-3)
- "explanation": string (1-2 sentences)

${sourceBlock}`
      : `Generate or extract structured study lessons for module "${id}".
Return ONLY a JSON array of objects with exact keys:
- "section": string (e.g. "Fundamentals", "Async JS", "Coding Examples")
- "title": string
- "summary": string (clear 2-3 sentence explanation)
- "bullets": array of 2-4 concise key points
- "code": string (clean, properly formatted copyable code example, or empty string if conceptual)
- "codeLanguage": string (e.g. "javascript", "java", "dart")

${sourceBlock}`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.15,
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini API HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  const textOut = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '[]';
  const parsed = JSON.parse(textOut);
  return Array.isArray(parsed) ? parsed : [];
}

async function main() {
  const args = parseArgs(process.argv);
  const kind = args.kind ?? 'exam';
  const id = args.id;

  if (!id || (!args.url && !args.input && !args.topic)) {
    console.error(
      'Usage: node scripts/scrape_and_generate.mjs --kind <exam|learn> --id <id> (--url <url> | --input <file> | --topic "<topic>") [--gemini]'
    );
    process.exit(1);
  }

  let contentText = '';
  if (args.url) {
    console.log(`Scraping ${args.url}...`);
    const res = await fetch(args.url, {
      headers: { 'User-Agent': 'PrepOrbit-ContentBot/1.0' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${args.url}`);
    const raw = await res.text();
    contentText = raw.includes('<') ? htmlToCleanText(raw) : raw;
  } else if (args.input) {
    contentText = fs.readFileSync(path.resolve(ROOT_DIR, args.input), 'utf8');
  }

  let rawItems;
  if (args.gemini) {
    rawItems = await callGemini({
      kind,
      id,
      contentText,
      topic: args.topic ?? id,
    });
  } else {
    const parsed = JSON.parse(contentText);
    rawItems = Array.isArray(parsed)
      ? parsed
      : parsed.questions ?? parsed.lessons ?? [];
  }

  fs.mkdirSync(PACKS_DIR, { recursive: true });
  const targetPath = path.join(PACKS_DIR, `${id}.json`);
  const listKey = kind === 'exam' ? 'questions' : 'lessons';

  const existing = fs.existsSync(targetPath)
    ? JSON.parse(fs.readFileSync(targetPath, 'utf8'))
    : {
        id,
        title: id,
        version: '1.0.0',
        updatedAt: new Date().toISOString(),
        [listKey]: [],
      };

  const existingList = existing[listKey] ?? [];
  const seen = new Set(existingList.map((item) => item.hash));

  let added = 0;
  let skipped = 0;
  for (const raw of rawItems) {
    const item =
      kind === 'exam'
        ? validateExamItem(raw, existingList.length + added, id)
        : validateLearnLesson(raw, existingList.length + added, id);
    if (!item || seen.has(item.hash)) {
      skipped++;
      continue;
    }
    seen.add(item.hash);
    existingList.push(item);
    added++;
  }

  existing[listKey] = existingList;
  existing.updatedAt = new Date().toISOString();
  fs.writeFileSync(targetPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');

  const registryFile = kind === 'exam' ? 'registry.json' : 'learn_registry.json';
  const registryPath = path.join(PACKS_DIR, registryFile);
  if (fs.existsSync(registryPath)) {
    const reg = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    const items = kind === 'exam' ? reg.packs : reg.modules;
    const entry = items?.find((e) => e.id === id);
    if (entry) {
      if (kind === 'exam') entry.questionCount = existingList.length;
      if (existingList.length > 0 && entry.status === 'coming_soon') {
        entry.status = 'active';
      }
    }
    reg.updatedAt = new Date().toISOString();
    fs.writeFileSync(registryPath, JSON.stringify(reg, null, 2) + '\n', 'utf8');
  }

  console.log(
    `[${kind}] "${id}": added ${added}, skipped ${skipped}. Total ${listKey}: ${existingList.length}.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
