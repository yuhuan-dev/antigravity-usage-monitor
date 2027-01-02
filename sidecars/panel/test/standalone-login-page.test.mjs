import test from 'node:test';
import assert from 'node:assert/strict';
import { SUPPORTED_LOCALES } from '../shared/settings-normalization.mjs';

const {
  STANDALONE_LOCALE_COPY,
  createStandaloneWebServer,
  renderTokenLoginHtml,
} = await import('../backend/runtime/standalone-server.mjs');

const LOGIN_FIELDS = ['tokenLabel', 'showToken', 'hideToken', 'howto', 'howtoBody'];

test('Standalone login page: every supported locale (all 11 including pt-BR) has complete V4 login copy', () => {
  assert.deepEqual(
    Object.keys(STANDALONE_LOCALE_COPY).sort(),
    [...SUPPORTED_LOCALES].sort()
  );
  for (const locale of SUPPORTED_LOCALES) {
    const copy = STANDALONE_LOCALE_COPY[locale];
    assert.ok(copy, `${locale} entry exists`);
    for (const field of LOGIN_FIELDS) {
      assert.equal(typeof copy[field] === 'string' && copy[field].length > 0, true, `${locale}.${field}`);
    }
    assert.match(copy.howtoBody, /--token /, `${locale}.howtoBody names the --token flag`);
    assert.match(copy.howtoBody, /USAGE_MONITOR_STANDALONE_TOKEN/, `${locale}.howtoBody names the env variable`);
  }
});

test('Standalone login page: form, label, reveal button, 7px submit radius and help render for every locale', () => {
  for (const locale of SUPPORTED_LOCALES) {
    const copy = STANDALONE_LOCALE_COPY[locale];
    const html = renderTokenLoginHtml(false, locale);
    assert.match(html, new RegExp(`<html lang="${copy.htmlLang}">`), locale);
    assert.match(html, /\.submit\s*\{[^}]*border-radius:\s*7px;/, `${locale}: submit uses 7px radius token`);
    assert.match(html, /<form class="card" method="POST" action="\/api\/standalone-auth">/, locale);
    assert.match(html, /<label for="tk">/, locale);
    assert.match(html, /<input id="tk" type="password" name="token"[^>]* required autofocus>/, locale);
    assert.match(html, /<button type="button" class="eye" id="tk-eye" aria-pressed="false"[^>]* hidden>/, locale);
    assert.match(html, /<details class="howto">/, locale);
    assert.doesNotMatch(html, /class="err"/, locale);
    assert.doesNotMatch(html, /aria-invalid/, locale);
    assert.doesNotMatch(html, /--token <[^&]/, `${locale}: angle brackets in help text are escaped`);
    assert.match(html, /--token &lt;/, locale);
  }
});

test('Standalone login page: invalid token marks the field and announces the error', () => {
  const html = renderTokenLoginHtml(true, 'zh-CN');
  assert.match(html, /<div class="input is-error">/);
  assert.match(html, /<p class="err" id="tk-err" role="alert">访问令牌无效，请核对后重新输入。<\/p>/);
  assert.match(html, /aria-invalid="true" aria-describedby="tk-err"/);
});

test('Standalone login page: plain ampersands stay readable, entity-like ones are escaped', () => {
  const html = renderTokenLoginHtml(false, 'en-US');
  assert.match(html, /<title>Usage & Speed Monitor · Access Verification<\/title>/);
  assert.doesNotMatch(html, /&(?!amp;|lt;|gt;|quot;|#39;)[A-Za-z0-9#]/);
});

test('Standalone auth route: GET /api/standalone-auth redirects 302 to / with Referrer-Policy: no-referrer', async () => {
  const server = createStandaloneWebServer({
    host: '127.0.0.1',
    port: 0,
    token: 'secret-token-value',
    skipStartupDiscovery: true,
    readAssetFn: async () => '<html></html>',
  });
  let statusCode = 0;
  let headers = {};
  const res = {
    writeHead(status, hdrs) {
      statusCode = status;
      headers = hdrs || {};
    },
    end() {},
  };
  await server.handleHttpRequest(
    {
      method: 'GET',
      url: '/api/standalone-auth',
      headers: { host: '127.0.0.1:8787' },
      socket: { remoteAddress: '127.0.0.1' },
    },
    res
  );
  assert.equal(statusCode, 302);
  assert.equal(headers.Location, '/');
  assert.equal(headers['Referrer-Policy'], 'no-referrer');
});
