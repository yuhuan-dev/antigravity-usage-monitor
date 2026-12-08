import test from 'node:test';
import assert from 'node:assert/strict';

const { STANDALONE_LOCALE_COPY, renderTokenLoginHtml } = await import('../backend/runtime/standalone-server.mjs');

const LOGIN_FIELDS = ['tokenLabel', 'showToken', 'hideToken', 'howto', 'howtoBody'];

test('Standalone login page: every locale has the V4 login copy', () => {
  for (const [locale, copy] of Object.entries(STANDALONE_LOCALE_COPY)) {
    for (const field of LOGIN_FIELDS) {
      assert.equal(typeof copy[field] === 'string' && copy[field].length > 0, true, `${locale}.${field}`);
    }
    assert.match(copy.howtoBody, /--token /, `${locale}.howtoBody names the --token flag`);
    assert.match(copy.howtoBody, /USAGE_MONITOR_STANDALONE_TOKEN/, `${locale}.howtoBody names the env variable`);
  }
});

test('Standalone login page: form, label, reveal button and help render for each locale', () => {
  for (const [locale, copy] of Object.entries(STANDALONE_LOCALE_COPY)) {
    const html = renderTokenLoginHtml(false, locale);
    assert.match(html, new RegExp(`<html lang="${copy.htmlLang}">`), locale);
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
