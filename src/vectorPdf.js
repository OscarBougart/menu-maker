// vectorPdf.js — "Editable PDF" export.
//
// The regular PDF export photographs each page (html2canvas), so the text
// is part of a picture. This one rebuilds the page from what is on screen:
// every line of text is written as real text in its own font, size and
// colour, ornaments are drawn as vector shapes, and frames/rules as lines.
// The result is sharp at any zoom and opens in Canva with editable text.
//
// Fonts are embedded from Fontsource (static TTF copies of the Google Fonts
// the app uses), fetched on demand and cached for the session.

import { jsPDF, GState } from 'jspdf';
import { svg2pdf } from 'svg2pdf.js';

/* ── Fonts ─────────────────────────────────────────────────────────────── */

const FONT_API = 'https://api.fontsource.org/v1/fonts/';
const metaCache = new Map();   // family id -> Promise<meta | null>
const fileCache = new Map();   // ttf url   -> Promise<base64 | null>

const fontId = (family) => family.trim().toLowerCase().replace(/\s+/g, '-');

const WEIGHT_NAMES = { 100: 'Thin', 200: 'ExtraLight', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'SemiBold', 700: 'Bold', 800: 'ExtraBold', 900: 'Black' };

function fetchMeta(family) {
  const id = fontId(family);
  if (!metaCache.has(id)) {
    metaCache.set(id, fetch(FONT_API + id)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null));
  }
  return metaCache.get(id);
}

function fetchBase64(url) {
  if (!fileCache.has(url)) {
    fileCache.set(url, fetch(url)
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((buf) => {
        if (!buf) return null;
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return btoa(bin);
      })
      .catch(() => null));
  }
  return fileCache.get(url);
}

// Pick the closest weight/style the font actually ships, like a browser would.
function pickVariant(meta, weight, italic) {
  const weights = meta.weights || [400];
  const nearest = weights.reduce((a, b) => (Math.abs(b - weight) < Math.abs(a - weight) ? b : a));
  const style = italic && (meta.styles || []).includes('italic') ? 'italic' : 'normal';
  return { weight: nearest, style };
}

// Registers the font variant with the PDF; returns [fontName, fontStyle]
// to pass to pdf.setFont, or a built-in fallback if it can't be loaded.
async function ensureFont(pdf, registered, family, weight, italic) {
  const want = `${family}|${weight}|${italic}`;
  if (registered.has(want)) return registered.get(want);

  let result = ['times', italic ? (weight >= 600 ? 'bolditalic' : 'italic') : (weight >= 600 ? 'bold' : 'normal')];
  const meta = await fetchMeta(family);
  if (meta) {
    const v = pickVariant(meta, weight, italic);
    const url = `https://cdn.jsdelivr.net/fontsource/fonts/${meta.id}@latest/latin-${v.weight}-${v.style}.ttf`;
    const b64 = await fetchBase64(url);
    if (b64) {
      // PostScript-style name (e.g. CormorantGaramond-LightItalic) so Canva
      // and other apps can recognise the font by name.
      const wName = WEIGHT_NAMES[v.weight] || String(v.weight);
      const suffix = v.style === 'italic' ? (wName === 'Regular' ? 'Italic' : wName + 'Italic') : wName;
      const psName = `${family.replace(/\s+/g, '')}-${suffix}`;
      const file = `${psName}.ttf`;
      try {
        pdf.addFileToVFS(file, b64);
        pdf.addFont(file, psName, 'normal');
        result = [psName, 'normal'];
      } catch { /* keep the fallback */ }
    }
  }
  registered.set(want, result);
  return result;
}

/* ── Helpers ───────────────────────────────────────────────────────────── */

function parseColor(str) {
  const m = /rgba?\(([^)]+)\)/.exec(str || '');
  if (!m) return null;
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
  return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
}

// Opacity of an element including all its ancestors up to the sheet.
function inheritedOpacity(el, sheet) {
  let o = 1;
  for (let n = el; n && n !== sheet.parentElement; n = n.parentElement) {
    o *= parseFloat(getComputedStyle(n).opacity) || 0;
  }
  return o;
}

const measureCtx = document.createElement('canvas').getContext('2d');
// Ascent as a fraction of font size — what the browser uses to place the
// glyph box, so we can turn a character's box back into its baseline.
function ascentRatio(cs) {
  measureCtx.font = `${cs.fontStyle} ${cs.fontWeight} 100px ${cs.fontFamily}`;
  const m = measureCtx.measureText('Hg');
  return (m.fontBoundingBoxAscent ?? 80) / 100;
}

function transformChar(ch, tt, prev) {
  if (tt === 'uppercase') return ch.toUpperCase();
  if (tt === 'lowercase') return ch.toLowerCase();
  if (tt === 'capitalize' && (!prev || /\s/.test(prev))) return ch.toUpperCase();
  return ch;
}

const isSkippable = (el) => !!el.closest('svg, .sel-box, .sel-handle');

/* ── Page builder ──────────────────────────────────────────────────────── */

async function drawSheet(pdf, sheet, pageW, pageH, registered) {
  const sr = sheet.getBoundingClientRect();
  const screenPerCss = sr.width / sheet.offsetWidth;       // zoom of the preview
  const mmPerScreen = pageW / sr.width;
  const X = (x) => (x - sr.left) * mmPerScreen;
  const Y = (y) => (y - sr.top) * mmPerScreen;
  const inside = (r) => r.right > sr.left && r.left < sr.right && r.bottom > sr.top && r.top < sr.bottom;

  const setAlpha = (a) => pdf.setGState(new GState({ opacity: a, 'stroke-opacity': a }));
  const stroke = (c, a, w) => {
    pdf.setDrawColor(c.r, c.g, c.b);
    pdf.setLineWidth(w);
    setAlpha(Math.max(0, Math.min(1, a * c.a)));
  };

  const sheetCs = getComputedStyle(sheet);
  const accent = parseColor(getComputedStyle(sheet).color);
  const accentVar = sheetCs.getPropertyValue('--m-accent').trim();

  // Background
  const bg = parseColor(sheetCs.backgroundColor);
  if (bg && bg.a > 0) {
    setAlpha(1);
    pdf.setFillColor(bg.r, bg.g, bg.b);
    pdf.rect(0, 0, pageW, pageH, 'F');
  }

  // Inner frame (drawn with ::before in CSS)
  const before = getComputedStyle(sheet, '::before');
  if (before.content !== 'none' && before.display !== 'none' && parseFloat(before.borderTopWidth) > 0) {
    const c = parseColor(before.borderTopColor);
    if (c) {
      const t = parseFloat(before.top) * screenPerCss * mmPerScreen;
      const l = parseFloat(before.left) * screenPerCss * mmPerScreen;
      stroke(c, parseFloat(before.opacity), parseFloat(before.borderTopWidth) * screenPerCss * mmPerScreen);
      pdf.rect(l, t, pageW - 2 * l, pageH - 2 * t, 'S');
    }
  }

  // Element borders (e.g. the rule above the footer)
  for (const el of sheet.querySelectorAll('*')) {
    if (isSkippable(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (!inside(r)) continue;
    const op = inheritedOpacity(el, sheet);
    for (const side of ['Top', 'Bottom', 'Left', 'Right']) {
      const w = parseFloat(cs[`border${side}Width`]);
      if (!(w > 0) || cs[`border${side}Style`] !== 'solid') continue;
      const c = parseColor(cs[`border${side}Color`]);
      if (!c || c.a === 0) continue;
      const lw = w * (r.width / (el.offsetWidth || r.width)) * mmPerScreen;
      stroke(c, op, lw);
      if (side === 'Top') pdf.line(X(r.left), Y(r.top), X(r.right), Y(r.top));
      if (side === 'Bottom') pdf.line(X(r.left), Y(r.bottom), X(r.right), Y(r.bottom));
      if (side === 'Left') pdf.line(X(r.left), Y(r.top), X(r.left), Y(r.bottom));
      if (side === 'Right') pdf.line(X(r.right), Y(r.top), X(r.right), Y(r.bottom));
    }
  }

  // Fading rules beside the cover ornament (CSS ::before/::after gradients)
  const lineColor = parseColor(accentVar.startsWith('#') ? hexToRgb(accentVar) : accentVar) || accent;
  for (const div of sheet.querySelectorAll('.m-divider')) {
    const r = div.getBoundingClientRect();
    if (!inside(r) || r.width === 0) continue;
    const mid = div.firstElementChild?.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(div).columnGap) * (r.width / (div.offsetWidth || r.width)) || 0;
    const y = Y(r.top + r.height / 2);
    const op = 0.35 * inheritedOpacity(div, sheet);
    stroke(lineColor, op, 0.2);
    if (mid && mid.width > 0) {
      pdf.line(X(r.left), y, X(mid.left - gap), y);
      pdf.line(X(mid.right + gap), y, X(r.right), y);
    } else {
      pdf.line(X(r.left), y, X(r.right), y);
    }
  }
  for (const col of sheet.querySelectorAll('.menu-col-divider')) {
    const r = col.getBoundingClientRect();
    if (!inside(r)) continue;
    stroke(lineColor, 0.25, 0.2);
    pdf.line(X(r.left + r.width / 2), Y(r.top), X(r.left + r.width / 2), Y(r.bottom));
  }

  // Ornaments (SVG → vector paths)
  const holder = document.createElement('div');
  holder.style.cssText = 'position:fixed;left:-10000px;top:0;width:0;height:0;overflow:hidden';
  document.body.appendChild(holder);
  try {
    for (const svg of sheet.querySelectorAll('svg')) {
      if (svg.parentElement.closest('svg')) continue;
      const cs = getComputedStyle(svg);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = svg.getBoundingClientRect();
      if (!inside(r) || r.width === 0 || r.height === 0) continue;
      const color = cs.color;
      const vb = (svg.getAttribute('viewBox') || `0 0 ${r.width} ${r.height}`).split(/[\s,]+/).map(Number);
      const clone = svg.cloneNode(true);
      clone.removeAttribute('style');
      clone.removeAttribute('class');
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.setAttribute('width', r.width);
      clone.setAttribute('height', r.height);
      clone.querySelectorAll('*').forEach((n) => {
        for (const attr of ['fill', 'stroke']) {
          if (n.getAttribute(attr) === 'currentColor') n.setAttribute(attr, color);
        }
      });
      // Mirror/rotate corners the way CSS does (transform about the centre).
      const m = cs.transform && cs.transform !== 'none' ? new DOMMatrix(cs.transform) : null;
      if (m && (m.a !== 1 || m.d !== 1 || m.b !== 0 || m.c !== 0)) {
        const sx = Math.hypot(m.a, m.b) || 1;
        const [a, b, c, d] = [m.a / sx, m.b / sx, m.c / sx, m.d / sx];
        const cx = vb[0] + vb[2] / 2, cy = vb[1] + vb[3] / 2;
        const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        g.setAttribute('transform', `translate(${cx} ${cy}) matrix(${a} ${b} ${c} ${d} 0 0) translate(${-cx} ${-cy})`);
        while (clone.firstChild) g.appendChild(clone.firstChild);
        clone.appendChild(g);
      }
      holder.appendChild(clone);
      setAlpha(inheritedOpacity(svg, sheet));
      await svg2pdf(clone, pdf, { x: X(r.left), y: Y(r.top), width: r.width * mmPerScreen, height: r.height * mmPerScreen });
      holder.removeChild(clone);
    }
  } finally {
    document.body.removeChild(holder);
  }

  // Text — one PDF text object per rendered line, so Canva gets one
  // editable text box per line, in the right font, size and colour.
  const walker = document.createTreeWalker(sheet, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || isSkippable(el) || !node.data.trim()) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;

    // The decorative ✦ isn't in the text fonts — draw it as a small star.
    if (el.classList.contains('m-orn')) {
      const r = el.getBoundingClientRect();
      const c = parseColor(cs.color);
      if (c && inside(r)) {
        const fs = parseFloat(cs.fontSize) * (r.height / (el.offsetHeight || r.height)) * mmPerScreen * 0.45;
        drawStar(pdf, X(r.left + r.width / 2), Y(r.top + r.height / 2), fs, c, inheritedOpacity(el, sheet), setAlpha);
      }
      continue;
    }

    // Group the characters into the lines the browser actually laid out.
    const lines = [];
    let cur = null;
    const text = node.data;
    for (let i = 0; i < text.length; i++) {
      let len = 1;
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) len = 2;
      range.setStart(node, i);
      range.setEnd(node, i + len);
      const rects = range.getClientRects();
      const ch = text.slice(i, i + len);
      i += len - 1;
      if (!rects.length) continue;
      const r = rects[0];
      if (/\s/.test(ch) && r.width === 0) continue;
      if (!inside(r)) continue;
      if (!cur || Math.abs(r.top - cur.top) > r.height * 0.5) {
        cur = { top: r.top, left: r.left, right: r.right, chars: '' };
        lines.push(cur);
      }
      cur.left = Math.min(cur.left, r.left);
      cur.right = Math.max(cur.right, r.right);
      cur.chars += /\s/.test(ch) ? ' ' : transformChar(ch, cs.textTransform, cur.chars.slice(-1));
    }
    if (!lines.length) continue;

    const scale = el.offsetWidth ? el.getBoundingClientRect().width / el.offsetWidth : screenPerCss;
    const fsScreen = parseFloat(cs.fontSize) * scale;
    const fsPt = fsScreen * mmPerScreen * (72 / 25.4);
    const charSpace = (parseFloat(cs.letterSpacing) || 0) * scale * mmPerScreen;
    const asc = ascentRatio(cs) * fsScreen;
    const c = parseColor(cs.color) || { r: 0, g: 0, b: 0, a: 1 };
    const family = cs.fontFamily.split(',')[0].replace(/["']/g, '').trim();
    const weight = parseInt(cs.fontWeight, 10) || 400;
    const italic = cs.fontStyle === 'italic' || cs.fontStyle.startsWith('oblique');
    const [fontName, fontStyle] = await ensureFont(pdf, registered, family, weight, italic);
    const align = cs.textAlign;

    pdf.setFont(fontName, fontStyle);
    pdf.setFontSize(fsPt);
    pdf.setTextColor(c.r, c.g, c.b);
    setAlpha(Math.max(0, Math.min(1, c.a * inheritedOpacity(el, sheet))));

    for (const line of lines) {
      const str = line.chars.trim();
      if (!str) continue;
      // Our font metrics differ slightly from the browser's (kerning), so
      // anchor each line at the side it's aligned to instead of always left.
      const w = pdf.getTextWidth(str) + charSpace * str.length;
      const left = X(line.left);
      const right = X(line.right);
      let x = left;
      if (align === 'center' || align === '-webkit-center') x = (left + right) / 2 - w / 2;
      else if (align === 'right' || align === 'end') x = right - w;
      pdf.text(str, x, Y(line.top + asc), { baseline: 'alphabetic', charSpace });
    }
  }
  setAlpha(1);
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((x) => x + x).join('') : h.slice(0, 6);
  const n = parseInt(full, 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

function drawStar(pdf, cx, cy, r, c, opacity, setAlpha) {
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const rad = i % 2 === 0 ? r : r * 0.3;
    const ang = (Math.PI / 4) * i - Math.PI / 2;
    pts.push([cx + rad * Math.cos(ang), cy + rad * Math.sin(ang)]);
  }
  const segs = pts.slice(1).map((p, i) => [p[0] - pts[i][0], p[1] - pts[i][1]]);
  pdf.setFillColor(c.r, c.g, c.b);
  setAlpha(opacity * c.a);
  pdf.lines(segs, pts[0][0], pts[0][1], [1, 1], 'F', true);
}

/* ── Public entry point ────────────────────────────────────────────────── */

// `sheets` are the .menu-sheet elements in page order.
export async function exportEditablePdf(sheets, filename) {
  // Make sure any text being edited is saved and nothing is mid-animation.
  document.activeElement?.blur?.();
  await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const pageOf = (sheet) => {
    const landscape = sheet.offsetWidth > sheet.offsetHeight;
    const a6 = Math.max(sheet.offsetWidth, sheet.offsetHeight) < 400;
    const [w, h] = a6 ? [105, 148] : [148, 210];
    return landscape ? { w: h, h: w, o: 'landscape', f: a6 ? 'a6' : 'a5' } : { w, h, o: 'portrait', f: a6 ? 'a6' : 'a5' };
  };

  const first = pageOf(sheets[0]);
  const pdf = new jsPDF({ orientation: first.o, unit: 'mm', format: first.f, compress: true, putOnlyUsedFonts: true });
  const registered = new Map();
  for (let i = 0; i < sheets.length; i++) {
    const p = pageOf(sheets[i]);
    if (i > 0) pdf.addPage(p.f, p.o);
    await drawSheet(pdf, sheets[i], p.w, p.h, registered);
  }
  pdf.save(filename);
}
