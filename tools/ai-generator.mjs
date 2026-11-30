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
} from './quality-check.mjs';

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

let _cachedModel = null;
let _lastGeminiCallAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function resolveGeminiModel(apiKey) {
  if (process.env.GEMINI_MODEL) return process.env.GEMINI_MODEL;
  if (_cachedModel) return _cachedModel;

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
    if (found) {
      _cachedModel = found;
      return found;
    }
  }
  _cachedModel = available[0];
  return _cachedModel;
}

async function geminiPostWithRetry(endpoint, body, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // Pace requests to stay within Gemini free-tier RPM limits (~5 RPM -> 13s apart)
    const elapsed = Date.now() - _lastGeminiCallAt;
    if (_lastGeminiCallAt > 0 && elapsed < 13000) {
      await sleep(13000 - elapsed);
    }
    _lastGeminiCallAt = Date.now();

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (res.status === 429 && attempt < maxRetries) {
      const errText = await res.text();
      const match = errText.match(/retry in ([\d.]+)s/i);
      const waitSec = match ? Math.ceil(Number(match[1])) + 2 : 60;
      console.warn(`Rate limited (429). Waiting ${waitSec}s before retry ${attempt + 1}/${maxRetries}...`);
      await sleep(waitSec * 1000);
      continue;
    }

    if (!res.ok) {
      throw new Error(`Gemini API HTTP ${res.status}: ${await res.text()}`);
    }
    return res.json();
  }
  throw new Error('Exceeded max retries on Gemini API 429.');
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
- "summary": string (clear, beginner-friendly "What & Why" explanation in 2-4 simple sentences, W3Schools/MDN style)
- "howItWorks": array of 2-4 numbered step-by-step points explaining how it works under the hood
- "syntax": string (short 1-3 line syntax pattern)
- "bullets": array of 3-4 concise key takeaways
- "code": string (simple, valid, runnable code example with no markdown backticks)
- "realWorldExample": string (practical real-world usage snippet, or empty string)
- "codeLanguage": string (e.g. "javascript", "java", "dart")
- "output": string (exact console/program output for the simple example, or empty string)
- "commonMistake": string (1 common pitfall beginners make and how to avoid it)
- "proTip": string (1 practical best practice)
- "difficulty": string ("Beginner" | "Intermediate" | "Advanced")
- "readMinutes": integer (1-6)

${sourceBlock}`;

  const data = await geminiPostWithRetry(endpoint, {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.15,
    },
  });
  const textOut = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '[]';
  const parsed = JSON.parse(textOut);
  return Array.isArray(parsed) ? parsed : [];
}

async function discoverMenuWithGemini({ id, subject, menuPath, scrapedIndexText = '' }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY environment variable is required for --discover.');
  }

  const existingMenu = fs.existsSync(menuPath)
    ? JSON.parse(fs.readFileSync(menuPath, 'utf8'))
    : { id, title: subject || id, sections: [] };

  const existingTitles = [];
  for (const sec of existingMenu.sections ?? []) {
    for (const t of sec.topics ?? []) {
      existingTitles.push(typeof t === 'string' ? t : t.title);
    }
  }

  const model = await resolveGeminiModel(apiKey);
  console.log(`[Discover] Using Gemini model: ${model}`);
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const prompt = `You are designing a complete, industry-standard curriculum for "${subject || existingMenu.title || id}".
Already covered topics (DO NOT repeat these exact titles, but DO add missing granular sub-topics so every concept gets its own focused lesson — e.g. if only an overview of Functions exists, still add Default Parameters, Callback Functions, Higher-Order Functions, IIFE, Recursion, Generator Functions, etc.):
${existingTitles.length > 0 ? existingTitles.map((t) => `- ${t}`).join('\n') : '(none yet)'}
${scrapedIndexText ? `\nReference index text:\n${scrapedIndexText.slice(0, 12000)}` : ''}

Return ONLY a JSON object with exact shape:
{
  "sections": [
    {
      "section": "Section Name",
      "topics": [
        { "title": "Concise Single-Concept Topic Title", "hint": "specific subtopics & examples to cover" }
      ]
    }
  ]
}
Include up to 12 high-value missing topics or sub-topics grouped into logical sections.`;

  const data = await geminiPostWithRetry(endpoint, {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.2,
    },
  });
  const textOut = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
  const discovered = JSON.parse(textOut);

  const knownSet = new Set(existingTitles.map((t) => t.toLowerCase().trim()));
  let addedTopics = 0;

  for (const newSec of discovered.sections ?? []) {
    const secName = String(newSec.section ?? '').trim();
    if (!secName || !Array.isArray(newSec.topics)) continue;

    let targetSec = existingMenu.sections.find(
      (s) => s.section.toLowerCase().trim() === secName.toLowerCase()
    );
    if (!targetSec) {
      targetSec = { section: secName, topics: [] };
      existingMenu.sections.push(targetSec);
    }

    for (const t of newSec.topics) {
      const title = String(t?.title ?? '').trim();
      if (!title || knownSet.has(title.toLowerCase())) continue;
      knownSet.add(title.toLowerCase());
      targetSec.topics.push({
        title,
        ...(t.hint ? { hint: String(t.hint).trim() } : {}),
      });
      addedTopics++;
    }
  }

  fs.mkdirSync(path.dirname(menuPath), { recursive: true });
  fs.writeFileSync(menuPath, JSON.stringify(existingMenu, null, 2) + '\n', 'utf8');
  console.log(`[Discover] Added ${addedTopics} new topics to ${path.relative(ROOT_DIR, menuPath)}.`);
  return menuPath;
}

async function main() {
  const args = parseArgs(process.argv);
  const kind = args.kind ?? 'exam';
  const id = args.id;
  const limit = Number(args.limit) || 12;

  if (!id || (!args.url && !args.input && !args.topic && !args.menu && !args.discover)) {
    console.error(
      'Usage: node scripts/scrape_and_generate.mjs --kind <exam|learn> --id <id> (--discover [--subject "..."] | --menu <menu.json> | --url <url> [--crawl-menu] | --input <file> | --topic "<topic>") [--gemini]'
    );
    process.exit(1);
  }

  if (args.discover) {
    const defaultMenuPath = args.menu
      ? path.resolve(ROOT_DIR, args.menu)
      : path.join(ROOT_DIR, 'syllabuses', `${id}.json`);
    let scrapedIndexText = '';
    if (args.url) {
      const page = await fetchCleanPage(args.url);
      scrapedIndexText = page.text;
    }
    await discoverMenuWithGemini({
      id,
      subject: args.subject ?? args.topic ?? id,
      menuPath: defaultMenuPath,
      scrapedIndexText,
    });
    args.menu = path.relative(ROOT_DIR, defaultMenuPath);
    args.gemini = true;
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
    const toProcess = pendingTopics.slice(0, limit);
    const urlEntries = toProcess.filter((e) => e.url);
    const aiEntries = toProcess.filter((e) => !e.url);

    for (const entry of urlEntries) {
      console.log(`Scraping topic "${entry.title}" from ${entry.url}...`);
      const page = await fetchCleanPage(entry.url);
      if (!args.gemini) continue;
      const generated = await callGemini({
        kind,
        id,
        contentText: page.text,
        topic: `Section: ${entry.section} | Topic: ${entry.title}${entry.hint ? ` (${entry.hint})` : ''}. Generate 1 complete, thorough ${kind === 'learn' ? 'lesson' : 'question'}.`,
      });
      for (const g of generated) {
        if (!g.section) g.section = entry.section;
        rawItems.push(g);
      }
    }

    if (args.gemini && aiEntries.length > 0) {
      const BATCH_SIZE = 4;
      for (let i = 0; i < aiEntries.length; i += BATCH_SIZE) {
        const batch = aiEntries.slice(i, i + BATCH_SIZE);
        const batchPrompt = batch
          .map(
            (e, idx) =>
              `${idx + 1}. Section: "${e.section}" | Title: "${e.title}"${e.hint ? ` (${e.hint})` : ''}`
          )
          .join('\n');
        console.log(`Generating batch ${Math.floor(i / BATCH_SIZE) + 1} (${batch.length} topics)...`);
        const generated = await callGemini({
          kind,
          id,
          contentText: '',
          topic: `Generate exactly 1 complete, thorough ${kind === 'learn' ? 'lesson' : 'question'} for EACH of these ${batch.length} topics (preserve the exact Section and Title):\n${batchPrompt}`,
        });
        rawItems.push(...generated);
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
  const addedItems = [];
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
    addedItems.push(item);
    added++;
  }

  if (kind === 'learn' && args.menu) {
    const menuPath = path.resolve(ROOT_DIR, args.menu);
    if (fs.existsSync(menuPath)) {
      const menu = JSON.parse(fs.readFileSync(menuPath, 'utf8'));
      const sectionOrderMap = new Map();
      const topicOrderMap = new Map();
      (menu.sections ?? []).forEach((sec, sIdx) => {
        const secKey = String(sec.section ?? '').toLowerCase().trim();
        sectionOrderMap.set(secKey, sIdx + 1);
        (sec.topics ?? []).forEach((t, tIdx) => {
          const title = typeof t === 'string' ? t : t.title;
          if (title) {
            topicOrderMap.set(title.toLowerCase().trim(), {
              section: sec.section,
              sectionOrder: sIdx + 1,
              order: tIdx + 1,
            });
          }
        });
      });

      existingList.forEach((lesson, idx) => {
        const tInfo = topicOrderMap.get(String(lesson.title ?? '').toLowerCase().trim());
        if (tInfo) {
          lesson.section = tInfo.section;
          lesson.sectionOrder = tInfo.sectionOrder;
          lesson.order = tInfo.order;
        } else {
          const secKey = String(lesson.section ?? '').toLowerCase().trim();
          lesson.sectionOrder = sectionOrderMap.get(secKey) ?? 999;
          lesson.order = lesson.order ?? (1000 + idx);
        }
      });

      existingList.sort((a, b) => {
        const sDiff = (a.sectionOrder ?? 999) - (b.sectionOrder ?? 999);
        if (sDiff !== 0) return sDiff;
        return (a.order ?? 999) - (b.order ?? 999);
      });
    }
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

  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `## PrepOrbit Content Update (\`${id}\`)`,
      `- **Kind:** \`${kind}\``,
      `- **Added:** ${added} | **Skipped/Duplicates:** ${skipped} | **Total ${listKey}:** ${existingList.length}`,
      '',
    ];
    if (addedItems.length > 0) {
      lines.push('### Newly Added Items');
      for (const item of addedItems) {
        if (kind === 'learn') {
          lines.push(`- **${item.section}** → ${item.title} *(${item.difficulty ?? 'Beginner'})*`);
        } else {
          lines.push(`- **${item.topic}** → ${item.question}`);
        }
      }
      lines.push('');
    } else {
      lines.push('_No new items added (all topics already up to date)._\n');
    }
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n', 'utf8');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
