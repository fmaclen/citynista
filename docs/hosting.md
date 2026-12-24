# Hosting

Settings that live outside this repo. Update this file when any of them change.

## Cloudflare Pages

The site is 100% static: `bun run build` writes it to `build/`, and nothing runs on a server. The repo has no host configuration, so it is recorded here.

- Project `citynista`, connected to GitHub, in the Cloudflare account that holds the `citynista.com` zone. `master` deploys to `https://citynista.pages.dev`; every other branch gets a public preview at `https://<branch>.citynista.pages.dev`.
- Build command: `bun run build`. Output directory: `build`.
- `BUN_VERSION` is set to `1.4.4` for production and previews. Keep it in step with `.tool-versions`.

## Domain

- `www.citynista.com` is primary. Never change it: visitors' cities are saved in their browser under `https://www.citynista.com`, so on any other address they would seem to disappear.
- DNS is on Cloudflare. A Redirect Rule on the zone sends `citynista.com` to `www` with a 308, keeping the path and query.
- The zone also sends `Strict-Transport-Security` (HSTS), and a Cache Rule gives `/_app/immutable/*` a one-year browser cache, since those file names change with their content. Always Use HTTPS is on. Browser Cache TTL respects the headers Pages sends, and Email Address Obfuscation is off so Cloudflare serves the page as built.
