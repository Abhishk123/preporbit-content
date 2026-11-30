#!/usr/bin/env node
/**
 * PrepOrbit PDF-to-Learn Extractor & Duplicate Checker.
 *
 * Features:
 *  1. Scans a PDF file or folder recursively and detects exact duplicate PDFs via SHA-256.
 *  2. Extracts text with pdf-parse (skipping already-processed PDF hashes).
 *  3. Optionally uses Gemini (--gemini) to structure into clean Learn lessons.
 *  4. Deduplicates against existing pack lessons by normalized title, token overlap, and content hash.
 *  5. Validates every lesson through analyze_content.mjs before saving.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { cleanAndValidateLesson } from './quality-check.mjs';

const require = createRequire(import.meta.url);
const { PDFParse } = require('pdf-parse');

const ROOT_DIR = path.resolve(process.cwd());
const PACKS_DIR = path.join(ROOT_DIR, 'packs');
const PROCESSED_LOG = path.join(PACKS_DIR, '.processed_pdfs.json');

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

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function normalizeTitle(t) {
  return String(t ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenJaccard(a, b) {
  const setA = new Set(normalizeTitle(a).split(' ').filter((w) => w.length > 2));
  const setB = new Set(normalizeTitle(b).split(' ').filter((w) => w.length > 2));
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const w of setA) {
    if (setB.has(w)) intersection++;
  }
  return intersection / new Set([...setA, ...setB]).size;
}

function isDuplicateLesson(candidate, existingLessons) {
  const norm = normalizeTitle(candidate.title);
  for (const ex of existingLessons) {
    if (ex.hash && candidate.hash && ex.hash === candidate.hash) return `same hash (${ex.title})`;
    if (normalizeTitle(ex.title) === norm) return `exact title match (${ex.title})`;
    if (tokenJaccard(ex.title, candidate.title) >= 0.8) {
      return `near-duplicate title (${ex.title})`;
    }
  }
  return null;
}

function walkPdfs(dirPath) {
  const results = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name.startsWith('_Duplicates') || entry.name.startsWith('.')) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkPdfs(full));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
      results.push(full);
    }
  }
  return results;
}

function isHeadingLine(line) {
  const s = line.trim();
  if (s.length < 5 || s.length > 72) return false;
  if (/[.;,!?]$/.test(s)) return false;
  if (/^(answer|question|note|output|example|explanation)\s*:?$/i.test(s)) return false;
  if (/^--\s*\d+\s+of\s+\d+\s*--$/i.test(s)) return false;
  if (/^(?:\d{1,2}[\.\)]\s+|Q\d*[:\.]\s+|Chapter\s+\d+|Topic\s+\d+)/i.test(s)) return true;
  if (/^[A-Z][A-Za-z0-9 &/+\-:()]{4,60}$/.test(s) && s.split(' ').length <= 8) return true;
  return false;
}

function isCodeLine(line) {
  const s = line.trim();
  if (!s) return false;
  return /^(const |let |var |function |import |export |class |SELECT |INSERT |UPDATE |DELETE |FROM |WHERE |git |docker |npx |npm |chmod |curl |sudo |\$ |await |return )/.test(s)
    || /(=>|\{\s*$|\}\s*$|;\s*$)/.test(s);
}

function extractLessonsWithoutAI(text, fileName, packId) {
  const sectionName = path.basename(fileName, '.pdf')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40) || 'PDF Notes';

  const lines = text
    .split('\n')
    .map((l) => l.replace(/--\s*\d+\s+of\s+\d+\s*--/g, '').trim())
    .filter(Boolean);
  const meaningfulChars = lines.join(' ').length;
  if (meaningfulChars < 200) {
    console.log(`  [Skipped] ${path.basename(fileName)} appears to be image-only (${meaningfulChars} text chars).`);
    return [];
  }
  const blocks = [];
  let current = { title: `${sectionName} Overview`, lines: [] };

  for (const line of lines) {
    if (isHeadingLine(line) && current.lines.length >= 3) {
      blocks.push(current);
      current = { title: line.replace(/^\d+[\.\)]\s+/, '').trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.length >= 3) blocks.push(current);

  const lessons = [];
  for (const b of blocks.slice(0, 12)) {
    const bullets = [];
    const prose = [];
    const codeLines = [];

    for (const l of b.lines) {
      if (/^[•\-*✓]\s+/.test(l)) {
        bullets.push(l.replace(/^[•\-*✓]\s+/, '').trim());
      } else if (isCodeLine(l)) {
        codeLines.push(l);
      } else {
        prose.push(l);
      }
    }

    const summary = prose.join(' ').replace(/\s+/g, ' ').trim().slice(0, 520);
    if (summary.length < 40) continue;

    const cleanBullets = bullets.length > 0
      ? bullets.slice(0, 4)
      : prose.slice(0, 3).map((p) => p.slice(0, 120));

    lessons.push({
      section: sectionName,
      title: b.title.slice(0, 80),
      summary,
      bullets: cleanBullets,
      difficulty: 'Intermediate',
      readMinutes: Math.max(2, Math.min(6, Math.ceil(summary.length / 180))),
      ...(codeLines.length >= 2 ? { code: codeLines.slice(0, 18).join('\n'), codeLanguage: 'text' } : {}),
    });
  }
  return lessons;
}

async function scanDuplicates(pdfPaths) {
  const seenHashes = new Map();
  const unique = [];
  const duplicates = [];

  for (const p of pdfPaths) {
    const h = sha256File(p);
    if (seenHashes.has(h)) {
      duplicates.push({ file: p, duplicateOf: seenHashes.get(h), sha256: h });
    } else {
      seenHashes.set(h, p);
      unique.push({ file: p, sha256: h });
    }
  }
  return { unique, duplicates };
}

async function main() {
  const args = parseArgs(process.argv);
  const targetDir = args.dir;
  const targetFile = args.file;
  const targetFiles = args.files;

  if (!targetDir && !targetFile && !targetFiles) {
    console.error(
      'Usage: node scripts/pdf_to_pack.mjs (--dir "<folder>" | --file "<pdf>" | --files "a.pdf|b.pdf") [--scan-only] [--id <packId> --gemini]'
    );
    process.exit(1);
  }

  const pdfPaths = targetFiles
    ? String(targetFiles).split('|').map((s) => path.resolve(s.trim())).filter(Boolean)
    : targetFile
      ? [path.resolve(targetFile)]
      : walkPdfs(path.resolve(targetDir));
  console.log(`Found ${pdfPaths.length} PDF(s). Checking SHA-256 duplicates...`);

  const { unique, duplicates } = await scanDuplicates(pdfPaths);
  console.log(`Unique PDFs: ${unique.length} | Exact Duplicate PDFs: ${duplicates.length}`);
  for (const d of duplicates) {
    console.log(`  DUPLICATE: ${d.file}\n          == ${d.duplicateOf}`);
  }

  if (args['scan-only']) {
    return;
  }

  const packId = args.id;
  if (!packId) {
    console.error('Provide --id <packId> when extracting into a pack.');
    process.exit(1);
  }

  const processed = fs.existsSync(PROCESSED_LOG)
    ? JSON.parse(fs.readFileSync(PROCESSED_LOG, 'utf8'))
    : {};

  const targetPath = path.join(PACKS_DIR, `${packId}.json`);
  const pack = fs.existsSync(targetPath)
    ? JSON.parse(fs.readFileSync(targetPath, 'utf8'))
    : { id: packId, title: packId, version: '1.0.0', updatedAt: new Date().toISOString(), lessons: [] };

  let added = 0;
  let skippedDup = 0;

  for (const { file, sha256 } of unique) {
    if (processed[sha256] && !args.force) {
      console.log(`Skipping already-processed PDF: ${path.basename(file)}`);
      continue;
    }

    const buf = fs.readFileSync(file);
    const parser = new PDFParse({ data: buf });
    const parsed = await parser.getText();
    if (typeof parser.destroy === 'function') await parser.destroy();
    const text = String(parsed.text ?? '').replace(/\s+\n/g, '\n').trim();
    console.log(`Extracted ${text.length} chars from ${path.basename(file)} (${parsed.total ?? '?'} pages).`);

    const meaningfulChars = text.replace(/--\s*\d+\s+of\s+\d+\s*--/g, '').trim().length;
    let items = [];
    let usedGemini = false;
    if (args.gemini && process.env.GEMINI_API_KEY) {
      usedGemini = true;
      const apiKey = process.env.GEMINI_API_KEY;
      const existingTitles = pack.lessons.slice(-60).map((l) => l.title).join(', ');
      const prompt = `Extract 6 to 12 unique, high-value study lessons from this PDF in a single JSON array for "${pack.title}".
DO NOT repeat: ${existingTitles || 'none'}.
Keep each summary concise (2-3 crisp sentences) and code clean/minimal.
Return ONLY a JSON array of objects with keys: section, title, summary, bullets (2-4), code, codeLanguage, output, proTip, difficulty, readMinutes.`;

      const parts = [{ text: prompt }];
      if (meaningfulChars >= 200) {
        parts[0].text += `\n\nPDF (${path.basename(file)}):\n${text.slice(0, 20000)}`;
      } else {
        console.log(`  [Gemini PDF Vision] Sending ${path.basename(file)} directly as PDF...`);
        parts.push({ inlineData: { mimeType: 'application/pdf', data: buf.toString('base64') } });
      }

      const listRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
      const listData = listRes.ok ? await listRes.json() : { models: [] };
      const discoveredModels = (listData.models ?? [])
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter((n) => /flash/i.test(n) && !/tts|live|image|audio|transcribe/i.test(n));

      const preferredOrder = [
        ...discoveredModels.filter((n) => /lite/i.test(n)),
        ...discoveredModels.filter((n) => !/lite/i.test(n)),
      ];
      const fallbackModels = preferredOrder.length > 0
        ? [...new Set([process.env.GEMINI_MODEL, ...preferredOrder].filter(Boolean))]
        : ['gemini-3.1-flash-lite-preview', 'gemini-3-flash-preview'];
      let modelIdx = 0;

      let data = null;
      for (let attempt = 0; attempt <= 6; attempt++) {
        const activeModel = fallbackModels[Math.min(modelIdx, fallbackModels.length - 1)];
        const delayMs = /lite/i.test(activeModel) ? 5000 : 13000;
        if (attempt > 0 || added > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(activeModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.15 },
          }),
        });
        if ((res.status === 429 || res.status === 404) && attempt < 6) {
          const errText = await res.text();
          if (res.status === 404 || /PerDay/i.test(errText)) {
            if (modelIdx + 1 < fallbackModels.length) {
              modelIdx++;
              console.warn(`Model ${activeModel} unavailable/daily limit hit. Switching to ${fallbackModels[modelIdx]}...`);
              continue;
            }
          }
          const m = errText.match(/retry in ([\d.]+)s/i);
          const waitSec = m && Number(m[1]) < 120 ? Math.ceil(Number(m[1])) + 2 : 60;
          console.warn(`Rate limited (429) on ${activeModel}. Waiting ${waitSec}s...`);
          await new Promise((r) => setTimeout(r, waitSec * 1000));
          continue;
        }
        if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${await res.text()}`);
        data = await res.json();
        break;
      }
      if (!data) throw new Error('All Gemini fallback models exhausted for today.');
      items = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '[]');
    } else {
      console.log(`  [No-API-Key Mode] Parsing structured sections from ${path.basename(file)}...`);
      items = extractLessonsWithoutAI(text, file, packId);
    }

    for (const raw of Array.isArray(items) ? items : []) {
      const checked = cleanAndValidateLesson({
        ...raw,
        id: `${packId}_pdf_${pack.lessons.length + added + 1}`,
        hash: crypto.createHash('sha256').update(normalizeTitle(raw?.title)).digest('hex').slice(0, 12),
      });
      if (!checked.valid) continue;
      const dupReason = isDuplicateLesson(checked.item, pack.lessons);
      if (dupReason) {
        console.log(`  Skipped duplicate lesson "${checked.item.title}": ${dupReason}`);
        skippedDup++;
        continue;
      }
      pack.lessons.push(checked.item);
      added++;
    }
    if (usedGemini || items.length > 0) {
      processed[sha256] = { file, packId, at: new Date().toISOString() };
      fs.writeFileSync(PROCESSED_LOG, JSON.stringify(processed, null, 2) + '\n', 'utf8');
    }
    pack.updatedAt = new Date().toISOString();
    fs.writeFileSync(targetPath, JSON.stringify(pack, null, 2) + '\n', 'utf8');
  }

  console.log(`Done. Added ${added} unique lessons, skipped ${skippedDup} duplicate lessons.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
