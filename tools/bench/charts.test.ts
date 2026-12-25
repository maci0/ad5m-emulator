import { describe, expect, test } from 'bun:test';
import { chartsHtml, parseResults } from './charts.ts';

const record = (more: Record<string, unknown> = {}) => ({
  bench: 'sha256', area: 'storage', unit: 'ms', n: 1, label: 'M', reason: '', role: 'baseline', revision: '0bcb546', metric: 'time',
  value: 2, samples: [1, 2, 3], machine: 'ad5m-2', load: 0.5, date: '2026-12-25', source: 'native', ...more,
});
const file = (...list: unknown[]) => [{ name: 'a.jsonl', text: list.map((r) => `${typeof r === 'string' ? r : JSON.stringify(r)}\n`).join('') }];
const html = (...list: unknown[]) => chartsHtml(parseResults(file(...list)));
const count = (text: string, what: string) => text.split(what).length - 1;

describe('parseResults', () => {
  test.each([
    ['{', 'no JSON'],
    ['[]', 'no JSON object'],
    [record({ bench: undefined }), '"bench" is missing'],
    [record({ label: 'X' }), '"label" is "X"'],
    [record({ role: 'new' }), '"role" is "new"'],
    [record({ source: 'guess' }), '"source" is "guess"'],
    [record({ n: 0 }), '"n" is 0'],
    [record({ n: 1e12 }), '"n" is 1000000000000'],
    [record({ value: null }), '"value" is null'],
    [record({ value: '2' }), '"value" is "2"'],
    [record({ value: 9 }), 'outside of its samples'],
    [record({ samples: [] }), 'M without samples'],
    [record({ samples: [1, null] }), '"samples" is no list'],
    [record({ load: -1 }), '"load"'],
    [record({ date: '25.12.2026' }), '"date" is 25.12.2026'],
    [record({ label: 'P', samples: [] }), '"reason" is no text or empty'],
    [record({ label: 'N/A', value: null, samples: [] }), '"reason" is no text or empty'],
    [record({ label: 'N/A', reason: '60 s are over' }), 'N/A with a value'],
  ])('%j is refused with its file and line', (bad, why) => {
    const run = () => parseResults(file(record({ n: 10 }), '', bad));
    expect(run).toThrow('a.jsonl:3: ');
    expect(run).toThrow(why);
  });

  test('all bad records are named, and a second value for the same point', () => {
    expect(() => parseResults(file('{', record(), record({ value: 1 }), record({ n: -1 })))).toThrow(/^a\.jsonl:1: [^\n]*\na\.jsonl:3: the same [^\n]* as a\.jsonl:2\na\.jsonl:4: [^\n]*$/);
  });
});

describe('chartsHtml', () => {
  const sweep = [
    record(), record({ n: 10 }), record({ n: 100, label: 'P', reason: 'linear', value: 20, samples: [] }),
    record({ n: 1000, label: 'N/A', reason: 'needs 40 GB', value: null, samples: [] }), record({ n: 1e4 }), record({ n: 1e6 }),
  ];

  test('solid between measured points, dashed to a projection, and a gap where there is no value', () => {
    const page = html(...sweep);
    expect(count(page, '<path class="line" ')).toBe(1);
    expect(count(page, '<path class="line projected" ')).toBe(1);
    expect(count(page, '<path class="none" ')).toBe(1);
    expect(count(page, '<circle class="dot" ')).toBe(4);
    expect(count(page, '<circle class="hollow" ')).toBe(1);
    expect(page).toContain('n = 1000: needs 40 GB');
  });

  test('the axis goes from 10^0 to 10^11 whatever the data', () => {
    const page = html(record(), record({ n: 10 }), record({ n: 1e11 }));
    const x = [...page.matchAll(/<circle class="dot" cx="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(x[0]).toBe(78);
    expect(x[2]).toBe(744);
    expect(x[1]! - x[0]!).toBeCloseTo((744 - 78) / 11, 1);
    expect(page).toContain('font-size="9">11</tspan>');
  });

  test('baseline and candidate share a chart, and the table has the numbers and the change', () => {
    const page = html(record({ role: 'candidate', revision: 'abc', value: 1, samples: [0.9, 1, 1.1] }), record());
    expect(count(page, '<section>')).toBe(1);
    expect(page.indexOf('baseline 0bcb546')).toBeLessThan(page.indexOf('candidate abc'));
    expect(page).toContain('<td>candidate abc</td><td>1</td><td>M</td><td>1</td><td>-50.0 %</td><td>3</td><td>0.9</td><td>1.1</td><td>ad5m-2</td><td>0.5</td>');
    expect(page).toContain('Source: native, machine: ad5m-2, load 0.5, samples per value: 3');
  });

  test('another unit, metric or source is another chart', () => {
    expect(count(html(record(), record({ unit: 's' }), record({ metric: 'memory' }), record({ source: 'browser' })), '<section>')).toBe(4);
  });

  test('values of 0 and below get a linear axis', () => {
    const page = html(record({ value: 0, samples: [-1, 0, 1] }), record({ n: 10 }));
    expect(page).not.toContain('NaN');
    expect(page).not.toContain('Infinity');
  });

  test('names are text, and the page loads nothing', () => {
    const page = html(record({ bench: '<script>x</script>', revision: '"><img>' }), ...sweep.slice(1));
    expect(page).not.toContain('<script');
    expect(page).not.toContain('<img');
    expect(page).not.toMatch(/https?:|src=|url\(|@import/);
  });

  test('the same results give the same page', () => {
    expect(html(...sweep)).toBe(html(...sweep));
  });
});
