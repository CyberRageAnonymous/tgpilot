import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { signInitData, parseInitData, injectDevPage } from '../../src/commands/miniapp.js';
import { browserScript } from '../../src/commands/miniapp-browser.js';

const USER = { id: 4242, first_name: 'Ada', username: 'ada' };

test('init data is signed the way Telegram signs it', () => {
  const text = signInitData(USER, 1700000000, 'app100:s3cr3t');
  const fields = new URLSearchParams(text);

  assert.equal(fields.get('auth_date'), '1700000000');
  assert.equal(fields.get('user'), JSON.stringify(USER));

  // The hash is HMAC-SHA256 over the sorted pairs, keyed by SHA256(token).
  const dataCheckString = `auth_date=1700000000\nuser=${JSON.stringify(USER)}`;
  const secret = crypto.createHash('sha256').update('app100:s3cr3t').digest();
  const expected = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  assert.equal(fields.get('hash'), expected);
  assert.match(fields.get('hash'), /^[0-9a-f]{64}$/);
});

test('signed init data parses back to the same user', () => {
  const parsed = parseInitData(signInitData(USER, 1700000000, 'app100:s3cr3t'));
  assert.deepEqual(parsed.user, USER);
  assert.equal(parsed.auth_date, '1700000000');
  assert.equal(typeof parsed.hash, 'string');
});

test('init data without a usable user is refused', () => {
  assert.equal(parseInitData(''), null);
  assert.equal(parseInitData(null), null);
  assert.equal(parseInitData('auth_date=1'), null);
  assert.equal(parseInitData('user=not-json'), null);
  assert.equal(parseInitData('user=%7B%22id%22%3A%22x%22%7D'), null);
  assert.equal(parseInitData('user=%7B%7D&auth_date=1'), null);
});

test('the injected script stays inside its tag', () => {
  const script = browserScript(signInitData(USER, 1700000000, 'app100:s3cr3t'));

  assert.doesNotThrow(() => new Function(script), 'the script has to parse as JavaScript');
  assert.ok(!script.includes('</script>'), 'no way to close the script element early');
  assert.ok(!script.includes('<!--'), 'no way to open an HTML comment');
  assert.match(script, /Serverless:\s*\{/);
  assert.match(script, /MainButton: mainButton/);
  assert.match(script, /__tgpilot\/hmr/);
});

test('the injected script survives init data containing a script tag', () => {
  const script = browserScript('user=</script>&auth_date=1');
  assert.ok(!script.includes('</script>'), 'the payload is escaped before it is embedded');
  assert.ok(script.includes('\\u003c/script'), 'the angle bracket became an escape sequence');
});

// window.Telegram has to exist by the time the page's own first script runs,
// which is what the real telegram-web-app.js guarantees by sitting in <head>.
test('the stand-in is injected ahead of every page script', () => {
  const html = '<!doctype html><html><head><title>App</title>' +
    '<script>var early = window.Telegram;</script></head>' +
    '<body><script>var late = window.Telegram;</script></body></html>';
  const out = injectDevPage(html, 'app100:s3cr3t');

  const shim = out.indexOf('<script data-tgpilot-dev>');
  assert.ok(shim > out.indexOf('<head'), 'it lands inside the head');
  assert.ok(shim < out.indexOf('var early'), 'the first page script sees it');
  assert.ok(shim < out.indexOf('var late'), 'so does every script after it');
});

test('a page loading the official script keeps the stand-in on top', () => {
  const html = '<html><head><script src="https://telegram.org/js/telegram-web-app.js"></script>' +
    '<script>var page = window.Telegram.WebApp;</script></head><body></body></html>';
  const out = injectDevPage(html, 'app100:s3cr3t');

  const official = out.indexOf('telegram-web-app.js');
  const shim = out.indexOf('<script data-tgpilot-dev>');
  assert.ok(shim > official, 'the official script runs first');
  assert.ok(shim < out.indexOf('var page'), 'and the stand-in replaces it before the page looks');
});

test('markup with no head still gets the stand-in first', () => {
  const out = injectDevPage('<div id="root"><script>var x = window.Telegram;</script></div>', 'app100:s3cr3t');
  assert.ok(out.startsWith('<script data-tgpilot-dev>'));
  assert.ok(out.indexOf('<script data-tgpilot-dev>') < out.indexOf('var x'));
});

test('the stand-in builds itself from nothing but a window and a document', () => {
  const script = browserScript(signInitData(USER, 1700000000, 'app100:s3cr3t'));
  const win = { addEventListener() {} };
  const doc = { addEventListener() {} };

  new Function('window', 'document', 'console', script)(win, doc, console);

  const app = win.Telegram.WebApp;
  assert.equal(app.initData, signInitData(USER, 1700000000, 'app100:s3cr3t'));
  assert.equal(app.initDataUnsafe.user.id, USER.id);
  assert.equal(typeof app.Serverless.call, 'function');
  assert.equal(typeof app.MainButton.show, 'function');
  assert.equal(app.MainButton.text, 'Continue');
  assert.equal(app.SecondaryButton.text, 'Cancel');
  assert.equal(app.MainButton.isVisible, false, 'nothing shows until the page asks for it');
  assert.equal(app.platform, 'web');
});

test('Serverless.call posts to this machine and reads the envelope back', async () => {
  const initData = signInitData(USER, 1700000000, 'app100:s3cr3t');
  const script = browserScript(initData);
  const win = {
    addEventListener() {},
    btoa: (value) => Buffer.from(value, 'latin1').toString('base64'),
  };
  const doc = { addEventListener() {} };

  const calls = [];
  const answers = [
    JSON.stringify({ ok: true, result: 7 }),
    JSON.stringify({ ok: false, description: 'nope', error_code: 400, error_type: 'ENDPOINT_ERROR', parameters: { code: 'X' } }),
  ];
  const fakeFetch = async (url, options) => {
    calls.push({ url, options });
    return { status: 200, text: async () => answers.shift() };
  };

  new Function('window', 'document', 'console', 'fetch', script)(win, doc, console, fakeFetch);
  const serverless = win.Telegram.WebApp.Serverless;

  const ok = await new Promise((resolve, reject) => {
    serverless.call('echo', { x: 1 }, (err, value) => (err ? reject(err) : resolve(value)));
  });
  assert.equal(ok, 7);
  assert.equal(calls[0].url, '/api/echo');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.body, '{"x":1}');
  assert.equal(
    calls[0].options.headers.Authorization,
    `TMA ${Buffer.from(initData, 'latin1').toString('base64')}`
  );

  const failed = await new Promise((resolve) => {
    serverless.call('echo', {}, (err) => resolve(err));
  });
  assert.equal(failed.message, 'nope');
  assert.equal(failed.name, 'ServerlessError');
  assert.equal(failed.status, 400);
  assert.equal(failed.type, 'ENDPOINT_ERROR');
  assert.deepEqual(failed.parameters, { code: 'X' });
});
