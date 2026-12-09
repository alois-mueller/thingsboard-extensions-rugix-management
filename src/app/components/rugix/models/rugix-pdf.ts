///
/// Rugix management extension for ThingsBoard
///

/**
 * Minimal dependency-free PDF writer for reports (A4, built-in Helvetica, WinAnsi text, vector logo).
 * Enough for audit evidence; no images, no custom fonts.
 */
export interface PdfCellObj { text: string; bad?: boolean; good?: boolean; }
export type PdfCell = string | PdfCellObj;
export interface PdfColumn { title: string; width: number; }

/** One block of a report: a heading with key/value rows and/or a table. */
export interface PdfSection {
  title?: string;
  kv?: { label: string; value: string; bad?: boolean; good?: boolean }[];
  columns?: PdfColumn[];
  rows?: PdfCell[][];
  note?: string;
}

export interface PdfDoc {
  landscape?: boolean;
  title: string;
  info: string[];
  sections: PdfSection[];
  footer?: string;
  copyright?: string;
}

const RED = '0.82 0.10 0.12';
const GREEN = '0.10 0.50 0.22';
const BRAND = '0.886 0.024 0.075';
const M = 36;
const FONT = 8;
const LINE = 10;
/** Table cells wrap up to this many lines (long lists such as capabilities must not be cut off). */
const MAX_CELL_LINES = 40;

/** Logo of Alois Mueller (vector, 227.6 x 51.7), y axis already flipped for PDF. */
const LOGO_W = 227.6;
const LOGO_H = 51.7;
const LOGO_OPS = [
  '124.5 2.9 m 124.5 2.9 l 124.5 2.9 111.6 2.9 111.6 2.9 c 111.6 7 l 119.8 7 l 119.8 7 112.8 12.5 112.4 12.9 c 111.9 13.4 111.6 13.8 111.6 15 c 111.6 16.7 113 18.1 114.8 18.1 c 114.8 18.1 l 114.8 18.1 l 114.8 18.1 126.6 18.1 126.6 18.1 c 126.6 13.9 l 119.8 13.9 l 126.2 8.7 l 127 8.1 127.6 7.2 127.6 6.1 c 127.6 4.4 126.2 3 124.5 3 c f*',
  '102.9 14.4 m 102.5 16.5 100.7 18.1 98.5 18.1 c 90.8 18.1 l 90.8 18.1 90.8 18.1 90.7 18.1 c 88.3 18.1 86.4 16.2 86.3 13.7 c 86.3 13.7 l 86.3 7.6 l 86.3 5.2 88.1 3.1 90.4 2.9 c 90.7 2.9 l 90.7 2.9 98.5 2.9 98.5 2.9 c 98.7 2.9 l 98.7 2.9 96.6 2.9 98.7 2.9 c 100.8 2.9 102.7 4.9 102.9 7.2 c 102.9 7.2 l 102.9 14.4 l h 98.2 9.2 m 98.2 9 l 98.2 9 l 98.2 8 97.3 7.1 96.4 7.1 c 95.5 7.1 96.4 7.1 96.4 7.1 c 92.8 7.1 l 91.8 7.1 91 8 91 9.1 c 91 11.7 l 91 11.7 l 91 11.7 91 11.7 91 11.7 c 91 12.8 91.9 13.6 92.9 13.6 c 93.9 13.6 92.9 13.6 92.9 13.6 c 92.9 13.6 l 92.9 13.6 96.2 13.6 96.2 13.6 c 96.2 13.6 l 97.1 13.6 97.9 12.9 98.1 12 c 98.1 11.6 l 98.1 11.6 98.1 9 98.1 9 c h f',
  '104.5 2.9 5.4 15.1 re f',
  '79.2 2.9 5.4 21.1 re f',
  '71 24 m 52.3 -0.1 l 59.6 -0.1 l 59.6 -0.1 63.3 5 63.3 5 c 72 5 l 72 2.8 l 77.6 2.8 l 77.6 23.9 l 70.9 23.9 l h 72.1 9.3 m 66.6 9.3 l 72.1 16.7 l 72.1 9.3 l h f',
  '128.9 2.9 m 145.3 24 l 150.7 24 l 150.7 13.6 l 158.7 24 l 163.6 24 l 163.6 2.9 l 158.2 2.9 l 158.2 13.9 l 149.7 2.9 l 144.9 2.9 l 144.9 13.8 l 136.3 2.9 l 128.9 2.9 l h f*',
  '205 9 m 207.5 13.4 l 207.1 13.4 206.8 13.4 206.4 13.4 c 206 13.4 205.7 13.4 205.4 13.4 c 205 13.4 204.6 13.2 204.2 13.1 c 203.8 12.9 203.5 12.7 203.2 12.4 c 202.9 12.1 202.7 11.8 202.5 11.5 c 202.4 11.2 202.3 10.9 202.3 10.5 c 202.3 10.3 202.3 10 202.3 9.8 c 202.3 9.6 202.4 9.4 202.6 9.2 c 202.6 9 202.8 8.9 203 8.7 c 203.1 8.6 203.3 8.4 203.5 8.4 c 203.9 8.2 204.2 8.1 204.6 8 c 205.2 7.9 205.8 7.8 206.3 7.8 c 213.9 7.8 l 213.9 3 l 204.8 3 l 203.6 3 202.3 3 201.2 3.5 c 200.6 3.7 200.1 4 199.6 4.4 c 199.1 4.9 198.6 5.4 198.2 6 c 197.7 6.8 197.4 7.6 197.2 8.5 c 197 9.4 197 10.3 197 11.2 c 197 12.1 197.3 13.1 197.7 14 c 198 14.7 198.4 15.4 199 15.9 c 199.4 16.3 199.9 16.7 200.4 17 c 201.1 17.4 201.8 17.7 202.5 17.8 c 203.3 18 204.2 18.1 205 18.1 c 213.6 18.1 l 213.6 13.6 l 211.1 9.1 l 204.7 9.1 l h f*',
  '215.6 2.9 m 215.6 18 l 227.6 18 l 227.6 13.3 l 221.1 13.3 l 221.1 2.9 l 215.6 2.9 l h f*',
  '183.2 2.9 5.4 21.1 re f',
  '165.2 18 m 170.6 18 l 170.6 9.2 l 170.6 9 170.6 8.9 170.6 8.8 c 170.6 8.8 170.6 8.6 170.7 8.5 c 170.7 8.5 170.8 8.3 170.9 8.2 c 171.1 8 171.4 7.9 171.6 7.8 c 171.9 7.8 172.2 7.7 172.4 7.7 c 172.7 7.7 173.1 7.7 173.4 7.7 c 175.9 7.7 l 175.9 18 l 181.3 18 l 181.3 2.9 l 181.3 2.9 170.5 2.9 170.5 2.9 c 169.9 2.9 169.4 2.9 168.8 3 c 168 3.1 167.2 3.4 166.6 3.8 c 166.3 4 166 4.3 165.8 4.6 c 165.6 4.9 165.4 5.3 165.2 5.7 c 165 6.2 165 6.7 165 7.2 c 165 18.1 l h f*',
  '165.2 19.6 5.4 4.4 re f',
  '176.2 19.6 5.4 4.4 re f',
  '104.5 19.6 5.4 4.4 re f',
  '190.2 2.9 5.4 21.1 re f',
  '0 2.9 m 0 24 l 9.4 24 l 21.2 12.8 l 32.9 24 l 42.3 24 l 42.3 2.9 l 32.4 2.9 l 32.4 10.5 l 24.3 2.9 l 18 2.9 l 10 10.5 l 10 2.9 l 0 2.9 l h f*',
  '33.4 34 m 32.6 39.2 29.7 42.6 29 43.7 c 28.3 44.7 26.6 48.9 28.6 50.8 c 28.6 50.8 25.9 51.2 24.9 49.4 c 23.9 47.6 24.4 44.6 24.3 43.3 c 24.3 42 24 41.9 24 41.9 c 24 41.9 21 44.7 20.8 46.6 c 20.6 48.5 20.3 50.4 21.1 51.7 c 21.1 51.7 16.4 51.4 15.7 46.7 c 15.7 46.7 15.7 45.1 16.1 43.9 c 16.4 43 16.9 40.1 16.3 38.9 c 16.3 38.9 14 40.1 14.4 44.6 c 14.4 44.6 11.4 43.7 11.1 39.6 c 10.9 36.4 11.7 37.6 10.7 34.2 c 10.2 32.7 9.4 29 10.1 26.7 c 10.8 24.3 13.4 19.1 22.2 19.8 c 31.1 20.5 34.3 27.2 33.3 33.9 c 21.6 21.3 m 12.3 21.1 11.4 27.1 11.4 29.2 c 11.4 31.3 12.1 33.5 12.7 35 c 13.2 36.5 12.7 39.1 12.7 39.7 c 12.7 40.2 12.7 41.9 13.4 42.4 c 13.4 42.4 13.7 40 14.9 38.9 c 16 37.7 18.5 35.4 18.4 32.4 c 18.4 31.1 17.9 29.9 17.9 29.9 c 17.9 29.9 19.5 30.2 19.2 33.7 c 18.9 37.2 16.7 38.6 16.7 38.6 c 16.7 38.6 18.5 41.2 17.7 44.2 c 16.9 47.2 17.4 48.8 19.6 50.2 c 19.6 50.2 18.8 44.5 22.5 41.1 c 26.2 37.8 27 33.8 26.6 32.1 c 26.2 30.3 24.9 27.5 23.4 26.8 c 23.4 26.8 27.3 27.7 27.9 31.2 c 28.6 35.2 27.6 36.6 26.8 38 c 26 39.5 24.9 40.8 24.9 40.9 c 24.9 41 24.9 40.9 25.3 41.9 c 25.6 42.9 25.1 46.3 25.3 47.4 c 25.5 48.5 26.5 49.4 27.1 49.4 c 27.1 49.4 26.2 46.4 27.6 43.9 c 28.9 41.4 31.2 38.4 31.6 36 c 32 33.7 34.8 21.7 21.6 21.2 c f',
].join(' ');

/** Convert to a WinAnsi-safe string: Latin-1 characters stay, typographic characters are mapped, the rest becomes '?'. */
function winAnsi(s: string): string {
  const map: {[c: string]: string} = {'–': '-', '—': '-', '‘': '\'', '’': '\'', '“': '"', '”': '"', '…': '...', '→': '->', '•': '*'};
  let out = '';
  for (const c of s) {
    const n = c.charCodeAt(0);
    out += map[c] ?? (n < 0x20 ? ' ' : n > 0xff || c.length > 1 ? '?' : c);
  }
  return out;
}

const esc = (s: string) => s.replace(/[\\()]/g, '\\$&');

/** Rough Helvetica width in points (average glyph 0.52 em, narrow glyphs 0.28, wide 0.8). */
function textWidth(s: string, size: number, bold = false): number {
  let w = 0;
  for (const c of s) {
    w += /[ijl.,:;'|!()[\]/ ]/.test(c) ? .28 : /[mwMW@]/.test(c) ? .8 : /[A-Z0-9]/.test(c) ? .62 : .52;
  }
  return w * size * (bold ? 1.06 : 1);
}

function fit(s: string, width: number, size: number, bold = false): string {
  const t = winAnsi(s);
  if (textWidth(t, size, bold) <= width) { return t; }
  let out = t;
  while (out.length > 1 && textWidth(out + '...', size, bold) > width) { out = out.slice(0, -1); }
  return out + '...';
}

/** Wrap to `width` (breaking long words), at most `max` lines. */
function wrap(cell: string, width: number, max: number, bold = false): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const word of winAnsi(cell).split(' ')) {
    let w = word;
    while (textWidth(w, FONT, bold) > width && w.length > 1) {
      let k = w.length - 1;
      while (k > 1 && textWidth(w.slice(0, k), FONT, bold) > width) { k--; }
      if (cur) { lines.push(cur); cur = ''; }
      lines.push(w.slice(0, k));
      w = w.slice(k);
    }
    const next = cur ? cur + ' ' + w : w;
    if (cur && textWidth(next, FONT, bold) > width) { lines.push(cur); cur = w; } else { cur = next; }
  }
  lines.push(cur);
  return lines.length > max ? [...lines.slice(0, max - 1), fit(lines.slice(max - 1).join(' '), width, FONT, bold)] : lines;
}

export function buildPdf(doc: PdfDoc): Blob {
  const W = doc.landscape ? 842 : 595;
  const H = doc.landscape ? 595 : 842;
  const CW = W - 2 * M;
  const pages: string[] = [];
  let s = '';
  let y = 0;
  const text = (x: number, ty: number, str: string, o: {bold?: boolean; size?: number; color?: string} = {}) =>
    `BT /${o.bold ? 'F2' : 'F1'} ${o.size || FONT} Tf ${o.color || '0 0 0'} rg ${x.toFixed(1)} ${ty.toFixed(1)} Td (${esc(str)}) Tj ET\n`;
  const rect = (x: number, ry: number, w: number, h: number, color: string) => `${color} rg ${x.toFixed(1)} ${ry.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re f\n`;
  const logo = (x: number, ly: number, h: number) => {
    const k = h / LOGO_H;
    return `q ${k.toFixed(4)} 0 0 ${k.toFixed(4)} ${x.toFixed(1)} ${ly.toFixed(1)} cm ${BRAND} rg ${LOGO_OPS} Q\n`;
  };

  const newPage = () => {
    if (s) { pages.push(s); }
    s = '';
    if (pages.length === 0) {
      const lh = 26;
      const lw = LOGO_W * lh / LOGO_H;
      s += logo(W - M - lw, H - M - lh + 4, lh);
      s += text(M, H - M - 12, winAnsi(doc.title), {bold: true, size: 18});
      y = H - M - 22;
      for (const line of doc.info) { y -= 12; s += text(M, y, fit(line, CW - lw - 12, 9), {size: 9, color: '0.3 0.3 0.3'}); }
      y -= 8;
      s += rect(M, y, CW, 1.5, BRAND);
      y -= 14;
    } else {
      const lh = 13;
      const lw = LOGO_W * lh / LOGO_H;
      s += logo(W - M - lw, H - M - lh + 6, lh);
      s += text(M, H - M - 4, winAnsi(doc.title), {bold: true, size: 9, color: '0.3 0.3 0.3'});
      s += rect(M, H - M - 12, CW, .75, BRAND);
      y = H - M - 24;
    }
  };
  const ensure = (h: number) => {
    if (h > y - (M + 8)) { newPage(); return true; }
    return false;
  };
  newPage();

  const drawHeader = (columns: PdfColumn[]) => {
    s += rect(M, y - 13, CW, 14, '0.92 0.92 0.92');
    let x = M;
    for (const c of columns) { s += text(x + 4, y - 8, fit(c.title, c.width - 8, FONT, true), {bold: true}); x += c.width; }
    y -= 14;
  };

  for (const sec of doc.sections) {
    ensure((sec.title ? 26 : 0) + 30);
    if (sec.title) {
      y -= 4;
      s += rect(M, y - 13, CW, 15, '0.96 0.96 0.96');
      s += rect(M, y - 13, 3, 15, BRAND);
      s += text(M + 9, y - 8, fit(sec.title.toUpperCase(), CW - 16, 8, true), {bold: true, size: 8, color: '0.25 0.25 0.25'});
      y -= 19;
    }
    if (sec.note) {
      ensure(16);
      s += text(M + 4, y - 8, fit(sec.note, CW - 8, FONT), {color: '0.4 0.4 0.4'});
      y -= 16;
    }
    if (sec.kv?.length) {
      const lw = Math.min(150, CW * .3);
      sec.kv.forEach((r, i) => {
        const tone = r.bad ? RED : r.good ? GREEN : '';
        const lines = wrap(r.value || '-', CW - lw - 12, 4, !!tone);
        const h = lines.length * LINE + 6;
        ensure(h);
        if (i % 2 === 1) { s += rect(M, y - h + 3, CW, h, '0.975 0.975 0.975'); }
        s += text(M + 4, y - 8, fit(r.label, lw - 8, FONT), {color: '0.4 0.4 0.4'});
        lines.forEach((l, li) => { s += text(M + lw + 4, y - 8 - li * LINE, l, tone ? {bold: true, color: tone} : {}); });
        y -= h;
      });
      y -= 6;
    }
    if (sec.columns && sec.rows) {
      const k = CW / sec.columns.reduce((a, c) => a + c.width, 0);
      const cols = sec.columns.map(c => ({...c, width: c.width * k}));
      ensure(14 + 16);
      drawHeader(cols);
      sec.rows.forEach((row, ri) => {
        const cells = row.map((c, ci) => {
          const o = typeof c === 'string' ? {text: c, bad: false, good: false} : {text: c.text, bad: !!c.bad, good: !!c.good};
          const tone = o.bad ? RED : o.good ? GREEN : '';
          return {lines: wrap(o.text || '', cols[ci].width - 8, MAX_CELL_LINES, !!tone), tone};
        });
        const h = Math.max(...cells.map(c => c.lines.length), 1) * LINE + 6;
        if (ensure(h)) { drawHeader(cols); }
        if (ri % 2 === 1) { s += rect(M, y - h + 3, CW, h, '0.975 0.975 0.975'); }
        let x = M;
        cells.forEach((c, ci) => {
          c.lines.forEach((l, li) => { s += text(x + 4, y - 8 - li * LINE, l, c.tone ? {bold: true, color: c.tone} : {}); });
          x += cols[ci].width;
        });
        y -= h;
      });
      y -= 6;
    }
    y -= 4;
  }
  pages.push(s);
  const count = pages.length;
  const streams = pages.map((p, i) => p
    + (doc.copyright ? text(M, M - 25, fit(doc.copyright, CW, 7), {size: 7, color: '0.4 0.4 0.4'}) : '')
    + text(M, M - 14, fit(doc.footer || '', CW - 80, 7), {size: 7, color: '0.4 0.4 0.4'})
    + text(W - M - 56, M - 14, `Page ${i + 1} of ${count}`, {size: 7, color: '0.4 0.4 0.4'}));

  // objects: 1 catalog, 2 pages, 3 F1, 4 F2, then (content, page) pairs
  const objs: string[] = [];
  const pageIds = streams.map((_, p) => 6 + p * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map(id => id + ' 0 R').join(' ')}] /Count ${count} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  streams.forEach((st, p) => {
    objs[5 + p * 2] = `<< /Length ${st.length} >>\nstream\n${st}endstream`;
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
