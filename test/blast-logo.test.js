import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LARGE, SMALL, NARROW, PINK, blastLogo, colorDepth, logoFor, nearest256 } from '../src/blast-logo.js';
import { pathFrom, rasterize } from './blast-script-raster.js';
import { sink } from './helpers.js';

// The Blast logo in a terminal is the Blast script of the site, the neon sign's outline, in
// terminal pixels, solid pink fading down. The CLI ships without the site, so it keeps the grids
// as constants; the first test proves they are that outline. It reads the outline from the file
// BLAST_LOGO_SOURCE names (the site's BLAST_PATH and BLAST_SCRIPT_BOX); the CI of the site sets it,
// and the test fails when that file is missing. Without the variable it is skipped.

const ART = process.env.BLAST_LOGO_SOURCE || '';
const ESC = '\x1b';

/** A terminal: a sink that says it is one, `columns` wide. */
function tty(columns = 100) {
  const s = sink();
  s.isTTY = true;
  s.columns = columns;
  return s;
}

const visible = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');
const widest = (text) => Math.max(...visible(text).split('\n').map((l) => [...l].length));
const lines = (text) => visible(text).split('\n').filter(Boolean);

test('the grids are the Blast script of the site, rasterised at 76, 56 and 48 columns', { skip: !ART && 'BLAST_LOGO_SOURCE is not set' }, () => {
  assert.ok(fs.existsSync(ART), `BLAST_LOGO_SOURCE names ${ART}, which does not exist`);
  const d = pathFrom(ART);
  assert.deepEqual(LARGE, rasterize(d, 76), 'run node test/blast-script-raster.js "$BLAST_LOGO_SOURCE" and paste the 76 column grid');
  assert.deepEqual(SMALL, rasterize(d, 56), 'the same for the 56 column grid');
  assert.deepEqual(NARROW, rasterize(d, 48), 'the same for the 48 column grid');
});

test('the large logo: the script in half blocks, 14 lines, at most 76 columns, the Blast pink at the top fading down', () => {
  assert.equal(LARGE.length % 2, 0, 'two pixel rows per line');
  const lit = blastLogo({ color: true });
  assert.equal(lines(lit).length, LARGE.length / 2);
  assert.ok(widest(lit) <= 76, String(widest(lit)));
  assert.match(lit, /[▀▄█]/);
  assert.match(lit, new RegExp(`\\x1b\\[38;2;${PINK.join(';')}m`), 'the top row is the Blast pink (#ff2e97)');
  const colours = new Set([...lit.matchAll(/\x1b\[[34]8;2;(\d+;\d+;\d+)m/g)].map((m) => m[1]));
  assert.ok(colours.size >= 6, `a fade, not one flat pink: ${colours.size}`);
  for (const line of lit.split('\n').filter(Boolean)) assert.ok(line.endsWith(`${ESC}[0m`), 'every line resets its colour');
  // Without colour the same pixels in blocks, nothing else: both pixels of a cell a full block.
  const plain = blastLogo({ color: false });
  assert.doesNotMatch(plain, /\x1b/);
  const drawn = [];
  for (let r = 0; r < LARGE.length; r += 2) {
    drawn.push([...LARGE[r]].map((t, c) => {
      const b = (LARGE[r + 1] || '')[c] === '#';
      return t === '#' ? (b ? '█' : '▀') : (b ? '▄' : ' ');
    }).join('').trimEnd());
  }
  assert.deepEqual(plain.split('\n').filter(Boolean), drawn);
});

test('a narrow terminal gets the small script, then the word', () => {
  const TRUE = { COLORTERM: 'truecolor' };
  const at = (columns) => visible(logoFor(tty(columns), TRUE));
  const wide = Math.max(...LARGE.map((r) => r.length));
  const narrow = Math.max(...SMALL.map((r) => r.length));
  assert.ok(wide <= 76 && narrow < wide, `${wide} and ${narrow}`);
  const large = visible(blastLogo({ color: true })) + '\n';
  const small = visible(blastLogo({ color: true, columns: wide - 1 })) + '\n';
  assert.equal(at(100), large);
  assert.equal(at(wide), large, 'exactly the width of the large logo');
  assert.notEqual(at(wide - 1), large);
  assert.equal(at(wide - 1), small);
  assert.equal(lines(small).length, SMALL.length / 2);
  assert.equal(at(narrow), small);
  assert.notEqual(at(narrow - 1).trim(), 'Blast', 'below the small script: the narrow one, not yet the word');
  for (const columns of [100, wide, wide - 1, narrow, narrow - 1, 51, 48, 47, 46, 12]) assert.ok(widest(logoFor(tty(columns), {})) <= columns, String(columns));
  // A terminal that does not say its width is taken as 80 columns.
  const unknown = sink();
  unknown.isTTY = true;
  assert.equal(visible(logoFor(unknown, TRUE)), at(100));
});

test('a terminal pane of 51 or 48 columns still gets the script, 8 lines; narrower than the script the word', () => {
  // The owner's VS Code terminal pane was 51 columns wide and got the word: the small script needs
  // 56. The narrow script is the site's outline at 48 columns, the narrowest that still reads as
  // the Blast script (44 and 40 did not); below it the word stays. Like the other two it is as wide
  // as its pixels: the raster's empty right column is trimmed, so it takes 47 columns and fits 47.
  const TRUE = { COLORTERM: 'truecolor' };
  const at = (columns) => visible(logoFor(tty(columns), TRUE));
  const width = Math.max(...NARROW.map((r) => r.length));
  assert.equal(width, 47);
  assert.equal(NARROW.length, 16, '16 pixel rows');
  const narrow = visible(blastLogo({ color: true, columns: 48 })) + '\n';
  assert.equal(lines(narrow).length, 8, '8 lines of half blocks');
  assert.match(narrow, /[▀▄█]/);
  for (const columns of [51, 48, width]) {
    assert.equal(at(columns), narrow, `${columns} columns: the narrow script`);
    assert.ok(widest(at(columns)) <= columns, String(columns));
  }
  assert.equal(at(width - 1).trim(), 'Blast', `${width - 1} columns: the word`);
  // Without colour the same pixels in blocks.
  assert.doesNotMatch(logoFor(tty(51), { NO_COLOR: '1' }), /\x1b/);
  assert.equal(lines(logoFor(tty(51), { NO_COLOR: '1' })).length, 8);
});

test('a pipe gets nothing; NO_COLOR and TERM=dumb get the pixels without a single escape', () => {
  assert.equal(logoFor(sink(), {}), '');
  assert.equal(logoFor(null, {}), '');
  for (const env of [{ NO_COLOR: '1' }, { TERM: 'dumb' }]) {
    const plain = logoFor(tty(), env);
    assert.doesNotMatch(plain, /\x1b/, JSON.stringify(env));
    assert.equal(plain, `${blastLogo({ color: false })}\n`);
  }
  assert.doesNotMatch(logoFor(tty(60), { NO_COLOR: '1' }), /\x1b/);
});

test('a terminal without truecolor gets one flat Blast pink from the 256 colours', () => {
  assert.equal(colorDepth({ COLORTERM: 'truecolor' }), 'truecolor');
  assert.equal(colorDepth({ COLORTERM: '24bit' }), 'truecolor');
  assert.equal(colorDepth({}), '256');
  assert.equal(nearest256([255, 46, 151]), 198, '#ff2e97 is #ff0087 in the 6x6x6 cube');
  assert.equal(nearest256([128, 128, 128]), 244, 'a grey takes the grey ramp');
  const lit = logoFor(tty(), { COLORTERM: '' });
  assert.doesNotMatch(lit, /38;2;|48;2;/, 'no truecolor escape on a 256 colour terminal');
  const used = new Set([...lit.matchAll(/\x1b\[[34]8;5;(\d+)m/g)].map((m) => Number(m[1])));
  assert.deepEqual([...used], [198], 'a fade falls apart into bands in 256 colours: one pink');
});
