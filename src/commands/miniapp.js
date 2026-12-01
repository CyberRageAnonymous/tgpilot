import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { parseArgs } from '../args.js';
import { fatal, fail, info, warn } from '../output.js';
import { c } from '../colors.js';
import { log } from '../logs.js';
import { findProjectRoot } from '../project/root.js';
import { loadProjectConfig, configFileName } from '../project/config.js';
import { resolveToken } from '../project/credentials.js';
import { syncCapabilities } from '../project/layout.js';
import { scanFiles } from '../project/scanner.js';
import { pathToModule } from '../project/snapshot.js';
import { displayPath, readDisk } from '../project/workdir.js';
import { runFunction } from '../api/endpoints.js';
import { serverErrorText } from '../api/client.js';
import { formatRunLogs } from '../runlog.js';
import { browserScript } from './miniapp-browser.js';

// `tgpilot miniapp dev` serves the Mini App build from this folder and stands
// in for the platform in front of it: pages get a local Telegram.WebApp, and
// /api/<name> runs tgcloud/endpoints/<name> in the cloud with the code that is
// on disk right now, so nothing has to be deployed to try an endpoint.

const ENDPOINT_DIR = 'endpoints';
const ENDPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HMR_PATH = '/__tgpilot/hmr';
const DEFAULT_PORT = 4173;

// The user every page pretends to be. Local data is keyed by this id, so it is
// fixed rather than random to keep one machine's dev data comparable.
const DEV_USER = {
  id: 100000001,
  first_name: 'Dev',
  last_name: 'User',
  username: 'devuser',
  language_code: 'en',
};

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
};

export async function registerMiniapp(argv) {
  const args = parseArgs(argv, { values: ['port', 'host'] });
  const [command] = args.positional;
  if (command !== 'dev') {
    fatal('Usage: tgpilot miniapp dev [--port N] — serve the Mini App build on this machine.');
  }

  const port = args.values.port
    ? Number(args.values.port)
    : Number(process.env.TGPILOT_MINIAPP_PORT) || DEFAULT_PORT;
  const host = String(process.env.TGPILOT_MINIAPP_HOST || args.values.host || '127.0.0.1');
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    fatal(`Bad port: ${args.values.port}`);
  }

  const root = findProjectRoot();
  if (!root) fatal('No project folder found. cd into one (e.g. "cd mybot") or run "tgpilot init" first.');
  // The config, the module tree and the saved state are all read relative to
  // the project root, so the server starts there wherever it was invoked.
  process.chdir(root);

  const block = loadProjectConfig().static;
  if (!block) {
    fatal(`No Mini App configured. Add "static": { "source": "dist" } to ${configFileName()} to serve it here.`);
  }
  if (block.remove) {
    fatal(`"static" is false in ${configFileName()}, so there is no build to serve. Point it at a source folder first.`);
  }

  const buildDir = path.resolve(root, block.source);
  if (!fs.existsSync(buildDir) || !fs.statSync(buildDir).isDirectory()) {
    fatal(`The build folder "${block.source}" does not exist. Run your build first (e.g. "npm run build"), then try again.`);
  }
  if (!fs.existsSync(path.join(buildDir, 'index.html'))) {
    warn(`No index.html in "${block.source}" — pages will 404 until the build produces one.`);
  }

  // Resolved before the port is bound so a folder without a token stops here,
  // with the usual "run tgpilot login" message, rather than on the first save.
  const token = resolveToken();

  await syncCapabilities();

  const app = { buildDir, spa: block.config?.spa === true, live: new Set(), token };

  const server = http.createServer((req, res) => {
    handleRequest(req, res, app).catch((err) => {
      log('error', 'miniapp', 'Request failed.', { error: err?.message || String(err) });
      if (res.headersSent) {
        res.end();
      } else {
        sendEnvelope(res, 500, {
          ok: false,
          error_code: 500,
          error_type: 'INTERNAL',
          description: 'The local dev server could not answer this request.',
        });
      }
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      fatal(`Port ${port} is busy — is another server already using it? Use --port to pick another.`);
    }
    fatal(err.message);
  });

  await new Promise((resolve) => {
    server.listen(port, host, resolve);
  });

  watchBuild(app.buildDir, () => {
    for (const res of app.live) {
      try {
        res.write('data: reload\n\n');
      } catch {
        app.live.delete(res);
      }
    }
  });

  // A background failure must not take a long-running dev server down with a
  // raw stack trace: say what happened in the journal and keep serving.
  process.on('unhandledRejection', (err) => {
    log('error', 'miniapp', 'Something went wrong in the background; the dev server keeps running.', {
      error: err?.message || String(err),
    });
  });
  process.on('uncaughtException', (err) => {
    log('error', 'miniapp', 'Unexpected error in the dev server; it keeps running.', {
      error: err?.message || String(err),
    });
  });

  info(`tgpilot miniapp dev → http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  info(`Serving ${block.source}/ with hot reload. /api/* runs tgcloud/${ENDPOINT_DIR}/* in the cloud.`);
  info('Press Ctrl+C to stop.');

  return new Promise(() => {});
}

async function handleRequest(req, res, app) {
  const { pathname } = new URL(req.url, 'http://localhost');

  if (pathname === HMR_PATH) {
    if (req.method !== 'GET') return notFound(res);
    return liveStream(req, res, app.live);
  }

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    if (req.method !== 'POST') {
      return sendEnvelope(res, 405, {
        ok: false,
        error_code: 405,
        error_type: 'METHOD_NOT_ALLOWED',
        description: 'Endpoint calls must be POST.',
      });
    }
    return callEndpoint(req, res, endpointName(pathname), app);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
  return serveBuild(res, app, pathname, req.method === 'HEAD');
}

function endpointName(pathname) {
  try {
    return decodeURIComponent(pathname.slice('/api/'.length)).replace(/\/+$/, '');
  } catch {
    return '';
  }
}

async function callEndpoint(req, res, name, app) {
  if (!ENDPOINT_NAME.test(name)) {
    return sendEnvelope(res, 400, {
      ok: false,
      error_code: 400,
      error_type: 'ENDPOINT_NAME_INVALID',
      description: `"${name}" is not an endpoint name — letters, digits and underscore, starting with a letter.`,
    });
  }

  const moduleName = `${ENDPOINT_DIR}/${name}`;
  const sources = {};
  for (const file of scanFiles()) sources[pathToModule(file)] = readDisk(file);

  if (!(moduleName in sources)) {
    return sendEnvelope(res, 404, {
      ok: false,
      error_code: 404,
      error_type: 'ENDPOINT_MISSING',
      description: `No local module ${displayPath(moduleName)}.js — create it first.`,
    });
  }

  const raw = await readBody(req);
  if (raw === null) {
    return sendEnvelope(res, 413, {
      ok: false,
      error_code: 413,
      error_type: 'BODY_TOO_LARGE',
      description: 'The request body is too large.',
    });
  }

  let input;
  try {
    input = JSON.parse(raw || '{}');
  } catch {
    return sendEnvelope(res, 400, {
      ok: false,
      error_code: 400,
      error_type: 'BAD_INPUT',
      description: 'The body must be JSON.',
    });
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return sendEnvelope(res, 400, {
      ok: false,
      error_code: 400,
      error_type: 'BAD_INPUT',
      description: 'The body must be a JSON object.',
    });
  }

  info(`${c.dim('→')} POST /api/${name}`);
  try {
    const run = await runFunction(app.token, moduleName, sources, input, contextFrom(req, app.token));
    for (const line of formatRunLogs(run.log)) console.log(line);
    return sendEnvelope(res, 200, { ok: true, result: run.result ?? null });
  } catch (err) {
    for (const line of formatRunLogs(err?.parameters?.log)) console.log(line);
    const status = statusOf(err);
    const hint = status === 401 || status === 403
      ? ' Run "tgpilot login", then restart the dev server.'
      : '';
    fail(`${serverErrorText(err)}${hint}`);
    log('error', 'miniapp', 'Endpoint call failed.', {
      module: moduleName,
      error: err?.description || String(err),
    });
    return sendEnvelope(res, status, failureEnvelope(err, status));
  }
}

// The platform decodes the TMA header the official script sends, verifies it
// and hands the endpoint the parsed object. Nothing is verified here, but the
// same header is honoured when the page provides one, so what a call sees
// matches what it would see in Telegram.
function contextFrom(req, token) {
  const match = /^TMA\s+(.+)$/.exec(String(req.headers.authorization || ''));
  if (match) {
    // Buffer.from is lenient about stray characters, so junk in the header
    // simply decodes to something parseInitData refuses.
    const parsed = parseInitData(Buffer.from(match[1], 'base64').toString('utf-8'));
    if (parsed) return { initData: parsed };
  }
  return { initData: parseInitData(signInitData(DEV_USER, Math.floor(Date.now() / 1000), token)) };
}

// Telegram signs init data with HMAC-SHA256 over the sorted key=value pairs,
// keyed by the SHA256 of the bot token. The stand-in signs the same way so the
// string a page receives is a real one rather than a placeholder.
export function signInitData(user, authDate, token) {
  const dataCheckString = `auth_date=${authDate}\nuser=${JSON.stringify(user)}`;
  const secret = crypto.createHash('sha256').update(String(token)).digest();
  const hash = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');

  const params = new URLSearchParams();
  params.set('user', JSON.stringify(user));
  params.set('auth_date', String(authDate));
  params.set('hash', hash);
  return params.toString();
}

// The other half of what the platform does with that string. Anything without
// a usable user is not init data, so it is refused rather than passed on.
export function parseInitData(text) {
  if (typeof text !== 'string' || !text) return null;

  const fields = {};
  for (const [key, value] of new URLSearchParams(text)) fields[key] = value;
  if (typeof fields.user !== 'string') return null;

  try {
    fields.user = JSON.parse(fields.user);
  } catch {
    return null;
  }
  if (!fields.user || typeof fields.user !== 'object') return null;
  if (!Number.isFinite(Number(fields.user.id))) return null;
  return fields;
}

function statusOf(err) {
  const status = Number(err?.status);
  return Number.isFinite(status) && status >= 400 && status <= 599 ? status : 500;
}

function failureEnvelope(err, status) {
  const parameters = { ...(err?.parameters || {}) };
  delete parameters.log;
  delete parameters.time;

  const code = Number(err?.code);
  const envelope = {
    ok: false,
    error_code: Number.isFinite(code) ? code : status,
    error_type: err?.type || (status >= 500 ? 'INTERNAL' : 'ENDPOINT_ERROR'),
    description: serverErrorText(err),
  };
  if (Object.keys(parameters).length) envelope.parameters = parameters;
  return envelope;
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let overLimit = false;
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        overLimit = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(overLimit ? null : Buffer.concat(chunks).toString('utf-8')));
    // A client that hangs up before the body is complete would otherwise
    // leave the handler waiting for an 'end' that never comes.
    req.on('close', () => finish(null));
    req.on('error', () => finish(null));
  });
}

function serveBuild(res, app, pathname, headOnly) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return notFound(res);
  }

  // normalize() collapses ".." before the path is joined, so a request can
  // never climb out of the build folder.
  const relative = path.posix.normalize(decoded).replace(/^\/+/, '');
  const target = path.resolve(app.buildDir, relative);
  if (target !== app.buildDir && !target.startsWith(app.buildDir + path.sep)) {
    return notFound(res);
  }

  let file = target;
  let stat = statFile(file);
  if (stat && stat.isDirectory()) {
    file = path.join(file, 'index.html');
    stat = statFile(file);
  }
  if (!stat || !stat.isFile()) {
    if (!app.spa) return notFound(res);
    file = path.join(app.buildDir, 'index.html');
    stat = statFile(file);
    if (!stat || !stat.isFile()) return notFound(res);
  }

  let body;
  try {
    body = fs.readFileSync(file);
  } catch {
    return notFound(res);
  }

  const type = CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  if (type.startsWith('text/html')) {
    body = Buffer.from(injectDevPage(body.toString('utf-8'), app.token), 'utf-8');
  }

  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': String(body.length),
    // The whole point of the command is to see edits, so nothing is cached.
    'Cache-Control': 'no-store',
  });
  if (headOnly) {
    res.end();
    return;
  }
  res.end(body);
}

export function injectDevPage(html, token) {
  const script = browserScript(signInitData(DEV_USER, Math.floor(Date.now() / 1000), token));
  const tag = `<script data-tgpilot-dev>${script}</script>`;

  // Pages reach for window.Telegram as soon as their own first script runs, so
  // the stand-in goes where telegram-web-app.js would: ahead of every page
  // script. Injecting at the end of <body> is too late for inline scripts.
  //
  // A page that loads the official file gets the stand-in right after it,
  // because the official one would otherwise replace what we just defined.
  const official = /<script[^>]*telegram-web-app\.js[^>]*>\s*<\/script>/i.exec(html);
  const anchor = official || /<head[^>]*>/i.exec(html);
  if (anchor) {
    const at = anchor.index + anchor[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }

  // A fragment without a head still gets the stand-in first, so no page script
  // can run before it exists.
  return tag + html;
}

function statFile(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function liveStream(req, res, live) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');

  live.add(res);
  const drop = () => live.delete(res);
  req.on('close', drop);
  res.on('close', drop);
}

// Watches every folder under the build directory, not just the top one:
// fs.watch without "recursive" does not see inside subfolders, and the
// recursive option is not available on every Node this tool supports.
function watchBuild(dir, onChange) {
  const watchers = new Map();
  let timer = null;
  let closed = false;

  const schedule = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      rescan();
      onChange();
    }, 100);
  };

  const watch = (abs) => {
    if (watchers.has(abs)) return;
    let watcher;
    try {
      watcher = fs.watch(abs, schedule);
    } catch {
      return;
    }
    watcher.on('error', () => {
      watchers.delete(abs);
      watcher.close();
    });
    watchers.set(abs, watcher);
  };

  const rescan = () => {
    const seen = new Set();
    const walk = (abs) => {
      seen.add(abs);
      watch(abs);
      let entries;
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) walk(path.join(abs, entry.name));
      }
    };
    walk(dir);

    for (const [abs, watcher] of watchers) {
      if (seen.has(abs)) continue;
      watchers.delete(abs);
      try {
        watcher.close();
      } catch {
        // Already gone; nothing left to release.
      }
    }
  };

  rescan();

  return {
    close() {
      closed = true;
      clearTimeout(timer);
      for (const watcher of watchers.values()) {
        try {
          watcher.close();
        } catch {
          // Already gone; nothing left to release.
        }
      }
      watchers.clear();
    },
  };
}

function sendEnvelope(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
}
