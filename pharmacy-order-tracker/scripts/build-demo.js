// Builds the browser-only demo: one web page with the real screens, the real calculation code and the
// demo engine (fictional data, no server). Writes:
//   demo/index.html     a complete page (open it directly, or host it on any static site such as GitHub Pages)
//   demo/artifact.html  the same page body, for publishing as a shared page link
// Usage: npm run build-demo
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// Turn the ES modules into plain code inside one function scope (drop imports, keep the declarations).
const asPlain = (src) => src.replace(/^import .*?;\s*$/gm, '').replace(/^export \{[^}]*\};?\s*$/gm, '').replace(/^export (?=(const|function|class|let|async))/gm, '');
const holidays = /export const SA_PUBLIC_HOLIDAYS = (\[[\s\S]*?\]);/.exec(read('src/setup.js'))[1];

const engine = [
  '(function () {',
  "'use strict';",
  asPlain(read('src/workhours.js')),
  asPlain(read('src/orders-core.js')),
  `const SA_PUBLIC_HOLIDAYS = ${holidays};`,
  read('demo/demo-api.js'),
  '})();',
].join('\n');

const banner = `<div class="demobar" role="note">
  <span class="demotag">DEMO</span>
  <span class="demotext">Fictional patients only. Changes stay in your browser and reset when you reload.</span>
  <span class="demosign">Sign in as:
    <button type="button" data-demo-user="demo.staff">Staff</button>
    <button type="button" data-demo-user="demo.manager">Manager</button>
    <button type="button" data-demo-user="demo.admin">Admin</button>
  </span>
</div>`;

const demoCss = `
.demobar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; background: #17212b; color: #e8edf1; font-size: 13px;
  padding-block: 8px; padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); }
.demotag { background: #f2b705; color: #17212b; font-weight: 800; letter-spacing: 1px; font-size: 11px; border-radius: 4px; padding: 2px 7px; }
.demotext { flex: 1 1 260px; min-width: 0; }
.demosign { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.demosign button { font: inherit; font-size: 12.5px; font-weight: 700; border: 1px solid #4a5a68; background: #23303c; color: #fff; border-radius: 20px; padding: 3px 12px; cursor: pointer; }
.demosign button:hover { background: #0e6b5c; border-color: #0e6b5c; }
.demosign button:focus-visible { outline: 2px solid #f2b705; outline-offset: 2px; }
.center { min-height: calc(100vh - 44px); }
.side { top: 0; }
`;

const wire = `document.querySelectorAll('[data-demo-user]').forEach((b) => b.addEventListener('click', () => window.demoSignIn(b.dataset.demoUser)));`;
const css = read('public/app.css') + demoCss;
const app = read('public/app.js');

const body = `${banner}
<div id="app" aria-live="polite"></div>
<script>
${engine}
</script>
<script>
${app}
</script>
<script>
${wire}
</script>`;

const title = '<title>Pharmacy Order Tracker</title>';
const artifact = `${title}\n<style>\n${css}\n</style>\n${body}\n`;
const standalone = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${title}
<style>
${css}
</style>
</head>
<body>
${body}
</body>
</html>
`;

fs.mkdirSync(path.join(root, 'demo'), { recursive: true });
fs.writeFileSync(path.join(root, 'demo', 'index.html'), standalone);
fs.writeFileSync(path.join(root, 'demo', 'artifact.html'), artifact);
console.log(`Demo built: demo/index.html (${Math.round(standalone.length / 1024)} KB) and demo/artifact.html`);
