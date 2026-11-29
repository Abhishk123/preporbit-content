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
import {
  cleanAndValidateLesson,
  cleanAndValidateQuestion,
} from './analyze_content.mjs';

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
  const candidate = {
    ...raw,
    id: raw.id ?? `${packId}_${String(index + 1).padStart(3, '0')}`,
    states: Array.isArray(raw.states) && raw.states.length > 0 ? raw.states : ['All'],
    hash: shortHash(raw.question ?? ''),
  };
  const checked = cleanAndValidateQuestion(candidate);
  if (!checked.valid) {
    console.warn(`Rejected exam item "${raw?.question?.slice(0, 40)}": ${checked.errors.join('; ')}`);
    return null;
  }
  return checked.item;
}

function validateLearnLesson(raw, index, moduleId) {
  const candidate = {
    ...raw,
    id: raw.id ?? `${moduleId}_${String(index + 1).padStart(3, '0')}`,
    hash: shortHash(`${raw.title ?? ''}:${raw.summary ?? ''}`),
  };
  const checked = cleanAndValidateLesson(candidate);
  if (!checked.valid) {
    console.warn(`Rejected lesson "${raw?.title}": ${checked.errors.join('; ')}`);
    return null;
  }
  return checked.item;
}

function extractMenuLinks(html, baseUrl, limit = 15) {
  const base = new URL(baseUrl);
  const links = [];
  const seen = new Set();
  const anchorRe = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(html)) !== null) {
    const href = m[1].trim();
    const label = m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!label || label.length < 3 || label.length > 60) continue;
    try {
      const resolved = new URL(href, base);
      if (resolved.origin !== base.origin) continue;
      if (resolved.href === base.href) continue;
      if (seen.has(resolved.href)) continue;
      seen.add(resolved.href);
      links.push({ title: label, url: resolved.href });
      if (links.length >= limit) break;
    } catch {
      // Ignore malformed URLs
    }
  }
  return links;
}

async function fetchCleanPage(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'PrepOrbit-ContentBot/1.0' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const raw = await res.text();
  return { raw, text: raw.includes('<') ? htmlToCleanText(raw) : raw };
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
      : `Generate or extract structured, beginner-friendly study lessons for module "${id}".
Return ONLY a JSON array of objects with exact keys:
- "section": string (e.g. "Fundamentals", "Functions & Scope", "Arrays & Objects", "Async JavaScript", "ES6+ & Modern JS")
- "title": string (concise topic title)
- "summary": string (clear, practical 2-4 sentence explanation)
- "bullets": array of 3-4 concise key takeaways
- "code": string (valid, runnable, copyable code example with no markdown backticks)
- "codeLanguage": string (e.g. "javascript", "java", "dart")
- "output": string (exact console/program output for the code example, or empty string)
- "proTip": string (1 practical best practice or common mistake to avoid)
- "difficulty": string ("Beginner" | "Intermediate" | "Advanced")
- "readMinutes": integer (1-6)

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
  const limit = Number(args.limit) || 15;

  if (!id || (!args.url && !args.input && !args.topic && !args.menu)) {
    console.error(
      'Usage: node scripts/scrape_and_generate.mjs --kind <exam|learn> --id <id> (--url <url> [--crawl-menu] | --menu <menu.json> | --input <file> | --topic "<topic>") [--gemini]'
    );
    process.exit(1);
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
  const seenTitles = new Set(
    existingList.map((item) => String(item.title ?? item.question ?? '').toLowerCase().trim())
  );

  let rawItems = [];

  if (args.menu) {
    const menuPath = path.resolve(ROOT_DIR, args.menu);
    const menu = JSON.parse(fs.readFileSync(menuPath, 'utf8'));
    if (menu.title && (!existing.title || existing.title === id)) {
      existing.title = menu.title;
    }
    const pendingTopics = [];
    for (const sec of menu.sections ?? []) {
      for (const topic of sec.topics ?? []) {
        const titleStr = typeof topic === 'string' ? topic : topic.title;
        if (!titleStr || seenTitles.has(titleStr.toLowerCase().trim())) continue;
        pendingTopics.push({
          section: sec.section,
          title: titleStr,
          url: typeof topic === 'object' ? topic.url : null,
          hint: typeof topic === 'object' ? topic.hint : null,
        });
      }
    }
    console.log(`Menu "${menu.title ?? args.menu}": ${pendingTopics.length} new topics to fetch/generate.`);
    for (const entry of pendingTopics.slice(0, limit)) {
      let pageText = '';
      if (entry.url) {
        console.log(`Scraping topic "${entry.title}" from ${entry.url}...`);
        const page = await fetchCleanPage(entry.url);
        pageText = page.text;
      }
      if (!args.gemini) continue;
      const generated = await callGemini({
        kind,
        id,
        contentText: pageText,
        topic: `Section: ${entry.section} | Topic: ${entry.title}${entry.hint ? ` (${entry.hint})` : ''}. Generate 1 complete, thorough ${kind === 'learn' ? 'lesson' : 'question'}.`,
      });
      for (const g of generated) {
        if (!g.section) g.section = entry.section;
        rawItems.push(g);
      }
    }
  } else if (args.url && args['crawl-menu']) {
    console.log(`Crawling menu links from ${args.url}...`);
    const indexPage = await fetchCleanPage(args.url);
    const links = extractMenuLinks(indexPage.raw, args.url, limit);
    console.log(`Found ${links.length} menu links.`);
    for (const link of links) {
      if (seenTitles.has(link.title.toLowerCase().trim())) continue;
      console.log(`Scraping "${link.title}" -> ${link.url}`);
      const sub = await fetchCleanPage(link.url);
      if (args.gemini) {
        const generated = await callGemini({
          kind,
          id,
          contentText: sub.text,
          topic: link.title,
        });
        rawItems.push(...generated);
      }
    }
  } else {
    let contentText = '';
    if (args.url) {
      console.log(`Scraping ${args.url}...`);
      const page = await fetchCleanPage(args.url);
      contentText = page.text;
    } else if (args.input) {
      contentText = fs.readFileSync(path.resolve(ROOT_DIR, args.input), 'utf8');
    }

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
  }

  let added = 0;
  let skipped = 0;
  for (const raw of rawItems) {
    const item =
      kind === 'exam'
        ? validateExamItem(raw, existingList.length + added, id)
        : validateLearnLesson(raw, existingList.length + added, id);
    const titleKey = String(item?.title ?? item?.question ?? '').toLowerCase().trim();
    if (!item || seen.has(item.hash) || (titleKey && seenTitles.has(titleKey))) {
      skipped++;
      continue;
    }
    seen.add(item.hash);
    if (titleKey) seenTitles.add(titleKey);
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
