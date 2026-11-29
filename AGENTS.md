# DegenKings agent guidance

## Architecture and layout

DegenKings is a mobile-oriented sports scores and betting analytics web app. It uses vanilla HTML, CSS and JavaScript, without a frontend framework, package manager or third-party runtime dependencies. The Node.js server uses built-in modules and global `fetch`; the Dockerfile uses Node 22.

- `index.html`: app shell, viewport and iOS metadata, bottom navigation, sheet/toast containers, and ordered script tags.
- `styles.css`: shared theme variables, component styles, safe-area spacing and responsive rules.
- `data.js`: sportsbook links, league assets, and sample community, capper and bet data.
- `props.js`: player-prop calculations based on player game logs.
- `live.js`: same-origin `/api` client, live-data store, polling and data helpers; exposes the `DK` global.
- `app.js`: client UI rendering, in-memory state, sheets, delegated `data-action` handlers and local preferences.
- `server.js`: HTTP/static server and cached ESPN feed proxy plus server-side Boxerbook boxing routes; listens on `0.0.0.0` using `PORT` (default `8080`). Boxing routes require `BOXERBOOK_API_KEY` as a server environment variable; Boxerbook's usage terms and plan must permit the intended application use.
- `slips.js`: parses pasted slip legs for DraftKings, FanDuel and Novig, validates and keeps the posted bet link, stores posted slips in `.slips.store.json` (runtime data, git-ignored and never statically served) and exposes the slip API used by the community feed and tail sheet.
- `manifest.webmanifest`, `pwa.js`, `service-worker.js`: install metadata, connection/update UI, and the offline app-shell cache.
- `assets/leagues/`: local league images; `assets/icons/`: PWA and iOS home-screen icons.
- `Dockerfile`, `.gitignore`, `.dockerignore`: container and repository configuration.

Scripts are loaded in the order `data.js`, `props.js`, `live.js`, `app.js`, `pwa.js`; preserve their global dependencies. The server supplies the same-origin API and must be running for live data. Start locally with `node server.js`. The Dockerfile runs `node --check` on the JavaScript files.

## Coding conventions

- Follow the existing framework-free architecture and nearby patterns; avoid adding dependencies or restructuring unrelated code for a small feature.
- Client scripts generally use ES5-style `var`, function expressions, IIFEs and globals. Server code uses CommonJS built-in modules, `const`/`let` and async functions. Match the file being changed.
- UI views return HTML strings and use delegated `data-action` events. Escape dynamic content with the existing `esc` helper when building markup. Keep styling in the existing CSS conventions and reuse theme variables and components.
- Route sports data through the same-origin server API, maintaining its normalization, caching and error handling patterns. Clearly distinguish feed data, calculated estimates and sample content; do not present sample or model values as real sportsbook quotes or completed transactions.
- User teams, selected sportsbook and notification preferences use `localStorage`; text posts, likes, universal-slip legs and transfer tickets are session memory. Posted slips (DraftKings, FanDuel or Novig) are stored server-side and shared between users for as long as the server's `.slips.store.json` survives a rebuild.
- No book's legs can be read from a link: DraftKings and FanDuel have no public slip API, and Novig's catalog returns 401 without signed partner keys while its share links carry only outcome IDs. So the poster pastes the legs and the validated link is stored with them; a Novig link's outcome count is cross-checked against the pasted legs. Tailing copies the legs and opens the user's chosen book, and the poster's link stays available to open the original slip. Live tail prices come from the ESPN odds feed and are the market price, not a quote from the selected book. Notification preferences alone do not deliver push notifications.

## Mobile-first PWA requirements

- Design for narrow mobile viewports first, then adapt responsively to wider screens. Preserve the responsive viewport and account for dynamic viewport height, device safe areas, scrolling and overlays.
- Keep controls comfortably touch-friendly with clear labels, usable spacing and accessible focus/keyboard behavior. Preserve the bottom navigation and ensure content and sheets are not obscured by it or by device insets.
- Support clean rendering and interaction in iOS Safari and Android Chrome, including when added to the home screen. Check actual devices or representative browsers when implementing mobile changes; do not assume identical install or PWA behavior across platforms.
- Use HTTPS in production (localhost also supports service workers). The worker precaches only the app shell and local assets; it never caches `/api/` or cross-origin data. Offline users can reopen a previously cached shell, but live data may be unavailable or stale and must be labeled accordingly. First use requires a successful online cache installation.
- For every release that changes the app shell, increment `CACHE_VERSION` in `service-worker.js` and update `SHELL` if local files change. Installation fetches a complete new shell; a waiting update activates after old clients close, or when the user chooses Update & Reload. The explicit update reloads that client and clears session-only posts and slips. Activation removes obsolete DegenKings shell caches.

## Safety and scope

- Keep secrets, API keys and credentials in environment variables or an approved secret store; never hardcode or commit them, expose them in browser code, or include them in public assets. The server currently serves files from the repository root and the Dockerfile copies the project, so ignored local files are not automatically private: avoid placing secrets where the server or container can expose them, and review static serving and image contents before introducing secrets.
- Keep changes scoped to one feature at a time; preserve unrelated work and existing behavior.
- Never force-push `main`.
