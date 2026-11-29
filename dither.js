// Six-colour optical dither for Desmos.
//
// 1. Each pixel is matched to the palette in CIELAB (perceptual distance).
// 2. Several dither methods are tried. Each result is scored by how closely
//    its *blurred* linear-light version matches the blurred photo, because the
//    eye averages neighbouring dots and adds light linearly, not in gamma space.
// 3. The best-scoring result is kept. Rows of identical cells are merged into
//    rectangles so the Desmos export stays small.

// Desmos' own colour presets, in swatch order (red, blue, green, orange, purple, black).
// Index 6 is paper white: the dither uses it for light areas, and the Desmos
// export skips it so those areas stay blank (the background shows through).
const PAPER_INDEX = 6;
const PALETTE_HEX = ['#c74440', '#2d70b3', '#388c46', '#fa7e19', '#6042a6', '#000000', '#ffffff'];
const PALETTE_NAME = ['Red', 'Blue', 'Green', 'Orange', 'Purple', 'Black', 'Paper (blank)'];

function hexToRgb(h) {
  return [1, 3, 5].map(i => parseInt(h.substr(i, 2), 16));
}

function srgbToLinear(c) {
  c /= 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToLab(r, g, b) {
  const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
  const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  const f = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function gaussBlur(src, w, h, sigma) {
  const r = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); s += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let a = 0;
      for (let j = -r; j <= r; j++) {
        const xx = Math.min(w - 1, Math.max(0, x + j));
        a += k[j + r] * src[y * w + xx];
      }
      tmp[y * w + x] = a;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let a = 0;
      for (let j = -r; j <= r; j++) {
        const yy = Math.min(h - 1, Math.max(0, y + j));
        a += k[j + r] * tmp[yy * w + x];
      }
      out[y * w + x] = a;
    }
  }
  return out;
}

// Opponent-colour model (S-CIELAB idea): the eye resolves brightness much
// more finely than colour, so luminance is compared at a fine blur and the
// two colour-opponent channels at a coarse blur with lower weight.
const OPP = { sL: 1.0, sC: 2.5, wC: 0.5 };
function toOpponent(r, g, b) { return [0.2126 * r + 0.7152 * g + 0.0722 * b, r - g, 0.5 * (r + g) - b]; }
function opponentPlanes(lin, n) {
  const P = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    const o = toOpponent(lin[3 * i], lin[3 * i + 1], lin[3 * i + 2]);
    P[0][i] = o[0]; P[1][i] = o[1]; P[2][i] = o[2];
  }
  return P;
}
function opponentError(srcLin, outLin, w, h) {
  const n = w * h;
  const S = opponentPlanes(srcLin, n), O = opponentPlanes(outLin, n);
  let e = 0;
  for (let c = 0; c < 3; c++) {
    const sig = c === 0 ? OPP.sL : OPP.sC, wt = c === 0 ? 1 : OPP.wC;
    const A = gaussBlur(S[c], w, h, sig), B = gaussBlur(O[c], w, h, sig);
    for (let i = 0; i < n; i++) { const d = A[i] - B[i]; e += wt * d * d; }
  }
  return e / n;
}

// Error diffusion with a serpentine scan. `space` is 'lab' or 'rgb'.
function errorDiffuse(work, w, h, kernel, space, palSpace, palLinRgb) {
  const idx = new Uint8Array(w * h);
  const cur = Float32Array.from(work);
  const K = palSpace.length;
  for (let y = 0; y < h; y++) {
    const dir = y % 2 ? -1 : 1;
    for (let n = 0; n < w; n++) {
      const x = dir === 1 ? n : w - 1 - n;
      const i = y * w + x;
      const v0 = cur[i * 3], v1 = cur[i * 3 + 1], v2 = cur[i * 3 + 2];
      let best = 0, bd = Infinity;
      for (let k = 0; k < K; k++) {
        const p = palSpace[k];
        const d = (v0 - p[0]) ** 2 + (v1 - p[1]) ** 2 + (v2 - p[2]) ** 2;
        if (d < bd) { bd = d; best = k; }
      }
      idx[i] = best;
      const p = palSpace[best];
      const e0 = v0 - p[0], e1 = v1 - p[1], e2 = v2 - p[2];
      for (const [dx, dy, wt] of kernel) {
        const nx = x + dx * dir, ny = y + dy;
        if (nx < 0 || nx >= w || ny >= h) continue;
        const j = (ny * w + nx) * 3;
        cur[j] += e0 * wt; cur[j + 1] += e1 * wt; cur[j + 2] += e2 * wt;
      }
    }
  }
  return idx;
}

const FS_KERNEL = [[1, 0, 7 / 16], [-1, 1, 3 / 16], [0, 1, 5 / 16], [1, 1, 1 / 16]];
const ATKINSON_KERNEL = [[1, 0, 1 / 8], [2, 0, 1 / 8], [-1, 1, 1 / 8], [0, 1, 1 / 8], [1, 1, 1 / 8], [0, 2, 1 / 8]];
const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

function bayerDither(lab, w, h, palLab, spread) {
  const idx = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const t = ((BAYER4[(y & 3) * 4 + (x & 3)] + 0.5) / 16 - 0.5) * spread;
      const v0 = lab[i * 3] + t, v1 = lab[i * 3 + 1] + t, v2 = lab[i * 3 + 2] + t;
      let best = 0, bd = Infinity;
      for (let k = 0; k < palLab.length; k++) {
        const p = palLab[k];
        const d = (v0 - p[0]) ** 2 + (v1 - p[1]) ** 2 + (v2 - p[2]) ** 2;
        if (d < bd) { bd = d; best = k; }
      }
      idx[i] = best;
    }
  }
  return idx;
}

// Direct binary search (Analoui & Allebach) against the opponent metric: a dot
// is swapped to whichever palette colour lowers the error. Each swap is scored
// locally by updating only the blurred residual around it.
function kernel1D(sigma) {
  const r = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); s += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  return { r, k };
}
function refineOpponent(idx, w, h, srcLin, palLin, sweeps) {
  const n = w * h, K = palLin.length;
  const S = opponentPlanes(srcLin, n);
  const palOpp = palLin.map(p => toOpponent(p[0], p[1], p[2]));
  const O = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) O[c][i] = palOpp[idx[i]][c];
  const sig = [OPP.sL, OPP.sC, OPP.sC], wt = [1, OPP.wC, OPP.wC];
  const R = [0, 1, 2].map(c => {
    const A = gaussBlur(S[c], w, h, sig[c]), B = gaussBlur(O[c], w, h, sig[c]);
    const r = new Float32Array(n);
    for (let i = 0; i < n; i++) r[i] = B[i] - A[i];
    return r;
  });
  const kL = kernel1D(OPP.sL), kC = kernel1D(OPP.sC);
  const RW = Math.max(kL.r, kC.r);
  const gAt = (kk, dy, dx) => (Math.abs(dy) > kk.r || Math.abs(dx) > kk.r) ? 0 : kk.k[dy + kk.r] * kk.k[dx + kk.r];
  for (let sw = 0; sw < sweeps; sw++) {
    let changed = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x, a = idx[p];
        let bestB = -1, bestDelta = 0;
        for (let b = 0; b < K; b++) {
          if (b === a) continue;
          const dd = [0, 1, 2].map(c => palOpp[b][c] - palOpp[a][c]);
          let delta = 0;
          for (let dy = -RW; dy <= RW; dy++) {
            const yy = y + dy; if (yy < 0 || yy >= h) continue;
            for (let dx = -RW; dx <= RW; dx++) {
              const xx = x + dx; if (xx < 0 || xx >= w) continue;
              const q = yy * w + xx;
              const gL = gAt(kL, dy, dx), gC = gAt(kC, dy, dx);
              delta += wt[0] * (2 * R[0][q] * dd[0] * gL + dd[0] * dd[0] * gL * gL);
              for (let c = 1; c < 3; c++) delta += wt[c] * (2 * R[c][q] * dd[c] * gC + dd[c] * dd[c] * gC * gC);
            }
          }
          if (delta < bestDelta) { bestDelta = delta; bestB = b; }
        }
        if (bestB >= 0) {
          const dd = [0, 1, 2].map(c => palOpp[bestB][c] - palOpp[a][c]);
          for (let dy = -RW; dy <= RW; dy++) {
            const yy = y + dy; if (yy < 0 || yy >= h) continue;
            for (let dx = -RW; dx <= RW; dx++) {
              const xx = x + dx; if (xx < 0 || xx >= w) continue;
              const q = yy * w + xx;
              const gL = gAt(kL, dy, dx), gC = gAt(kC, dy, dx);
              R[0][q] += gL * dd[0];
              R[1][q] += gC * dd[1];
              R[2][q] += gC * dd[2];
            }
          }
          idx[p] = bestB;
          changed++;
        }
      }
    }
    if (!changed) break;
  }
}

// px: RGBA bytes already composited onto white.
function ditherPalette(px, w, h, opts = {}) {
  const sigma = opts.sigma ?? 1.2;
  const n = w * h;
  const srcLin = new Float32Array(n * 3);
  const srcLab = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const r = srgbToLinear(px[4 * i]), g = srgbToLinear(px[4 * i + 1]), b = srgbToLinear(px[4 * i + 2]);
    srcLin[i * 3] = r; srcLin[i * 3 + 1] = g; srcLin[i * 3 + 2] = b;
    const lab = linearToLab(r, g, b);
    srcLab[i * 3] = lab[0]; srcLab[i * 3 + 1] = lab[1]; srcLab[i * 3 + 2] = lab[2];
  }
  const palLin = PALETTE_HEX.map(hexToRgb).map(([r, g, b]) => [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)]);
  const palLab = palLin.map(([r, g, b]) => linearToLab(r, g, b));

  const candidates = [
    { name: 'Floyd–Steinberg (CIELAB)', idx: () => errorDiffuse(srcLab, w, h, FS_KERNEL, 'lab', palLab) },
    { name: 'Atkinson (CIELAB)', idx: () => errorDiffuse(srcLab, w, h, ATKINSON_KERNEL, 'lab', palLab) },
    { name: 'Floyd–Steinberg (linear light)', idx: () => errorDiffuse(srcLin, w, h, FS_KERNEL, 'rgb', palLin) },
    { name: 'Bayer 4×4 (CIELAB)', idx: () => bayerDither(srcLab, w, h, palLab, 45) },
  ];

  let best = null;
  const scores = [];
  for (const c of candidates) {
    const idx = c.idx();
    const outLin = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const p = palLin[idx[i]];
      outLin[i * 3] = p[0]; outLin[i * 3 + 1] = p[1]; outLin[i * 3 + 2] = p[2];
    }
    const score = opponentError(srcLin, outLin, w, h);
    scores.push({ name: c.name, score });
    if (!best || score < best.score) best = { name: c.name, score, idx };
  }
  const startScore = best.score;
  refineOpponent(best.idx, w, h, srcLin, palLin, opts.sweeps ?? 8);
  const outLin = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const p = palLin[best.idx[i]];
    outLin[i * 3] = p[0]; outLin[i * 3 + 1] = p[1]; outLin[i * 3 + 2] = p[2];
  }
  const finalScore = opponentError(srcLin, outLin, w, h);
  scores.push({ name: 'after binary search', score: finalScore });
  return { idx: best.idx, method: best.name + ' + binary search', score: finalScore, startScore, scores };
}

// Merge identical cells into rectangles: horizontal runs that repeat on the
// next row are extended downward, so flat areas become a few big rectangles.
function gridRects(idx, w, h, palCount) {
  const rects = Array.from({ length: palCount }, () => []);
  let open = new Map();
  for (let y = 0; y < h; y++) {
    const next = new Map();
    let x = 0;
    while (x < w) {
      const c = idx[y * w + x];
      let x1 = x + 1;
      while (x1 < w && idx[y * w + x1] === c) x1++;
      const key = `${c}|${x}|${x1}`;
      let r = open.get(key);
      if (r) { r.y1 = y + 1; }
      else { r = { c, x0: x, y0: y, x1, y1: y + 1 }; rects[c].push(r); }
      next.set(key, r);
      x = x1;
    }
    open = next;
  }
  return rects;
}

// Desmos expressions: one per palette colour, each holding all its rectangles.
// Coordinates are scaled so the image is 10 units wide, Y pointing up.
function buildGridExpressions(rects, gw, gh) {
  const sc = 10 / gw;
  const f = v => v.toFixed(2);
  const pad = 0.02; // tiny overlap hides hairline seams between neighbouring cells
  const exprs = [];
  const legend = [];
  rects.forEach((list, k) => {
    if (!list.length || k === PAPER_INDEX) return;
    const polys = list.map(r => {
      const X0 = r.x0 * sc - pad * sc, X1 = r.x1 * sc + pad * sc;
      const Y0 = (gh - r.y1) * sc - pad * sc, Y1 = (gh - r.y0) * sc + pad * sc;
      return `\\operatorname{polygon}((${f(X0)},${f(Y0)}),(${f(X1)},${f(Y0)}),(${f(X1)},${f(Y1)}),(${f(X0)},${f(Y1)}))`;
    });
    exprs.push(polys.join(','));
    const [r, g, b] = hexToRgb(PALETTE_HEX[k]);
    legend.push({ label: PALETTE_NAME[k], n: list.length, color: `rgb(${r},${g},${b})` });
  });
  return { exprs, legend };
}
