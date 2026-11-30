#!/usr/bin/env node
/**
 * Batch-extracts all 9 folders from C:\Learning Notes (or --root "<dir>")
 * into their matching PrepOrbit Learn packs, skipping duplicate PDFs and duplicate topics.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT_NOTES = process.argv[2] && !process.argv[2].startsWith('--')
  ? process.argv[2]
  : 'C:\\Learning Notes';

const FOLDER_TO_PACK = [
  { prefix: '01 -', packId: 'learn_linux_guide' },
  { prefix: '02 -', packId: 'learn_git_actions_guide' },
  { prefix: '03 -', packId: 'learn_js_guide' },
  { prefix: '04 -', packId: 'learn_ts_angular_guide' },
  { prefix: '05 -', packId: 'learn_node_api_guide' },
  { prefix: '06 -', packId: 'learn_sql_db_guide' },
  { prefix: '07 -', packId: 'learn_playwright_js_guide' },
  { prefix: '08 -', packId: 'learn_docker_aws_guide' },
  { prefix: '09 -', packId: 'learn_ai_roadmap_guide' },
];

if (!fs.existsSync(ROOT_NOTES)) {
  console.error(`Notes folder not found: ${ROOT_NOTES}`);
  process.exit(1);
}

const dirs = fs.readdirSync(ROOT_NOTES, { withFileTypes: true }).filter((d) => d.isDirectory());

for (const mapping of FOLDER_TO_PACK) {
  const match = dirs.find((d) => d.name.startsWith(mapping.prefix));
  if (!match) continue;
  const fullDir = path.join(ROOT_NOTES, match.name);
  console.log(`\n=== Processing "${match.name}" -> ${mapping.packId} ===`);
  const args = ['tools/pdf-extractor.mjs', '--dir', fullDir, '--id', mapping.packId];
  if (process.env.GEMINI_API_KEY) args.push('--gemini');
  execFileSync(process.execPath, args, { stdio: 'inherit' });
}

console.log('\nRunning quality check across all packs...');
execFileSync(process.execPath, ['tools/quality-check.mjs'], { stdio: 'inherit' });
