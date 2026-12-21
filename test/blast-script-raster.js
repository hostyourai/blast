// The Blast script, the outline of the logo (the site's BLAST_PATH), turned into a grid of terminal
// pixels: '#' where the letter covers at least THRESHOLD of the pixel. Used by test/blast-logo.test.js
// to prove the grids in src/blast-logo.js are this outline; run it to print them again after the
// outline changes, with the file that holds BLAST_PATH:
//
//   node test/blast-script-raster.js "$BLAST_LOGO_SOURCE"
//
// The outline is drawn as the site draws it: leaning 7 degrees around (300, 170), in the box
// BLAST_SCRIPT_BOX (18 29 621 238). A pixel is square: one column wide, half a line high.

import fs from 'node:fs';

export const THRESHOLD = 0.35;
const BOX = [18, 29, 621, 238];
const TILT = { deg: -7, x: 300, y: 170 };
const SAMPLES = 5;

/** BLAST_PATH from the site's source file that defines it. */
export function pathFrom(file) {
  return fs.readFileSync(file, 'utf8').match(/BLAST_PATH = '([^']+)'/)[1];
}

/** The outline as closed polygons: M, L, H, V, Q and Z, the curves in ten steps. */
function polygons(d) {
  const toks = d.match(/[MLHVQZ]|-?\d*\.?\d+/g);
  const polys = [];
  let cur = null;
  let x = 0;
  let y = 0;
  let cmd = null;
  let i = 0;
  const num = () => Number(toks[i++]);
  while (i < toks.length) {
    if (/[A-Z]/.test(toks[i])) cmd = toks[i++];
    else if (cmd === 'M') cmd = 'L';
    if (cmd === 'M') {
      x = num();
      y = num();
      cur = [[x, y]];
      polys.push(cur);
    } else if (cmd === 'L') {
      x = num();
      y = num();
      cur.push([x, y]);
    } else if (cmd === 'H') {
      x = num();
      cur.push([x, y]);
    } else if (cmd === 'V') {
      y = num();
      cur.push([x, y]);
    } else if (cmd === 'Q') {
      const cx = num();
      const cy = num();
      const ex = num();
      const ey = num();
      for (let s = 1; s <= 10; s += 1) {
        const t = s / 10;
        const u = 1 - t;
        cur.push([u * u * x + 2 * u * t * cx + t * t * ex, u * u * y + 2 * u * t * cy + t * t * ey]);
      }
      x = ex;
      y = ey;
    } else if (cmd === 'Z') {
      cur.push([...cur[0]]);
      cmd = null;
    }
  }
  const r = (TILT.deg * Math.PI) / 180;
  const [c, s] = [Math.cos(r), Math.sin(r)];
  return polys.map((p) => p.map(([px, py]) => [TILT.x + (px - TILT.x) * c - (py - TILT.y) * s, TILT.y + (px - TILT.x) * s + (py - TILT.y) * c]));
}

/** Nonzero winding, as an SVG fills a path. */
function inside(polys, px, py) {
  let w = 0;
  for (const p of polys) {
    for (let k = 0; k < p.length - 1; k += 1) {
      const [x1, y1] = p[k];
      const [x2, y2] = p[k + 1];
      const side = (x2 - x1) * (py - y1) - (px - x1) * (y2 - y1);
      if (y1 <= py) { if (y2 > py && side > 0) w += 1; } else if (y2 <= py && side < 0) w -= 1;
    }
  }
  return w !== 0;
}

/** The grid `columns` pixels wide, without empty pixel rows above and below (kept an even number). */
export function rasterize(d, columns) {
  const polys = polygons(d);
  const [bx, by, bw, bh] = BOX;
  const unit = bw / columns;
  const rows = Math.ceil(bh / unit);
  const grid = [];
  for (let r = 0; r < rows; r += 1) {
    let line = '';
    for (let c = 0; c < columns; c += 1) {
      let n = 0;
      for (let a = 0; a < SAMPLES; a += 1) {
        for (let b = 0; b < SAMPLES; b += 1) {
          if (inside(polys, bx + (c + (a + 0.5) / SAMPLES) * unit, by + (r + (b + 0.5) / SAMPLES) * unit)) n += 1;
        }
      }
      line += n / (SAMPLES * SAMPLES) >= THRESHOLD ? '#' : '.';
    }
    grid.push(line);
  }
  while (grid.length && !grid[0].includes('#')) grid.shift();
  while (grid.length && !grid[grid.length - 1].includes('#')) grid.pop();
  if (grid.length % 2) grid.push('.'.repeat(columns));
  const right = Math.max(...grid.map((l) => l.lastIndexOf('#'))) + 1;
  return grid.map((l) => l.slice(0, right));
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const d = pathFrom(process.argv[2]);
  for (const columns of [76, 56, 48]) {
    console.log(`// ${columns} columns`);
    console.log(rasterize(d, columns).map((l) => `  '${l}',`).join('\n'));
  }
}
