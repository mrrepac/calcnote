'use strict';

const assert = require('assert');
const path = require('path');
const Module = require('module');

// Stub Obsidian & CodeMirror built-ins so main.js loads directly in Node
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'obsidian') {
    return {
      Plugin: class {},
      PluginSettingTab: class {},
      Setting: class {},
      Notice: class {},
    };
  }
  if (request === '@codemirror/state') {
    return { Prec: { highest: (x) => x } };
  }
  if (request === '@codemirror/view') {
    return {
      EditorView: {
        domEventHandlers: (h) => h,
        inputHandler: { of: (fn) => fn },
        updateListener: { of: (fn) => fn },
      },
      ViewPlugin: { fromClass: (cls, spec) => ({ cls, spec }) },
      Decoration: {
        none: [],
        set: (arr) => arr,
        widget: (cfg) => ({ range: (pos) => ({ pos, cfg }) }),
      },
      WidgetType: class {},
    };
  }
  if (request === '@codemirror/language') {
    return { syntaxTree: () => ({ resolveInner: () => null }) };
  }
  if (request === '@codemirror/commands') {
    return { isolateHistory: { of: (v) => ({ isolate: v }) } };
  }
  return origLoad.apply(this, arguments);
};

const CalcNotePlugin = require(path.join(__dirname, '..', 'main.js'));
const {
  DEFAULT_SETTINGS,
  evaluateLinePrefix,
  evaluateCommandLine,
  extractLineValueForSum,
  computeGhostPreview,
  computeGhostAcceptChange,
} = CalcNotePlugin.engine;

function simTrigger(fullWithTrigger, customSettings = {}) {
  const settings = Object.assign({}, DEFAULT_SETTINGS, customSettings);
  const trig = settings.trigger || '==';
  assert(fullWithTrigger.endsWith(trig), `Input must end with ${trig}: ${fullWithTrigger}`);
  const prefix = fullWithTrigger.slice(0, -trig.length);
  const res = evaluateLinePrefix(prefix, settings);
  if (!res || !res.ok) return null;
  return prefix.slice(0, res.replacementFrom) + res.replacementText;
}

const positiveCases = [
  ['153+45==', '153+45=198'],
  ['153 + 45 ==', '153 + 45 = 198'],
  ['153 + 45==', '153 + 45=198'],
  ['100-37==', '100-37=63'],
  ['-153+45==', '-153+45=-108'],
  ['12*8==', '12*8=96'],
  ['12×8==', '12×8=96'],
  ['12·8==', '12·8=96'],
  ['100/4==', '100/4=25'],
  ['100÷4==', '100÷4=25'],
  ['14:30 153+45==', '14:30 153+45=198'],
  ['200–50==', '200–50=150'],
  ['200−50==', '200−50=150'],
  ['2^10==', '2^10=1024'],
  ['2**10==', '2**10=1024'],
  ['2^3^2==', '2^3^2=512'],
  ['-2^2==', '-2^2=-4'],
  ['(-2)^2==', '(-2)^2=4'],
  ['2^-3==', '2^-3=0.125'],
  ['17 mod 5==', '17 mod 5=2'],
  ['17 ост 5==', '17 ост 5=2'],
  ['0.1+0.2==', '0.1+0.2=0.3'],
  ['19.99*100==', '19.99*100=1999'],
  ['12,5+0,25==', '12,5+0,25=12,75'],
  ['12,5 * 4==', '12,5 * 4=50'],
  ['.5 + .25==', '.5 + .25=0.75'],
  ['1000 + 15%==', '1000 + 15%=1150'],
  ['1000 - 20%==', '1000 - 20%=800'],
  ['1000 * 15%==', '1000 * 15%=150'],
  ['15% * 1000==', '15% * 1000=150'],
  ['300 / 15%==', '300 / 15%=2000'],
  ['15% от 2400==', '15% от 2400=360'],
  ['12,5% от 800==', '12,5% от 800=100'],
  ['20% of 450==', '20% of 450=90'],
  ['(200 + 300) - 10%==', '(200 + 300) - 10%=450'],
  ['1000 + 10% + 10%==', '1000 + 10% + 10%=1210'],
  ['1000 + (10 + 5)%==', '1000 + (10 + 5)%=1150'],
  ['1000 + (10% + 5%)==', '1000 + (10% + 5%)=1150'],
  ['1000 + 15% от 200==', '1000 + 15% от 200=1030'],
  ['50%==', '50%=0.5'],
  ['50% + 20%==', '50% + 20%=0.7'],
  ['Молоко: 153+45==', 'Молоко: 153+45=198'],
  ['Молоко - 153+45==', 'Молоко - 153+45=198'],
  ['Молоко — 153+45==', 'Молоко — 153+45=198'],
  ['Молоко – 153+45==', 'Молоко – 153+45=198'],
  ['Баланс: -153+45==', 'Баланс: -153+45=-108'],
  ['- 153+45==', '- 153+45=198'],
  ['- -153+45==', '- -153+45=-108'],
  ['  * [ ] 153+45==', '  * [ ] 153+45=198'],
  ['1. 153+45==', '1. 153+45=198'],
  ['2) 153+45==', '2) 153+45=198'],
  ['> 153+45==', '> 153+45=198'],
  ['## Итог 153+45==', '## Итог 153+45=198'],
  ['| Товар | 153+45==', '| Товар | 153+45=198'],
  ['Всего (153+45==', 'Всего (153+45=198'],
  ['((10+5)*2==', '((10+5)*2=30'],
  ['Купил хлеб, 12,5+7,5==', 'Купил хлеб, 12,5+7,5=20'],
  ['10, 20, 30+40==', '10, 20, 30+40=70'],
  ['Пункт 1: 153+45==', 'Пункт 1: 153+45=198'],
  ['12.11.2026 153+45==', '12.11.2026 153+45=198'],
  ['2026 153+45==', '2026 153+45=198'],
  ['153+45=198+10==', '153+45=198+10=208'],
  ['Зарплата 120 000 - 13%==', 'Зарплата 120 000 - 13%=104400'],
  ['35 000 + 4 500==', '35 000 + 4 500=39500'],
  ['15_000 + 5_000==', '15_000 + 5_000=20000'],
  ['150₽ + 45₽==', '150₽ + 45₽=195'],
  ['150 ₽ + 45 ₽==', '150 ₽ + 45 ₽=195'],
  ['$150 + $45==', '$150 + $45=195'],
  ['==важно== 153+45==', '==важно== 153+45=198'],
  ['2(3+4)==', '2(3+4)=14'],
  ['(2+3)(4+5)==', '(2+3)(4+5)=45'],
  ['Вариант 2 (10+5)*3==', 'Вариант 2 (10+5)*3=45'],
  ['√144==', '√144=12'],
  ['2√9==', '2√9=6'],
  ['√(100+44)==', '√(100+44)=12'],
  ['sqrt(144)==', 'sqrt(144)=12'],
  ['корень(144)==', 'корень(144)=12'],
  ['сумма(10, 20, 30)==', 'сумма(10, 20, 30)=60'],
  ['сумма 153+45==', 'сумма 153+45=198'],
  ['сред(10, 20, 30)==', 'сред(10, 20, 30)=20'],
  ['окр(3,14159; 2)==', 'окр(3,14159; 2)=3,14'],
  ['round(3.14159, 2)==', 'round(3.14159, 2)=3.14'],
  ['мин(15; 8; 42)==', 'мин(15; 8; 42)=8'],
  ['макс(15, 8, 42)==', 'макс(15, 8, 42)=42'],
  ['log(1000)==', 'log(1000)=3'],
  ['log2(8)==', 'log2(8)=3'],
  ['sin(30°)==', 'sin(30°)=0.5'],
  ['cos(60°)==', 'cos(60°)=0.5'],
  ['tg(45°)==', 'tg(45°)=1'],
  // Exact 53-bit integer & high-precision decimal tests
  ['0 + 5==', '0 + 5=5'],
  ['0,5 + 0,25==', '0,5 + 0,25=0,75'],
  ['1 000 000 000 000 + 5==', '1 000 000 000 000 + 5=1000000000005'],
  ['9007199254740990 + 1==', '9007199254740990 + 1=9007199254740991'],
  ['123456789012.34 + 0.01==', '123456789012.34 + 0.01=123456789012.35'],
  ['%% черновик %% 153+45==', '%% черновик %% 153+45=198'],
  ['10-15==', '10-15=-5'],
];

let passed = 0;
for (const [input, expected] of positiveCases) {
  const actual = simTrigger(input);
  assert.strictEqual(actual, expected, `Failed on "${input}": got "${actual}", expected "${expected}"`);
  passed++;
}

const negativeCases = [
  '==',
  'привет==',
  '153==',
  '-153==',
  '(2026)==',
  '==2026==',
  '==153+45==',
  'Важно: ==153+45==',
  '`153+45==',
  'a1 + 10 ==',
  '10 !==',
  '10 <==',
  '10 >==',
  '153+45===',
  'https://example.com/2026/11==',
  '[[2026-11-29]]==',
  '12.11.2026==',
  '2026-11-29==',
  '29-11-2026==',
  '29/11/2026==',
  '2026-05==',
  '8-800-555-35-35==',
  '+7-999-123-45-67==',
  '14:30==',
  '100:4==',
  '16:9==',
  '%% 153+45==',
  '10 от 200==',
];

for (const input of negativeCases) {
  const actual = simTrigger(input);
  assert.strictEqual(actual, null, `Should NOT trigger on "${input}", got "${actual}"`);
  passed++;
}

const divZeroRes = evaluateLinePrefix('100/0', DEFAULT_SETTINGS);
assert.deepStrictEqual(divZeroRes, { ok: false, error: 'div_zero' });
passed++;

assert.strictEqual(simTrigger('Молоко: 153+45==', { outputMode: 'replace' }), 'Молоко: 198');
assert.strictEqual(simTrigger('153+45==', { outputMode: 'replace' }), '198');
assert.strictEqual(simTrigger('35 000 + 4 500==', { thousandsSeparator: 'space' }), '35 000 + 4 500=39 500');
assert.strictEqual(simTrigger('10/4==', { decimalSeparator: 'comma' }), '10/4=2,5');
assert.strictEqual(simTrigger('153+45=>', { trigger: '=>' }), '153+45=198');
passed += 5;

assert.strictEqual(evaluateCommandLine('153+50=198', DEFAULT_SETTINGS), '153+50=203');
assert.strictEqual(evaluateCommandLine('Молоко: 153 + 50 = 198', DEFAULT_SETTINGS), 'Молоко: 153 + 50 = 203');
assert.strictEqual(evaluateCommandLine('153+50', DEFAULT_SETTINGS), '153+50=203');
passed += 3;

assert.deepStrictEqual(extractLineValueForSum('Билеты: 1500+500=2000'), { value: 2000, usedComma: false });
assert.deepStrictEqual(extractLineValueForSum('- Молоко 120,50 ₽'), { value: 120.5, usedComma: true });
assert.strictEqual(extractLineValueForSum('Итого: 2120,5'), null);
passed += 3;

{
  const plugin = new CalcNotePlugin();
  plugin.settings = Object.assign({}, DEFAULT_SETTINGS);
  let docText = 'Всего (153+45=)';
  const cursorPos = 'Всего (153+45='.length;
  const history = [docText];

  const mockView = {
    state: {
      selection: { ranges: [{ anchor: cursorPos, head: cursorPos }] },
      doc: {
        lineAt: () => ({ from: 0, to: docText.length, text: docText }),
        sliceString: (a, b) => docText.slice(a, b),
      },
    },
    dispatch: (tr) => {
      const { from, to, insert } = tr.changes;
      docText = docText.slice(0, from) + insert + docText.slice(to);
      history.push(docText);
    },
  };

  const handled = plugin.handleEditorInput(mockView, cursorPos, cursorPos, '=');
  assert.strictEqual(handled, true);
  assert.strictEqual(history[1], 'Всего (153+45==)');
  assert.strictEqual(history[2], 'Всего (153+45=198)');
  passed++;
}

{
  const plugin = new CalcNotePlugin();
  plugin.settings = Object.assign({}, DEFAULT_SETTINGS);
  let docText = '153+50=198';
  const cursorPos = '153+50='.length;
  const history = [docText];

  const mockView = {
    state: {
      selection: { ranges: [{ anchor: cursorPos, head: cursorPos }] },
      doc: {
        lineAt: () => ({ from: 0, to: docText.length, text: docText }),
        sliceString: (a, b) => docText.slice(a, b),
      },
    },
    dispatch: (tr) => {
      const { from, to, insert } = tr.changes;
      docText = docText.slice(0, from) + insert + docText.slice(to);
      history.push(docText);
    },
  };

  const handled = plugin.handleEditorInput(mockView, cursorPos, cursorPos, '=');
  assert.strictEqual(handled, true);
  assert.strictEqual(history[2], '153+50=203');
  passed++;
}

// Ghost Preview tests (seamless pixel-aligned transitions; '¦' marks cursor position)
function ghostAt(markedLine, customSettings = {}) {
  const cursor = markedLine.indexOf('¦');
  assert(cursor >= 0, `Missing cursor '¦' in: ${markedLine}`);
  const line = markedLine.slice(0, cursor) + markedLine.slice(cursor + 1);
  const settings = Object.assign({}, DEFAULT_SETTINGS, customSettings);
  return computeGhostPreview(line, cursor, settings);
}

// 1. Typing expression & first '=' (zero-jump transition: "153+45" + "=198" -> "153+45=" + "198" -> "153+45=198" + null)
assert.deepStrictEqual(ghostAt('153¦'), null);
assert.deepStrictEqual(ghostAt('153+¦'), null);
assert.deepStrictEqual(ghostAt('153+4¦'), { offset: 5, text: '=157' });
assert.deepStrictEqual(ghostAt('153+45¦'), { offset: 6, text: '=198' });
assert.deepStrictEqual(ghostAt('153+45=¦'), { offset: 7, text: '198' });
assert.deepStrictEqual(ghostAt('153+45==¦'), null); // Undone via Ctrl+Z -> no ghost
assert.deepStrictEqual(ghostAt('153+45=198¦'), null); // Already evaluated -> no ghost
assert.deepStrictEqual(ghostAt('153+45=198+10¦'), { offset: 13, text: '=208' });
assert.deepStrictEqual(ghostAt('153+45=198+10=¦'), { offset: 14, text: '208' });
passed += 9;

// 2. With spaces around '='
assert.deepStrictEqual(ghostAt('153 + 45 ¦'), { offset: 9, text: '= 198' });
assert.deepStrictEqual(ghostAt('153 + 45 =¦'), { offset: 10, text: ' 198' });
passed += 2;

// 3. Inside parentheses, tables, and prose
assert.deepStrictEqual(ghostAt('Всего (153+45¦)'), { offset: 13, text: '=198' });
assert.deepStrictEqual(ghostAt('Всего (153+45=¦)'), { offset: 14, text: '198' });
assert.deepStrictEqual(ghostAt('| Молоко | 1000 - 15%¦ |'), { offset: 21, text: '=850' });
assert.deepStrictEqual(ghostAt('10 + 20¦ + 30'), null); // Mid-expression cursor -> no misleading partial preview
passed += 4;

// 4. Editing an outdated calculation ("153+50=198" -> shows " → 203" at end of line)
assert.deepStrictEqual(ghostAt('153+50¦=198'), { offset: 10, text: ' → 203' });
assert.deepStrictEqual(ghostAt('153+50=¦198'), { offset: 10, text: ' → 203' });
assert.deepStrictEqual(ghostAt('253¦+45=198'), { offset: 10, text: ' → 298' });
assert.deepStrictEqual(ghostAt('153+45¦=198'), null); // Up-to-date -> no ghost
assert.deepStrictEqual(ghostAt('Мол¦око — 253+45=198'), null); // Editing prose label, not math -> no ghost
passed += 5;

// 5. Ghost Preview modes ('after-eq', 'off', and outputMode 'replace')
assert.deepStrictEqual(ghostAt('153+45¦', { ghostPreview: 'after-eq' }), null);
assert.deepStrictEqual(ghostAt('153+45=¦', { ghostPreview: 'after-eq' }), { offset: 7, text: '198' });
assert.deepStrictEqual(ghostAt('153+45=¦', { ghostPreview: 'off' }), null);
assert.deepStrictEqual(ghostAt('153+45¦', { outputMode: 'replace' }), { offset: 6, text: ' → 198' });
assert.deepStrictEqual(ghostAt('153+45=¦', { outputMode: 'replace' }), { offset: 7, text: ' → 198' });
passed += 5;

// 6. Accepting Ghost Preview via ArrowRight ONLY (Tab is never intercepted)
function simAcceptKey(markedLine, key, customSettings = {}) {
  const cursor = markedLine.indexOf('¦');
  assert(cursor >= 0, `Missing cursor '¦' in: ${markedLine}`);
  const line = markedLine.slice(0, cursor) + markedLine.slice(cursor + 1);
  const settings = Object.assign({}, DEFAULT_SETTINGS, customSettings);
  const change = computeGhostAcceptChange(line, cursor, key, settings);
  if (!change) return null;
  const newLine = line.slice(0, change.fromOffset) + change.insertText + line.slice(change.toOffset);
  const newCursor = change.fromOffset + change.insertText.length;
  return newLine.slice(0, newCursor) + '¦' + newLine.slice(newCursor);
}

// Tab is never intercepted anywhere
assert.strictEqual(simAcceptKey('153+45¦', 'Tab'), null);
assert.strictEqual(simAcceptKey('153+45=¦', 'Tab'), null);
assert.strictEqual(simAcceptKey('| Молоко | 1000 - 15%¦ |', 'Tab'), null);
passed += 3;

// End of line: ArrowRight accepts visible preview!
assert.strictEqual(simAcceptKey('153+45¦', 'ArrowRight'), '153+45=198¦');
assert.strictEqual(simAcceptKey('153+45=¦', 'ArrowRight'), '153+45=198¦');
assert.strictEqual(simAcceptKey('153 + 45 ¦', 'ArrowRight'), '153 + 45 = 198¦');
assert.strictEqual(simAcceptKey('153 + 45 =¦', 'ArrowRight'), '153 + 45 = 198¦');
assert.strictEqual(simAcceptKey('100-37¦', 'ArrowRight'), '100-37=63¦');
assert.strictEqual(simAcceptKey('Молоко: 153+45¦', 'ArrowRight', { outputMode: 'replace' }), 'Молоко: 198¦');
passed += 6;

// Dates, times, phones, and ascending prose ranges ("9-18", "10-15", "2020-2026") never show ghost or hijack ArrowRight!
assert.strictEqual(ghostAt('2026-11-29¦'), null);
assert.strictEqual(ghostAt('14:30¦'), null);
assert.strictEqual(ghostAt('8-800-555-35-35¦'), null);
assert.strictEqual(ghostAt('Стр. 10-15¦'), null);
assert.strictEqual(ghostAt('Годы 2020-2026¦'), null);
assert.strictEqual(simAcceptKey('Стр. 10-15¦', 'ArrowRight'), null);
// But if user explicitly types '=' after "10-15=", preview & ArrowRight DO work!
assert.deepStrictEqual(ghostAt('10-15=¦'), { offset: 6, text: '-5' });
assert.strictEqual(simAcceptKey('10-15=¦', 'ArrowRight'), '10-15=-5¦');
passed += 8;

// Mid-line cursor: ArrowRight NEVER blocks stepping right!
assert.strictEqual(simAcceptKey('Всего (153+45¦)', 'ArrowRight'), null);
assert.strictEqual(simAcceptKey('| Молоко | 1000 - 15%¦ |', 'ArrowRight'), null);
assert.strictEqual(simAcceptKey('253¦+45=198', 'ArrowRight'), null);
assert.strictEqual(simAcceptKey('153+50=198¦', 'ArrowRight'), '153+50=203¦');
assert.strictEqual(simAcceptKey('153+45=198¦', 'ArrowRight'), null);
assert.strictEqual(simAcceptKey('153+45¦', 'ArrowRight', { acceptWithRightArrow: false }), null);
assert.strictEqual(simAcceptKey('153+45¦', 'ArrowRight', { ghostPreview: 'after-eq' }), null);
assert.strictEqual(simAcceptKey('153+45=¦', 'ArrowRight', { ghostPreview: 'after-eq' }), '153+45=198¦');
passed += 8;

// 7. ReDoS / Huge line (200 KB base64 line) O(1) guard benchmark
{
  const hugeLine = '![](data:image/png;base64,' + 'A'.repeat(200000) + '=12345' + ' '.repeat(500) + 'x)';
  const t0 = Date.now();
  assert.strictEqual(computeGhostPreview(hugeLine, hugeLine.length, DEFAULT_SETTINGS), null);
  assert.strictEqual(evaluateLinePrefix(hugeLine, DEFAULT_SETTINGS), null);
  assert.strictEqual(evaluateCommandLine(hugeLine, DEFAULT_SETTINGS), null);
  const elapsedMs = Date.now() - t0;
  assert(elapsedMs < 20, `Huge line guard too slow: ${elapsedMs}ms`);
  passed++;
}

// 8. Popout window suggestion-container guard & simulated keydown handler
{
  const plugin = new CalcNotePlugin();
  plugin.settings = Object.assign({}, DEFAULT_SETTINGS);
  let docText = '1000 - 15%';
  let cursorPos = docText.length;
  let prevented = false;
  let popupOpen = true;

  const mockView = {
    dom: {
      ownerDocument: {
        querySelector: (sel) => (sel === '.suggestion-container' && popupOpen ? {} : null),
      },
    },
    state: {
      selection: { ranges: [{ anchor: cursorPos, head: cursorPos }], main: { empty: true, head: cursorPos } },
      doc: {
        lineAt: () => ({ from: 0, to: docText.length, length: docText.length, text: docText }),
      },
    },
    dispatch: (tr) => {
      const { from, to, insert } = tr.changes;
      docText = docText.slice(0, from) + insert + docText.slice(to);
      cursorPos = tr.selection.anchor;
    },
  };

  // While suggestion popup is open in popout window -> must NOT intercept ArrowRight
  assert.strictEqual(
    plugin.handleGhostAcceptKeydown({ key: 'ArrowRight', preventDefault: () => { prevented = true; } }, mockView),
    false
  );
  assert.strictEqual(prevented, false);

  // Once popup closes -> ArrowRight accepts!
  popupOpen = false;
  assert.strictEqual(
    plugin.handleGhostAcceptKeydown({ key: 'ArrowRight', preventDefault: () => { prevented = true; } }, mockView),
    true
  );
  assert.strictEqual(prevented, true);
  assert.strictEqual(docText, '1000 - 15%=850');
  assert.strictEqual(cursorPos, '1000 - 15%=850'.length);
  passed += 2;
}

console.log(`ALL ${passed} TESTS PASSED SUCCESSFULLY!`);
