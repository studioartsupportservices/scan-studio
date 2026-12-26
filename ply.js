// Reads the .ply files the scan processing writes: a mesh (COLMAP), a point cloud (COLMAP) and a Gaussian splat (Brush).
// Pure: no DOM, no three.js. Tested by tests/scan.mjs.
//
// parsePly(ArrayBuffer) -> { kind: 'mesh' | 'points' | 'splat', count, positions: Float32Array (xyz),
//   colors: Uint8Array (rgb) | null, indices: Uint32Array | null (triangles),
//   sizes: Float32Array | null, alphas: Float32Array | null (splats only), faces }

const TYPES = { char: [1, 'getInt8'], int8: [1, 'getInt8'], uchar: [1, 'getUint8'], uint8: [1, 'getUint8'], short: [2, 'getInt16'], int16: [2, 'getInt16'], ushort: [2, 'getUint16'], uint16: [2, 'getUint16'],
  int: [4, 'getInt32'], int32: [4, 'getInt32'], uint: [4, 'getUint32'], uint32: [4, 'getUint32'], float: [4, 'getFloat32'], float32: [4, 'getFloat32'], double: [8, 'getFloat64'], float64: [8, 'getFloat64'] };

export function plyHeader(buf) {
  const u8 = new Uint8Array(buf, 0, Math.min(buf.byteLength, 65536)); let end = -1;
  for (let i = 0; i + 10 <= u8.length; i++) if (u8[i] === 101 && u8[i + 1] === 110 && u8[i + 2] === 100 && u8[i + 3] === 95 && String.fromCharCode(...u8.subarray(i, i + 10)) === 'end_header') { end = i + 10; break; }
  if (end < 0 || String.fromCharCode(u8[0], u8[1], u8[2]) !== 'ply') throw new Error('this is not a .ply file');
  while (end < u8.length && u8[end] !== 10) end++;
  const lines = new TextDecoder().decode(u8.subarray(0, end)).split(/\r?\n/).map(l => l.trim()).filter(Boolean), els = []; let format = null;
  for (const l of lines) { const p = l.split(/\s+/);
    if (p[0] === 'format') format = p[1];
    else if (p[0] === 'element') els.push({ name: p[1], count: +p[2], props: [] });
    else if (p[0] === 'property' && els.length) { const e = els[els.length - 1];
      if (p[1] === 'list') e.props.push({ name: p[4], list: true, countType: p[2], type: p[3] }); else e.props.push({ name: p[2], type: p[1] });
      if (!TYPES[e.props[e.props.length - 1].type] || (p[1] === 'list' && !TYPES[p[2]])) throw new Error('this .ply uses a number type that is not supported: ' + l); } }
  if (!['ascii', 'binary_little_endian', 'binary_big_endian'].includes(format)) throw new Error('this .ply format is not supported: ' + format);
  return { format, elements: els, dataStart: end + 1 };
}

const SH0 = 0.28209479177387814, sig = x => 1 / (1 + Math.exp(-x)), byte = v => v < 0 ? 0 : v > 255 ? 255 : Math.round(v);

export function parsePly(buf) {
  const h = plyHeader(buf), vEl = h.elements.find(e => e.name === 'vertex'); if (!vEl || !vEl.count) throw new Error('this .ply has no points in it');
  const names = vEl.props.map(p => p.name), at = n => names.indexOf(n), ix = at('x'), iy = at('y'), iz = at('z'); if (ix < 0 || iy < 0 || iz < 0) throw new Error('this .ply has no x, y, z');
  if (vEl.props.some(p => p.list)) throw new Error('this .ply has lists on its points, which is not supported');
  const n = vEl.count, pos = new Float32Array(n * 3);
  const isSplat = at('f_dc_0') >= 0 && at('opacity') >= 0 && at('scale_0') >= 0, cr = isSplat ? at('f_dc_0') : at('red'), cg = isSplat ? at('f_dc_1') : at('green'), cb = isSplat ? at('f_dc_2') : at('blue');
  const hasCol = cr >= 0 && cg >= 0 && cb >= 0, col = hasCol ? new Uint8Array(n * 3) : null, floatCol = hasCol && !isSplat && /float|double/.test(vEl.props[cr].type);
  const sizes = isSplat ? new Float32Array(n) : null, alphas = isSplat ? new Float32Array(n) : null, iOp = at('opacity'), iS = [at('scale_0'), at('scale_1'), at('scale_2')];
  const put = (i, get) => {
    pos[i * 3] = get(ix); pos[i * 3 + 1] = get(iy); pos[i * 3 + 2] = get(iz);
    if (isSplat) { col[i * 3] = byte((0.5 + SH0 * get(cr)) * 255); col[i * 3 + 1] = byte((0.5 + SH0 * get(cg)) * 255); col[i * 3 + 2] = byte((0.5 + SH0 * get(cb)) * 255);
      // drawn as a round blob: the two widest of the three axes say how big it looks
      const a = Math.exp(get(iS[0])), b = Math.exp(get(iS[1])), c = Math.exp(get(iS[2])), lo = Math.min(a, b, c); sizes[i] = (a + b + c - lo) / 2; alphas[i] = sig(get(iOp)); }
    else if (hasCol) { const k = floatCol ? 255 : 1; col[i * 3] = byte(get(cr) * k); col[i * 3 + 1] = byte(get(cg) * k); col[i * 3 + 2] = byte(get(cb) * k); }
  };
  const fEl = h.elements.find(e => e.name === 'face'), fProp = fEl?.props.find(p => p.list && /vertex_ind/.test(p.name)) || fEl?.props.find(p => p.list); let tris = [], faces = 0;
  const addFace = idx => { faces++; for (let k = 1; k + 1 < idx.length; k++) tris.push(idx[0], idx[k], idx[k + 1]); };

  if (h.format === 'ascii') {
    const tok = new TextDecoder().decode(new Uint8Array(buf, h.dataStart)).split(/\s+/).filter(Boolean); let t = 0;
    for (const e of h.elements) for (let i = 0; i < e.count; i++) {
      if (e === vEl) { const row = tok.slice(t, t + names.length).map(Number); t += names.length; put(i, k => row[k]); }
      else for (const p of e.props) { if (!p.list) { t++; continue; } const c = +tok[t++], idx = tok.slice(t, t + c).map(Number); t += c; if (e === fEl && p === fProp) addFace(idx); }
    }
  } else {
    const le = h.format === 'binary_little_endian', dv = new DataView(buf); let o = h.dataStart;
    for (const e of h.elements) {
      if (e === vEl) {
        const offs = [], gets = []; let stride = 0; for (const p of e.props) { offs.push(stride); gets.push(TYPES[p.type][1]); stride += TYPES[p.type][0]; }
        if (o + stride * n > buf.byteLength) throw new Error('this .ply is cut short: it may not have finished downloading');
        for (let i = 0; i < n; i++) { const b = o + i * stride; put(i, k => dv[gets[k]](b + offs[k], le)); }
        o += stride * n;
      } else if (e.props.every(p => !p.list)) o += e.count * e.props.reduce((s, p) => s + TYPES[p.type][0], 0);
      else for (let i = 0; i < e.count; i++) for (const p of e.props) {
        if (!p.list) { o += TYPES[p.type][0]; continue; }
        const [cs, cgf] = TYPES[p.countType], [ts, tg] = TYPES[p.type]; if (o + cs > buf.byteLength) throw new Error('this .ply is cut short: it may not have finished downloading');
        const c = dv[cgf](o, le); o += cs; if (o + c * ts > buf.byteLength) throw new Error('this .ply is cut short: it may not have finished downloading');
        if (e === fEl && p === fProp) { const idx = new Array(c); for (let k = 0; k < c; k++) idx[k] = dv[tg](o + k * ts, le); addFace(idx); } o += c * ts;
      }
    }
  }
  const indices = tris.length ? new Uint32Array(tris.filter(v => v >= 0 && v < n).length === tris.length ? tris : []) : null;
  return { kind: isSplat ? 'splat' : indices?.length ? 'mesh' : 'points', count: n, positions: pos, colors: col, indices: indices?.length ? indices : null, sizes, alphas, faces: indices?.length ? indices.length / 3 : 0 };
}

// An .obj mesh, with a colour on each vertex when the file has one ("v x y z r g b", colours 0 to 1).
export function parseObj(buf) {
  const text = new TextDecoder().decode(buf), pos = [], col = [], tris = []; let hasCol = false, p = 0;
  while (p < text.length) { let e = text.indexOf('\n', p); if (e < 0) e = text.length; const c0 = text.charCodeAt(p), c1 = text.charCodeAt(p + 1);
    if (c0 === 118 && (c1 === 32 || c1 === 9)) { const t = text.slice(p + 2, e).trim().split(/\s+/); pos.push(+t[0] || 0, +t[1] || 0, +t[2] || 0);
      if (t.length >= 6) { hasCol = true; col.push(byte(t[3] * 255), byte(t[4] * 255), byte(t[5] * 255)); } else col.push(185, 190, 200); }
    else if (c0 === 102 && (c1 === 32 || c1 === 9)) { const n = pos.length / 3, idx = text.slice(p + 2, e).trim().split(/\s+/).map(t => { const v = parseInt(t, 10); return v < 0 ? n + v : v - 1; });
      if (idx.every(v => v >= 0 && v < n)) for (let k = 1; k + 1 < idx.length; k++) tris.push(idx[0], idx[k], idx[k + 1]); }
    p = e + 1; }
  if (!pos.length) throw new Error('this .obj has no points in it');
  const indices = tris.length ? new Uint32Array(tris) : null;
  return { kind: indices ? 'mesh' : 'points', count: pos.length / 3, positions: new Float32Array(pos), colors: hasCol ? new Uint8Array(col) : null, indices, sizes: null, alphas: null, faces: tris.length / 3 };
}
export const parseModel = (name, buf) => /\.obj$/i.test(name || '') ? parseObj(buf) : parsePly(buf);

// The middle of a model and how far it reaches, ignoring the stray far-away points every scan has.
export function bounds(positions, keep = 0.96) {
  const n = positions.length / 3, step = Math.max(1, Math.floor(n / 20000)), xs = [], ys = [], zs = [];
  for (let i = 0; i < n; i += step) { const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2]; if (isFinite(x) && isFinite(y) && isFinite(z)) { xs.push(x); ys.push(y); zs.push(z); } }
  if (!xs.length) return { center: [0, 0, 0], radius: 1 };
  const cut = (a) => { a.sort((p, q) => p - q); const lo = a[Math.floor(a.length * (1 - keep) / 2)], hi = a[Math.min(a.length - 1, Math.ceil(a.length * (1 + keep) / 2) - 1)]; return [lo, hi]; };
  const [x0, x1] = cut(xs), [y0, y1] = cut(ys), [z0, z1] = cut(zs);
  return { center: [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], radius: Math.max(1e-6, Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2) };
}

// Order to draw see-through blobs in: farthest first along the view direction. A counting sort, quick enough to redo as the view turns.
export function depthOrder(positions, dir, out) {
  const n = positions.length / 3, order = out && out.length === n ? out : new Uint32Array(n), d = new Float32Array(n); let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) { const v = positions[i * 3] * dir[0] + positions[i * 3 + 1] * dir[1] + positions[i * 3 + 2] * dir[2]; d[i] = v; if (v < lo) lo = v; if (v > hi) hi = v; }
  const B = 65536, k = hi > lo ? (B - 1) / (hi - lo) : 0, counts = new Uint32Array(B + 1), key = new Uint16Array(n);
  for (let i = 0; i < n; i++) { const b = B - 1 - Math.floor((d[i] - lo) * k); key[i] = b; counts[b + 1]++; }   // dir points away from the eye: largest first
  for (let b = 0; b < B; b++) counts[b + 1] += counts[b];
  for (let i = 0; i < n; i++) order[counts[key[i]]++] = i;
  return order;
}
