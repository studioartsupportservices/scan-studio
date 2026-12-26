// Scan Studio core: everything that does not touch the page. Works on plain arrays so it runs in a browser and in node.
//   - small grey frames: sharpness, how far the picture moved between two frames, where it moved
//   - choosing stills: from a recorded video (all frames known) or live (one frame at a time)
//   - reading the kind of capture: camera goes round the object, object turns in front of a still camera, or a space
//   - colour keys: named colours picked before or after the scan, used to mask photos and to pre-split the result
//   - presets, the scan job file, and a zip writer
export const VERSION = '0.5.0';
export const FORMAT = 'sass-scan/1';

// ---------- presets -------------------------------------------------------------------------------------------------
// step: how far the picture may move between stills, as a fraction of its width (0.12 = 88 % overlap)
// deg: the same as a turn of the phone, in degrees, when motion sensors are there
// edge: long edge of a still in pixels; stills: a sensible total; tips: shown before the scan
export const SUBJECTS = {
  small: { name: 'Small object', hint: 'fits on a table', step: 0.10, deg: 8, stills: [60, 120], passes: 3,
    tips: ['Go round it three times: level, from above, from below.', 'Fill most of the frame with the object.', 'Matte, even light. Shiny or clear parts need a dusting of powder or a polarising filter.'] },
  large: { name: 'Large object', hint: 'sculpture, furniture, vehicle', step: 0.12, deg: 10, stills: [100, 250], passes: 3,
    tips: ['Walk a full circle at three heights.', 'Keep the whole object in view on one circle, then move in for detail.', 'Do not zoom. Step closer instead.'] },
  room: { name: 'Room or interior', hint: 'you stand inside it', step: 0.15, deg: 12, stills: [150, 400], passes: 2,
    tips: ['Walk along the walls facing the opposite wall. Do not turn on the spot.', 'Move sideways between stills. A turn without a step gives the solver nothing.', 'Blank walls need something on them: tape marks, posters, furniture.'] },
  facade: { name: 'Facade or outdoor site', hint: 'building front, terrain, street', step: 0.14, deg: 10, stills: [80, 300], passes: 2,
    tips: ['Walk parallel to the facade, then a second pass angled up.', 'Overcast light is best. Avoid moving shadows and people.', 'Include the ground in front for scale and levelling.'] },
};
export const SETTINGS = {
  indoor: { name: 'Indoor', shutterNote: 'Low light blurs moving stills: move slowly or add light.', sharp: 0.75 },
  outdoor: { name: 'Outdoor', shutterNote: 'Keep the sun behind you; lock exposure if the sky comes in and out of frame.', sharp: 0.6 },
};
export const DENSITY = {
  draft: { name: 'Draft', edge: 1280, stills: 0.6, mesh: 'low', splats: 300000, steps: 7000 },
  standard: { name: 'Standard', edge: 1920, stills: 1, mesh: 'medium', splats: 1000000, steps: 15000 },
  high: { name: 'High', edge: 3840, stills: 1.4, mesh: 'high', splats: 3000000, steps: 30000 },
};
export const MOTIONS = {
  auto: 'Work it out from the capture', orbit: 'I move around the object', turntable: 'The object turns, the camera stays still', space: 'I scan a space (room, facade, site)',
};
// the files the mesh is delivered as; the splat and the point cloud are always .ply
export const MESH_FILES = {
  ply: { name: 'PLY', hint: 'colour on every vertex; opens in Rhino and in View' },
  obj: { name: 'OBJ with vertex colours', hint: 'v x y z r g b, the way the Vertex Colour Baker writes it' },
  stl: { name: 'STL', hint: 'shape only, for 3D printing' },
  glb: { name: 'GLB', hint: 'one file with its colours; web viewers, Blender' },
};
export const meshFiles = list => { const out = Object.keys(MESH_FILES).filter(k => (list || []).includes(k)); return out.length ? out : ['ply']; };
export const OUTPUTS = { mesh: 'Photogrammetry mesh', splat: 'Gaussian splat', both: 'Both, from one camera solve' };

export function plan(o) {
  const s = SUBJECTS[o.subject] || SUBJECTS.small, e = SETTINGS[o.setting] || SETTINGS.indoor, d = DENSITY[o.density] || DENSITY.standard;
  // a turning object is measured by how far its surface slides across the middle of the frame: 4 % is roughly 8 to 10 degrees
  const step = o.motion === 'turntable' ? 0.04 : s.step;
  return { step, deg: o.motion === 'turntable' ? 0 : s.deg, edge: d.edge, sharp: e.sharp, min: Math.round(s.stills[0] * d.stills), max: Math.round(s.stills[1] * d.stills),
    tips: [...s.tips, e.shutterNote], passes: s.passes };
}

// ---------- small grey frames ---------------------------------------------------------------------------------------
// rgba (Uint8ClampedArray, w*h*4) -> Float32Array of luma 0..255
export function luma(rgba, w, h) { const g = new Float32Array(w * h); for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2]; return g; }
// variance of the Laplacian: high = sharp, low = blurred. Compare only between frames of the same scene and size.
export function sharpness(g, w, h) {
  let s = 0, s2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x, v = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w]; s += v; s2 += v * v; n++; }
  const m = s / n; return s2 / n - m * m;
}
export function brightness(g) { let s = 0; for (let i = 0; i < g.length; i++) s += g[i]; return s / g.length; }
// mean absolute difference of b against a moved by (dx,dy), inside the window x0..x1, y0..y1 (overlap only)
function sad(a, b, w, h, dx, dy, x0, y0, x1, y1, stride) {
  let s = 0, n = 0;
  for (let y = Math.max(y0, -dy, 0); y < Math.min(y1, h - dy, h); y += stride) for (let x = Math.max(x0, -dx, 0); x < Math.min(x1, w - dx, w); x += stride) { s += Math.abs(a[y * w + x] - b[(y + dy) * w + x + dx]); n++; }
  return n ? s / n : 1e9;
}
// how far the picture moved from a to b inside a window: coarse search, then fine. Returns pixels of the small frame.
export function shiftIn(a, b, w, h, x0 = 0, y0 = 0, x1 = w, y1 = h, R = Math.round(w / 4)) {
  let best = { dx: 0, dy: 0, err: sad(a, b, w, h, 0, 0, x0, y0, x1, y1, 2) }; const still = best.err;
  for (let dy = -R; dy <= R; dy += 3) for (let dx = -R; dx <= R; dx += 3) { const e = sad(a, b, w, h, dx, dy, x0, y0, x1, y1, 3); if (e < best.err) best = { dx, dy, err: e }; }
  const c = best; for (let dy = c.dy - 2; dy <= c.dy + 2; dy++) for (let dx = c.dx - 2; dx <= c.dx + 2; dx++) { const e = sad(a, b, w, h, dx, dy, x0, y0, x1, y1, 1); if (e < best.err) best = { dx, dy, err: e }; }
  // a flat or unchanged picture has no reliable shift: call it still
  if (still - best.err < 0.6) best = { dx: 0, dy: 0, err: still };
  return { ...best, still };
}
// one pair of frames: whole-picture shift, plus the middle and the border on their own
export function pairMotion(a, b, w, h) {
  const all = shiftIn(a, b, w, h), mx = Math.round(w * 0.3), my = Math.round(h * 0.3);
  const mid = shiftIn(a, b, w, h, mx, my, w - mx, h - my, Math.round(w / 5));
  // border: mean change of the outer band with no shift applied (a still background stays near 0)
  let sb = 0, nb = 0, sm = 0, nm = 0; const bx = Math.round(w * 0.14), by = Math.round(h * 0.14);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const d = Math.abs(a[y * w + x] - b[y * w + x]); if (x < bx || x >= w - bx || y < by || y >= h - by) { sb += d; nb++; } else if (x >= mx && x < w - mx && y >= my && y < h - my) { sm += d; nm++; } }
  const mag = Math.hypot(all.dx, all.dy) / w, midMag = Math.hypot(mid.dx, mid.dy) / w;
  return { dx: all.dx / w, dy: all.dy / w, mag, midMag, border: sb / nb, middle: sm / nm, change: all.still };
}

// ---------- what kind of capture is it ------------------------------------------------------------------------------
// pairs: pairMotion results in order; gyro: optional mean turn rate of the phone in degrees per second
export function classify(pairs, gyro) {
  const moving = pairs.filter(p => p.middle > 1.5 || p.mag > 0.004);
  if (moving.length < 4) return { kind: 'unknown', sure: 0, why: 'Too little movement to tell.' };
  const med = k => { const v = moving.map(p => p[k]).sort((x, y) => x - y); return v[v.length >> 1]; };
  const border = med('border'), middle = med('middle'), mag = med('mag'), midMag = med('midMag');
  const stillCam = gyro != null ? gyro < 1.5 : null;
  // the object turns: the middle changes, the edges of the picture do not
  if ((stillCam !== false) && border < 0.45 * middle && border < 3.5 && mag < 0.02) return { kind: 'turntable', sure: stillCam ? 0.95 : 0.75, why: 'The background stays still while the middle changes.' };
  if (stillCam === true && middle > 2) return { kind: 'turntable', sure: 0.7, why: 'The phone is not turning but the picture changes.' };
  // going round an object: the middle of the picture holds still compared with the whole
  if (midMag < 0.55 * mag && mag > 0.006) return { kind: 'orbit', sure: 0.7, why: 'The middle of the picture holds while the surroundings slide past.' };
  return { kind: 'space', sure: mag > 0.006 ? 0.6 : 0.4, why: 'The whole picture slides together, as when panning along a wall or room.' };
}

// ---------- choosing stills -----------------------------------------------------------------------------------------
// From a full list of samples (a recorded video): samples[i] = { t, sharp, mag } where mag is the move since sample i-1.
// A still is due each time the summed movement passes `step`; the sharpest sample near that point is taken.
export function pickOffline(samples, o = {}) {
  const step = o.step || 0.12, max = o.max || 400, minGap = o.minGap || 0; if (!samples.length) return [];
  const turntable = o.kind === 'turntable';
  const move = s => turntable ? Math.max(s.mag, s.midMag || 0) : s.mag;   // a turning object does not shift the whole frame: use the middle
  const picks = [0]; let acc = 0, last = 0;
  const sharpAt = (i0, i1) => { let b = i0; for (let i = i0; i <= i1; i++) if (samples[i].sharp > samples[b].sharp) b = i; return b; };
  for (let i = 1; i < samples.length; i++) {
    acc += move(samples[i]);
    if (acc >= step && samples[i].t - samples[last].t >= minGap) {
      // look a little either side for the sharpest frame, without going back past the last pick
      let j = i; const lim = step * 0.35; let back = 0, fwd = 0, lo = i, hi = i;
      while (lo - 1 > last && back + move(samples[lo]) <= lim) { back += move(samples[lo]); lo--; }
      while (hi + 1 < samples.length && fwd + move(samples[hi + 1]) <= lim) { fwd += move(samples[hi + 1]); hi++; }
      j = sharpAt(lo, hi); picks.push(j); last = j; acc = 0; for (let k = j + 1; k <= i; k++) acc += move(samples[k]); i = Math.max(i, j);
    }
  }
  // too many: keep an even spread
  if (picks.length > max) { const out = []; for (let k = 0; k < max; k++) out.push(picks[Math.round(k * (picks.length - 1) / (max - 1))]); return [...new Set(out)]; }
  return picks;
}
// Live: feed one sample at a time; returns true when this frame should be kept.
export class LivePicker {
  constructor(o = {}) { this.step = o.step || 0.12; this.deg = o.deg || 0; this.sharpGate = o.sharp || 0.7; this.maxWait = o.maxWait || 12; this.minGap = o.minGap ?? 2; this.reset(); }
  reset() { this.acc = 0; this.turn = 0; this.due = 0; this.since = 0; this.hist = []; this.first = true; }
  // s = { mag, middle, sharp, turned } ; turned = degrees the phone turned since the last sample (0 if unknown)
  feed(s, kind) {
    if (this.first) { this.first = false; this.hist.push(s.sharp); return { keep: true, why: 'first' }; }
    this.acc += kind === 'turntable' ? Math.max(s.mag, s.midMag || 0) : s.mag; this.turn += s.turned || 0; this.since++;
    this.hist.push(s.sharp); if (this.hist.length > 40) this.hist.shift();
    const med = [...this.hist].sort((a, b) => a - b)[this.hist.length >> 1];
    const due = this.since > this.minGap && (this.acc >= this.step || (this.deg > 0 && this.turn >= this.deg));
    if (!due) return { keep: false, progress: Math.max(this.acc / this.step, this.deg ? this.turn / this.deg : 0) };
    this.due++;
    // wait for a steady, sharp frame, but not for ever
    if (s.sharp >= this.sharpGate * med && s.mag < this.step * 0.5 || this.due > this.maxWait) { const forced = this.due > this.maxWait; this.acc = 0; this.turn = 0; this.due = 0; this.since = 0; return { keep: true, why: forced ? 'waited' : 'sharp' }; }
    return { keep: false, progress: 1, hold: true };
  }
}
// Stills that are clearly blurred next to their neighbours (for the review screen)
export function blurred(sharps, ratio = 0.6) {
  const out = []; for (let i = 0; i < sharps.length; i++) { const a = sharps.slice(Math.max(0, i - 4), i + 5).sort((x, y) => x - y), m = a[a.length >> 1]; if (sharps[i] < ratio * m) out.push(i); } return out;
}

// ---------- colour keys ---------------------------------------------------------------------------------------------
export function rgb2hsv(r, g, b) {
  r /= 255; g /= 255; b /= 255; const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn; let h = 0;
  if (d > 1e-6) { if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4; h /= 6; if (h < 0) h += 1; }
  return [h, mx ? d / mx : 0, mx];
}
// Distance 0..1 between a colour and a pick, weighted as in Mesh Colour Split: hue counts most, brightness least,
// so lit and shadowed parts of one material stay together. For a grey pick the hue is ignored.
export function keyDistance(r, g, b, pick) {
  const [h, s, v] = rgb2hsv(r, g, b), [ph, ps, pv] = pick.hsv || (pick.hsv = rgb2hsv(pick.rgb[0], pick.rgb[1], pick.rgb[2]));
  let dh = Math.abs(h - ph); if (dh > 0.5) dh = 1 - dh; dh *= 2;
  const grey = ps < 0.15, wh = grey ? 0 : 0.62 * Math.min(1, Math.min(s, ps) * 4 + 0.25), ws = grey ? 0.6 : 0.26, wv = grey ? 0.4 : 0.12;
  return Math.min(1, (wh * dh + ws * Math.abs(s - ps) + wv * Math.abs(v - pv)) / (wh + ws + wv));
}
// keys: [{ name, role: 'part' | 'background', spread 0..1, picks: [{ rgb:[r,g,b] }] }]
// returns the index of the matching key for a colour, or -1 for the rest
export function matchKey(r, g, b, keys) {
  let best = -1, bd = 1e9;
  for (let k = 0; k < keys.length; k++) for (const p of keys[k].picks) { const d = keyDistance(r, g, b, p) - (keys[k].spread ?? 0.3) * 0.5; if (d < 0 && d < bd) { bd = d; best = k; } }
  return best;
}
// label every pixel of an rgba image; returns Int8Array of key indexes and the share of the picture per key
export function labelImage(rgba, n, keys) {
  const lab = new Int8Array(n), share = new Array(keys.length).fill(0);
  if (!keys.length) { lab.fill(-1); return { lab, share }; }
  for (let i = 0, j = 0; i < n; i++, j += 4) { const k = matchKey(rgba[j], rgba[j + 1], rgba[j + 2], keys); lab[i] = k; if (k >= 0) share[k]++; }
  return { lab, share: share.map(s => s / n) };
}
// average colour of a small patch around a tap, ignoring outliers
export function samplePatch(rgba, w, h, x, y, r = 3) {
  const px = []; for (let yy = Math.max(0, y - r); yy <= Math.min(h - 1, y + r); yy++) for (let xx = Math.max(0, x - r); xx <= Math.min(w - 1, x + r); xx++) { const j = (yy * w + xx) * 4; px.push([rgba[j], rgba[j + 1], rgba[j + 2]]); }
  const med = c => { const v = px.map(p => p[c]).sort((a, b) => a - b); return v[v.length >> 1]; };
  return [med(0), med(1), med(2)];
}
// keep / ignore mask for a labelled image: rgba out, white where no background key matched, black where one did
export function maskRGBA(lab) { const out = new Uint8ClampedArray(lab.length * 4); for (let i = 0; i < lab.length; i++) { const v = lab[i] >= 0 ? 0 : 255; out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = v; out[i * 4 + 3] = 255; } return out; }
export const hex = ([r, g, b]) => '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');

// ---------- the scan job --------------------------------------------------------------------------------------------
export const safe = s => String(s || 'scan').trim().replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'scan';
// The job file that goes with the stills: what was scanned, how, what the processing should make, and the colour keys.
export function job(o) {
  const p = plan(o.setup);
  return {
    format: FORMAT, app: { name: 'Scan Studio', version: VERSION }, id: o.id, created: o.created || new Date().toISOString(),
    project: o.project || null, name: o.name,
    capture: { subject: o.setup.subject, setting: o.setup.setting, motion: o.setup.motion, detected: o.detected || null, mode: o.mode, device: o.device || null,
      scale: o.setup.scaleMm > 0 ? { kind: 'marker', sizeMm: +o.setup.scaleMm, note: 'Edge length of the printed square marker in the scene.' } : null },
    output: { make: o.setup.output, density: o.setup.density, longEdge: p.edge, mesh: DENSITY[o.setup.density].mesh, splats: DENSITY[o.setup.density].splats, steps: DENSITY[o.setup.density].steps, units: 'mm',
      files: o.setup.output === 'splat' ? [] : meshFiles(o.setup.files) },
    keys: (o.keys || []).filter(k => k.picks.length).map(k => ({ name: k.name, role: k.role, spread: k.spread, colours: k.picks.map(q => hex(q.rgb)) })),
    // a still camera and a turning object need the background masked out before the camera solve
    masks: { needed: (o.detected?.kind || o.setup.motion) === 'turntable', background: (o.keys || []).filter(k => k.role === 'background' && k.picks.length).map(k => k.name),
      // masks/<still>.png beside the stills: white is kept, black is ignored (the convention of COLMAP and Brush)
      written: !!o.masksWritten },
    stills: o.stills.map(s => ({ file: s.file, w: s.w, h: s.h, t: s.t ?? null, source: s.source, sharp: s.sharp != null ? Math.round(s.sharp) : null, pose: s.pose || null })),
    parts: o.parts || 1, part: o.part || 1,
  };
}
// split stills into zip parts no bigger than `limit` bytes each
export function parts(sizes, limit) {
  const out = [[]]; let n = 0;
  sizes.forEach((s, i) => { if (n + s > limit && out[out.length - 1].length) { out.push([]); n = 0; } out[out.length - 1].push(i); n += s; });
  return out;
}

// ---------- zip (stored, no compression: the stills are already JPEG) -----------------------------------------------
let CRC; function crc32(u8) { if (!CRC) { CRC = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c >>> 0; } } let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
// files: [{ name, data: Uint8Array }] -> Uint8Array
export function zip(files) {
  const enc = new TextEncoder(), recs = files.map(f => ({ name: enc.encode(f.name), data: f.data, crc: crc32(f.data) }));
  const total = recs.reduce((n, r) => n + 30 + r.name.length + r.data.length + 46 + r.name.length, 22), out = new Uint8Array(total), dv = new DataView(out.buffer); let p = 0;
  const now = new Date(), dt = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(), tm = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  for (const r of recs) { r.off = p; dv.setUint32(p, 0x04034b50, true); dv.setUint16(p + 4, 20, true); dv.setUint16(p + 6, 0x0800, true); dv.setUint16(p + 8, 0, true); dv.setUint16(p + 10, tm, true); dv.setUint16(p + 12, dt, true);
    dv.setUint32(p + 14, r.crc, true); dv.setUint32(p + 18, r.data.length, true); dv.setUint32(p + 22, r.data.length, true); dv.setUint16(p + 26, r.name.length, true); dv.setUint16(p + 28, 0, true); p += 30; out.set(r.name, p); p += r.name.length; out.set(r.data, p); p += r.data.length; }
  const cd = p;
  for (const r of recs) { dv.setUint32(p, 0x02014b50, true); dv.setUint16(p + 4, 20, true); dv.setUint16(p + 6, 20, true); dv.setUint16(p + 8, 0x0800, true); dv.setUint16(p + 10, 0, true); dv.setUint16(p + 12, tm, true); dv.setUint16(p + 14, dt, true);
    dv.setUint32(p + 16, r.crc, true); dv.setUint32(p + 20, r.data.length, true); dv.setUint32(p + 24, r.data.length, true); dv.setUint16(p + 28, r.name.length, true); dv.setUint32(p + 42, r.off, true); p += 46; out.set(r.name, p); p += r.name.length; }
  dv.setUint32(p, 0x06054b50, true); dv.setUint16(p + 8, recs.length, true); dv.setUint16(p + 10, recs.length, true); dv.setUint32(p + 12, p - cd, true); dv.setUint32(p + 16, cd, true);
  return out;
}
