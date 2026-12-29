'use strict';

/**
 * highlight.js — a tiny tokenizer-based syntax highlighter.
 *
 * Written from scratch for warsha-live-code (no CDN, no dependencies).
 * It scans the source once with a combined regular expression per
 * language, classifies each match (comment / string / number /
 * keyword / tag / property / plain), HTML-escapes everything, and
 * wraps classified tokens in <span class="tok-...">.
 *
 * Honest scope: this is a lexer, not a parser. It does not understand
 * nesting beyond strings and comments, so exotic constructs (regex
 * literals containing quotes, template-literal interpolation, …) may
 * be coloured imperfectly. For a shared scratchpad that trade-off is
 * fine, and the output is always safe HTML.
 *
 * The same file runs in the browser (window.WarshaHighlight) and in
 * Node tests (module.exports).
 */
(function (global) {
  const KEYWORDS = {
    javascript: new Set([
      'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while',
      'do', 'switch', 'case', 'break', 'continue', 'new', 'class', 'extends',
      'super', 'this', 'typeof', 'instanceof', 'in', 'of', 'try', 'catch',
      'finally', 'throw', 'async', 'await', 'yield', 'import', 'from', 'export',
      'default', 'delete', 'void', 'null', 'undefined', 'true', 'false',
    ]),
    python: new Set([
      'def', 'return', 'if', 'elif', 'else', 'for', 'while', 'break', 'continue',
      'class', 'import', 'from', 'as', 'pass', 'try', 'except', 'finally',
      'raise', 'with', 'lambda', 'yield', 'global', 'nonlocal', 'assert',
      'del', 'in', 'is', 'not', 'and', 'or', 'None', 'True', 'False', 'print',
    ]),
    html: new Set([]),
    css: new Set([
      'important', 'media', 'keyframes', 'font-face', 'import', 'charset',
      'supports', 'root', 'hover', 'focus', 'active', 'before', 'after',
    ]),
  };

  // Token patterns per language, tried in order at each position.
  // Order matters: comments and strings must win over keywords inside them.
  const PATTERNS = {
    javascript: [
      ['comment', /\/\/[^\n]*|\/\*[\s\S]*?\*\//],
      ['string', /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/],
      ['number', /\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/],
      ['word', /[A-Za-z_$][A-Za-z0-9_$]*/],
    ],
    python: [
      ['comment', /#[^\n]*/],
      ['string', /[fFrRbB]{0,2}'''(?:\\.|[^\\])*?'''|[fFrRbB]{0,2}"""(?:\\.|[^\\])*?"""|[fFrRbB]{0,2}'(?:\\.|[^'\\\n])*'|[fFrRbB]{0,2}"(?:\\.|[^"\\\n])*"/],
      ['number', /\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/],
      ['word', /[A-Za-z_][A-Za-z0-9_]*/],
      ['decorator', /@[A-Za-z_][A-Za-z0-9_.]*/],
    ],
    html: [
      ['comment', /<!--[\s\S]*?-->/],
      ['string', /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/],
      ['tag', /<\/?[A-Za-z][A-Za-z0-9-]*|\/?>/],
      ['attr', /[A-Za-z-]+(?=\s*=)/],
      ['word', /[A-Za-z][A-Za-z0-9-]*/],
    ],
    css: [
      ['comment', /\/\*[\s\S]*?\*\//],
      ['string', /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/],
      ['number', /#(?:[0-9a-fA-F]{3,8})\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|s|ms|fr|deg)?\b/],
      ['property', /[a-z-]+(?=\s*:)/],
      ['word', /[@.:#]?[A-Za-z-][A-Za-z0-9-]*/],
    ],
  };

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * Tokenize source code.
   * @returns {Array<{type:string, value:string}>} tokens whose values
   *          concatenate back to the exact input.
   */
  function tokenize(code, language) {
    const patterns = PATTERNS[language] || PATTERNS.javascript;
    const keywords = KEYWORDS[language] || KEYWORDS.javascript;
    // One combined sticky regex; capture-group index tells us the kind.
    const combined = new RegExp(
      patterns.map(([, re]) => `(${re.source})`).join('|'),
      'y'
    );
    const tokens = [];
    let pos = 0;
    let plainStart = 0;

    const flushPlain = (end) => {
      if (end > plainStart) tokens.push({ type: 'plain', value: code.slice(plainStart, end) });
    };

    while (pos < code.length) {
      combined.lastIndex = pos;
      const match = combined.exec(code);
      if (!match) {
        pos += 1; // plain character; keep scanning
        continue;
      }
      let kind = 'plain';
      for (let i = 0; i < patterns.length; i += 1) {
        if (match[i + 1] !== undefined) {
          kind = patterns[i][0];
          break;
        }
      }
      const value = match[0];
      if (kind === 'word') {
        // CSS words may carry a leading @ . : # (e.g. "@media", ":hover").
        kind = keywords.has(value.replace(/^[@.:#]/, '')) ? 'keyword' : 'plain';
      }
      if (kind === 'plain') {
        pos += value.length;
        continue;
      }
      flushPlain(pos);
      tokens.push({ type: kind, value });
      pos += value.length;
      plainStart = pos;
    }
    flushPlain(code.length);
    return tokens;
  }

  /** Highlight source code into safe HTML with tok-* span classes. */
  function highlight(code, language) {
    return tokenize(String(code), language)
      .map((token) =>
        token.type === 'plain'
          ? escapeHtml(token.value)
          : `<span class="tok-${token.type}">${escapeHtml(token.value)}</span>`
      )
      .join('');
  }

  const api = { tokenize, highlight, escapeHtml, LANGUAGES: Object.keys(PATTERNS) };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.WarshaHighlight = api;
})(typeof window !== 'undefined' ? window : globalThis);
