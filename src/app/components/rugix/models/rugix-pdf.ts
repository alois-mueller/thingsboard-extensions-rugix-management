///
/// Rugix management extension for ThingsBoard
///

/**
 * Minimal dependency-free PDF writer for tabular reports (A4 landscape, built-in Helvetica, WinAnsi text).
 * Enough for audit evidence; no images, no custom fonts.
 */
export interface PdfColumn { title: string; width: number; }

export interface PdfTable {
  title: string;
  /** Lines below the title (generation time, summary, ...). */
  info: string[];
  columns: PdfColumn[];
  rows: string[][];
  footer?: string;
}

const W = 842;
const H = 595;
const M = 32;
const ROW_H = 16;
const FONT = 8;

/** Convert to a WinAnsi-safe string: Latin-1 characters stay, typographic characters are mapped, the rest becomes '?'. */
function winAnsi(s: string): string {
  const map: {[c: string]: string} = {'\u2013': '-', '\u2014': '-', '\u2018': '\'', '\u2019': '\'', '\u201c': '"', '\u201d': '"', '\u2026': '...', '\u2192': '->', '\u2022': '*'};
  let out = '';
  for (const c of s) {
    const n = c.charCodeAt(0);
    out += map[c] ?? (n < 0x20 ? ' ' : n > 0xff || c.length > 1 ? '?' : c);
  }
  return out;
}

const esc = (s: string) => s.replace(/[\\()]/g, '\\$&');

/** Rough Helvetica width in points (average glyph 0.52 em, narrow glyphs 0.28, wide 0.8). */
function textWidth(s: string, size: number): number {
  let w = 0;
  for (const c of s) {
    w += /[ijl.,:;'|!()[\]/ ]/.test(c) ? .28 : /[mwMW@]/.test(c) ? .8 : /[A-Z0-9]/.test(c) ? .62 : .52;
  }
  return w * size;
}

function fit(s: string, width: number, size: number): string {
  const t = winAnsi(s);
  if (textWidth(t, size) <= width) { return t; }
  let out = t;
  while (out.length > 1 && textWidth(out + '...', size) > width) { out = out.slice(0, -1); }
  return out + '...';
}

export function buildTablePdf(t: PdfTable): Blob {
  const totalW = t.columns.reduce((a, c) => a + c.width, 0);
  const scale = (W - 2 * M) / totalW;
  const cols = t.columns.map(c => ({...c, width: c.width * scale}));
  const text = (x: number, y: number, s: string, bold = false, size = FONT, gray = 0) =>
    `BT /${bold ? 'F2' : 'F1'} ${size} Tf ${gray} g ${x.toFixed(1)} ${y.toFixed(1)} Td (${esc(s)}) Tj ET\n`;

  const MAX_LINES = 3;
  const wrap = (cell: string, width: number): string[] => {
    const words = winAnsi(cell).split(' ');
    const lines: string[] = [];
    let cur = '';
    for (const w of words) {
      const next = cur ? cur + ' ' + w : w;
      if (cur && textWidth(next, FONT) > width) { lines.push(cur); cur = w; } else { cur = next; }
    }
    lines.push(cur);
    return lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES - 1), fit(lines.slice(MAX_LINES - 1).join(' '), width, FONT)] : lines.map(l => fit(l, width, FONT));
  };
  const laid = t.rows.map(r => r.map((c, ci) => wrap(c, cols[ci].width - 6)));
  const heightOf = (cells: string[][]) => Math.max(...cells.map(c => c.length), 1) * 10 + 6;

  // paginate by row height
  const firstTop = H - M - 24 - t.info.length * 12 - 14;
  const pages: string[][][][] = [[]];
  let room = firstTop - ROW_H - (M + 14);
  for (const cells of laid) {
    const h = heightOf(cells);
    if (h > room && pages[pages.length - 1].length) { pages.push([]); room = H - 2 * M - 14 - ROW_H; }
    pages[pages.length - 1].push(cells);
    room -= h;
  }

  const streams = pages.map((rows, p) => {
    let s = '';
    let y = H - M;
    if (p === 0) {
      s += text(M, y - 10, winAnsi(t.title), true, 16);
      y -= 24;
      for (const line of t.info) { s += text(M, y - 8, fit(line, W - 2 * M, 9), false, 9, .3); y -= 12; }
      y -= 14;
    }
    s += `0.92 g ${M} ${(y - ROW_H + 3).toFixed(1)} ${W - 2 * M} ${ROW_H} re f 0 g\n`;
    let x = M;
    for (const c of cols) { s += text(x + 3, y - 8, fit(c.title, c.width - 6, FONT), true); x += c.width; }
    y -= ROW_H;
    rows.forEach((cells, ri) => {
      const h = heightOf(cells);
      if (ri % 2 === 1) { s += `0.97 g ${M} ${(y - h + 3).toFixed(1)} ${W - 2 * M} ${h} re f 0 g\n`; }
      let cx = M;
      cells.forEach((lines, ci) => { lines.forEach((l, li) => { s += text(cx + 3, y - 8 - li * 10, l); }); cx += cols[ci].width; });
      y -= h;
    });
    s += text(M, M - 14, fit(t.footer || '', W - 2 * M - 80, 7), false, 7, .4);
    s += text(W - M - 60, M - 14, `Page ${p + 1} of ${pages.length}`, false, 7, .4);
    return s;
  });

  // objects: 1 catalog, 2 pages, 3 F1, 4 F2, then (content, page) pairs
  const objs: string[] = [];
  const pageIds = pages.map((_, p) => 6 + p * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map(id => id + ' 0 R').join(' ')}] /Count ${pages.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  streams.forEach((s, p) => {
    objs[5 + p * 2] = `<< /Length ${s.length} >>\nstream\n${s}endstream`;
    objs[6 + p * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${5 + p * 2} 0 R >>`;
  });

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let n = 1; n < objs.length; n++) {
    offsets[n] = out.length;
    out += `${n} 0 obj\n${objs[n]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let n = 1; n < objs.length; n++) { out += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`; }
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  const bytes = new Uint8Array(out.length);
  for (let n = 0; n < out.length; n++) { bytes[n] = out.charCodeAt(n) & 0xff; }
  return new Blob([bytes], {type: 'application/pdf'});
}
