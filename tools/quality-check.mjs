#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const PACKS_DIR = path.resolve(process.cwd(), 'packs');

const GARBAGE_PATTERNS = [
  /\bTODO\b/i,
  /\blorem ipsum\b/i,
  /\[object Object\]/i,
  /<\s*(script|div|span|p|br|table|iframe)\b[^>]*>/i,
];

export function decodeBasicEntities(text) {
  return String(text ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

export function cleanText(text) {
  return decodeBasicEntities(String(text ?? ''))
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

export function cleanCodeBlock(rawCode) {
  let code = String(rawCode ?? '').replace(/\r\n/g, '\n').trim();
  // Strip accidental markdown fences
  code = code.replace(/^```[a-zA-Z0-9_-]*\n/, '').replace(/\n```$/, '').trim();
  return code;
}

export function validateJsSyntax(code) {
  if (!code) return { valid: true };
  // Skip syntax check for ESM import/export snippets since vm.Script parses CJS/script
  if (/^\s*(import|export)\b/m.test(code)) {
    return { valid: true };
  }
  try {
    new vm.Script(code);
    return { valid: true };
  } catch (err) {
    // Retry wrapped in async function in case of top-level await
    try {
      new vm.Script(`async function __check__() {\n${code}\n}`);
      return { valid: true };
    } catch {
      return { valid: false, reason: err.message };
    }
  }
}

function hasGarbage(text) {
  return GARBAGE_PATTERNS.some((re) => re.test(text));
}

export function cleanAndValidateLesson(raw) {
  const errors = [];
  const warnings = [];

  const title = cleanText(raw?.title);
  const section = cleanText(raw?.section) || 'Core Concepts';
  const summary = cleanText(raw?.summary);
  const bullets = Array.isArray(raw?.bullets)
    ? raw.bullets.map((b) => cleanText(b)).filter(Boolean).slice(0, 5)
    : [];
  const code = cleanCodeBlock(raw?.code);
  const codeLanguage = cleanText(raw?.codeLanguage || 'javascript').toLowerCase();
  const output = cleanText(raw?.output);
  const proTip = cleanText(raw?.proTip);
  const syntax = cleanCodeBlock(raw?.syntax);
  const realWorldExample = cleanCodeBlock(raw?.realWorldExample);
  const commonMistake = cleanText(raw?.commonMistake);
  const howItWorks = Array.isArray(raw?.howItWorks)
    ? raw.howItWorks.map((s) => cleanText(s)).filter(Boolean).slice(0, 5)
    : [];
  const rawDiff = cleanText(raw?.difficulty || 'Beginner').toLowerCase();
  const difficulty =
    rawDiff === 'intermediate'
      ? 'Intermediate'
      : rawDiff === 'advanced'
        ? 'Advanced'
        : 'Beginner';
  const readMinutes = Math.min(15, Math.max(1, Number(raw?.readMinutes) || 2));

  if (title.length < 4 || title.length > 90) {
    errors.push(`Invalid title length (${title.length})`);
  }
  if (/(?:^RUN\s|\s(?:using|from|the|for|with|and|to|or|a|an)$)/i.test(title)) {
    errors.push(`Fragmented/incomplete title: "${title}"`);
  }
  if (summary.length < 30) {
    errors.push(`Summary too short (${summary.length} chars)`);
  }
  if (summary.length > 700) {
    warnings.push(`Summary is long (${summary.length} chars)`);
  }
  if (bullets.length === 0) {
    warnings.push('No key takeaway bullets');
  }
  if (hasGarbage(title) || hasGarbage(summary)) {
    errors.push('Contains HTML tags or placeholder text');
  }

  if (code && codeLanguage === 'javascript') {
    const syntax = validateJsSyntax(code);
    if (!syntax.valid) {
      errors.push(`JS syntax error: ${syntax.reason}`);
    }
  }

  const cleaned = {
    ...(raw?.id ? { id: String(raw.id) } : {}),
    section,
    ...(Number.isFinite(Number(raw?.sectionOrder)) && Number(raw?.sectionOrder) > 0
      ? { sectionOrder: Number(raw.sectionOrder) }
      : {}),
    ...(Number.isFinite(Number(raw?.order)) && Number(raw?.order) > 0
      ? { order: Number(raw.order) }
      : {}),
    title,
    summary,
    bullets,
    difficulty,
    readMinutes,
    ...(code ? { code, codeLanguage } : {}),
    ...(output ? { output } : {}),
    ...(proTip ? { proTip } : {}),
    ...(syntax ? { syntax } : {}),
    ...(realWorldExample ? { realWorldExample } : {}),
    ...(commonMistake ? { commonMistake } : {}),
    ...(howItWorks.length > 0 ? { howItWorks } : {}),
    ...(raw?.hash ? { hash: String(raw.hash) } : {}),
  };

  return { valid: errors.length === 0, errors, warnings, item: cleaned };
}

export function cleanAndValidateQuestion(raw) {
  const errors = [];
  const warnings = [];

  const topic = cleanText(raw?.topic) || 'General';
  const question = cleanText(raw?.question);
  const options = Array.isArray(raw?.options)
    ? raw.options.map((o) => cleanText(o)).filter(Boolean)
    : [];
  const correctIndex = Number(raw?.correctIndex);
  const explanation = cleanText(raw?.explanation);
  const code = cleanCodeBlock(raw?.code);

  if (question.length < 10) errors.push('Question text too short');
  if (options.length !== 4) errors.push(`Expected 4 options, got ${options.length}`);
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) {
    errors.push('Duplicate answer options');
  }
  if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) {
    errors.push(`Invalid correctIndex: ${raw?.correctIndex}`);
  }
  if (explanation.length < 10) warnings.push('Short explanation');
  if (hasGarbage(question) || hasGarbage(explanation)) {
    errors.push('Contains HTML tags or placeholder text');
  }
  if (code) {
    const syntax = validateJsSyntax(code);
    if (!syntax.valid) {
      errors.push(`JS code syntax error in question: ${syntax.reason}`);
    }
  }

  const cleaned = {
    ...(raw?.id ? { id: String(raw.id) } : {}),
    topic,
    ...(raw?.signType ? { signType: raw.signType } : {}),
    ...(Array.isArray(raw?.states) ? { states: raw.states } : {}),
    question,
    options,
    correctIndex,
    explanation,
    ...(code ? { code } : {}),
    ...(raw?.hash ? { hash: String(raw.hash) } : {}),
  };

  return { valid: errors.length === 0, errors, warnings, item: cleaned };
}

export function analyzePackFile(filePath, { fix = false } = {}) {
  const rawJson = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const fileName = path.basename(filePath);
  const report = { fileName, total: 0, passed: 0, failed: 0, warnings: 0, issues: [] };

  if (Array.isArray(rawJson.lessons)) {
    const cleanedLessons = [];
    const seenTitles = new Set();
    for (const [idx, lesson] of rawJson.lessons.entries()) {
      report.total++;
      const res = cleanAndValidateLesson(lesson);
      const key = res.item.title.toLowerCase();
      if (seenTitles.has(key)) {
        res.errors.push('Duplicate lesson title');
        res.valid = false;
      }
      seenTitles.add(key);

      if (res.valid) {
        report.passed++;
        cleanedLessons.push(res.item);
      } else {
        report.failed++;
        report.issues.push(`[${idx}] "${lesson?.title ?? 'untitled'}": ${res.errors.join('; ')}`);
      }
      if (res.warnings.length > 0) {
        report.warnings += res.warnings.length;
      }
    }
    if (fix && report.failed === 0) {
      rawJson.lessons = cleanedLessons;
      fs.writeFileSync(filePath, JSON.stringify(rawJson, null, 2) + '\n', 'utf8');
    }
  } else if (Array.isArray(rawJson.questions)) {
    const cleanedQuestions = [];
    for (const [idx, q] of rawJson.questions.entries()) {
      report.total++;
      const res = cleanAndValidateQuestion(q);
      if (res.valid) {
        report.passed++;
        cleanedQuestions.push(res.item);
      } else {
        report.failed++;
        report.issues.push(`[${idx}] "${q?.id ?? idx}": ${res.errors.join('; ')}`);
      }
      if (res.warnings.length > 0) {
        report.warnings += res.warnings.length;
      }
    }
    if (fix && report.failed === 0) {
      rawJson.questions = cleanedQuestions;
      fs.writeFileSync(filePath, JSON.stringify(rawJson, null, 2) + '\n', 'utf8');
    }
  }

  return report;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('quality-check.mjs')) {
  const fix = process.argv.includes('--fix');
  const files = fs
    .readdirSync(PACKS_DIR)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.') && f !== 'registry.json' && f !== 'learn_registry.json');

  let hasErrors = false;
  const summaryRows = [
    '## Content Quality Analyzer',
    '| Pack | Status | Valid / Total | Warnings | Failed |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];
  console.log('=== PrepOrbit Content Analyzer ===');
  for (const file of files) {
    const r = analyzePackFile(path.join(PACKS_DIR, file), { fix });
    const status = r.failed > 0 ? 'FAIL' : 'PASS';
    console.log(`${status} | ${r.fileName}: ${r.passed}/${r.total} valid, ${r.warnings} warnings, ${r.failed} failed`);
    summaryRows.push(`| \`${r.fileName}\` | ${status === 'PASS' ? 'PASS' : 'FAIL'} | ${r.passed}/${r.total} | ${r.warnings} | ${r.failed} |`);
    for (const issue of r.issues) {
      console.log(`   -> ${issue}`);
    }
    if (r.failed > 0) hasErrors = true;
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryRows.join('\n') + '\n\n', 'utf8');
  }

  if (hasErrors) {
    process.exit(1);
  }
}
