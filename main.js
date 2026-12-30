'use strict';

const { Plugin, PluginSettingTab, Setting, Notice, moment } = require('obsidian');
const { Prec } = require('@codemirror/state');
const { EditorView, ViewPlugin, Decoration, WidgetType } = require('@codemirror/view');
const { syntaxTree } = require('@codemirror/language');
let isolateHistory = null;
try {
  ({ isolateHistory } = require('@codemirror/commands'));
} catch (_) {
  isolateHistory = null;
}

const MAX_LINE_LENGTH = 2000;

const DEFAULT_SETTINGS = {
  enabled: true,
  ghostPreview: 'typing',      // 'typing' | 'after-eq' | 'off'
  acceptWithRightArrow: true,  // Accept visible ghost preview with ArrowRight at end of line
  trigger: '==',
  outputMode: 'keep',          // 'keep' -> 153+45=198 | 'replace' -> 198
  spaceMode: 'auto',           // 'auto' | 'none' | 'space'
  decimalSeparator: 'auto',    // 'auto' | 'dot' | 'comma'
  maxDecimals: 6,              // 0..12
  thousandsSeparator: 'none',  // 'none' | 'space'
  allowSpaceThousandsInput: true,
  ignoreCodeAndMath: true,
  notifyOnError: true,
};

const FUNCTIONS = Object.assign(Object.create(null), {
  sqrt: (args) => (args.length === 1 && args[0] >= 0 ? Math.sqrt(args[0]) : NaN),
  корень: (args) => (args.length === 1 && args[0] >= 0 ? Math.sqrt(args[0]) : NaN),
  abs: (args) => (args.length === 1 ? Math.abs(args[0]) : NaN),
  модуль: (args) => (args.length === 1 ? Math.abs(args[0]) : NaN),
  round: (args) => {
    if (args.length === 1) return Math.round(args[0]);
    if (args.length === 2) {
      const factor = Math.pow(10, Math.trunc(args[1]));
      return Math.round((args[0] + Number.EPSILON) * factor) / factor;
    }
    return NaN;
  },
  окр: (args) => FUNCTIONS.round(args),
  floor: (args) => (args.length === 1 ? Math.floor(args[0]) : NaN),
  ceil: (args) => (args.length === 1 ? Math.ceil(args[0]) : NaN),
  sin: (args) => (args.length === 1 ? Math.sin(args[0]) : NaN),
  cos: (args) => (args.length === 1 ? Math.cos(args[0]) : NaN),
  tan: (args) => (args.length === 1 ? Math.tan(args[0]) : NaN),
  tg: (args) => (args.length === 1 ? Math.tan(args[0]) : NaN),
  ln: (args) => (args.length === 1 && args[0] > 0 ? Math.log(args[0]) : NaN),
  log: (args) => {
    if (args.length === 1 && args[0] > 0) return Math.log10(args[0]);
    if (args.length === 2 && args[0] > 0 && args[1] > 0 && args[1] !== 1) {
      return Math.log(args[0]) / Math.log(args[1]);
    }
    return NaN;
  },
  log10: (args) => (args.length === 1 && args[0] > 0 ? Math.log10(args[0]) : NaN),
  log2: (args) => (args.length === 1 && args[0] > 0 ? Math.log2(args[0]) : NaN),
  exp: (args) => (args.length === 1 ? Math.exp(args[0]) : NaN),
  pow: (args) => (args.length === 2 ? Math.pow(args[0], args[1]) : NaN),
  min: (args) => (args.length >= 1 ? Math.min(...args) : NaN),
  мин: (args) => (args.length >= 1 ? Math.min(...args) : NaN),
  max: (args) => (args.length >= 1 ? Math.max(...args) : NaN),
  макс: (args) => (args.length >= 1 ? Math.max(...args) : NaN),
  sum: (args) => (args.length >= 1 ? args.reduce((a, b) => a + b, 0) : NaN),
  сумма: (args) => (args.length >= 1 ? args.reduce((a, b) => a + b, 0) : NaN),
  avg: (args) => (args.length >= 1 ? args.reduce((a, b) => a + b, 0) / args.length : NaN),
  сред: (args) => (args.length >= 1 ? args.reduce((a, b) => a + b, 0) / args.length : NaN),
});

const CURRENCY_RE = /^[₽$€£₸₴¥]/;
const WS_CHAR_RE = /[ \t\u00A0]/;
const IDENT_START_RE = /[a-zA-Zа-яА-ЯёЁ_]/;
const IDENT_PART_RE = /[a-zA-Zа-яА-ЯёЁ0-9_]/;

/**
 * Checks whether a line prefix has an unclosed inline backtick, unclosed ==highlight==,
 * or unclosed %%comment%% outside inline code spans.
 */
function hasUnclosedInlineMarkup(text) {
  let inCode = false;
  let codeTicks = 0;
  let highlightCount = 0;
  let commentCount = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '`') {
      let ticks = 0;
      while (i < text.length && text[i] === '`') {
        ticks++;
        i++;
      }
      if (!inCode) {
        inCode = true;
        codeTicks = ticks;
      } else if (ticks === codeTicks) {
        inCode = false;
        codeTicks = 0;
      }
      continue;
    }
    if (!inCode && text[i] === '=' && text[i + 1] === '=') {
      highlightCount++;
      i += 2;
      continue;
    }
    if (!inCode && text[i] === '%' && text[i + 1] === '%') {
      commentCount++;
      i += 2;
      continue;
    }
    i++;
  }
  return inCode || (highlightCount % 2 === 1) || (commentCount % 2 === 1);
}

/**
 * Strips leading Markdown blockquote / heading / list / task markers from a line
 * so e.g. "- 153+45==" or "1. 153+45==" doesn't include "- " or "1. " in math.
 */
function getMarkdownContentOffset(line) {
  const m = /^[ \t]*(?:>[ \t]*)*(?:(?:#{1,6}[ \t]+)|(?:(?:[-*+•]|\d+[.)])[ \t]+(?:\[[^\]]\][ \t]+)?))?/.exec(line);
  return m ? m[0].length : 0;
}

/**
 * Tokenizes a segment into math tokens and UNKNOWN tokens (for prose words/punctuation).
 */
function tokenizeSegment(segment, options = {}) {
  const allowSpaceThousands = options.allowSpaceThousandsInput !== false;
  const tokens = [];
  const len = segment.length;
  let pos = 0;

  while (pos < len) {
    const ch = segment[pos];

    // Skip horizontal whitespace
    if (WS_CHAR_RE.test(ch)) {
      pos++;
      continue;
    }

    // Protect Obsidian wiki-links [[...]] and URLs https://...
    if (ch === '[' && segment[pos + 1] === '[') {
      const closeIdx = segment.indexOf(']]', pos + 2);
      const end = closeIdx >= 0 ? closeIdx + 2 : len;
      tokens.push({ type: 'UNKNOWN', start: pos, end });
      pos = end;
      continue;
    }
    if ((ch === 'h' || ch === 'H') && /^https?:\/\/[^\s=]+/i.test(segment.slice(pos))) {
      const m = /^https?:\/\/[^\s=]+/i.exec(segment.slice(pos));
      tokens.push({ type: 'UNKNOWN', start: pos, end: pos + m[0].length });
      pos += m[0].length;
      continue;
    }

    // Protect dates (2026-11-29, 29-11-2026, 29/11/2026), multi-dot versions/IPs (12.11.2026),
    // phone-like hyphen chains (8-800-555-35-35, +7-999-123-45-67), and leading-zero codes (05, 007)
    if (ch === '+' && /^\+\d{1,3}(?:-\d{2,4}){3,}/.test(segment.slice(pos))) {
      const phone = /^\+\d{1,3}(?:-\d{2,4}){3,}/.exec(segment.slice(pos));
      tokens.push({ type: 'UNKNOWN', start: pos, end: pos + phone[0].length });
      pos += phone[0].length;
      continue;
    }
    if (/\d/.test(ch)) {
      const restFromDigit = segment.slice(pos);
      const dateOrCode =
        /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}-\d{1,2}-\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,4}:\d{1,4}(?::\d{1,4})*|\d+(?:[.,]\d+){2,}|\d{1,4}(?:-\d{2,4}){3,})(?!\d)/.exec(
          restFromDigit
        );
      if (dateOrCode) {
        tokens.push({ type: 'UNKNOWN', start: pos, end: pos + dateOrCode[0].length });
        pos += dateOrCode[0].length;
        continue;
      }
      // Leading zero before another digit (e.g. "05", "09" in dates/times/codes, not "0.5" or "0,5")
      if (ch === '0' && pos + 1 < len && /\d/.test(segment[pos + 1])) {
        const leadingZeroSeq = /^0\d+(?:[.,]\d+)?/.exec(restFromDigit);
        tokens.push({ type: 'UNKNOWN', start: pos, end: pos + leadingZeroSeq[0].length });
        pos += leadingZeroSeq[0].length;
        continue;
      }
    }

    // Numbers (with optional attached prefix currency like $150, €20, ₽500)
    const hasLeadingCurrency = CURRENCY_RE.test(ch) && pos + 1 < len && /\d/.test(segment[pos + 1]);
    if (/\d/.test(ch) || hasLeadingCurrency || (ch === '.' && pos + 1 < len && /\d/.test(segment[pos + 1]) && (pos === 0 || !/[\d.]/.test(segment[pos - 1])))) {
      const tokenStart = pos;
      if (hasLeadingCurrency) pos++;

      const rest = segment.slice(pos);
      let numMatch = null;
      let usedComma = false;

      if (ch === '.' && !hasLeadingCurrency) {
        numMatch = /^\.\d+(?:[eE][+-]?\d+)?/.exec(rest);
      } else {
        // Try space-separated thousands first: e.g. 15 000 or 1 250 000,50
        if (allowSpaceThousands) {
          const spaceThousands = /^\d{1,3}(?:[ \u00A0]\d{3})+(?![ \u00A0]?\d)(?:([.,])\d+(?![.,]\d))?(?:[eE][+-]?\d+)?/.exec(rest);
          if (spaceThousands) {
            numMatch = spaceThousands;
            if (spaceThousands[1] === ',') usedComma = true;
          }
        }
        if (!numMatch) {
          const regularNum = /^\d+(?:_\d+)*(?:([.,])\d+(?![.,]\d))?(?:[eE][+-]?\d+)?/.exec(rest);
          if (regularNum) {
            numMatch = regularNum;
            if (regularNum[1] === ',') usedComma = true;
          }
        }
      }

      if (numMatch) {
        const rawNum = numMatch[0];
        pos += rawNum.length;

        // Optional trailing currency sign (e.g. 150₽ or 150 ₽)
        const afterNum = segment.slice(pos);
        const trailingCurr = /^[ \u00A0]?[₽$€£₸₴¥](?![a-zA-Zа-яА-ЯёЁ0-9_])/.exec(afterNum);
        if (trailingCurr) {
          pos += trailingCurr[0].length;
        }

        const normalized = rawNum.replace(/[ \u00A0_]/g, '').replace(',', '.');
        const value = Number(normalized);
        if (Number.isFinite(value)) {
          tokens.push({
            type: 'NUMBER',
            value,
            usedComma,
            start: tokenStart,
            end: pos,
          });
          continue;
        }
      }
      // Fallback if currency wasn't a valid number
      pos = tokenStart + 1;
      tokens.push({ type: 'UNKNOWN', start: tokenStart, end: pos });
      continue;
    }

    // Power **
    if (ch === '*' && segment[pos + 1] === '*') {
      tokens.push({ type: 'OP', op: '^', start: pos, end: pos + 2 });
      pos += 2;
      continue;
    }

    // Standard single-char operators
    if (ch === '+') {
      tokens.push({ type: 'OP', op: '+', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === '-' || ch === '\u2212') {
      tokens.push({ type: 'OP', op: '-', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    // En-dash (–): prose dash when surrounded by spaces, subtraction when tight (200–50)
    if (ch === '\u2013') {
      const prevSpace = pos > 0 && WS_CHAR_RE.test(segment[pos - 1]);
      const nextSpace = pos + 1 < len && WS_CHAR_RE.test(segment[pos + 1]);
      if (prevSpace && nextSpace) {
        tokens.push({ type: 'UNKNOWN', start: pos, end: pos + 1 });
      } else {
        tokens.push({ type: 'OP', op: '-', start: pos, end: pos + 1 });
      }
      pos++;
      continue;
    }
    // Em-dash (—) is always prose punctuation
    if (ch === '\u2014') {
      tokens.push({ type: 'UNKNOWN', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === '*' || ch === '\u00D7' || ch === '\u00B7') {
      tokens.push({ type: 'OP', op: '*', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === '/' || ch === '\u00F7') {
      // Avoid treating path-like word/number (e.g. com/10) as division
      const prevTok = tokens[tokens.length - 1];
      if (prevTok && prevTok.type === 'UNKNOWN' && prevTok.end === pos) {
        tokens.push({ type: 'UNKNOWN', start: pos, end: pos + 1 });
      } else {
        tokens.push({ type: 'OP', op: '/', start: pos, end: pos + 1 });
      }
      pos++;
      continue;
    }
    // Colon (:) is always treated as prose punctuation (times 14:30, ratios 16:9, labels "Итого: ")
    if (ch === ':') {
      tokens.push({ type: 'UNKNOWN', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === '^') {
      tokens.push({ type: 'OP', op: '^', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === '%') {
      tokens.push({ type: 'PERCENT', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === '\u00B0') { // ° (degrees)
      tokens.push({ type: 'DEGREE', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === '\u221A') { // √
      tokens.push({ type: 'SQRT', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === '\u03C0') { // π
      tokens.push({ type: 'CONST', value: Math.PI, start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'LPAREN', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'RPAREN', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'COMMA', start: pos, end: pos + 1 });
      pos++;
      continue;
    }
    if (ch === ';') {
      tokens.push({ type: 'SEMI', start: pos, end: pos + 1 });
      pos++;
      continue;
    }

    // Identifiers (functions, constants, keywords, or prose words)
    if (IDENT_START_RE.test(ch)) {
      const start = pos;
      while (pos < len && IDENT_PART_RE.test(segment[pos])) {
        pos++;
      }
      const rawWord = segment.slice(start, pos);
      const word = rawWord.toLowerCase();

      if (word === 'pi') {
        tokens.push({ type: 'CONST', value: Math.PI, start, end: pos });
      } else if (word === 'mod' || word === 'ост') {
        tokens.push({ type: 'OP', op: 'mod', start, end: pos });
      } else if (word === 'от' || word === 'of') {
        tokens.push({ type: 'OP', op: 'of', start, end: pos });
      } else if (Object.prototype.hasOwnProperty.call(FUNCTIONS, word) && segment[pos] === '(') {
        tokens.push({ type: 'FUNC', name: word, start, end: pos });
      } else {
        tokens.push({ type: 'UNKNOWN', start, end: pos });
      }
      continue;
    }

    // Any other punctuation / symbol is UNKNOWN
    tokens.push({ type: 'UNKNOWN', start: pos, end: pos + 1 });
    pos++;
  }

  return tokens;
}

/**
 * Recursive-descent parser and evaluator over a slice of math tokens.
 * Returns { ok: true, value, isPercent, hasOperation, usedComma }
 * or { ok: false, error?: 'div_zero' | 'syntax' }.
 */
function parseAndEvaluateTokens(tokens) {
  if (!tokens || tokens.length === 0) return { ok: false, error: 'syntax' };

  let idx = 0;
  let divZero = false;
  let usedComma = false;

  for (const t of tokens) {
    if (t.usedComma) usedComma = true;
  }

  function peek() {
    return tokens[idx] || null;
  }

  function consume() {
    return tokens[idx++] || null;
  }

  // Additive := Multiplicative ( ('+' | '-') Multiplicative )*
  function parseAdditive() {
    let left = parseMultiplicative();
    if (!left) return null;

    while (idx < tokens.length) {
      const t = peek();
      if (!t || t.type !== 'OP' || (t.op !== '+' && t.op !== '-')) break;
      consume();
      const right = parseMultiplicative();
      if (!right) return null;

      let value;
      let isPercent = false;

      if (right.isPercent && !left.isPercent) {
        // Calculator percentage: 1000 + 15% => 1000 + 1000 * 0.15; 1000 - 15% => 1000 - 1000 * 0.15
        const delta = left.value * right.value;
        value = t.op === '+' ? left.value + delta : left.value - delta;
        isPercent = false;
      } else {
        value = t.op === '+' ? left.value + right.value : left.value - right.value;
        isPercent = Boolean(left.isPercent && right.isPercent);
      }

      left = {
        value,
        isPercent,
        hasOperation: true,
        end: right.end,
      };
    }

    return left;
  }

  // Multiplicative := Unary ( ('*' | '/' | 'mod' | 'of' | IMPLICIT_MUL) Unary )*
  function parseMultiplicative() {
    let left = parseUnary();
    if (!left) return null;

    while (idx < tokens.length) {
      const t = peek();
      if (!t) break;

      if (t.type === 'OP' && (t.op === '*' || t.op === '/' || t.op === 'mod' || t.op === 'of')) {
        if (t.op === 'of' && !left.isPercent) {
          // "от" / "of" is only valid after a percentage: e.g. "15% от 2000"
          return null;
        }
        consume();
        const right = parseUnary();
        if (!right) return null;

        let value;
        if (t.op === '*' || t.op === 'of') {
          value = left.value * right.value;
        } else if (t.op === '/') {
          if (right.value === 0) {
            divZero = true;
            return null;
          }
          value = left.value / right.value;
        } else {
          if (right.value === 0) {
            divZero = true;
            return null;
          }
          value = left.value % right.value;
        }

        left = {
          value,
          isPercent: false,
          hasOperation: true,
          end: right.end,
        };
        continue;
      }

      // Tight implicit multiplication (no whitespace): e.g. 2(3+4), (2+3)(4+5), 2√9, 2π, 2sin(0)
      if (
        left.end === t.start &&
        (t.type === 'LPAREN' || t.type === 'SQRT' || t.type === 'CONST' || t.type === 'FUNC')
      ) {
        const right = parseUnary();
        if (!right) return null;
        left = {
          value: left.value * right.value,
          isPercent: false,
          hasOperation: true,
          end: right.end,
        };
        continue;
      }

      break;
    }

    return left;
  }

  // Unary := ('+' | '-' | '√') Unary | Power
  function parseUnary() {
    const t = peek();
    if (!t) return null;

    if (t.type === 'OP' && (t.op === '+' || t.op === '-')) {
      consume();
      const operand = parseUnary();
      if (!operand) return null;
      return {
        value: t.op === '-' ? -operand.value : operand.value,
        isPercent: operand.isPercent,
        hasOperation: operand.hasOperation,
        end: operand.end,
      };
    }

    if (t.type === 'SQRT') {
      consume();
      const operand = parseUnary();
      if (!operand || operand.value < 0) return null;
      return {
        value: Math.sqrt(operand.value),
        isPercent: false,
        hasOperation: true,
        end: operand.end,
      };
    }

    return parsePower();
  }

  // Power := Postfix ( '^' Unary )?
  function parsePower() {
    const base = parsePostfix();
    if (!base) return null;

    const t = peek();
    if (t && t.type === 'OP' && t.op === '^') {
      consume();
      const exp = parseUnary();
      if (!exp) return null;
      return {
        value: Math.pow(base.value, exp.value),
        isPercent: false,
        hasOperation: true,
        end: exp.end,
      };
    }

    return base;
  }

  // Postfix := Primary ('%' | '°')*
  function parsePostfix() {
    let node = parsePrimary();
    if (!node) return null;

    while (idx < tokens.length && peek()) {
      const next = peek();
      if (next.type === 'PERCENT') {
        const pctTok = consume();
        node = {
          value: node.value / 100,
          isPercent: true,
          hasOperation: true,
          end: pctTok.end,
        };
      } else if (next.type === 'DEGREE') {
        const degTok = consume();
        node = {
          value: (node.value * Math.PI) / 180,
          isPercent: false,
          hasOperation: true,
          end: degTok.end,
        };
      } else {
        break;
      }
    }

    return node;
  }

  // Primary := NUMBER | CONST | FUNC '(' args ')' | '(' Additive ')'
  function parsePrimary() {
    const t = peek();
    if (!t) return null;

    if (t.type === 'NUMBER') {
      consume();
      return {
        value: t.value,
        isPercent: false,
        hasOperation: false,
        end: t.end,
      };
    }

    if (t.type === 'CONST') {
      consume();
      return {
        value: t.value,
        isPercent: false,
        hasOperation: true,
        end: t.end,
      };
    }

    if (t.type === 'FUNC') {
      consume();
      const open = peek();
      if (!open || open.type !== 'LPAREN') return null;
      consume();

      const args = [];
      if (!peek() || peek().type === 'RPAREN') return null; // Functions require >= 1 argument

      while (true) {
        const arg = parseAdditive();
        if (!arg) return null;
        args.push(arg.value);

        const sep = peek();
        if (sep && (sep.type === 'COMMA' || sep.type === 'SEMI')) {
          consume();
          continue;
        }
        break;
      }

      const close = peek();
      if (!close || close.type !== 'RPAREN') return null;
      consume();

      const fn = FUNCTIONS[t.name];
      if (!fn) return null;
      const val = fn(args);
      if (!Number.isFinite(val)) return null;

      return {
        value: val,
        isPercent: false,
        hasOperation: true,
        end: close.end,
      };
    }

    if (t.type === 'LPAREN') {
      consume();
      const inner = parseAdditive();
      if (!inner) return null;
      const close = peek();
      if (!close || close.type !== 'RPAREN') return null;
      consume();
      return {
        value: inner.value,
        isPercent: inner.isPercent,
        hasOperation: inner.hasOperation,
        end: close.end,
      };
    }

    return null;
  }

  const ast = parseAdditive();
  if (divZero) return { ok: false, error: 'div_zero' };
  if (!ast || idx !== tokens.length) return { ok: false, error: 'syntax' };
  if (!Number.isFinite(ast.value)) return { ok: false, error: 'overflow' };

  return {
    ok: true,
    value: ast.value,
    isPercent: ast.isPercent,
    hasOperation: ast.hasOperation,
    usedComma,
  };
}

/**
 * Formats a numeric result eliminating IEEE-754 floating-point noise (like 0.30000000000000004)
 * while preserving full 53-bit integer precision up to Number.MAX_SAFE_INTEGER.
 */
function formatNumber(value, settings = DEFAULT_SETTINGS, usedCommaInExpr = false) {
  if (!Number.isFinite(value)) return null;
  if (Object.is(value, -0) || Math.abs(value) < 1e-12) value = 0;

  const maxDecimals = Math.max(0, Math.min(12, Number.isInteger(settings.maxDecimals) ? settings.maxDecimals : 6));

  let str;
  if (Number.isSafeInteger(value)) {
    str = value.toString();
  } else if (
    Math.abs(value) > Number.MAX_SAFE_INTEGER ||
    (value !== 0 && Math.abs(value) < Math.pow(10, -Math.max(maxDecimals, 6)))
  ) {
    str = Number(value.toPrecision(15)).toString();
  } else {
    const absVal = Math.abs(value);
    const intDigits = absVal >= 1 ? Math.floor(Math.log10(absVal)) + 1 : 0;
    const effectiveDecimals = Math.min(maxDecimals, Math.max(0, 15 - intDigits));
    const cleaned = Number(value.toPrecision(15));
    if (Number.isSafeInteger(cleaned)) {
      str = cleaned.toString();
    } else if (effectiveDecimals === 0) {
      str = Math.round(cleaned).toString();
    } else {
      const factor = Math.pow(10, effectiveDecimals);
      const rounded = Math.round((cleaned + Math.sign(cleaned) * Number.EPSILON) * factor) / factor;
      str = rounded.toFixed(effectiveDecimals).replace(/\.?0+$/, '');
    }
    if (str === '-0') str = '0';
  }

  const decSep =
    settings.decimalSeparator === 'comma'
      ? ','
      : settings.decimalSeparator === 'dot'
      ? '.'
      : usedCommaInExpr
      ? ','
      : '.';

  if (!str.includes('e') && !str.includes('E')) {
    const parts = str.split('.');
    if (settings.thousandsSeparator === 'space') {
      const sign = parts[0].startsWith('-') ? '-' : '';
      const digits = sign ? parts[0].slice(1) : parts[0];
      parts[0] = sign + digits.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    }
    str = parts.length > 1 ? parts[0] + decSep + parts[1] : parts[0];
  } else if (decSep === ',') {
    str = str.replace('.', ',');
  }

  return str;
}

/**
 * Given the text on a line strictly BEFORE the trigger (e.g. before "=="),
 * finds the longest valid math expression suffix and computes its formatted replacement.
 *
 * @param {string} linePrefix - Text on the current line before the trigger.
 * @param {object} settings - CalcNote settings.
 * @param {object} [opts] - { allowBareNumber?: boolean }
 */
function evaluateLinePrefix(linePrefix, settings = DEFAULT_SETTINGS, opts = {}) {
  if (typeof linePrefix !== 'string' || linePrefix.length === 0 || linePrefix.length > MAX_LINE_LENGTH) {
    return null;
  }

  // Do not trigger inside unclosed inline code (`...`), ==highlight==, or %%comment%%
  if (settings.ignoreCodeAndMath !== false && hasUnclosedInlineMarkup(linePrefix)) {
    return null;
  }

  // Strip trailing spaces before trigger (e.g. "153 + 45 " before "==")
  const trimmedMatch = /[ \t\u00A0]+$/.exec(linePrefix);
  const spaceBeforeTrigger = trimmedMatch ? trimmedMatch[0] : '';
  const trimmedEnd = trimmedMatch ? linePrefix.slice(0, trimmedMatch.index) : linePrefix;
  if (trimmedEnd.length === 0) return null;

  // Never trigger if preceded directly by =, !, <, >, ~ (e.g. ===, !==, <==, >==)
  const lastChar = trimmedEnd[trimmedEnd.length - 1];
  if (lastChar === '=' || lastChar === '!' || lastChar === '<' || lastChar === '>' || lastChar === '~') {
    return null;
  }

  // Skip leading Markdown markers (- , * , 1. , > , ## )
  let minStart = getMarkdownContentOffset(trimmedEnd);

  // Advance past any earlier '=' or Markdown table pipe '|' on the same line (supports chaining 153+45=198+10==)
  const lastEq = trimmedEnd.lastIndexOf('=');
  if (lastEq >= minStart) minStart = lastEq + 1;
  const lastPipe = trimmedEnd.lastIndexOf('|');
  if (lastPipe >= minStart) minStart = lastPipe + 1;

  // Cap lookback to 500 chars for instant O(1) latency even on huge lines
  if (trimmedEnd.length - minStart > 500) {
    minStart = trimmedEnd.length - 500;
  }

  const segment = trimmedEnd.slice(minStart);
  if (!segment.trim()) return null;

  const allTokens = tokenizeSegment(segment, settings);
  if (allTokens.length === 0) return null;

  // Anything up to and including the last UNKNOWN token cannot belong to the math expression
  let startTokIdx = 0;
  for (let i = allTokens.length - 1; i >= 0; i--) {
    if (allTokens[i].type === 'UNKNOWN') {
      startTokIdx = i + 1;
      break;
    }
  }

  const candidates = allTokens.slice(startTokIdx);
  if (candidates.length === 0) return null;

  // O(1) fast-reject if the last token cannot legally end an expression (e.g. "1+2+3+")
  const lastTok = candidates[candidates.length - 1];
  if (
    lastTok.type === 'OP' ||
    lastTok.type === 'LPAREN' ||
    lastTok.type === 'SQRT' ||
    lastTok.type === 'FUNC' ||
    lastTok.type === 'COMMA' ||
    lastTok.type === 'SEMI'
  ) {
    return null;
  }

  let sawDivZero = false;

  for (let i = 0; i < candidates.length; i++) {
    const first = candidates[i];

    // Cannot start an expression with binary-only/closing tokens
    if (
      first.type === 'RPAREN' ||
      first.type === 'PERCENT' ||
      first.type === 'DEGREE' ||
      first.type === 'COMMA' ||
      first.type === 'SEMI' ||
      (first.type === 'OP' && first.op !== '+' && first.op !== '-')
    ) {
      continue;
    }

    // Prose dash guard: "Молоко - 153+45" has a space after '-', so '-' is prose punctuation, not unary minus!
    // Unary '+' or '-' at the start of an expression must attach directly to its operand ("-153+45", "-(10+5)").
    if (first.type === 'OP' && (first.op === '+' || first.op === '-')) {
      const second = candidates[i + 1];
      if (!second || first.end < second.start) {
        continue;
      }
    }

    const subTokens = candidates.slice(i);
    const parsed = parseAndEvaluateTokens(subTokens);

    if (!parsed.ok) {
      if (parsed.error === 'div_zero') sawDivZero = true;
      continue;
    }

    if (!opts.allowBareNumber && !parsed.hasOperation) {
      continue;
    }

    const exprStartOffset = minStart + first.start;
    const exprEndOffset = trimmedEnd.length;
    const exprText = trimmedEnd.slice(exprStartOffset, exprEndOffset);
    const formattedResult = formatNumber(parsed.value, settings, parsed.usedComma);
    if (formattedResult === null) continue;

    let replacementFrom;
    let replacementText;

    if (settings.outputMode === 'replace') {
      replacementFrom = exprStartOffset;
      replacementText = formattedResult;
    } else {
      replacementFrom = exprEndOffset;
      const spaceMode = settings.spaceMode || 'auto';
      let eqStr = '=';
      if (spaceMode === 'space') {
        eqStr = ' = ';
      } else if (spaceMode === 'none') {
        eqStr = '=';
      } else {
        eqStr = spaceBeforeTrigger.length > 0 ? `${spaceBeforeTrigger}= ` : '=';
      }
      replacementText = `${eqStr}${formattedResult}`;
    }

    const isTightAscendingRange =
      subTokens.length === 3 &&
      subTokens[0].type === 'NUMBER' &&
      subTokens[1].type === 'OP' &&
      subTokens[1].op === '-' &&
      segment[subTokens[1].start] === '-' &&
      subTokens[2].type === 'NUMBER' &&
      subTokens[0].end === subTokens[1].start &&
      subTokens[1].end === subTokens[2].start &&
      Number.isInteger(subTokens[0].value) &&
      Number.isInteger(subTokens[2].value) &&
      subTokens[0].value > 0 &&
      subTokens[0].value < subTokens[2].value;

    return {
      ok: true,
      value: parsed.value,
      usedComma: parsed.usedComma,
      isTightAscendingRange,
      exprStartOffset,
      exprEndOffset,
      exprText,
      spaceBeforeTrigger,
      formattedResult,
      replacementFrom,
      replacementText,
    };
  }

  if (sawDivZero) {
    return { ok: false, error: 'div_zero' };
  }

  return null;
}

const TRAILING_NUM_SRC = '[-−]?\\d(?:[\\d \\u00A0_]*\\d)?(?:[.,]\\d+)?(?:[eE][+-]?\\d+)?';
const EXISTING_EQ_LINE_RE = new RegExp(`^(.*?)=([ \\t\\u00A0]*(${TRAILING_NUM_SRC}))[ \\t\\u00A0]*$`);
const STALE_AFTER_EQ_RE = new RegExp(`^([ \\t\\u00A0]*(${TRAILING_NUM_SRC}))[ \\t\\u00A0]*$`);
const STALE_REPLACE_LEN_RE = new RegExp(`^[ \\t\\u00A0]*${TRAILING_NUM_SRC}(?=[ \\t\\u00A0]*$)`);
const SUM_EQ_END_RE = new RegExp(`=[ \\t\\u00A0]*(${TRAILING_NUM_SRC})[ \\t\\u00A0]*[₽$€£₸₴¥]?$`);

/**
 * Evaluates a full single line when invoked explicitly via Command Palette:
 * - "153+45==" -> "153+45=198"
 * - "153+50=198" -> "153+50=203" (recalculates outdated result!)
 * - "153+50" -> "153+50=203"
 */
function evaluateCommandLine(lineText, settings = DEFAULT_SETTINGS) {
  if (typeof lineText !== 'string' || lineText.length === 0 || lineText.length > MAX_LINE_LENGTH) return null;
  const trigger = settings.trigger || '==';
  const trailingWsMatch = /[ \t\u00A0]*$/.exec(lineText);
  const trailingWs = trailingWsMatch ? trailingWsMatch[0] : '';
  const core = lineText.slice(0, lineText.length - trailingWs.length);
  if (!core) return null;

  // 1. Line ends with trigger (e.g. "153+45==")
  if (core.endsWith(trigger)) {
    const prefix = core.slice(0, core.length - trigger.length);
    const res = evaluateLinePrefix(prefix, settings);
    if (res && res.ok) {
      return prefix.slice(0, res.replacementFrom) + res.replacementText + trailingWs;
    }
  }

  // 2. Line ends with "=<existing number>" (e.g. "153+50=198" or "153 + 50 = 1 980,5") -> recalculate!
  const existingResMatch = EXISTING_EQ_LINE_RE.exec(core);
  if (existingResMatch && !existingResMatch[1].endsWith('=')) {
    const prefix = existingResMatch[1];
    const res = evaluateLinePrefix(prefix, settings);
    if (res && res.ok) {
      return prefix.slice(0, res.replacementFrom) + res.replacementText + trailingWs;
    }
  }

  // 3. Line ends directly with an expression (e.g. "153+50")
  const res = evaluateLinePrefix(core, settings);
  if (res && res.ok) {
    return core.slice(0, res.replacementFrom) + res.replacementText + trailingWs;
  }

  return null;
}

/**
 * Extracts a numeric value for a line when summing multiple selected lines.
 */
function extractLineValueForSum(lineText, settings = DEFAULT_SETTINGS) {
  if (typeof lineText !== 'string' || lineText.length > MAX_LINE_LENGTH) return null;
  const trimmed = lineText.trim();
  if (!trimmed) return null;

  // Skip previous "Итого:" / "Total:" summary lines so re-summing doesn't double-count
  if (/^(?:итого|всего|сумма|total|sum)\s*[:=—-]/i.test(trimmed)) return null;

  // 1. If line ends with "=<number>", take that result
  const eqMatch = SUM_EQ_END_RE.exec(trimmed);
  if (eqMatch) {
    const usedComma = eqMatch[1].includes(',');
    const val = Number(eqMatch[1].replace('−', '-').replace(/[ \u00A0_]/g, '').replace(',', '.'));
    if (Number.isFinite(val)) return { value: val, usedComma };
  }

  // 2. Try evaluating as math expression
  const exprRes = evaluateLinePrefix(trimmed, settings, { allowBareNumber: true });
  if (exprRes && exprRes.ok) {
    return { value: exprRes.value, usedComma: exprRes.usedComma };
  }

  return null;
}

/**
 * Computes the inline ghost preview for the active cursor line without modifying document text.
 * Returns { offset: number, text: string } (line-relative offset) or null.
 */
function computeGhostPreview(lineText, cursorOffset, settings = DEFAULT_SETTINGS) {
  if (!settings || !settings.enabled || settings.ghostPreview === 'off') return null;
  if (typeof lineText !== 'string' || lineText.length === 0 || lineText.length > MAX_LINE_LENGTH) return null;
  if (cursorOffset < 0 || cursorOffset > lineText.length) return null;

  const trigger = settings.trigger || '==';
  const before = lineText.slice(0, cursorOffset);
  const after = lineText.slice(cursorOffset);

  // Never show ghost preview right after a full trigger (e.g. after Ctrl+Z undo back to "153+45==")
  if (trigger && before.endsWith(trigger)) {
    return null;
  }

  // Detect partial trigger typed right before cursor (e.g. "=" in "153+45=|")
  let partialLen = 0;
  for (let len = trigger.length - 1; len >= 1; len--) {
    const sub = trigger.slice(0, len);
    if (before.endsWith(sub)) {
      const prevCh = before[before.length - len - 1] || '';
      if (sub[0] === '=' && (prevCh === '=' || prevCh === '!' || prevCh === '<' || prevCh === '>' || prevCh === '~')) {
        continue;
      }
      partialLen = len;
      break;
    }
  }

  const isCleanTail = /^[ \t\u00A0]*(?:\)+[ \t\u00A0]*)?(?:\|.*)?$/.test(after);

  // Case 1: Partial trigger already typed (e.g. "153+45=|")
  if (partialLen > 0) {
    const prefix = before.slice(0, before.length - partialLen);

    if (isCleanTail) {
      if (trigger.endsWith('=') && after.startsWith('=')) return null;
      const res = evaluateLinePrefix(prefix, settings);
      if (!res || !res.ok) return null;

      let ghostText;
      if (settings.outputMode === 'replace') {
        ghostText = ` → ${res.formattedResult}`;
      } else {
        const alreadyTyped = before.slice(res.replacementFrom);
        if (res.replacementText.startsWith(alreadyTyped)) {
          ghostText = res.replacementText.slice(alreadyTyped.length);
        } else if (partialLen === 1 && before.endsWith('=')) {
          ghostText = res.replacementText.replace(/^[ \t\u00A0]*=/, '');
        } else {
          ghostText = ` → ${res.formattedResult}`;
        }
      }
      if (!ghostText) return null;
      return { offset: cursorOffset, text: ghostText };
    }

    // Outdated result right after '=' ("153+50=|198" -> " → 203" at end of line)
    if (partialLen === 1 && before.endsWith('=')) {
      const staleMatch = STALE_AFTER_EQ_RE.exec(after);
      if (staleMatch) {
        const res = evaluateLinePrefix(prefix, settings);
        if (!res || !res.ok) return null;
        const oldNumNorm = Number(staleMatch[2].replace('−', '-').replace(/[ \u00A0_]/g, '').replace(',', '.'));
        if (Number.isFinite(oldNumNorm) && Math.abs(oldNumNorm - res.value) > 1e-9) {
          return { offset: lineText.length, text: ` → ${res.formattedResult}` };
        }
      }
    }

    return null;
  }

  // Case 2: Typing expression before '=' (e.g. "153+45|")
  if (settings.ghostPreview === 'after-eq') {
    return null;
  }

  if (isCleanTail) {
    const res = evaluateLinePrefix(before, settings);
    // Skip prose ranges like "9-18", "10-15", "2020-2026" until user explicitly types '='
    if (res && res.ok && !res.isTightAscendingRange) {
      let ghostText;
      if (settings.outputMode === 'replace') {
        ghostText = ` → ${res.formattedResult}`;
      } else {
        const alreadyTyped = before.slice(res.replacementFrom);
        if (res.replacementText.startsWith(alreadyTyped)) {
          ghostText = res.replacementText.slice(alreadyTyped.length);
        } else {
          ghostText = res.replacementText;
        }
      }
      if (ghostText) {
        return { offset: cursorOffset, text: ghostText };
      }
    }
  }

  // Editing an existing "expr=oldResult" line (e.g. "253|+45=198" or "153+50=198|" -> " → 298")
  const existingLineMatch = EXISTING_EQ_LINE_RE.exec(lineText);
  if (existingLineMatch && !existingLineMatch[1].endsWith('=')) {
    const exprSide = existingLineMatch[1];
    const res = evaluateLinePrefix(exprSide, settings);
    if (res && res.ok && cursorOffset >= res.exprStartOffset) {
      const oldNumNorm = Number(existingLineMatch[3].replace('−', '-').replace(/[ \u00A0_]/g, '').replace(',', '.'));
      if (Number.isFinite(oldNumNorm) && Math.abs(oldNumNorm - res.value) > 1e-9) {
        return { offset: lineText.length, text: ` → ${res.formattedResult}` };
      }
    }
  }

  return null;
}

/**
 * Computes the line-relative text replacement when the user presses ArrowRight
 * at the very end of the line while a Ghost Preview is currently visible.
 * Returns { fromOffset, toOffset, insertText } or null.
 */
function computeGhostAcceptChange(lineText, cursorOffset, key, settings = DEFAULT_SETTINGS) {
  if (!settings || !settings.enabled || settings.ghostPreview === 'off') return null;
  if (settings.acceptWithRightArrow === false) return null;
  if (key !== 'ArrowRight') return null;
  if (typeof lineText !== 'string' || lineText.length === 0 || lineText.length > MAX_LINE_LENGTH) return null;

  // ArrowRight ONLY accepts at the very end of the line; never blocks horizontal navigation
  if (cursorOffset !== lineText.length) {
    return null;
  }

  // Only accept if Ghost Preview is actually visible right now
  const ghost = computeGhostPreview(lineText, cursorOffset, settings);
  if (!ghost) return null;

  const trigger = settings.trigger || '==';
  const before = lineText;

  // Detect partial trigger before cursor (e.g. "153+45=|")
  let partialLen = 0;
  for (let len = trigger.length - 1; len >= 1; len--) {
    const sub = trigger.slice(0, len);
    if (before.endsWith(sub)) {
      const prevCh = before[before.length - len - 1] || '';
      if (sub[0] === '=' && (prevCh === '=' || prevCh === '!' || prevCh === '<' || prevCh === '>' || prevCh === '~')) {
        continue;
      }
      partialLen = len;
      break;
    }
  }

  if (partialLen > 0) {
    const prefix = before.slice(0, before.length - partialLen);
    const res = evaluateLinePrefix(prefix, settings);
    if (!res || !res.ok) return null;
    return {
      fromOffset: res.replacementFrom,
      toOffset: cursorOffset,
      insertText: res.replacementText,
    };
  }

  const res = evaluateLinePrefix(before, settings);
  if (res && res.ok && !res.isTightAscendingRange) {
    return {
      fromOffset: res.replacementFrom,
      toOffset: cursorOffset,
      insertText: res.replacementText,
    };
  }

  // Outdated calculation line at end of line ("153+50=198|")
  const existingLineMatch = EXISTING_EQ_LINE_RE.exec(lineText);
  if (existingLineMatch && !existingLineMatch[1].endsWith('=')) {
    const exprSide = existingLineMatch[1];
    const existingRes = evaluateLinePrefix(exprSide, settings);
    if (existingRes && existingRes.ok) {
      return {
        fromOffset: existingRes.replacementFrom,
        toOffset: lineText.length,
        insertText: existingRes.replacementText,
      };
    }
  }

  return null;
}

class GhostPreviewWidget extends WidgetType {
  constructor(text) {
    super();
    this.text = text;
  }

  eq(other) {
    return other instanceof GhostPreviewWidget && other.text === this.text;
  }

  toDOM() {
    const span = document.createElement('span');
    span.className = 'calcnote-ghost';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = this.text;
    return span;
  }

  ignoreEvent() {
    return true;
  }
}

function createGhostPreviewExtension(plugin) {
  return ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.decorations = this.buildDecorations(view);
      }

      update(update) {
        if (update.docChanged || update.selectionSet || update.focusChanged) {
          this.decorations = this.buildDecorations(update.view);
        }
      }

      buildDecorations(view) {
        const settings = plugin.settings;
        if (!settings || !settings.enabled || settings.ghostPreview === 'off') {
          return Decoration.none;
        }
        if (!view.hasFocus) {
          return Decoration.none;
        }

        const state = view.state;
        if (state.selection.ranges.length !== 1 || !state.selection.main.empty) {
          return Decoration.none;
        }

        const head = state.selection.main.head;
        if (settings.ignoreCodeAndMath && isProtectedEditorContext(state, head)) {
          return Decoration.none;
        }

        const line = state.doc.lineAt(head);
        if (line.length === 0 || line.length > MAX_LINE_LENGTH) {
          return Decoration.none;
        }
        const cursorOffset = head - line.from;
        const ghost = computeGhostPreview(line.text, cursorOffset, settings);
        if (!ghost) {
          return Decoration.none;
        }

        const decoPos = line.from + ghost.offset;
        const deco = Decoration.widget({
          widget: new GhostPreviewWidget(ghost.text),
          side: 1,
        }).range(decoPos);

        return Decoration.set([deco]);
      }
    },
    {
      decorations: (v) => v.decorations,
    }
  );
}

/**
 * Checks Obsidian's HyperMD / CodeMirror 6 syntax tree to avoid triggering inside
 * code blocks, inline code, frontmatter, or LaTeX math blocks.
 */
function isProtectedEditorContext(state, pos) {
  try {
    const tree = syntaxTree(state);
    const checkPos = Math.max(0, pos - 1);
    let node = tree.resolveInner(checkPos, -1);
    while (node) {
      const name = node.name || '';
      if (name) {
        const parts = name.split('_');
        for (const p of parts) {
          if (
            p === 'inline-code' ||
            p === 'hmd-indented-code' ||
            p === 'math' ||
            p === 'comment' ||
            p === 'hmd-comment' ||
            p === 'frontmatter' ||
            p === 'hmd-frontmatter' ||
            /^(?:HyperMD|hmd)-(?:codeblock|math|frontmatter|comment)(?:-|$)/.test(p) ||
            /CodeBlock|FencedCode|InlineCode|Comment/i.test(p)
          ) {
            return true;
          }
        }
      }
      node = node.parent;
    }
  } catch (_) {
    // Ignore syntaxTree lookup errors
  }
  return false;
}

function isRussianLocale() {
  const loc = (moment && typeof moment.locale === 'function' ? moment.locale() : '') || '';
  return String(loc).toLowerCase().startsWith('ru');
}

const UI_STRINGS = {
  en: {
    cmdEval: 'Evaluate expression on line or in selection',
    cmdSum: 'Sum numbers across selected lines',
    cmdToggle: 'Toggle automatic inline evaluation',
    noticeEnabled: 'Automatic inline evaluation enabled.',
    noticeDisabled: 'Automatic inline evaluation disabled.',
    noticeDivZero: 'Division by zero.',
    noticeLinesEvaluated: (n) => `Evaluated lines: ${n}.`,
    noticeNoExprInSelection: 'No expressions found in selection.',
    noticeNoExprOnLine: 'No expression found on the current line.',
    noticeSelectLines: 'Select lines containing numbers or calculations.',
    noticeNoNumbersInSelection: 'No numbers found in selection.',
    totalLabel: 'Total',
    noticeSumResult: (count, val) => `Sum (${count} lines) = ${val}`,
    introText:
      'Type math expressions right in your note and finish with double equals (==) or press the right arrow key, for example: 153+45== -> 153+45=198. Press Ctrl+Z to undo.',
    setEnabled: 'Automatic evaluation while typing',
    setEnabledDesc: 'Evaluate expressions automatically when you type the trigger in the editor.',
    setGhost: 'Ghost preview',
    setGhostDesc:
      'Show a dimmed answer preview as you type an expression (before typing ==), without modifying the note.',
    ghostTyping: 'While typing and after =',
    ghostAfterEq: 'Only after the first =',
    ghostOff: 'Off',
    setRightArrow: 'Accept preview with right arrow',
    setRightArrowDesc:
      'When a dimmed answer is shown at the end of a line, pressing the right arrow key inserts it into the note.',
    setTrigger: 'Evaluation trigger',
    setTriggerDesc: 'Character sequence at the end of an expression that triggers evaluation (== by default).',
    trigDoubleEq: '== (double equals, recommended)',
    trigTripleEq: '=== (triple equals)',
    trigArrow: '=> (fat arrow)',
    setOutput: 'Output format',
    setOutputDesc: 'Keep the expression before the equals sign or replace it with the result only.',
    outKeep: 'Keep expression: 153+45=198',
    outReplace: 'Result only: 198',
    setSpaces: 'Spaces around equals sign',
    setSpacesDesc: 'In auto mode: 153+45== -> 153+45=198, while 153 + 45 == -> 153 + 45 = 198.',
    spaceAuto: 'Auto (match space before trigger)',
    spaceNone: 'No spaces (153+45=198)',
    spaceAround: 'Spaces (153+45 = 198)',
    setDecimal: 'Decimal separator in result',
    setDecimalDesc: 'In auto mode, uses a comma when the input used a comma (12,5+0,25=12,75), otherwise a dot.',
    decAuto: 'Auto (match input)',
    decDot: 'Always dot (12.75)',
    decComma: 'Always comma (12,75)',
    setMaxDec: 'Maximum decimal places',
    setMaxDecDesc: 'Round fractional results (trailing zeros are trimmed automatically).',
    setThousands: 'Thousands separator in result',
    setThousandsDesc: 'Format large numbers with spaces (for example, 19 500).',
    thouNone: 'None (19500)',
    thouSpace: 'Space (19 500)',
    setSpaceInput: 'Allow spaces in large input numbers',
    setSpaceInputDesc: 'Understand numbers written with spaces such as 35 000 + 4 500== -> 39500.',
    setIgnoreCode: 'Ignore code blocks and LaTeX math',
    setIgnoreCodeDesc: 'Do not trigger inside fenced code blocks, inline code, YAML frontmatter, or $math$.',
    sandboxTitle: 'Quick settings preview',
    sandboxDefault: 'Tickets: 1 200 + 15%',
    sandboxPlaceholder: 'Type a line before ==, e.g. 153+45',
    sandboxDivZero: 'Error: division by zero',
    sandboxNoExpr: 'No expression to evaluate',
    examplesHeading: 'Examples',
    thInput: 'Input',
    thOutput: 'Result',
    thDesc: 'Description',
    examples: (trig) => [
      [`153+45${trig}`, '153+45=198', 'Basic arithmetic (+, -, *, /)'],
      [`100/4${trig}`, '100/4=25', 'Division (/, ÷) and multiplication (*, ×, ·)'],
      [`12.5 * 4${trig}`, '12.5 * 4=50', 'Decimals with dot or comma'],
      [`1000 - 15%${trig}`, '1000 - 15%=850', 'Percentage markups and discounts (+%, -%)'],
      [`20% of 450${trig}`, '20% of 450=90', 'Percentage of a number ("of" / "от" or 450 * 20%)'],
      [`Salary 120 000 - 13%${trig}`, 'Salary 120 000 - 13%=104400', 'Inline after text, lists, and colons'],
      [`2^10 + √144${trig}`, '2^10 + √144=1036', 'Powers (^, **) and roots (√, sqrt)'],
      [`avg(10, 20, 35)${trig}`, 'avg(10, 20, 35)=21.666667', 'Functions: sum, avg, round, min, max, abs, ln, log'],
    ],
  },
  ru: {
    cmdEval: 'Посчитать выражение (на строке или в выделении)',
    cmdSum: 'Сумма чисел по строкам в выделении',
    cmdToggle: 'Включить или выключить автоподсчёт',
    noticeEnabled: 'Автоподсчёт включён.',
    noticeDisabled: 'Автоподсчёт выключен.',
    noticeDivZero: 'Деление на ноль.',
    noticeLinesEvaluated: (n) => `Посчитано строк: ${n}.`,
    noticeNoExprInSelection: 'В выделении не найдено выражений для подсчёта.',
    noticeNoExprOnLine: 'На текущей строке не найдено выражения.',
    noticeSelectLines: 'Выделите строки с числами или расчётами.',
    noticeNoNumbersInSelection: 'В выделении не найдено чисел для суммы.',
    totalLabel: 'Итого',
    noticeSumResult: (count, val) => `Сумма (${count} стр.) = ${val}`,
    introText:
      'Пишите математические выражения прямо в тексте заметки и ставьте в конце двойное равно (==) или нажимайте стрелку вправо (→), например: 153+45== → 153+45=198. Ctrl+Z возвращает исходный текст.',
    setEnabled: 'Автоподсчёт при вводе',
    setEnabledDesc: 'Автоматически вычислять выражение при вводе триггера в редакторе.',
    setGhost: 'Призрачный предпросмотр',
    setGhostDesc:
      'Показывать бледную подсказку с ответом прямо во время набора выражения (до ввода ==), не меняя текст заметки.',
    ghostTyping: 'Во время набора выражения и после =',
    ghostAfterEq: 'Только после первого знака =',
    ghostOff: 'Выключен',
    setRightArrow: 'Подстановка предпросмотра стрелкой вправо',
    setRightArrowDesc:
      'Когда в конце строки показан бледный ответ, нажатие стрелки вправо сразу вставляет его в заметку.',
    setTrigger: 'Триггер вычисления',
    setTriggerDesc: 'Последовательность символов в конце выражения, запускающая подсчёт (по умолчанию ==).',
    trigDoubleEq: '== (двойное равно — рекомендуется)',
    trigTripleEq: '=== (тройное равно)',
    trigArrow: '=> (стрелка)',
    setOutput: 'Формат вывода',
    setOutputDesc: 'Оставлять само выражение перед знаком равно или заменять его только готовым числом.',
    outKeep: 'Оставлять выражение: 153+45=198',
    outReplace: 'Только ответ: 198',
    setSpaces: 'Пробелы вокруг знака равно',
    setSpacesDesc: 'В режиме «Авто»: 153+45== → 153+45=198, а 153 + 45 == → 153 + 45 = 198.',
    spaceAuto: 'Авто (по пробелу перед триггером)',
    spaceNone: 'Без пробелов (153+45=198)',
    spaceAround: 'С пробелами (153+45 = 198)',
    setDecimal: 'Десятичный разделитель в ответе',
    setDecimalDesc:
      'В режиме «Авто» ставится запятая, если в выражении использовалась запятая (12,5+0,25=12,75), иначе точка.',
    decAuto: 'Авто (как во вводе)',
    decDot: 'Всегда точка (12.75)',
    decComma: 'Всегда запятая (12,75)',
    setMaxDec: 'Максимум знаков после запятой',
    setMaxDecDesc: 'Округление дробной части (лишние нули в конце всегда убираются автоматически).',
    setThousands: 'Разделитель тысяч в ответе',
    setThousandsDesc: 'Форматировать большие числа пробелами (например, 19 500).',
    thouNone: 'Без разделителя (19500)',
    thouSpace: 'Пробел (19 500)',
    setSpaceInput: 'Понимать пробелы в больших числах при вводе',
    setSpaceInputDesc: 'Позволяет писать числа вида 35 000 + 4 500== → 39500.',
    setIgnoreCode: 'Игнорировать блоки кода и формулы LaTeX',
    setIgnoreCodeDesc: 'Не срабатывать внутри блоков кода, inline-кода, YAML-свойств и $формул$.',
    sandboxTitle: 'Быстрая проверка настроек',
    sandboxDefault: 'Билеты: 1 200 + 15%',
    sandboxPlaceholder: 'Введите строку перед ==, например: 153+45',
    sandboxDivZero: 'Ошибка: деление на ноль',
    sandboxNoExpr: 'Нет выражения для вычисления',
    examplesHeading: 'Примеры',
    thInput: 'Что пишем',
    thOutput: 'Что получаем',
    thDesc: 'Описание',
    examples: (trig) => [
      [`153+45${trig}`, '153+45=198', 'Базовая арифметика (+, -, *, /)'],
      [`100/4${trig}`, '100/4=25', 'Деление через /, ÷, умножение ×, ·, *'],
      [`12,5 * 4${trig}`, '12,5 * 4=50', 'Дробные числа через запятую и точку'],
      [`1000 - 15%${trig}`, '1000 - 15%=850', 'Прибавление и вычитание процентов (+%, -%)'],
      [`15% от 2400${trig}`, '15% от 2400=360', 'Процент от числа («от» / «of» или 2400 * 15%)'],
      [`Зарплата 120 000 - 13%${trig}`, 'Зарплата 120 000 - 13%=104400', 'Прямо после текста, списков и двоеточий'],
      [`2^10 + √144${trig}`, '2^10 + √144=1036', 'Степени (^, **), корни (√, sqrt, корень)'],
      [`сред(10, 20, 35)${trig}`, 'сред(10, 20, 35)=21.666667', 'Функции: сумма/sum, сред/avg, окр/round, мин, макс'],
    ],
  },
};

function uiText() {
  return isRussianLocale() ? UI_STRINGS.ru : UI_STRINGS.en;
}

class CalcNotePlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    const t = uiText();

    this.registerEditorExtension([
      Prec.highest(
        EditorView.domEventHandlers({
          keydown: (event, view) => {
            return this.handleGhostAcceptKeydown(event, view);
          },
        })
      ),
      Prec.highest(
        EditorView.inputHandler.of((view, from, to, text) => {
          return this.handleEditorInput(view, from, to, text);
        })
      ),
      EditorView.updateListener.of((update) => {
        this.handleMobileOrImeFallback(update);
      }),
      createGhostPreviewExtension(this),
    ]);

    this.addCommand({
      id: 'evaluate-line-or-selection',
      name: t.cmdEval,
      editorCallback: (editor) => this.runEvaluateCommand(editor),
    });

    this.addCommand({
      id: 'sum-selected-lines',
      name: t.cmdSum,
      editorCallback: (editor) => this.runSumSelectionCommand(editor),
    });

    this.addCommand({
      id: 'toggle-auto-evaluation',
      name: t.cmdToggle,
      callback: async () => {
        this.settings.enabled = !this.settings.enabled;
        await this.saveSettings();
        const cur = uiText();
        new Notice(this.settings.enabled ? cur.noticeEnabled : cur.noticeDisabled);
      },
    });

    this.addSettingTab(new CalcNoteSettingTab(this.app, this));
  }

  handleGhostAcceptKeydown(event, view) {
    if (!this.settings.enabled || this.settings.ghostPreview === 'off') return false;
    if (this.settings.acceptWithRightArrow === false) return false;
    if (event.key !== 'ArrowRight') return false;
    if (event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;

    // Never steal ArrowRight from Obsidian's native autocomplete / suggestion popups (supports popout windows)
    const ownerDoc = (view && view.dom && view.dom.ownerDocument) || (typeof document !== 'undefined' ? document : null);
    if (ownerDoc && ownerDoc.querySelector('.suggestion-container')) {
      return false;
    }

    const state = view.state;
    if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;

    const head = state.selection.main.head;
    const line = state.doc.lineAt(head);
    if (head !== line.to || line.length === 0 || line.length > MAX_LINE_LENGTH) return false;

    if (this.settings.ignoreCodeAndMath && isProtectedEditorContext(state, head)) {
      return false;
    }

    const cursorOffset = head - line.from;
    const accept = computeGhostAcceptChange(line.text, cursorOffset, event.key, this.settings);
    if (!accept) return false;

    event.preventDefault();

    const replaceStart = line.from + accept.fromOffset;
    const replaceEnd = line.from + accept.toOffset;
    const newCursor = replaceStart + accept.insertText.length;
    const isolate = isolateHistory ? [isolateHistory.of('full')] : [];

    view.dispatch({
      changes: {
        from: replaceStart,
        to: replaceEnd,
        insert: accept.insertText,
      },
      selection: { anchor: newCursor },
      scrollIntoView: true,
      userEvent: 'calcnote.eval',
      annotations: isolate,
    });

    return true;
  }

  handleEditorInput(view, from, to, text) {
    if (!this.settings.enabled) return false;
    if (from !== to) return false;
    if (view.state.selection.ranges.length !== 1) return false;

    const trigger = this.settings.trigger || '==';
    if (trigger.length < 1) return false;

    const state = view.state;
    const line = state.doc.lineAt(from);
    if (line.length > MAX_LINE_LENGTH) return false;

    let beforeTriggerPos = -1;

    // Case 1: User typed the final character of trigger (e.g. second '=' of '==')
    const lastTriggerChar = trigger.slice(-1);
    const triggerHead = trigger.slice(0, -1);

    if (text === lastTriggerChar) {
      if (from - triggerHead.length < line.from) return false;
      const existingHead = state.doc.sliceString(from - triggerHead.length, from);
      if (existingHead !== triggerHead) return false;
      beforeTriggerPos = from - triggerHead.length;
    } else if (text === trigger) {
      // Case 2: Whole trigger inserted at once (e.g. mobile keyboard / snippet)
      beforeTriggerPos = from;
    } else {
      return false;
    }

    // Avoid triggering in the middle of "===" if char right after cursor is '='
    if (lastTriggerChar === '=' && state.doc.sliceString(from, from + 1) === '=') {
      return false;
    }

    if (this.settings.ignoreCodeAndMath && isProtectedEditorContext(state, beforeTriggerPos)) {
      return false;
    }

    const linePrefix = state.doc.sliceString(line.from, beforeTriggerPos);
    const evalResult = evaluateLinePrefix(linePrefix, this.settings);

    if (!evalResult) {
      return false;
    }

    if (!evalResult.ok) {
      if (evalResult.error === 'div_zero' && this.settings.notifyOnError) {
        new Notice(uiText().noticeDivZero);
      }
      return false;
    }

    const isolate = isolateHistory ? [isolateHistory.of('full')] : [];

    // If cursor was right after '=' in an existing "153+50=|198" at line end, overwrite the old result too
    const afterTriggerInOldDoc = state.doc.sliceString(from, line.to);
    const staleResultMatch = STALE_REPLACE_LEN_RE.exec(afterTriggerInOldDoc);
    const extraReplaceLen = staleResultMatch ? staleResultMatch[0].length : 0;

    // Step 1: Commit raw typed trigger as its own undo history step so Ctrl+Z restores "153+45=="
    view.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor: from + text.length },
      userEvent: 'calcnote.raw',
      annotations: isolate,
    });

    // Step 2: Replace trigger (and any stale trailing result, or expression+trigger in 'replace' mode)
    const replaceStart = line.from + evalResult.replacementFrom;
    const replaceEnd = from + text.length + extraReplaceLen;
    const newCursor = replaceStart + evalResult.replacementText.length;

    view.dispatch({
      changes: {
        from: replaceStart,
        to: replaceEnd,
        insert: evalResult.replacementText,
      },
      selection: { anchor: newCursor },
      scrollIntoView: true,
      userEvent: 'calcnote.eval',
      annotations: isolate,
    });

    return true;
  }

  /**
   * Fallback for mobile keyboards / IME composition where inputHandler may be bypassed.
   * Never triggers on undo, redo, paste, file open, or CalcNote's own transactions.
   */
  handleMobileOrImeFallback(update) {
    if (!this.settings.enabled || !update.docChanged) return;

    let isTypingInput = false;
    let insertedEqChars = 0;
    for (const tr of update.transactions) {
      if (tr.isUserEvent('calcnote') || tr.isUserEvent('undo') || tr.isUserEvent('redo') || tr.isUserEvent('delete')) {
        return;
      }
      if (tr.isUserEvent('input.type')) {
        isTypingInput = true;
        tr.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
          const s = inserted.toString();
          for (let i = 0; i < s.length; i++) {
            if (s[i] === '=') insertedEqChars++;
          }
        });
      }
    }
    if (!isTypingInput) return;

    const state = update.state;
    if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return;

    const trigger = this.settings.trigger || '==';
    const head = state.selection.main.head;
    const line = state.doc.lineAt(head);
    if (line.length > MAX_LINE_LENGTH || head - trigger.length < line.from) return;

    const justBeforeCursor = state.doc.sliceString(head - trigger.length, head);
    if (justBeforeCursor !== trigger) return;

    const beforeTriggerPos = head - trigger.length;
    if (this.settings.ignoreCodeAndMath && isProtectedEditorContext(state, beforeTriggerPos)) {
      return;
    }

    // Only consume trailing "==" if autoPairMarkdown actually inserted extra '=' in this transaction
    let replaceEnd = head;
    if (trigger === '==' && insertedEqChars >= 2 && state.doc.sliceString(head, head + 2) === '==') {
      replaceEnd = head + 2;
    } else if (trigger.endsWith('=') && state.doc.sliceString(head, head + 1) === '=') {
      return;
    }

    const linePrefix = state.doc.sliceString(line.from, beforeTriggerPos);
    const evalResult = evaluateLinePrefix(linePrefix, this.settings);
    if (!evalResult || !evalResult.ok) return;

    const replaceStart = line.from + evalResult.replacementFrom;
    const newCursor = replaceStart + evalResult.replacementText.length;
    const isolate = isolateHistory ? [isolateHistory.of('full')] : [];

    // Schedule microtask so we don't dispatch synchronously inside updateListener
    Promise.resolve().then(() => {
      if (update.view.state !== state) return;
      update.view.dispatch({
        changes: {
          from: replaceStart,
          to: replaceEnd,
          insert: evalResult.replacementText,
        },
        selection: { anchor: newCursor },
        userEvent: 'calcnote.eval',
        annotations: isolate,
      });
    });
  }

  runEvaluateCommand(editor) {
    const t = uiText();
    const selection = editor.getSelection();
    if (selection && selection.length > 0) {
      // Single-line inline selection vs multi-line selection
      if (!selection.includes('\n')) {
        const singleLineUpdated = evaluateCommandLine(selection, this.settings);
        if (singleLineUpdated !== null) {
          editor.replaceSelection(singleLineUpdated);
          return;
        }
      } else {
        const lines = selection.split('\n');
        let changedCount = 0;
        const updated = lines.map((line) => {
          const next = evaluateCommandLine(line, this.settings);
          if (next !== null && next !== line) {
            changedCount++;
            return next;
          }
          return line;
        });
        if (changedCount > 0) {
          editor.replaceSelection(updated.join('\n'));
          new Notice(t.noticeLinesEvaluated(changedCount));
          return;
        }
      }
      new Notice(t.noticeNoExprInSelection);
      return;
    }

    const cursor = editor.getCursor();
    const lineText = editor.getLine(cursor.line);
    const updated = evaluateCommandLine(lineText, this.settings);
    if (updated !== null && updated !== lineText) {
      editor.setLine(cursor.line, updated);
      editor.setCursor({ line: cursor.line, ch: updated.length });
    } else {
      new Notice(t.noticeNoExprOnLine);
    }
  }

  runSumSelectionCommand(editor) {
    const t = uiText();
    const selection = editor.getSelection();
    if (!selection || !selection.trim()) {
      new Notice(t.noticeSelectLines);
      return;
    }

    const lines = selection.split('\n');
    let total = 0;
    let count = 0;
    let anyComma = false;

    for (const line of lines) {
      const item = extractLineValueForSum(line, this.settings);
      if (item !== null) {
        total += item.value;
        count++;
        if (item.usedComma) anyComma = true;
      }
    }

    if (count === 0) {
      new Notice(t.noticeNoNumbersInSelection);
      return;
    }

    const formatted = formatNumber(total, this.settings, anyComma);
    const toPos = editor.getCursor('to');
    const summaryLine = `\n${t.totalLabel}: ${formatted}`;
    editor.replaceRange(summaryLine, toPos);
    new Notice(t.noticeSumResult(count, formatted));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class CalcNoteSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const t = uiText();
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('p', {
      text: t.introText,
    });

    new Setting(containerEl)
      .setName(t.setEnabled)
      .setDesc(t.setEnabledDesc)
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enabled).onChange(async (value) => {
          this.plugin.settings.enabled = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t.setGhost)
      .setDesc(t.setGhostDesc)
      .addDropdown((drop) =>
        drop
          .addOption('typing', t.ghostTyping)
          .addOption('after-eq', t.ghostAfterEq)
          .addOption('off', t.ghostOff)
          .setValue(this.plugin.settings.ghostPreview)
          .onChange(async (value) => {
            this.plugin.settings.ghostPreview = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t.setRightArrow)
      .setDesc(t.setRightArrowDesc)
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.acceptWithRightArrow).onChange(async (value) => {
          this.plugin.settings.acceptWithRightArrow = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t.setTrigger)
      .setDesc(t.setTriggerDesc)
      .addDropdown((drop) =>
        drop
          .addOption('==', t.trigDoubleEq)
          .addOption('===', t.trigTripleEq)
          .addOption('=>', t.trigArrow)
          .setValue(this.plugin.settings.trigger)
          .onChange(async (value) => {
            this.plugin.settings.trigger = value;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    new Setting(containerEl)
      .setName(t.setOutput)
      .setDesc(t.setOutputDesc)
      .addDropdown((drop) =>
        drop
          .addOption('keep', t.outKeep)
          .addOption('replace', t.outReplace)
          .setValue(this.plugin.settings.outputMode)
          .onChange(async (value) => {
            this.plugin.settings.outputMode = value;
            await this.plugin.saveSettings();
            this.updateSandboxPreview();
          })
      );

    new Setting(containerEl)
      .setName(t.setSpaces)
      .setDesc(t.setSpacesDesc)
      .addDropdown((drop) =>
        drop
          .addOption('auto', t.spaceAuto)
          .addOption('none', t.spaceNone)
          .addOption('space', t.spaceAround)
          .setValue(this.plugin.settings.spaceMode)
          .onChange(async (value) => {
            this.plugin.settings.spaceMode = value;
            await this.plugin.saveSettings();
            this.updateSandboxPreview();
          })
      );

    new Setting(containerEl)
      .setName(t.setDecimal)
      .setDesc(t.setDecimalDesc)
      .addDropdown((drop) =>
        drop
          .addOption('auto', t.decAuto)
          .addOption('dot', t.decDot)
          .addOption('comma', t.decComma)
          .setValue(this.plugin.settings.decimalSeparator)
          .onChange(async (value) => {
            this.plugin.settings.decimalSeparator = value;
            await this.plugin.saveSettings();
            this.updateSandboxPreview();
          })
      );

    new Setting(containerEl)
      .setName(t.setMaxDec)
      .setDesc(t.setMaxDecDesc)
      .addSlider((slider) =>
        slider
          .setLimits(0, 12, 1)
          .setValue(this.plugin.settings.maxDecimals)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.maxDecimals = value;
            await this.plugin.saveSettings();
            this.updateSandboxPreview();
          })
      );

    new Setting(containerEl)
      .setName(t.setThousands)
      .setDesc(t.setThousandsDesc)
      .addDropdown((drop) =>
        drop
          .addOption('none', t.thouNone)
          .addOption('space', t.thouSpace)
          .setValue(this.plugin.settings.thousandsSeparator)
          .onChange(async (value) => {
            this.plugin.settings.thousandsSeparator = value;
            await this.plugin.saveSettings();
            this.updateSandboxPreview();
          })
      );

    new Setting(containerEl)
      .setName(t.setSpaceInput)
      .setDesc(t.setSpaceInputDesc)
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.allowSpaceThousandsInput).onChange(async (value) => {
          this.plugin.settings.allowSpaceThousandsInput = value;
          await this.plugin.saveSettings();
          this.updateSandboxPreview();
        })
      );

    new Setting(containerEl)
      .setName(t.setIgnoreCode)
      .setDesc(t.setIgnoreCodeDesc)
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.ignoreCodeAndMath).onChange(async (value) => {
          this.plugin.settings.ignoreCodeAndMath = value;
          await this.plugin.saveSettings();
        })
      );

    // Interactive Sandbox
    const sandbox = containerEl.createDiv({ cls: 'calcnote-sandbox' });
    sandbox.createEl('strong', { text: t.sandboxTitle });
    const row = sandbox.createDiv({ cls: 'calcnote-sandbox-row' });
    this.sandboxInput = row.createEl('input', {
      cls: 'calcnote-sandbox-input',
      attr: {
        type: 'text',
        value: t.sandboxDefault,
        placeholder: t.sandboxPlaceholder,
      },
    });
    this.sandboxOutput = row.createDiv({ cls: 'calcnote-sandbox-output' });
    this.sandboxInput.addEventListener('input', () => this.updateSandboxPreview());
    this.updateSandboxPreview();

    // Cheat sheet table
    new Setting(containerEl).setName(t.examplesHeading).setHeading();
    const table = containerEl.createEl('table', { cls: 'calcnote-examples' });
    const thead = table.createEl('thead').createEl('tr');
    thead.createEl('th', { text: t.thInput });
    thead.createEl('th', { text: t.thOutput });
    thead.createEl('th', { text: t.thDesc });

    const trig = this.plugin.settings.trigger || '==';
    const examples = t.examples(trig);

    const tbody = table.createEl('tbody');
    for (const [inp, out, desc] of examples) {
      const tr = tbody.createEl('tr');
      tr.createEl('td').createEl('code', { text: inp });
      tr.createEl('td').createEl('code', { text: out });
      tr.createEl('td', { text: desc });
    }
  }

  updateSandboxPreview() {
    if (!this.sandboxInput || !this.sandboxOutput) return;
    const t = uiText();
    const raw = this.sandboxInput.value;
    const trig = this.plugin.settings.trigger || '==';
    const prefix = raw.endsWith(trig) ? raw.slice(0, -trig.length) : raw;
    const res = evaluateLinePrefix(prefix, this.plugin.settings);
    if (res && res.ok) {
      this.sandboxOutput.removeClass('is-muted');
      const finalLine = prefix.slice(0, res.replacementFrom) + res.replacementText;
      this.sandboxOutput.setText(finalLine);
    } else if (res && res.error === 'div_zero') {
      this.sandboxOutput.addClass('is-muted');
      this.sandboxOutput.setText(t.sandboxDivZero);
    } else {
      this.sandboxOutput.addClass('is-muted');
      this.sandboxOutput.setText(t.sandboxNoExpr);
    }
  }
}

// Expose pure math/parser helpers for automated testing
CalcNotePlugin.engine = {
  DEFAULT_SETTINGS,
  tokenizeSegment,
  parseAndEvaluateTokens,
  formatNumber,
  evaluateLinePrefix,
  evaluateCommandLine,
  extractLineValueForSum,
  computeGhostPreview,
  computeGhostAcceptChange,
  hasUnclosedInlineMarkup,
};

module.exports = CalcNotePlugin;
