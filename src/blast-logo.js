// The Blast logo in a terminal: the Blast script of the site, the outline of the neon sign, in
// terminal pixels, solid. Of the looks tried (neon, neon with glow, solid) solid read best on dark
// and light terminals. The package ships without the site, so the grids are written out here, '#' a
// pixel the letter covers; test/blast-logo.test.js rasterises the site's outline and fails when they
// differ.
//
// A terminal cell is about twice as high as it is wide, so half a cell is a square pixel: a half
// block (▀) draws the top pixel in the foreground colour and the bottom one in the background colour,
// two pixel rows per line. The letters are the Blast pink of the sign (#ff2e97) at the top, fading
// down towards the sign's pale inside (#ffd9ec), so they read on a dark and on a light terminal.
//
// Only on a terminal: a pipe or a script gets nothing, NO_COLOR and TERM=dumb get the pixels without
// a single escape, a terminal without truecolor one flat pink from its 256 colours. The script comes
// in three widths, the outline rasterised at 76, 56 and 48 columns (LARGE, SMALL, NARROW; the last
// for a terminal pane in an editor), tried in that order; each is as wide as its pixels and shows
// when it fits, and a terminal too narrow for all three (under 47 columns) gets the word.

/** The script at 76 columns, 14 lines: the logo. */
export const LARGE = [
  '..................................................................##......',
  '.................................................................###......',
  '.....................................#...........................###......',
  '..............########.............####.........................##########',
  '...........############...........#####......................#############',
  '.........###############.........#####...................#############....',
  '.......########........#.......#######................############........',
  '......######....##....##......####.##.................##########..........',
  '.....#####.....##....###.....####.##...............###......###......#....',
  '...#####......###...###......###.###..............####.....###......##....',
  '..#####..#...###...###......###.###.....####.....#####.....###.....##.....',
  '..####..##..###..####......###.###....######....######....###.....##......',
  '.###..###...###.#####......######....#######...##..###..####.....##.......',
  '.###.###...###########....######....###.###...##...###.#####...###........',
  '..#####...#######....##..######....###..###..##....########...###.........',
  '...##....######......##..#####....###..###..##....########...###..........',
  '........####........###.####.....###..###..###....########..###...........',
  '........###........####.###....#####.#######.##..####..#######............',
  '.......####.......####..###...#####.#######..#######....#####.............',
  '.......###.......#####.###...########.####....#####.....####..............',
  '......####.....######...############..###......##.........................',
  '......###.....#####.....######.####....#..................................',
  '.....####..#######......#####...##........................................',
  '.....###########..........#...............................................',
  '.....##..#####............................................................',
  '.....##...................................................................',
  '......#...................................................................',
  '..........................................................................',
];

/** The script at 56 columns, for a terminal narrower than the large one. */
export const SMALL = [
  '................................................##.....',
  '................................................##.....',
  '..........######..........###..................########',
  '.......##########.......#####..............##########..',
  '.....######......#.....#####............#########......',
  '....#####..##...##....#####...........#.#######........',
  '...####....##..##....#####...........###....##....#....',
  '..###.....##..##....###.##...###....####...##....##....',
  '.###.##..##.###.....##.##...#####..#####..###...##.....',
  '.##.##..########...#####...##.##..##.###.###...##......',
  '.####..######...#..####...##.##..##..######...##.......',
  '......###......##.###...###.###.##...######.###........',
  '......##......###.##...###.###.###..####.#####.........',
  '.....###.....###.###..##########.#####...####..........',
  '.....##.....####.##..######.###...###.....#............',
  '....###...####...#####.###..##.........................',
  '....##..#####.....###..................................',
  '...########............................................',
  '....#..................................................',
  '.......................................................',
];

/** The script at 48 columns, 8 lines, for a terminal pane narrower than the small one: the narrowest
 * that still reads as the Blast script (44 and 40 did not). */
export const NARROW = [
  '.........................................##....',
  '..........###..........#.................##.##.',
  '.......########......####.............#########',
  '.....######...#.....####...........########....',
  '...#####..#...#....####...........######.......',
  '..####...##..##...#####.........##...###...#...',
  '.###....##..##...#####...###...###...##...#....',
  '.##.##.##.###....####..#####..#.##..##...#.....',
  '.####.########..####..#####..#..#####...##.....',
  '..#...###....##.###..#####..#...#####.###......',
  '.....##.....######..#########..###.#####.......',
  '....###....###.##..########..####..###.........',
  '....##....###..########.##...##.....#..........',
  '...###..####...####.##.........................',
  '...#######......#..............................',
  '...##.##.......................................',
];

/** The Blast pink, #ff2e97: the rim of the sign, the top of the logo, the one accent of every screen. */
export const PINK = [255, 46, 151];
// The sign's pale inside (#ffd9ec), and how far towards it the foot of the logo fades.
const PALE = [255, 217, 236];
const FADE = 0.7;

const WORD = 'Blast';

const mix = (a, b, t) => a.map((c, i) => Math.round(c + (b[i] - c) * t));
const same = (a, b) => Boolean(a && b) && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/** Whether `stream` is a terminal that takes colour. */
export function wantsColor(stream, env = process.env) {
  return Boolean(stream && stream.isTTY) && !env.NO_COLOR && env.TERM !== 'dumb';
}

/** truecolor when the terminal says so (COLORTERM), else the 256 colours every colour terminal has. */
export function colorDepth(env = process.env) {
  return /^(truecolor|24bit)$/i.test(String(env.COLORTERM || '')) ? 'truecolor' : '256';
}

// The xterm 256 colours: 16 to 231 a 6x6x6 cube of these levels, 232 to 255 a grey ramp. The first
// 16 are never used: they are the terminal theme's own and differ per terminal.
const LEVELS = [0, 95, 135, 175, 215, 255];

/** The xterm colour nearest to `rgb`, from the cube or the grey ramp. */
export function nearest256([r, g, b]) {
  const level = (v) => LEVELS.reduce((best, l, i) => (Math.abs(l - v) < Math.abs(LEVELS[best] - v) ? i : best), 0);
  const [ri, gi, bi] = [level(r), level(g), level(b)];
  const step = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const grey = 8 + step * 10;
  const far = ([x, y, z]) => (x - r) ** 2 + (y - g) ** 2 + (z - b) ** 2;
  return far([grey, grey, grey]) < far([LEVELS[ri], LEVELS[gi], LEVELS[bi]]) ? 232 + step : 16 + 36 * ri + 6 * gi + bi;
}

const RESET = '\x1b[0m';

/** The escape for a foreground (38) or background (48) colour, in truecolor or the 256 colours. */
export function sgr(rgb, depth = 'truecolor', ground = 38) {
  return depth === 'truecolor' ? `\x1b[${ground};2;${rgb.join(';')}m` : `\x1b[${ground};5;${nearest256(rgb)}m`;
}

/** The pixels of a grid: rows of RGB or null; lit from the top in truecolor, one pink in 256 colours. */
function pixels(grid, depth) {
  const last = Math.max(1, grid.length - 1);
  return grid.map((row, r) => {
    const rgb = depth === 'truecolor' ? mix(PINK, PALE, (r / last) * FADE) : PINK;
    return [...row].map((cell) => (cell === '#' ? rgb : null));
  });
}

/** Pixels to lines of half blocks; with colour, each colour is set only where it changes. */
function blocks(px, color, depth) {
  const lines = [];
  for (let y = 0; y < px.length; y += 2) {
    const top = px[y];
    const bottom = px[y + 1] || [];
    const end = top.reduce((at, _, x) => (top[x] || bottom[x] ? x + 1 : at), 0);
    let line = '';
    let fg = null;
    let bg = null;
    for (let x = 0; x < end; x += 1) {
      const t = top[x];
      const b = bottom[x];
      // A full block when both pixels are one colour, else the upper half over the lower one.
      const [glyph, wantFg, wantBg] = !t && !b ? [' ', fg, null]
        : same(t, b) ? ['█', t, null]
          : t ? ['▀', t, b || null]
            : ['▄', b, null];
      if (color) {
        if (bg && !wantBg) line += '\x1b[49m';
        if (wantFg && !same(wantFg, fg)) line += sgr(wantFg, depth, 38);
        if (wantBg && !same(wantBg, bg)) line += sgr(wantBg, depth, 48);
        [fg, bg] = [wantFg, wantBg];
      }
      line += glyph;
    }
    lines.push(color ? `${line}${RESET}` : line);
  }
  return lines;
}

/** How many columns a grid takes. */
const widthOf = (grid) => Math.max(...grid.map((row) => row.length));

/** The word in the accent, bold. */
export function accent(text, color, depth = 'truecolor') {
  return color ? `\x1b[1m${sgr(PINK, depth)}${text}${RESET}` : text;
}

const dim = (text, color) => (color ? `\x1b[2m${text}${RESET}` : text);

/**
 * The logo: the large script, or the small one when the large one does not fit in `columns`, or the
 * narrow one when the small one does not, or the word when none does. Lit when `color`, in truecolor or the 256 colours.
 */
export function blastLogo({ color = false, depth = 'truecolor', columns = Infinity, tagline = '' } = {}) {
  const grid = [LARGE, SMALL, NARROW].find((g) => widthOf(g) <= columns);
  // Without colour every pixel is one colour, so two pixels on one cell make a full block.
  const lines = grid ? blocks(pixels(grid, color ? depth : 'flat'), color, depth) : [accent(WORD, color, depth)];
  if (tagline) lines.push(dim(tagline, color));
  return `${lines.join('\n')}\n`;
}

/** The logo for a stream: lit on a colour terminal, plain on a plain one, nothing for a pipe. */
export function logoFor(stream, env = process.env, tagline = '') {
  if (!stream || !stream.isTTY) return '';
  const columns = Number(stream.columns) > 0 ? Number(stream.columns) : 80;
  return `${blastLogo({ color: wantsColor(stream, env), depth: colorDepth(env), columns, tagline })}\n`;
}
