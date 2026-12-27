/*
 * Builds M Chat and publishes it to https://m-chat.pages.dev.
 *
 *   npm run publish:pages
 *
 * Needs `npm install` in server/cloud and a Cloudflare sign-in. It builds into a
 * new folder and checks the result, so a failed build can never publish old files.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const SITE = 'https://m-chat.pages.dev/';
const SERVER = process.env.VITE_SERVER_URL ?? 'https://m-chat-server.m-chat-server.workers.dev';

const run = (args, opts = {}) => spawnSync(process.execPath, args, { stdio: 'inherit', ...opts }).status === 0;
const script = (folder) => readdirSync(`${folder}/assets`).find((f) => /^index-.*\.js$/.test(f));

let out;
for (let i = 1; i <= 3 && !out; i++) {
  const folder = `dist-pages-${Date.now()}`;
  // The build sometimes stalls on Windows, so give up on it and try again.
  const built = run(['node_modules/vite/bin/vite.js', 'build', '--outDir', folder, '--logLevel', 'error'], {
    timeout: 60_000,
    env: { ...process.env, BASE_PATH: '/', VITE_SERVER_URL: SERVER },
  });
  if (built && existsSync(`${folder}/sw.js`) && JSON.parse(readFileSync(`${folder}/manifest.json`, 'utf8')).scope === '/') out = folder;
  else console.log(`Build ${i} did not finish.`);
}
if (!out) {
  console.error('Nothing was published.');
  process.exit(1);
}
console.log('Built', out);

if (!run(['server/cloud/node_modules/wrangler/bin/wrangler.js', 'pages', 'deploy', out, '--project-name', 'm-chat', '--branch', 'main', '--commit-dirty=true'])) {
  console.error('Cloudflare did not accept the upload.');
  process.exit(1);
}

const want = script(out);
for (let i = 0; i < 12; i++) {
  const page = await fetch(SITE, { cache: 'no-store' }).then((r) => r.text()).catch(() => '');
  if (page.includes(want)) {
    console.log(`Live: ${SITE} serves ${want}`);
    process.exit(0);
  }
  await new Promise((r) => setTimeout(r, 5000));
}
console.error(`Uploaded, but ${SITE} is not serving ${want} yet.`);
process.exit(1);
