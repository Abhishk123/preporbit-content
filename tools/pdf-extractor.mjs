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
const pdfParse = require('pdf-parse');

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

  if (!targetDir && !targetFile) {
    console.error(
      'Usage: node scripts/pdf_to_pack.mjs (--dir "<folder>" | --file "<pdf>") [--scan-only] [--id <packId> --gemini]'
    );
    process.exit(1);
  }

  const pdfPaths = targetFile ? [path.resolve(targetFile)] : walkPdfs(path.resolve(targetDir));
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
    const parsed = await pdfParse(buf);
    const text = String(parsed.text ?? '').replace(/\s+\n/g, '\n').trim();
    console.log(`Extracted ${text.length} chars from ${path.basename(file)} (${parsed.numpages} pages).`);

    if (!args.gemini) {
      processed[sha256] = { file, packId, chars: text.length, at: new Date().toISOString() };
      continue;
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error('GEMINI_API_KEY required for --gemini.');

    const existingTitles = pack.lessons.map((l) => l.title).join(', ');
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(process.env.GEMINI_MODEL || 'gemini-3-flash-preview')}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const prompt = `Extract unique, high-value study lessons from this PDF excerpt for "${pack.title}".
DO NOT repeat any of these existing topics: ${existingTitles || 'none'}.
Return ONLY a JSON array of objects with keys: section, title, summary, bullets (2-4), code, codeLanguage, output, proTip, difficulty, readMinutes.
PDF (${path.basename(file)}):\n${text.slice(0, 24000)}`;

    let data = null;
    for (let attempt = 0; attempt <= 3; attempt++) {
      if (attempt > 0 || added > 0) {
        await new Promise((r) => setTimeout(r, 13000));
      }
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.15 },
        }),
      });
      if (res.status === 429 && attempt < 3) {
        const errText = await res.text();
        const m = errText.match(/retry in ([\d.]+)s/i);
        const waitSec = m ? Math.ceil(Number(m[1])) + 2 : 60;
        console.warn(`Rate limited (429). Waiting ${waitSec}s...`);
        await new Promise((r) => setTimeout(r, waitSec * 1000));
        continue;
      }
      if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${await res.text()}`);
      data = await res.json();
      break;
    }
    const items = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '[]');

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
    processed[sha256] = { file, packId, at: new Date().toISOString() };
    pack.updatedAt = new Date().toISOString();
    fs.writeFileSync(targetPath, JSON.stringify(pack, null, 2) + '\n', 'utf8');
    fs.writeFileSync(PROCESSED_LOG, JSON.stringify(processed, null, 2) + '\n', 'utf8');
  }

  console.log(`Done. Added ${added} unique lessons, skipped ${skippedDup} duplicate lessons.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
