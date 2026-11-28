# PrepOrbit Content & Scraper Repo

This repository powers **Over-the-Air (OTA)** exam questions and study modules for **PrepOrbit**—with **zero backend server required**.

## How It Works (No Server Needed)
1. **GitHub Actions** runs `scripts/scrape_and_generate.mjs` (on a weekly schedule or manually via **Run workflow**).
2. The script scrapes a webpage (or takes a topic/file), uses **Gemini API** (`GEMINI_API_KEY` stored in GitHub Secrets) to extract validated JSON, and commits updated files into `packs/`.
3. **GitHub Pages** (or Cloudflare Pages / `jsnsworks.site`) serves `packs/` as static HTTPS JSON files.
4. **PrepOrbit** fetches `packs/registry.json` and `packs/learn_registry.json` automatically—updating the app without Play Store rebuilds.

## Setup (One-Time)
1. Push this folder to a GitHub repository (e.g. `preporbit-content`).
2. Go to **Settings → Secrets and variables → Actions → New repository secret**:
   - Name: `GEMINI_API_KEY`
   - Value: your Google AI Studio API key
3. Enable **Settings → Pages → Deploy from a branch (`main` / `/root`)**.
4. Copy your Pages URL into `mock_prep/lib/main.dart`:
   ```dart
   remoteBaseUrl: 'https://<your-username>.github.io/preporbit-content/packs'
   ```

## Run Locally (Optional)
```powershell
$env:GEMINI_API_KEY="YOUR_KEY"
node scripts/scrape_and_generate.mjs --kind learn --id learn_js_guide --url "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Grammar_and_types" --gemini
node scripts/scrape_and_generate.mjs --kind exam --id js_coding_quiz --topic "JavaScript closures, promises, and array methods" --gemini
```
