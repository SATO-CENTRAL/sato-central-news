# SATO CENTRAL ECHO-5.1

Brawl Stars news UI frontend (`index.html`), build pipeline (`build_brawl_news.js`), and snapshot data (`echo_news.json`).

## Quick Start

1. Copy `.env.example` to `.env` and set your `GEMINI_API_KEY` (never commit `.env`).
2. Run the news builder (optional overrides via `ECHO_OUT_FILE` and `ECHO_AI_URL`):
   `export GEMINI_API_KEY="your_key_here" && node build_brawl_news.js`
3. Serve `index.html` locally or via GitHub Pages.
