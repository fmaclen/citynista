# Hosting

Settings that live outside this repo. Update this file when any of them change.

## Cloudflare Pages

The site is 100% static: `bun run build` writes it to `build/`, and nothing runs on a server. The repo has no host configuration, so it is recorded here.

- Project `citynista`, connected to GitHub, in the Cloudflare account that holds the `citynista.com` zone. `master` deploys to `https://citynista.pages.dev`; every other branch gets a public preview at `https://<branch>.citynista.pages.dev`.
- Build command: `bun run build`. Output directory: `build`.
- `BUN_VERSION` is set to `1.4.4` for production and previews. Keep it in step with `.tool-versions`.

## Domain

- `www.citynista.com` is primary and `citynista.com` redirects to it. Never change the primary address: visitors' cities are saved in their browser under `https://www.citynista.com`, so on any other address they would seem to disappear.
- Both still point at Vercel (project `citynista`, team `maudeo`) until the domain is moved to Pages.
- DNS is on Cloudflare.
