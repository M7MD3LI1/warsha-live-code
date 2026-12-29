'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { tokenize, highlight } = require('../public/highlight.js');

test('tokenizer round-trips: token values rebuild the exact input', () => {
  const samples = [
    ['javascript', 'const x = 42; // answer\nfunction f() { return `hi ${x}`; }'],
    ['python', 'def greet(name):\n    return f"Hello, {name}!"  # polite'],
    ['html', '<div class="card">Hello & welcome</div>'],
    ['css', 'h1 { color: #2563eb; margin: 2rem; } /* heading */'],
  ];
  for (const [language, code] of samples) {
    const rebuilt = tokenize(code, language).map((t) => t.value).join('');
    assert.equal(rebuilt, code, `round-trip failed for ${language}`);
  }
});

test('classifies keywords, strings, numbers and comments', () => {
  const tokens = tokenize('const label = "hi"; // note\nlet n = 3.14;', 'javascript');
  const byType = (type) => tokens.filter((t) => t.type === type).map((t) => t.value);
  assert.deepEqual(byType('keyword'), ['const', 'let']);
  assert.deepEqual(byType('string'), ['"hi"']);
  assert.deepEqual(byType('comment'), ['// note']);
  assert.deepEqual(byType('number'), ['3.14']);
});

test('keywords inside strings and comments are not highlighted as keywords', () => {
  const tokens = tokenize('const s = "return of the function"; // class act', 'javascript');
  const keywords = tokens.filter((t) => t.type === 'keyword').map((t) => t.value);
  assert.deepEqual(keywords, ['const']);
});

test('python, html and css get their own token kinds', () => {
  const py = tokenize('@app.route("/")\ndef home():\n    return "ok"', 'python');
  assert.ok(py.some((t) => t.type === 'decorator' && t.value === '@app.route'));
  assert.ok(py.some((t) => t.type === 'keyword' && t.value === 'def'));

  const html = tokenize('<a href="/x">go</a>', 'html');
  assert.ok(html.some((t) => t.type === 'tag' && t.value === '<a'));
  assert.ok(html.some((t) => t.type === 'attr' && t.value === 'href'));
  assert.ok(html.some((t) => t.type === 'string' && t.value === '"/x"'));

  const css = tokenize('@media (min-width: 600px) { h1 { color: red; } }', 'css');
  assert.ok(css.some((t) => t.type === 'keyword' && t.value === '@media'));
  assert.ok(css.some((t) => t.type === 'property' && t.value === 'color'));
});

test('highlight output is escaped, safe HTML', () => {
  const html = highlight('const x = "<script>alert(1)</script>";', 'javascript');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<span class="tok-keyword">const</span>'));
  assert.ok(html.includes('<span class="tok-string">'));
});
