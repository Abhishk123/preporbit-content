#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PACKS_DIR = path.join(ROOT_DIR, 'packs');
const PORT = 4173;

const MODULES = [
  { name: 'JavaScript Complete Guide', kind: 'learn', id: 'learn_js_guide', syllabus: 'syllabuses/javascript.json' },
  { name: 'TypeScript & Angular for QA', kind: 'learn', id: 'learn_ts_angular_guide', syllabus: 'syllabuses/ts-angular.json' },
  { name: 'Node.js, Express & REST APIs', kind: 'learn', id: 'learn_node_api_guide', syllabus: 'syllabuses/node-api.json' },
  { name: 'SQL, PostgreSQL & Databases', kind: 'learn', id: 'learn_sql_db_guide', syllabus: 'syllabuses/sql-db.json' },
  { name: 'Playwright with JavaScript', kind: 'learn', id: 'learn_playwright_js_guide', syllabus: 'syllabuses/playwright.json' },
  { name: 'Linux Essentials', kind: 'learn', id: 'learn_linux_guide', syllabus: 'syllabuses/linux.json' },
  { name: 'Git & GitHub Actions', kind: 'learn', id: 'learn_git_actions_guide', syllabus: 'syllabuses/git-actions.json' },
  { name: 'Docker, CI/CD & Cloud (AWS)', kind: 'learn', id: 'learn_docker_aws_guide', syllabus: 'syllabuses/docker-aws.json' },
  { name: 'AI Engineering Roadmap', kind: 'learn', id: 'learn_ai_roadmap_guide', syllabus: 'syllabuses/ai-roadmap.json' },
  { name: 'JS Coding Quiz (MCQs)', kind: 'exam', id: 'js_coding_quiz', syllabus: '' },
  { name: 'RTO Driving Quiz (MCQs)', kind: 'exam', id: 'llr_rto_in', syllabus: '' },
];

let _liveLog = '';

function runCmd(cmd, args, extraEnv = {}) {
  return new Promise((resolve) => {
    _liveLog = '';
    const child = spawn(cmd, args, {
      cwd: ROOT_DIR,
      env: { ...process.env, ...extraEnv },
    });
    const append = (chunk) => {
      const s = chunk.toString();
      process.stdout.write(s);
      _liveLog += s;
      if (_liveLog.length > 60000) _liveLog = _liveLog.slice(-60000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', (err) => {
      append(`\nError: ${err.message}\n`);
      resolve({ ok: false, code: 1, output: _liveLog.trim() });
    });
    child.on('close', (code) => {
      resolve({ ok: code === 0, code: code ?? 0, output: _liveLog.trim() });
    });
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/') {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (req.method === 'GET' && url.pathname === '/api/logs') {
    return sendJson(res, 200, { output: _liveLog });
  }

  if (req.method === 'GET' && url.pathname === '/api/pick-folder') {
    const r = await runCmd('powershell', [
      '-NoProfile',
      '-STA',
      '-Command',
      'Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.SelectedPath = "C:\\Learning Notes"; if ($d.ShowDialog() -eq "OK") { Write-Output $d.SelectedPath }',
    ]);
    const picked = r.output.trim();
    return sendJson(res, 200, { path: picked });
  }

  if (req.method === 'GET' && url.pathname === '/api/list-pdfs') {
    const dir = url.searchParams.get('dir') || 'C:\\Learning Notes';
    if (!fs.existsSync(dir)) return sendJson(res, 404, { error: `Folder not found: ${dir}` });
    const processedPath = path.join(PACKS_DIR, '.processed_pdfs.json');
    const processed = fs.existsSync(processedPath)
      ? JSON.parse(fs.readFileSync(processedPath, 'utf8'))
      : {};
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const subfolders = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
      .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const files = entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.pdf'))
      .map((e) => {
        const full = path.join(dir, e.name);
        const h = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        return {
          name: e.name,
          path: full,
          sizeKB: Math.round(fs.statSync(full).size / 1024),
          processed: Boolean(processed[h]),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return sendJson(res, 200, { dir, parent: path.dirname(dir), subfolders, files });
  }

  if (req.method === 'GET' && url.pathname === '/api/modules') {
    const list = MODULES.map((m) => {
      const p = path.join(PACKS_DIR, `${m.id}.json`);
      let count = 0;
      if (fs.existsSync(p)) {
        const d = JSON.parse(fs.readFileSync(p, 'utf8'));
        count = (d.lessons ?? d.questions ?? []).length;
      }
      return { ...m, count };
    });
    return sendJson(res, 200, { modules: list, hasEnvKey: Boolean(process.env.GEMINI_API_KEY) });
  }

  if (req.method === 'GET' && url.pathname === '/api/pack') {
    const id = url.searchParams.get('id');
    const mod = MODULES.find((m) => m.id === id);
    if (!mod) return sendJson(res, 404, { error: 'Unknown module' });
    const p = path.join(PACKS_DIR, `${mod.id}.json`);
    if (!fs.existsSync(p)) return sendJson(res, 200, { items: [] });
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    return sendJson(res, 200, { items: d.lessons ?? d.questions ?? [] });
  }

  try {
    if (req.method === 'POST' && url.pathname === '/api/delete-item') {
      const { id, itemId } = await readJsonBody(req);
      const mod = MODULES.find((m) => m.id === id);
      if (!mod) return sendJson(res, 404, { error: 'Unknown module' });
      const p = path.join(PACKS_DIR, `${mod.id}.json`);
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const key = mod.kind === 'exam' ? 'questions' : 'lessons';
      d[key] = (d[key] ?? []).filter((x) => x.id !== itemId);
      d.updatedAt = new Date().toISOString();
      fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n', 'utf8');
      return sendJson(res, 200, { ok: true, output: `Deleted "${itemId}". Remaining: ${d[key].length}` });
    }

    if (req.method === 'POST' && url.pathname === '/api/scan-pdfs') {
      const { dir } = await readJsonBody(req);
      if (!dir) return sendJson(res, 400, { error: 'Folder path is required' });
      const r = await runCmd(process.execPath, ['tools/pdf-extractor.mjs', '--dir', dir, '--scan-only']);
      return sendJson(res, 200, r);
    }

    if (req.method === 'POST' && url.pathname === '/api/extract-pdfs') {
      const { dir, files, id, apiKey } = await readJsonBody(req);
      if ((!dir && (!Array.isArray(files) || files.length === 0)) || !id) {
        return sendJson(res, 400, { error: 'Folder/files and module are required' });
      }
      const env = apiKey ? { GEMINI_API_KEY: apiKey } : {};
      const args = Array.isArray(files) && files.length > 0
        ? ['tools/pdf-extractor.mjs', '--files', files.join('|'), '--id', id]
        : ['tools/pdf-extractor.mjs', '--dir', dir, '--id', id];
      if (apiKey || process.env.GEMINI_API_KEY) args.push('--gemini');
      const r = await runCmd(process.execPath, args, env);
      return sendJson(res, 200, r);
    }

    if (req.method === 'POST' && url.pathname === '/api/extract-all-notes') {
      const { dir, apiKey } = await readJsonBody(req);
      const env = apiKey ? { GEMINI_API_KEY: apiKey } : {};
      const r = await runCmd(process.execPath, ['tools/extract-all-notes.mjs', dir || 'C:\\Learning Notes'], env);
      return sendJson(res, 200, r);
    }

    if (req.method === 'POST' && url.pathname === '/api/ai-generate') {
      const { id, discover, url: targetUrl, topic, apiKey } = await readJsonBody(req);
      const mod = MODULES.find((m) => m.id === id);
      if (!mod) return sendJson(res, 400, { error: 'Unknown module' });
      const args = ['tools/ai-generator.mjs', '--kind', mod.kind, '--id', mod.id, '--gemini'];
      if (mod.syllabus) args.push('--menu', mod.syllabus);
      if (discover) args.push('--discover', '--subject', mod.name);
      if (targetUrl) args.push('--url', targetUrl);
      else if (topic) args.push('--topic', topic);
      const env = apiKey ? { GEMINI_API_KEY: apiKey } : {};
      const r = await runCmd(process.execPath, args, env);
      return sendJson(res, 200, r);
    }

    if (req.method === 'POST' && url.pathname === '/api/quality-check') {
      const r = await runCmd(process.execPath, ['tools/quality-check.mjs']);
      return sendJson(res, 200, r);
    }

    if (req.method === 'POST' && url.pathname === '/api/publish') {
      const check = await runCmd(process.execPath, ['tools/quality-check.mjs']);
      if (!check.ok) return sendJson(res, 200, { ok: false, output: `Quality check failed:\n${check.output}` });
      const add = await runCmd('git', ['add', 'packs/', 'syllabuses/']);
      if (!add.ok) return sendJson(res, 200, add);
      const commit = await runCmd('git', ['commit', '-m', 'chore: update content via PrepOrbit Studio']);
      const push = await runCmd('git', ['push', 'origin', 'main']);
      return sendJson(res, 200, {
        ok: push.ok,
        output: [check.output, commit.output, push.output].filter(Boolean).join('\n\n'),
      });
    }
  } catch (err) {
    return sendJson(res, 500, { ok: false, output: err.message });
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`PrepOrbit Content Studio running at http://localhost:${PORT}`);
});
