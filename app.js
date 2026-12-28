// Scan Studio: capture photo sets for photogrammetry and Gaussian splats.
// One app, two capture modes. Live camera (with motion sensors) works where the page is allowed to use them, i.e. when
// hosted on its own; inside claude.ai and the launcher the page is not given the camera, so Video or photos is used
// there. Everything after capture (stills, colour keys, the scan job) is the same in both.
import * as C from './core.js';
import { connect } from './lib/suite-app.js';

const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const el = (tag, props = {}, kids = []) => { const e = Object.assign(document.createElement(tag), props); for (const k of [].concat(kids)) e.append(k); return e; };
const kb = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const once = (t, ev, ms = 8000) => new Promise((res, rej) => { const to = setTimeout(() => { t.removeEventListener(ev, ok); rej(new Error(ev + ' timed out')); }, ms); const ok = e => { clearTimeout(to); res(e); }; t.addEventListener(ev, ok, { once: true }); });

const app = connect({ id: 'scan', name: 'Scan Studio', version: C.VERSION, persists: true,
  accepts: ['mp4', 'mov', 'webm', 'jpg', 'jpeg', 'png', 'ply', 'obj', 'stl', 'glb'], produces: ['pack'],
  functions: [{ id: 'stills', name: 'Pick stills from a video', in: ['video'], out: ['pack'] }, { id: 'job', name: 'Make a scan job', in: ['images'], out: ['pack'] }] });
const inClaude = !!window.claude || window.parent !== window;

// ---------- state ---------------------------------------------------------------------------------------------------
const DEF = { name: '', subject: 'small', setting: 'indoor', motion: 'auto', output: 'both', density: 'standard', scaleMm: 0, files: ['ply'] };
const S = { setup: { ...DEF }, keys: [], detected: null, kindUser: null, tab: 'setup', mode: 'import', trigger: 'auto', activeKey: -1, pickAt: 0, showMask: true };
let stills = [];   // { id, blob, thumb, w, h, t, source, sharp, pose, off }
const LS = 'scan-studio:state';
try { const o = JSON.parse(localStorage.getItem(LS) || 'null'); if (o) Object.assign(S, o, { setup: { ...DEF, ...o.setup } }); } catch (e) { /* start fresh */ }
const snapshot = () => ({ setup: S.setup, keys: S.keys.map(k => ({ ...k, picks: k.picks.map(p => ({ rgb: p.rgb })) })), detected: S.detected, kindUser: S.kindUser, tab: S.tab, mode: S.mode, trigger: S.trigger });
const persist = () => { try { localStorage.setItem(LS, JSON.stringify(snapshot())); } catch (e) { /* private mode */ } };
// a new version of the page reloads it: the state above comes back from localStorage, the stills from IndexedDB
try { window.claude?.hot?.snapshot?.(snapshot); } catch (e) { /* not there */ }
const kind = () => S.kindUser || (S.setup.motion !== 'auto' ? S.setup.motion : S.detected?.kind && S.detected.kind !== 'unknown' ? S.detected.kind : 'orbit');
const plan = () => C.plan({ ...S.setup, motion: kind() });

// stills live in IndexedDB so a reload does not lose a capture
let db = null;
const idb = () => new Promise(res => { try { const r = indexedDB.open('scan-studio', 1); r.onupgradeneeded = () => r.result.createObjectStore('stills', { keyPath: 'id' }); r.onsuccess = () => res(r.result); r.onerror = () => res(null); } catch (e) { res(null); } });
const tx = (mode, fn) => new Promise(res => { if (!db) return res(null); try { const t = db.transaction('stills', mode), rq = fn(t.objectStore('stills')); t.oncomplete = () => res(rq?.result ?? null); t.onerror = t.onabort = () => res(null); } catch (e) { res(null); } });
const dbPut = s => tx('readwrite', st => st.put(s)), dbDel = id => tx('readwrite', st => st.delete(id)), dbClear = () => tx('readwrite', st => st.clear());

// ---------- pictures ------------------------------------------------------------------------------------------------
const SM = 96, smallCv = el('canvas'), smallCx = smallCv.getContext('2d', { willReadFrequently: true });
// a small grey copy of a frame, for measuring sharpness and movement
function small(src, sw, sh) {
  const w = sw >= sh ? SM : Math.max(24, Math.round(SM * sw / sh)), h = sw >= sh ? Math.max(24, Math.round(SM * sh / sw)) : SM;
  if (smallCv.width !== w || smallCv.height !== h) { smallCv.width = w; smallCv.height = h; }
  smallCx.drawImage(src, 0, 0, w, h); return { g: C.luma(smallCx.getImageData(0, 0, w, h).data, w, h), w, h };
}
const fullCv = el('canvas');
// a frame as a JPEG no longer than `edge` on its long side, plus a thumbnail
async function grab(src, sw, sh, edge) {
  const k = Math.min(1, edge / Math.max(sw, sh)), w = Math.round(sw * k), h = Math.round(sh * k);
  fullCv.width = w; fullCv.height = h; fullCv.getContext('2d').drawImage(src, 0, 0, w, h);
  const blob = await new Promise(r => fullCv.toBlob(r, 'image/jpeg', 0.92));
  return { blob, w, h, thumb: thumbOf(src, sw, sh) };
}
const thCv = el('canvas');
function thumbOf(src, sw, sh) { const k = 180 / Math.min(sw, sh), s = Math.min(sw, sh); thCv.width = thCv.height = 180; thCv.getContext('2d').drawImage(src, (sw - s) / 2, (sh - s) / 2, s, s, 0, 0, 180, 180); return thCv.toDataURL('image/jpeg', 0.6); }
let seq = 0;
async function addStill(o) { const s = { id: Date.now().toString(36) + '-' + (++seq), ord: Date.now() * 1000 + seq, off: false, ...o }; stills.push(s); await dbPut(s); count(); return s; }

// ---------- set up --------------------------------------------------------------------------------------------------
function options(id, map, key, sub) {
  const box = $('#' + id); box.replaceChildren(...Object.entries(map).map(([k, v]) => {
    const b = el('button', { type: 'button' }, [typeof v === 'string' ? v : v.name]); if (sub && v[sub]) b.append(el('small', {}, [v[sub]]));
    b.classList.toggle('on', S.setup[key] === k); b.onclick = () => { S.setup[key] = k; if (key === 'motion') S.kindUser = null; persist(); renderSetup(); }; return b; }));
}
function renderSetup() {
  options('subject', C.SUBJECTS, 'subject', 'hint'); options('setting', C.SETTINGS, 'setting'); options('motion', C.MOTIONS, 'motion'); options('output', C.OUTPUTS, 'output');
  // mesh files: any number of them, at least one
  $('#filesBox').hidden = S.setup.output === 'splat'; const chosen = C.meshFiles(S.setup.files);
  $('#files').replaceChildren(...Object.entries(C.MESH_FILES).map(([k, v]) => { const b = el('button', { type: 'button', ariaPressed: String(chosen.includes(k)) }, [v.name, el('small', {}, [v.hint])]); b.classList.toggle('on', chosen.includes(k));
    b.onclick = () => { const now = chosen.includes(k) ? chosen.filter(x => x !== k) : [...chosen, k]; S.setup.files = C.meshFiles(now); persist(); renderSetup(); }; return b; }));
  options('density', Object.fromEntries(Object.entries(C.DENSITY).map(([k, v]) => [k, { name: v.name, hint: `stills up to ${v.edge} px` }])), 'density', 'hint');
  const p = plan(); $('#planHead').textContent = `Aim for ${p.min} to ${p.max} stills, one every ${Math.round(p.step * 100)} % of the frame${p.deg ? ` or ${p.deg}° of turn` : ''}.`;
  $('#tips').replaceChildren(...p.tips.map(t => el('li', {}, [t])));
  if (kind() === 'turntable') $('#tips').append(el('li', {}, ['Turntable: use a plain backdrop and mark its colour under Colours, so it can be masked out.']));
}
$('#name').value = S.setup.name; $('#scaleMm').value = S.setup.scaleMm;
$('#name').oninput = e => { S.setup.name = e.target.value; persist(); }; $('#scaleMm').oninput = e => { S.setup.scaleMm = +e.target.value || 0; persist(); };
app.onProject(p => { if (p?.name && !S.setup.name) { S.setup.name = p.name; $('#name').value = p.name; } });

// ---------- tabs ----------------------------------------------------------------------------------------------------
function go(tab) {
  S.tab = tab; $$('#nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab)); $$('main > section').forEach(s => s.classList.toggle('on', s.id === 't-' + tab));
  if (tab === 'setup') renderSetup(); if (tab === 'stills') renderStills(); if (tab === 'colours') renderColours(); if (tab === 'send') renderSend(); if (tab !== 'capture') liveStop(); if (tab === 'view') viewOpen(); else viewer?.pause();
  persist(); window.scrollTo(0, 0);
}
$$('#nav button').forEach(b => b.onclick = () => go(b.dataset.tab)); $$('[data-go]').forEach(b => b.onclick = () => go(b.dataset.go));
const count = () => { const n = stills.filter(s => !s.off).length; $('#count').textContent = `${n} still${n === 1 ? '' : 's'}`; };

// ---------- capture: shared -----------------------------------------------------------------------------------------
function setMode(m) { S.mode = m; $$('.modes button').forEach(b => b.classList.toggle('on', b.dataset.mode === m)); $('#m-live').hidden = m !== 'live'; $('#m-import').hidden = m !== 'import'; if (m !== 'live') liveStop(); persist(); }
$$('.modes button').forEach(b => b.onclick = () => setMode(b.dataset.mode));
function liveAllowed() {
  if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) return false;
  try { const fp = document.permissionsPolicy || document.featurePolicy; if (fp?.allowsFeature && !fp.allowsFeature('camera')) return false; } catch (e) { /* unknown: try */ }
  return true;
}
const liveNoteText = ok => ok ? 'The camera view shows here. Auto stills takes a picture each time you have moved far enough; Take still works at any time.'
  : (inClaude ? 'Pages inside Claude are not given the camera or motion sensors, so live capture does not work here. Use Video or photos, or open Scan Studio from its own web address for the live camera.' : 'This browser does not offer a camera to the page. Use Video or photos.');
const work = (head, v, note = '') => { $('#work').hidden = head == null; if (head != null) { $('#workHead').textContent = head; $('#workBar').value = v; $('#workNote').textContent = note; } };
const capInfo = (t, cls = '') => { const e = $('#capInfo'); e.textContent = t; e.className = 'hint ' + cls; };

// ---------- capture: video or photos --------------------------------------------------------------------------------
$('#pickVideo').onclick = () => $('#fVideo').click(); $('#pickVideoLib').onclick = () => $('#fVideoLib').click(); $('#pickPhotos').onclick = () => $('#fPhotos').click();
for (const id of ['fVideo', 'fVideoLib']) $('#' + id).onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importVideo(f); };
$('#fPhotos').onchange = e => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) importPhotos(fs); };
app.onReceive(part => { const f = part.file; if (!f) return; if (/\.(ply|obj|stl|glb)$/i.test(f.name)) { go('view'); openModels([f]); return; } go('capture'); setMode('import'); if (/^video\//.test(f.type) || /\.(mp4|mov|webm|m4v)$/i.test(f.name)) importVideo(f); else importPhotos([f]); });
let busy = false;
async function seek(v, t) { if (Math.abs(v.currentTime - t) < 1e-4) return; const p = once(v, 'seeked', 6000); v.currentTime = t; await p; }

async function importVideo(file) {
  if (busy) return; busy = true; const url = URL.createObjectURL(file), v = el('video', { muted: true, playsInline: true, preload: 'auto' });
  try {
    work('Opening the video…', 0); v.src = url; await once(v, 'loadedmetadata', 20000);
    try { await v.play(); v.pause(); } catch (e) { /* not needed everywhere */ }
    let dur = v.duration; if (!isFinite(dur) || dur <= 0) throw new Error('the length of this video cannot be read');
    const vw = v.videoWidth, vh = v.videoHeight, n = Math.min(900, Math.max(12, Math.round(dur * 8))), dt = dur / n;
    // pass 1: measure every sample at small size
    const samples = [], pairs = []; let prev = null;
    for (let i = 0; i < n; i++) {
      const t = Math.min(dur - 0.05, (i + 0.5) * dt); await seek(v, t); const f = small(v, vw, vh), m = prev ? C.pairMotion(prev.g, f.g, f.w, f.h) : { mag: 0, middle: 0, border: 0, midMag: 0 };
      if (prev) pairs.push(m); samples.push({ t, sharp: C.sharpness(f.g, f.w, f.h), ...m }); prev = f;
      if (i % 5 === 0) { work('Reading the video', 0.6 * i / n, `${i} of ${n} frames measured`); await sleep(0); }
    }
    S.detected = C.classify(pairs); const k = kind(), p = C.plan({ ...S.setup, motion: k });
    const picks = C.pickOffline(samples, { step: p.step, max: p.max, kind: k });
    // pass 2: take the chosen frames at full size
    for (let q = 0; q < picks.length; q++) {
      const s = samples[picks[q]]; await seek(v, s.t); const g = await grab(v, vw, vh, p.edge);
      await addStill({ ...g, t: +s.t.toFixed(3), source: 'video', sharp: s.sharp, pose: null });
      work('Keeping stills', 0.6 + 0.4 * (q + 1) / picks.length, `${q + 1} of ${picks.length}`); await sleep(0);
    }
    capInfo(`${picks.length} stills kept from ${dur.toFixed(0)} s of video (${vw}×${vh}). ${verdict()}`, 'ok'); persist();
  } catch (e) { capInfo(`This video could not be read here (${e.message || e}). Try a shorter clip, or take photos instead.`, 'warn'); }
  finally { work(null); URL.revokeObjectURL(url); busy = false; }
}
async function importPhotos(files) {
  if (busy) return; busy = true; files.sort((a, b) => (a.lastModified - b.lastModified) || a.name.localeCompare(b.name)); const p = plan(), pairs = []; let prev = null, bad = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i]; work('Adding photos', i / files.length, `${i + 1} of ${files.length}`);
      let bmp; try { bmp = await createImageBitmap(f); } catch (e) { bad++; continue; }
      const sm = small(bmp, bmp.width, bmp.height), sharp = C.sharpness(sm.g, sm.w, sm.h); if (prev && prev.w === sm.w && prev.h === sm.h) pairs.push(C.pairMotion(prev.g, sm.g, sm.w, sm.h)); prev = sm;
      // keep the camera's own file when it is a JPEG that fits: it carries the lens data the solver likes
      const keep = f.type === 'image/jpeg' && (S.setup.density === 'high' || Math.max(bmp.width, bmp.height) <= p.edge);
      const g = keep ? { blob: f.slice(0, f.size, 'image/jpeg'), w: bmp.width, h: bmp.height, thumb: thumbOf(bmp, bmp.width, bmp.height) } : await grab(bmp, bmp.width, bmp.height, p.edge);
      await addStill({ ...g, t: null, source: keep ? 'photo' : 'photo-resized', sharp, pose: null }); bmp.close?.(); await sleep(0);
    }
    if (pairs.length >= 4) S.detected = C.classify(pairs);
    capInfo(`${files.length - bad} photos added${bad ? `, ${bad} could not be read` : ''}. ${verdict()}`, bad ? 'warn' : 'ok'); persist();
  } finally { work(null); busy = false; }
}
function verdict() { const p = plan(), n = stills.filter(s => !s.off).length; return n < p.min ? `That is fewer than the ${p.min} this preset works best with: add another pass.` : n > p.max ? `That is more than this preset needs (${p.max}); processing will be slower.` : 'That is a good number for this preset.'; }

// ---------- capture: live camera ------------------------------------------------------------------------------------
const cam = $('#cam'); let stream = null, loop = 0, picker = null, livePrev = null, livePairs = [], turnAcc = 0, gyroSum = 0, gyroN = 0, pose = null, headings = new Set(), sensors = false;
function onMotion(e) { const r = e.rotationRate; if (!r || r.alpha == null) return; sensors = true; const dt = (e.interval > 1 ? e.interval / 1000 : e.interval) || 0.016, rate = Math.hypot(r.alpha || 0, r.beta || 0, r.gamma || 0); turnAcc += rate * dt; gyroSum += rate; gyroN++; }
function onOrient(e) { if (e.alpha == null) return; pose = { alpha: +e.alpha.toFixed(1), beta: +(e.beta || 0).toFixed(1), gamma: +(e.gamma || 0).toFixed(1) }; }
async function liveStart() {
  // ask for the motion sensors first: on iPhone this must happen directly in the tap
  let sens = Promise.resolve('none');
  try { if (typeof DeviceMotionEvent !== 'undefined' && DeviceMotionEvent.requestPermission) sens = DeviceMotionEvent.requestPermission(); else if (typeof DeviceMotionEvent !== 'undefined') sens = Promise.resolve('granted'); } catch (e) { /* none */ }
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } } }); }
  catch (e) { $('#liveNote').textContent = liveNoteText(false) + ` (${e.name || e})`; $('#liveNote').className = 'hint warn'; return; }
  try { if (await sens === 'granted') { addEventListener('devicemotion', onMotion); addEventListener('deviceorientation', onOrient); } } catch (e) { /* without sensors */ }
  cam.srcObject = stream; await cam.play(); $('#stage').style.display = 'block'; $('#stage').style.aspectRatio = `${cam.videoWidth}/${cam.videoHeight}`;
  $('#liveGo').textContent = 'Stop camera'; $('#shutter').disabled = false; const p = plan(); picker = new C.LivePicker({ step: p.step, deg: p.deg, sharp: p.sharp }); if (stills.length) picker.first = false;
  livePrev = null; livePairs = []; turnAcc = 0; gyroSum = gyroN = 0; loop = setInterval(liveTick, 110);
  setTimeout(() => { $('#sensNote').textContent = sensors ? 'Motion sensors on.' : 'No motion sensors: stills are timed by the picture alone.'; }, 1500);
}
function liveStop() { if (!stream) return; clearInterval(loop); stream.getTracks().forEach(t => t.stop()); stream = null; cam.srcObject = null; removeEventListener('devicemotion', onMotion); removeEventListener('deviceorientation', onOrient);
  $('#stage').style.display = 'none'; $('#liveGo').textContent = 'Start camera'; $('#shutter').disabled = true; if (livePairs.length >= 4) { S.detected = C.classify(livePairs, gyroN ? gyroSum / gyroN : null); persist(); } }
let taking = false;
async function liveTick() {
  if (!stream || taking || !cam.videoWidth) return; const f = small(cam, cam.videoWidth, cam.videoHeight), sharp = C.sharpness(f.g, f.w, f.h);
  const m = livePrev ? C.pairMotion(livePrev.g, f.g, f.w, f.h) : { mag: 0, middle: 0, border: 0, midMag: 0 }; if (livePrev) { livePairs.push(m); if (livePairs.length > 60) livePairs.shift(); } livePrev = f;
  const turned = turnAcc; turnAcc = 0; const det = livePairs.length >= 8 ? C.classify(livePairs, gyroN ? gyroSum / gyroN : null) : null; if (det && det.kind !== 'unknown') S.detected = det;
  const k = kind(), r = picker.feed({ ...m, sharp, turned }, k);
  $('#hudKind').textContent = ({ orbit: 'Around the object', turntable: 'Turntable', space: 'Space' })[k] + (r.hold ? ' · hold steady' : ''); $('#meter i').style.width = Math.min(100, (r.progress ?? 0) * 100) + '%';
  if (r.keep && S.trigger === 'auto') await liveTake(sharp);
}
async function liveTake(sharp) {
  if (!stream || taking) return; taking = true;
  try { const g = await grab(cam, cam.videoWidth, cam.videoHeight, plan().edge); await addStill({ ...g, t: +(performance.now() / 1000).toFixed(2), source: 'live', sharp: sharp ?? null, pose: pose ? { ...pose } : null });
    if (pose) { headings.add(Math.floor(pose.alpha / 10) % 36); drawRing(); } $('#hudN').textContent = stills.length; const fl = $('#flash'); fl.style.opacity = .5; setTimeout(() => fl.style.opacity = 0, 60); }
  finally { taking = false; }
}
function drawRing() { const c = $('#ring'), x = c.getContext('2d'); x.clearRect(0, 0, 168, 168); x.lineWidth = 12; for (let i = 0; i < 36; i++) { x.beginPath(); x.strokeStyle = headings.has(i) ? '#ff6a13' : '#ffffff33'; x.arc(84, 84, 66, (i * 10 - 90 + 1.5) * Math.PI / 180, (i * 10 - 90 + 8.5) * Math.PI / 180); x.stroke(); } }
$('#liveGo').onclick = () => stream ? liveStop() : liveStart(); $('#shutter').onclick = () => { if (picker) { picker.acc = 0; picker.turn = 0; picker.due = 0; picker.since = 0; } liveTake(null); };
$('#trigAuto').onclick = () => { S.trigger = 'auto'; trig(); }; $('#trigMan').onclick = () => { S.trigger = 'manual'; trig(); };
const trig = () => { $('#trigAuto').classList.toggle('on', S.trigger === 'auto'); $('#trigMan').classList.toggle('on', S.trigger === 'manual'); persist(); };

// ---------- stills --------------------------------------------------------------------------------------------------
const KIND = { orbit: 'The camera goes around the object', turntable: 'The object turns in front of a still camera', space: 'A space is being scanned', unknown: 'Not clear from the capture' };
function renderStills() {
  const d = S.detected, k = kind(); $('#kindHead').textContent = d ? `Read from the capture: ${KIND[d.kind].toLowerCase()}.` : 'Nothing read from a capture yet.';
  $('#kindWhy').textContent = (d ? d.why + ' ' : '') + (S.kindUser || S.setup.motion !== 'auto' ? `You set: ${KIND[k].toLowerCase()}.` : d && d.kind !== 'unknown' ? '' : `Treated as: ${KIND[k].toLowerCase()}.`);
  $$('[data-kind]').forEach(b => { b.classList.toggle('on', k === b.dataset.kind); b.onclick = () => { S.kindUser = b.dataset.kind; persist(); renderStills(); }; });
  const live = stills.filter(s => !s.off), bl = new Set(C.blurred(stills.map(s => s.sharp ?? 1e9))), size = live.reduce((n, s) => n + s.blob.size, 0);
  $('#stillInfo').textContent = stills.length ? `${live.length} stills in use, ${kb(size)}. ${verdict()}${k === 'turntable' && !S.keys.some(q => q.role === 'background' && q.picks.length) ? ' Turntable scans need the background masked: mark its colour under Colours.' : ''}` : 'No stills yet. Capture some first.';
  $('#grid').replaceChildren(...stills.map((s, i) => { const f = el('figure', {}, [el('img', { src: s.thumb, alt: `Still ${i + 1}`, loading: 'lazy' }), el('figcaption', {}, [String(i + 1)])]); f.classList.toggle('off', s.off); f.classList.toggle('blur', bl.has(i));
    f.onclick = () => { s.off = !s.off; dbPut(s); f.classList.toggle('off', s.off); count(); }; return f; }));
  count();
}
$('#dropBlur').onclick = () => { for (const i of C.blurred(stills.map(s => s.sharp ?? 1e9))) { stills[i].off = true; dbPut(stills[i]); } renderStills(); };
$('#dropOff').onclick = () => { for (const s of stills.filter(s => s.off)) dbDel(s.id); stills = stills.filter(s => !s.off); renderStills(); };
let armed = 0; $('#clearAll').onclick = e => { if (Date.now() - armed > 4000) { armed = Date.now(); e.target.textContent = 'Tap again to clear all'; setTimeout(() => e.target.textContent = 'Clear all', 4000); return; }
  stills = []; dbClear(); S.detected = null; S.kindUser = null; headings = new Set(); persist(); e.target.textContent = 'Clear all'; renderStills(); };

// ---------- colours -------------------------------------------------------------------------------------------------
const TINT = [[255, 106, 19], [60, 200, 255], [190, 120, 255], [255, 220, 60], [120, 255, 150], [255, 90, 160]];
const pickCv = $('#pick'), maskCv = $('#mask'); let pickData = null, pickToken = 0;
async function showPick() {
  const live = stills.filter(s => !s.off); if (!live.length) { $('#pickLabel').textContent = 'No stills yet'; pickCv.width = pickCv.height = 0; maskCv.width = maskCv.height = 0; pickData = null; return; }
  S.pickAt = (S.pickAt % live.length + live.length) % live.length; const s = live[S.pickAt], tok = ++pickToken; $('#pickLabel').textContent = `Still ${S.pickAt + 1} of ${live.length}`;
  const bmp = await createImageBitmap(s.blob); if (tok !== pickToken) return; const k = Math.min(1, 640 / Math.max(bmp.width, bmp.height)), w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  pickCv.width = maskCv.width = w; pickCv.height = maskCv.height = h; const x = pickCv.getContext('2d', { willReadFrequently: true }); x.drawImage(bmp, 0, 0, w, h); pickData = x.getImageData(0, 0, w, h); bmp.close?.(); drawMask();
}
function drawMask() {
  const x = maskCv.getContext('2d'); x.clearRect(0, 0, maskCv.width, maskCv.height); maskCv.style.display = S.showMask ? 'block' : 'none'; if (!pickData) return;
  const keys = S.keys.filter(k => k.picks.length), n = pickData.width * pickData.height, { lab, share } = C.labelImage(pickData.data, n, keys);
  if (S.showMask && keys.length) { const out = x.createImageData(pickData.width, pickData.height); for (let i = 0; i < n; i++) if (lab[i] >= 0) { const c = keys[lab[i]].role === 'background' ? [20, 20, 20] : TINT[S.keys.indexOf(keys[lab[i]]) % TINT.length]; out.data.set([c[0], c[1], c[2], 215], i * 4); } x.putImageData(out, 0, 0); }
  keys.forEach((k, i) => { const e = document.querySelector(`[data-share="${S.keys.indexOf(k)}"]`); if (e) e.textContent = `${(share[i] * 100).toFixed(0)} % of this still`; });
}
function renderKeys() {
  $('#keys').replaceChildren(...S.keys.map((k, i) => {
    const name = el('input', { type: 'text', value: k.name, ariaLabel: 'Key name' }); name.oninput = () => { k.name = name.value; persist(); };
    const spread = el('input', { type: 'range', min: 0.05, max: 0.9, step: 0.01, value: k.spread, ariaLabel: 'Spread' }); spread.oninput = () => { k.spread = +spread.value; persist(); drawMask(); };
    const del = el('button', { type: 'button' }, ['Remove']); del.onclick = ev => { ev.stopPropagation(); S.keys.splice(i, 1); S.activeKey = Math.min(S.activeKey, S.keys.length - 1); persist(); renderKeys(); drawMask(); };
    const sw = k.picks.map((p, j) => { const b = el('button', { type: 'button', className: 'sw', title: 'Remove this pick', ariaLabel: `Pick ${C.hex(p.rgb)}, tap to remove` }); b.style.background = C.hex(p.rgb); b.onclick = ev => { ev.stopPropagation(); k.picks.splice(j, 1); persist(); renderKeys(); drawMask(); }; return b; });
    const box = el('div', { className: 'key' + (i === S.activeKey ? ' on' : '') }, [
      el('div', { className: 'row' }, [el('b', {}, [k.role === 'background' ? 'Background · mask out' : 'Part · split off']), el('div', { className: 'sp' }), del]),
      el('div', { className: 'row' }, [name]), el('div', { className: 'row' }, [el('span', { className: 'hint' }, ['Spread']), spread]),
      el('div', { className: 'row' }, [...sw, el('span', { className: 'hint' }, [k.picks.length ? '' : i === S.activeKey ? 'Tap the colour on the still.' : 'Tap here, then tap the colour on the still.'])]),
      el('div', { className: 'hint' })]);
    box.lastChild.dataset.share = i; box.onclick = ev => { if (ev.target.closest('input,button')) return; S.activeKey = i; renderKeys(); }; return box; }));
}
function addKey(role) { const n = S.keys.filter(k => k.role === role).length + 1; S.keys.push({ name: role === 'background' ? (n > 1 ? `Background ${n}` : 'Background') : `Part ${n}`, role, spread: 0.3, picks: [] }); S.activeKey = S.keys.length - 1; persist(); renderKeys(); }
$('#addPart').onclick = () => addKey('part'); $('#addBack').onclick = () => addKey('background');
pickCv.onclick = e => { if (!pickData) return; if (S.activeKey < 0) { if (!S.keys.length) addKey('part'); else S.activeKey = 0; }
  const r = pickCv.getBoundingClientRect(), x = Math.floor((e.clientX - r.left) / r.width * pickData.width), y = Math.floor((e.clientY - r.top) / r.height * pickData.height);
  S.keys[S.activeKey].picks.push({ rgb: C.samplePatch(pickData.data, pickData.width, pickData.height, x, y, 3) }); persist(); renderKeys(); drawMask(); };
$('#prevStill').onclick = () => { S.pickAt--; showPick(); }; $('#nextStill').onclick = () => { S.pickAt++; showPick(); };
$('#maskToggle').onclick = e => { S.showMask = !S.showMask; e.target.classList.toggle('on', S.showMask); drawMask(); };
function renderColours() { renderKeys(); showPick(); }

// ---------- send ----------------------------------------------------------------------------------------------------
const info = (t, cls = '') => { const e = $('#sendInfo'); e.textContent = t; e.className = 'hint ' + cls; };
function renderSend() {
  if (!busy) { ready = []; renderReady(); } $('#saveJob').textContent = inClaude ? 'Save scan job' : 'Pack scan';
  const live = stills.filter(s => !s.off), size = live.reduce((n, s) => n + s.blob.size, 0), p = plan(), keys = S.keys.filter(k => k.picks.length), d = C.DENSITY[S.setup.density];
  const rows = [['Scan', S.setup.name || 'Unnamed scan'], ['Subject', `${C.SUBJECTS[S.setup.subject].name}, ${C.SETTINGS[S.setup.setting].name.toLowerCase()}`], ['Capture', KIND[kind()]],
    ['Stills', `${live.length} (${kb(size)}), up to ${p.edge} px`], ['Make', `${C.OUTPUTS[S.setup.output]}, ${d.name.toLowerCase()} density`], ...(S.setup.output === 'splat' ? [] : [['Mesh files', C.meshFiles(S.setup.files).map(k => C.MESH_FILES[k].name).join(', ')]]), ['Colour keys', keys.length ? keys.map(k => `${k.name} (${k.role === 'background' ? 'mask out' : 'split off'})`).join(', ') : 'none'],
    ['Masks', keys.some(k => k.role === 'background') ? 'written for every still from the background colour' : kind() === 'turntable' ? 'none: a turntable scan needs a background colour' : 'none'],
    ['Scale', S.setup.scaleMm > 0 ? `marker ${S.setup.scaleMm} mm` : 'none: the model will need scaling in Rhino']];
  $('#summary').replaceChildren(el('table', {}, rows.map(([a, b]) => el('tr', {}, [el('td', { style: 'color:var(--dim);padding:3px 14px 3px 0;vertical-align:top' }, [a]), el('td', {}, [b])]))));
  $('#saveJob').disabled = !live.length; if (!live.length) info('Capture some stills first.');
}
// the keep / ignore mask of one still from the background keys, as a PNG the size of the still
const mkCv = el('canvas'), mkOut = el('canvas');
async function maskPng(still, keys) {
  const bmp = await createImageBitmap(still.blob), k = Math.min(1, 960 / Math.max(bmp.width, bmp.height)), w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  mkCv.width = w; mkCv.height = h; const x = mkCv.getContext('2d', { willReadFrequently: true }); x.drawImage(bmp, 0, 0, w, h);
  const { lab } = C.labelImage(x.getImageData(0, 0, w, h).data, w * h, keys); x.putImageData(new ImageData(C.maskRGBA(lab), w, h), 0, 0);
  mkOut.width = bmp.width; mkOut.height = bmp.height; const o = mkOut.getContext('2d'); o.imageSmoothingEnabled = false; o.drawImage(mkCv, 0, 0, bmp.width, bmp.height); bmp.close?.();
  return new Uint8Array(await (await new Promise(r => mkOut.toBlob(r, 'image/png'))).arrayBuffer());
}
// On its own web address the packed files wait in `ready` and go out on a second tap: phones only open the share sheet
// (Google Drive, Files, AirDrop) straight from a tap, and packing takes too long to count as one.
let ready = [];
const asFile = r => new File([r.data], r.filename, { type: 'application/zip' });
function download(file) { const a = el('a', { href: URL.createObjectURL(file), download: file.name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
function canShare(files) { try { return !!navigator.share && !!navigator.canShare?.({ files }); } catch (e) { return false; } }
function renderReady() {
  const box = $('#ready'); box.hidden = !ready.length; if (!ready.length) { box.replaceChildren(); return; }
  const files = ready.map(asFile), together = canShare(files);
  const share = async (list, b) => { b.disabled = true;
    try { await navigator.share({ files: list }); info('Shared. If you chose the scans inbox in Google Drive, the computer takes it from there once the upload finishes.', 'ok'); }
    catch (e) { info(e.name === 'AbortError' ? 'Not shared. The scan is still ready: tap Share again.' : `The share sheet did not open (${e.message || e}). Use Download instead.`, 'warn'); }
    finally { b.disabled = false; } };
  const btn = (text, fn, cls = '') => { const b = el('button', { type: 'button', className: cls }, [text]); b.onclick = () => fn(b); return b; };
  const rows = [];
  if (together) rows.push(btn(files.length > 1 ? `Share all ${files.length} parts` : 'Share scan', b => share(files, b), 'pri'));
  else if (files.length > 1 && canShare([files[0]])) files.forEach((f, i) => rows.push(btn(`Share part ${i + 1} of ${files.length}`, b => share([f], b), 'pri')));
  files.forEach((f, i) => rows.push(btn(files.length > 1 ? `Download part ${i + 1}` : 'Download', () => download(f))));
  box.replaceChildren(...rows);
}
$('#saveJob').onclick = async () => {
  const live = stills.filter(s => !s.off); if (!live.length || busy) return; busy = true; $('#saveJob').disabled = true; ready = []; renderReady(); const packed = [];
  try {
    const base = C.safe(S.setup.name || app.project?.name || 'scan'), id = base.replace(/ /g, '-').toLowerCase() + '-' + new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const backKeys = S.keys.filter(k => k.role === 'background' && k.picks.length).map(k => ({ ...k, picks: k.picks.map(q => ({ rgb: q.rgb })) }));
    const names = live.map((s, i) => `images/${String(i + 1).padStart(4, '0')}.jpg`), groups = C.parts(live.map(s => s.blob.size), inClaude ? 45e6 : 250e6); let done = 0;
    for (let g = 0; g < groups.length; g++) {
      info(`Packing part ${g + 1} of ${groups.length}…`); await sleep(30);
      const job = C.job({ id, name: S.setup.name || base, project: app.project?.name || null, setup: S.setup, mode: live.some(s => s.source === 'live') ? 'live' : 'import', keys: S.keys, detected: S.detected ? { ...S.detected, used: kind() } : { kind: kind(), used: kind() },
        masksWritten: backKeys.length > 0, device: navigator.userAgent.slice(0, 160), stills: live.map((s, i) => ({ file: names[i], w: s.w, h: s.h, t: s.t, source: s.source, sharp: s.sharp, pose: s.pose })), parts: groups.length, part: g + 1 });
      const files = [{ name: 'job.json', data: new TextEncoder().encode(JSON.stringify(job, null, 1)) }]; for (const i of groups[g]) { files.push({ name: names[i], data: new Uint8Array(await live[i].blob.arrayBuffer()) });
        if (backKeys.length) { files.push({ name: names[i].replace('images/', 'masks/') + '.png', data: await maskPng(live[i], backKeys) }); if (i % 4 === 0) { info(`Part ${g + 1} of ${groups.length}: masking still ${i + 1} of ${live.length}…`); await sleep(0); } } }
      const data = C.zip(files), filename = `${base} scan${groups.length > 1 ? ` part ${g + 1} of ${groups.length}` : ''}.zip`;
      if (!inClaude) { packed.push({ filename, data }); done++; continue; }
      info(`${filename} (${kb(data.length)}) is ready: confirm the save prompt.`);
      await app.save({ filename, data, part: { type: 'pack', units: 'mm', meta: { kind: 'scan', stills: groups[g].length, make: S.setup.output, part: g + 1, parts: groups.length } } }); done++;
    }
    if (!inClaude) { ready = packed; renderReady(); info(`Packed: ${live.length} stills, ${kb(packed.reduce((n, p) => n + p.data.length, 0))}. Now share it to the scans inbox in Google Drive.`, 'ok'); return; }
    info(`Saved ${done} file${done > 1 ? 's' : ''} with ${live.length} stills. Keep all parts together for processing.`, 'ok');
  } catch (e) {
    const why = { declined: 'The save was declined or timed out. Press Save scan job again.', rate_limited: 'A save prompt is already open: answer it first.', too_large: 'The file is too large for this destination: lower the density or leave out some stills.', unavailable: 'Saving is not available in this view.', host_unavailable: 'This view cannot save files: open Scan Studio in a browser.' }[e?.code];
    info('Not saved: ' + (why || e?.message || e), 'warn');
  } finally { busy = false; $('#saveJob').disabled = false; }
};

// ---------- view: the results of a processed scan -------------------------------------------------------------------------
let viewer = null, viewLoading = null;
const KINDS = { mesh: 'Mesh', points: 'Point cloud', splat: 'Splat' }, num = n => n.toLocaleString('en-GB');
const vinfo = (t, cls = '') => { const e = $('#viewInfo'); e.textContent = t; e.className = 'hint ' + cls; };
async function viewOpen() {
  if (viewer) { viewer.resume(); return viewer; }
  viewLoading ||= import('./viewer.js').then(m => { viewer = m.createViewer($('#viewCv')); if (S.tab !== 'view') viewer.pause(); return viewer; })
    .catch(e => { viewLoading = null; vinfo(`The 3D view could not start here (${e.message || e}).`, 'warn'); return null; });
  return viewLoading;
}
function renderLayers() {
  const Ls = viewer?.layers || []; $('#viewEmpty').hidden = Ls.length > 0;
  $('#viewRoom').hidden = !Ls.some(L => L.focus); $('#viewRoom').textContent = viewer?.objectOnly() ? 'Show the room' : 'Object only';
  $('#layers').replaceChildren(...Ls.map(L => { const show = el('button', { type: 'button' }, [L.object.visible ? 'Hide' : 'Show']), close = el('button', { type: 'button', ariaLabel: 'Close ' + L.name }, ['Close']);
    show.classList.toggle('on', L.object.visible); show.onclick = () => { viewer.show(L.id, !L.object.visible); renderLayers(); }; close.onclick = () => { viewer.remove(L.id); renderLayers(); };
    return el('div', { className: 'layer' }, [el('div', {}, [el('b', {}, [L.name]), el('small', {}, [`${KINDS[L.kind]}: ${L.kind === 'mesh' ? num(L.faces) + ' faces' : L.kind === 'splat' ? num(L.count) + ' splats' : num(L.count) + ' points'}, ${kb(L.bytes)}${L.focus && viewer.objectOnly() ? ', room left out' : ''}`])]), el('div', { className: 'sp' }), show, close]); }));
}
async function openModels(files) {
  const v = await viewOpen(); if (!v) return; let bad = 0, last = '';
  for (const f of files) { vinfo(`Opening ${f.name} (${kb(f.size)})…`); await sleep(30);
    try { await v.add(f); } catch (e) { bad++; last = `${f.name}: ${e.message || e}`; } renderLayers(); }
  vinfo(bad ? `Could not open ${last}` : files.length > 1 ? 'Opened. Results of the same scan overlap, so one is shown at a time: use Show and Hide.' : '', bad ? 'warn' : '');
}
$('#openModel').onclick = () => $('#fModel').click(); $('#fModel').onchange = e => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) openModels(fs); };
$('#viewRoom').onclick = () => { viewer?.objectOnly(!viewer.objectOnly()); renderLayers(); };
$('#viewFit').onclick = () => viewer?.fit(); $('#viewTurn').onclick = () => viewer?.turn(); $('#viewClear').onclick = () => { viewer?.clear(); renderLayers(); vinfo(''); };

// ---------- start ---------------------------------------------------------------------------------------------------
(async () => {
  const ok = liveAllowed(); $('#liveNote').textContent = liveNoteText(ok); $('#liveGo').disabled = !ok; if (!ok && S.mode === 'live') S.mode = 'import';
  setMode(ok && !localStorage.getItem(LS) ? 'live' : S.mode); trig(); renderSetup(); drawRing();
  db = await idb(); const saved = await tx('readonly', st => st.getAll()); if (saved?.length) { stills = saved.sort((a, b) => (a.ord || 0) - (b.ord || 0)); count(); }
  go(S.tab === 'capture' || S.tab === 'setup' ? S.tab : stills.length ? S.tab : 'setup');
})();
// for tests
window.scanStudio = { S, C, get stills() { return stills; }, go, importVideo, importPhotos, openModels, get viewer() { return viewer; } };
