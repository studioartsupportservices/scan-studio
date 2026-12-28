// Scan Studio viewer: shows the results of a processed scan (mesh, point cloud, Gaussian splat) in one 3D view.
// Loaded only when the View step is opened, so capturing stays light.
import * as THREE from './lib/three.module.min.js';
import { OrbitControls } from './lib/OrbitControls.js';
import { parseModel, bounds, focus, depthOrder } from './ply.js';

const SPLAT_VS = `
attribute float size; attribute float alpha; varying vec4 vCol; uniform float uScale; uniform float uMax; uniform vec4 uKeep;
void main() {
  // object only: what is outside the ball, and blobs as wide as the room's fog, are put out of sight
  if (uKeep.w > 0.0 && (distance(position, uKeep.xyz) > uKeep.w || size > 0.12 * uKeep.w)) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 1.0; vCol = vec4(0.0); return; }
  vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv;
  float px = 3.0 * size * uScale / max(1e-6, -mv.z);            // 3 sigma each side
  vCol = vec4(color, alpha * clamp(px / 1.5, 0.0, 1.0));           // blobs smaller than a pixel fade instead of sparkling
  gl_PointSize = clamp(px, 1.5, uMax); }`;
const SPLAT_FS = `
varying vec4 vCol;
void main() { vec2 p = gl_PointCoord * 2.0 - 1.0; float r2 = dot(p, p); if (r2 > 1.0) discard;
  gl_FragColor = vec4(vCol.rgb, vCol.a * exp(-4.5 * r2)); }`;

export function createViewer(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1)); renderer.setClearColor(0x0c0d10);
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000), root = new THREE.Group(); scene.add(root);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x555555, 2.2)); const sun = new THREE.DirectionalLight(0xffffff, 1.4); sun.position.set(1, 2, 3); camera.add(sun); scene.add(camera);
  const orbit = new OrbitControls(camera, canvas); orbit.enableDamping = true; orbit.dampingFactor = 0.12;
  const layers = [], maxPoint = (() => { const gl = renderer.getContext(), r = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE); return r ? r[1] : 64; })();
  let dirty = true, turn = 0, raf = 0, lastSort = 0, sortDir = new THREE.Vector3(), alive = true, objectOnly = true;
  // the part of a layer to frame: the object when one was found and the room is being left out, else everything
  const frameOf = (L) => objectOnly && L.focus ? L.focus : L.bounds;
  const applyKeep = () => { for (const L of layers) if (L.kind === 'splat') L.object.material.uniforms.uKeep.value.set(...(objectOnly && L.focus ? [...L.focus.center, L.focus.radius] : [0, 0, 0, 0])); dirty = true; };
  // scans come out with the camera's axes (y down, z forward): start turned over, and let the person turn it further
  const applyTurn = () => { root.rotation.set(Math.PI + (turn % 4) * Math.PI / 2, 0, 0); root.updateMatrixWorld(true); dirty = true; };
  applyTurn();

  function size() { const w = canvas.clientWidth || 300, h = canvas.clientHeight || 300; if (canvas.width !== Math.round(w * renderer.getPixelRatio()) || canvas.height !== Math.round(h * renderer.getPixelRatio())) { renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); dirty = true; } }
  function sortSplats(force) {
    const now = performance.now(); if (!force && now - lastSort < 200) return false;
    const inv = new THREE.Matrix3().setFromMatrix4(root.matrixWorld).invert(), d = camera.getWorldDirection(new THREE.Vector3()).applyMatrix3(inv).normalize();
    if (!force && d.dot(sortDir) > 0.9995) return false; sortDir.copy(d); lastSort = now;
    for (const L of layers) if (L.kind === 'splat' && L.object.visible) { const idx = L.object.geometry.index; depthOrder(L.data.positions, [d.x, d.y, d.z], idx.array); idx.needsUpdate = true; }
    return true;
  }
  function frame() {
    if (!alive) return; raf = requestAnimationFrame(frame); size(); const moved = orbit.update();
    if (moved || dirty) { if (layers.some(L => L.kind === 'splat')) { for (const L of layers) if (L.kind === 'splat') L.object.material.uniforms.uScale.value = canvas.height / (2 * Math.tan(camera.fov * Math.PI / 360)); if (sortSplats(dirty)) dirty = true; }
      renderer.render(scene, camera); dirty = false; }
  }
  function fit() {
    const shown = layers.filter(L => L.object.visible); if (!shown.length) return;
    let c = [0, 0, 0], r = 0; for (const L of shown) { c = c.map((v, i) => v + frameOf(L).center[i] / shown.length); }
    for (const L of shown) r = Math.max(r, frameOf(L).radius + Math.hypot(...frameOf(L).center.map((v, i) => v - c[i])));
    const mid = new THREE.Vector3(...c).applyMatrix4(root.matrixWorld), dist = r / Math.sin(camera.fov * Math.PI / 360) * 1.2;
    orbit.target.copy(mid); camera.position.copy(mid).add(new THREE.Vector3(0.55, 0.35, 1).normalize().multiplyScalar(dist)); camera.near = dist / 500; camera.far = dist * 50; camera.updateProjectionMatrix(); orbit.update(); dirty = true;
  }

  function build(data) {
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
    if (data.colors) g.setAttribute('color', new THREE.BufferAttribute(data.colors, 3, true));
    if (data.kind === 'mesh') { g.setIndex(new THREE.BufferAttribute(data.indices, 1)); g.computeVertexNormals();
      return new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: !!data.colors, color: data.colors ? 0xffffff : 0xb9bec8, roughness: 0.85, metalness: 0, side: THREE.DoubleSide })); }
    if (data.kind === 'points') return new THREE.Points(g, new THREE.PointsMaterial({ vertexColors: !!data.colors, color: data.colors ? 0xffffff : 0xb9bec8, size: 2, sizeAttenuation: false }));
    g.setAttribute('size', new THREE.BufferAttribute(data.sizes, 1)); g.setAttribute('alpha', new THREE.BufferAttribute(data.alphas, 1));
    const order = new Uint32Array(data.count); for (let i = 0; i < order.length; i++) order[i] = i; g.setIndex(new THREE.BufferAttribute(order, 1));
    const o = new THREE.Points(g, new THREE.ShaderMaterial({ vertexShader: SPLAT_VS, fragmentShader: SPLAT_FS, vertexColors: true, transparent: true, depthWrite: false, depthTest: true, uniforms: { uScale: { value: 500 }, uMax: { value: maxPoint }, uKeep: { value: new THREE.Vector4(0, 0, 0, 0) } } }));
    o.frustumCulled = false; o.renderOrder = 2; return o;
  }

  const api = {
    layers,
    // file: a File or Blob with a name. Returns the layer: { id, name, kind, count, faces, object }
    async add(file) {
      const data = parseModel(file.name, await file.arrayBuffer()), object = build(data);
      const L = { id: Math.random().toString(36).slice(2), name: file.name || 'model.ply', kind: data.kind, count: data.count, faces: data.faces, bytes: file.size, data, object, bounds: bounds(data.positions, data.kind === 'splat' ? 0.94 : 0.98) };
      // a splat or a point cloud usually holds the room too: find the object in it. Only when that leaves a real part out, and keeps a real part in.
      if (L.kind !== 'mesh') { const f = focus(data.positions); if (f && f.share > 0.15 && f.share < 0.9 && f.radius < L.bounds.radius) L.focus = { center: f.center, radius: Math.min(f.radius, L.bounds.radius), share: f.share }; }
      // a mesh and a splat of the same scan sit on top of each other: show the newest of the solid kinds, keep the rest a tap away
      if (L.kind !== 'points') for (const o of layers) if (o.kind !== 'points') o.object.visible = false;
      if (L.kind === 'points' && layers.some(o => o.object.visible)) object.visible = false;
      root.add(object); layers.push(L); applyKeep(); sortDir.set(0, 0, 0); if (layers.filter(o => o.object.visible).length <= 1 || L.object.visible) fit(); dirty = true; return L;
    },
    show(id, on) { const L = layers.find(l => l.id === id); if (L) { L.object.visible = on; sortDir.set(0, 0, 0); dirty = true; } },
    remove(id) { const i = layers.findIndex(l => l.id === id); if (i < 0) return; const L = layers[i]; root.remove(L.object); L.object.geometry.dispose(); L.object.material.dispose(); layers.splice(i, 1); dirty = true; },
    clear() { for (const L of [...layers]) api.remove(L.id); },
    fit, turn() { turn++; applyTurn(); sortDir.set(0, 0, 0); fit(); },
    redraw() { dirty = true; },
    // object only (the start): frame the object and hide the room in splats. Off: everything in the file.
    objectOnly(on) { if (on !== undefined) { objectOnly = !!on; applyKeep(); fit(); } return objectOnly; },
    pause() { alive = false; cancelAnimationFrame(raf); }, resume() { if (!alive) { alive = true; dirty = true; frame(); } },
    // for tests: draw now and say how much of the picture is not background
    coverage() { size(); orbit.update(); sortSplats(true); renderer.render(scene, camera); const gl = renderer.getContext(), w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let n = 0; for (let i = 0; i < px.length; i += 4) if (Math.abs(px[i] - 12) + Math.abs(px[i + 1] - 13) + Math.abs(px[i + 2] - 16) > 24) n++; return n / (w * h); },
  };
  orbit.addEventListener('change', () => { dirty = true; }); frame();
  return api;
}
