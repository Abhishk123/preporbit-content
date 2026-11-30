# PrepOrbit Content Studio

Manages **Over-the-Air (OTA)** study guides and mock tests for **PrepOrbit**—with zero backend server.

## Quick Start (Simple Web UI)
Double-click **`start-studio.bat`** (or run `npm run studio`) to open **PrepOrbit Content Studio** at `http://localhost:4173`:
- Select a module by name (no IDs or CLI flags needed)
- Scan & extract local PDFs (`C:\Learning Notes`) with automatic duplicate detection
- Discover missing topics & scrape URLs with Gemini AI
- Run quality checks, delete unwanted items, and publish to GitHub in one click

## Folder Structure
```text
preporbit-content/
├── start-studio.bat   # Double-click to open the local Content Studio UI
├── studio/            # Local web admin UI (server.mjs + index.html)
├── tools/             # ai-generator.mjs, pdf-extractor.mjs, quality-check.mjs
├── syllabuses/        # Clean topic curricula (javascript, playwright, linux, git-actions, ai-roadmap)
└── packs/             # Published OTA JSONs served via GitHub Pages
```

## GitHub Actions (Cloud Automation)
Go to **Actions → Update PrepOrbit Content Packs → Run workflow**, pick a **Module** from the dropdown, and click **Run workflow**.
