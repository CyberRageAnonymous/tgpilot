import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startMockCloud, stopMockCloud, Project, freePort, startMiniapp } from './helpers/helpers.js';
import { signInitData } from '../../src/commands/miniapp.js';

let cloud;
let token;
let proj;
const children = [];

test.before(async () => {
  cloud = await startMockCloud();
  token = cloud.mintToken();
  proj = new Project(cloud, token, 'miniapp');
  proj.write('tgcloud.jsonc', '{\n  "static": { "source": "dist", "spa": true }\n}\n');
  proj.write('dist/index.html', '<!doctype html><html><head><title>App</title><script>var early = window.Telegram;</script></head><body><div id="root"></div></body></html>\n');
  proj.write('dist/assets/app.js', 'export const x = 1;\n');
  proj.write(
    'tgcloud/endpoints/echo.js',
    'export default async function (input, ctx) {\n  return { got: input, who: ctx.initData.user.id };\n}\n'
  );
  proj.write(
    'tgcloud/endpoints/boom.js',
    'export default async function () {\n  throw new Error("the endpoint blew up");\n}\n'
  );
});

test.after(async () => {
  await Promise.all(children.map(stop));
  if (cloud) await stopMockCloud(cloud);
});

function stop(child) {
  if (!child) return Promise.resolve();
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('close', resolve);
    child.kill('SIGTERM');
    const timer = setTimeout(resolve, 3000);
    if (timer.unref) timer.unref();
  });
}

async function launch(projToUse, port) {
  const child = await startMiniapp(projToUse, port);
  children.push(child);
  return child;
}

const at = (port, path, opts) => fetch(`http://127.0.0.1:${port}${path}`, opts);

const post = (port, path, body, headers = {}) =>
  at(port, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('the build is served with the Telegram stand-in injected', async () => {
  const port = await freePort();
  await launch(proj, port);

  const page = await at(port, '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.match(html, /<div id="root">/);
  assert.match(html, /<script data-tgpilot-dev>/);
  assert.match(html, /Telegram = window.Telegram/);
  assert.match(html, /Serverless: \{/);
  assert.match(html, /EventSource\('\/__tgpilot\/hmr'\)/);
  assert.ok(html.indexOf('<script data-tgpilot-dev>') < html.indexOf('var early'), 'the stand-in exists before the page first looks for it');

  const asset = await at(port, '/assets/app.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /javascript/);
  assert.equal(await asset.text(), 'export const x = 1;\n');

  const route = await at(port, '/deep/route');
  assert.equal(route.status, 200, 'spa: true sends unknown paths to the page');
  assert.match(await route.text(), /data-tgpilot-dev/);
});

test('endpoints run in the cloud with a fake user', async () => {
  const port = await freePort();
  await launch(proj, port);

  const plain = await post(port, '/api/echo', { x: 1 });
  assert.equal(plain.status, 200);
  const plainBody = await plain.json();
  assert.equal(plainBody.ok, true);
  assert.deepEqual(plainBody.result.got, { x: 1 });
  assert.equal(typeof plainBody.result.who, 'number', 'a call without init data still gets a user');

  // The stand-in signs its initData, and a page that sends it is believed —
  // that is the id the endpoint sees, exactly as Telegram would pass it.
  const initData = signInitData({ id: 4242, first_name: 'Ada' }, 1700000000, token);
  const signed = await post(port, '/api/echo', { x: 2 }, {
    Authorization: `TMA ${Buffer.from(initData, 'utf8').toString('base64')}`,
  });
  assert.equal(signed.status, 200);
  assert.equal((await signed.json()).result.who, 4242);
});

test('endpoint failures come back as an envelope', async () => {
  const port = await freePort();
  await launch(proj, port);

  const missing = await post(port, '/api/nope', {});
  assert.equal(missing.status, 404);
  const missingBody = await missing.json();
  assert.equal(missingBody.ok, false);
  assert.equal(missingBody.error_type, 'ENDPOINT_MISSING');
  assert.match(missingBody.description, /tgcloud\/endpoints\/nope\.js/);

  const misnamed = await post(port, '/api/bad-name', {});
  assert.equal(misnamed.status, 400);
  assert.equal((await misnamed.json()).error_type, 'ENDPOINT_NAME_INVALID');

  const notJson = await post(port, '/api/echo', 'not json');
  assert.equal(notJson.status, 400);
  assert.equal((await notJson.json()).error_type, 'BAD_INPUT');

  const wrongMethod = await at(port, '/api/echo');
  assert.equal(wrongMethod.status, 405);

  const boom = await post(port, '/api/boom', {});
  assert.equal(boom.status, 400);
  const boomBody = await boom.json();
  assert.equal(boomBody.ok, false);
  assert.equal(boomBody.error_type, 'ENDPOINT_ERROR');
  assert.match(boomBody.description, /the endpoint blew up/);
  assert.equal(boomBody.parameters, undefined, 'the run logs stay in the terminal, not in the envelope');
});

test('the page reloads when the build changes', async () => {
  const port = await freePort();
  await launch(proj, port);

  const seen = await new Promise((resolve, reject) => {
    const chunks = [];
    let touched = false;
    const timer = setTimeout(() => reject(new Error(`no reload signal: ${chunks.join('')}`)), 8000);
    const req = http.get({ host: '127.0.0.1', port, path: '/__tgpilot/hmr' }, (res) => {
      res.setEncoding('utf-8');
      res.on('data', (chunk) => {
        chunks.push(chunk);
        const soFar = chunks.join('');
        if (!touched && soFar.includes('retry:')) {
          touched = true;
          proj.write('dist/index.html', '<!doctype html><html><body>changed</body></html>\n');
        }
        if (soFar.includes('data: reload')) {
          clearTimeout(timer);
          req.destroy();
          resolve(soFar);
        }
      });
    });
    req.on('error', () => {});
  });

  assert.match(seen, /retry: 2000/);
  assert.match(seen, /data: reload/);
});

test('a project without a static block stops with a clear message', async () => {
  const bare = new Project(cloud, token, 'miniapp-bare');
  bare.write('tgcloud/handlers/message.js', 'export default async function () {}\n');

  const usage = await bare.cli(['miniapp']);
  assert.equal(usage.code, 1, usage.out);
  assert.match(usage.out, /Usage: tgpilot miniapp dev/);

  const noConfig = await bare.cli(['miniapp', 'dev']);
  assert.equal(noConfig.code, 1, noConfig.out);
  assert.match(noConfig.out, /No Mini App configured/);
  assert.match(noConfig.out, /tgcloud\.jsonc/);
});

test('a missing build folder stops with a clear message', async () => {
  const unbuilt = new Project(cloud, token, 'miniapp-unbuilt');
  unbuilt.write('tgcloud.jsonc', '{\n  "static": { "source": "dist" }\n}\n');
  unbuilt.write('tgcloud/handlers/message.js', 'export default async function () {}\n');

  const r = await unbuilt.cli(['miniapp', 'dev']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /build folder "dist" does not exist/);
});

test('without "spa" an unknown path is a 404', async () => {
  const plain = new Project(cloud, token, 'miniapp-plain');
  plain.write('tgcloud.jsonc', '{\n  "static": { "source": "build" }\n}\n');
  plain.write('build/index.html', '<!doctype html><html><body>plain</body></html>\n');
  plain.write('tgcloud/handlers/message.js', 'export default async function () {}\n');

  const port = await freePort();
  await launch(plain, port);

  const page = await at(port, '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /plain/);

  const missing = await at(port, '/nope');
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), 'not found');
});
