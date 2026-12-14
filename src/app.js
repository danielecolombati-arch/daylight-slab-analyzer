import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Rhino3dmLoader } from 'three/addons/loaders/3DMLoader.js';
import { makeSensorGrid, MAT_OPAQUE, MAT_GLASS } from './engine.js?v=202612141203';
import { makeDemo } from './demo.js?v=202612141203';
import { EN17037_CAPITALS, parseEPW } from './climate.js?v=202612141203';
import { contourSegments } from './contour.js?v=202612141203';
import { renderExploded } from './exploded.js?v=202612141203';
import { buildSunSamples } from './sun.js?v=202612141203';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { zipSync, strToU8 } from 'three/addons/libs/fflate.module.js';
import { makeXlsx } from './xlsx.js?v=202612141203';

const $ = (id) => document.getElementById(id);
const MAX_POINTS = 400000;
const ROLES = { mass: 'Massing (open façade)', slab: 'Slab', opaque: 'Opaque', core: 'Core (excluded)', glass: 'Glass', ignore: 'Ignore' };

// ------------------------------------------------------------------ viewer
const view = $('view');
// The 3D view needs WebGL. Some embedded viewers and locked-down browsers don't offer it:
// then everything else (upload, layers, calculations, results, CSV) keeps working without the 3D view.
let renderer, hasGL = true;
try {
  renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.localClippingEnabled = true;
  renderer.setClearColor(0xeceae5);
} catch (err) {
  hasGL = false;
  console.warn('WebGL unavailable, 3D view disabled:', err && err.message);
  const cv = document.createElement('canvas');
  renderer = { domElement: cv, setSize() {}, render() {}, setPixelRatio() {}, setClearColor() {}, dispose() {}, localClippingEnabled: true };
}
view.appendChild(renderer.domElement);
if (!hasGL) {
  const msg = document.createElement('div');
  msg.className = 'nogl';
  msg.innerHTML = '<b>3D view not available here</b>This browser or viewer has WebGL turned off, so the model and the coloured maps can’t be drawn. Uploading, layers, calculations, the results panel and the CSV export still work. For the 3D view and the exploded image, open the app in a normal browser tab (Chrome, Edge, Firefox or Safari).';
  document.querySelector('main').appendChild(msg);
  document.body.classList.add('nogl-mode');
}
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 5000);
camera.up.set(0, 0, 1);
camera.position.set(30, -40, 30);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
scene.add(new THREE.HemisphereLight(0xffffff, 0xb9b3a8, 2.2));
const dir = new THREE.DirectionalLight(0xffffff, 1.3); dir.position.set(-30, -50, 80); scene.add(dir);
const modelGroup = new THREE.Group(); scene.add(modelGroup);
const resultGroup = new THREE.Group(); scene.add(resultGroup);
const contourGroup = new THREE.Group(); scene.add(contourGroup);
const clipPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 1e9);

function resize() {
  const r = view.getBoundingClientRect();
  renderer.setSize(r.width, r.height, false);
  renderer.domElement.style.width = '100%'; renderer.domElement.style.height = '100%';
  camera.aspect = r.width / Math.max(1, r.height); camera.updateProjectionMatrix();
  contourGroup.children.forEach((l) => l.material.resolution.set(r.width, r.height));
}
new ResizeObserver(resize).observe(view); resize();
(function loop() { requestAnimationFrame(loop); controls.update(); updateCompass(); renderer.render(scene, camera); })();

// ------------------------------------------------------------------ state
let model = null;    // { name, layers:[{name,color,role,rho,tau,tris}], objects:[{layer, positions}] , bbox }
let result = null;   // { sensors, df: Float32Array, levels, spacing, eext }
let displayMode = 'zone';
let levelNames = [];
function levelName(i) { return (levelNames[i] && levelNames[i].trim()) || (result && result.levels[i] ? 'Level ' + fmtZ(result.levels[i].z) : 'Level'); }
let ghost = false;

// ------------------------------------------------------------------ loading
const drop = $('drop'), fileInput = $('file');
drop.onclick = () => fileInput.click();
fileInput.onchange = () => fileInput.files[0] && loadFile(fileInput.files[0]);
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) loadFile(f); };
$('demo').onclick = () => setModel(makeDemo(), 1);
$('units').onchange = () => { if (lastRaw) setModel(lastRaw.model, lastRaw.autoScale); };

let lastRaw = null;
const LIB = new URL("../vendor/rhino3dm/", import.meta.url).href;

const UNIT_SCALE = { 0: 1, 1: 1e-6, 2: 0.001, 3: 0.01, 4: 1, 5: 1000, 8: 0.0254, 9: 0.3048, 12: 0.1,
  none: 1, microns: 1e-6, millimeters: 0.001, centimeters: 0.01, meters: 1, kilometers: 1000, inches: 0.0254, feet: 0.3048, decimeters: 0.1 };
function unitScaleFrom(settings) {
  let u = settings && settings.modelUnitSystem;
  if (u && typeof u === 'object') u = u.value ?? u.name;
  if (typeof u === 'string') { const k = u.toLowerCase().replace('unitsystem.', ''); return UNIT_SCALE[k] ?? 1; }
  if (typeof u === 'number') return UNIT_SCALE[u] ?? 1;
  return 1;
}

async function loadFile(file) {
  setStatus('reading ' + file.name + '…');
  $('modelInfo').textContent = 'Loading…';
  try {
    const buf = await file.arrayBuffer();
    const loader = new Rhino3dmLoader(); loader.setLibraryPath(LIB);
    const obj = await new Promise((res, rej) => loader.parse(buf, res, rej));
    loader.dispose();
    const layersSrc = obj.userData.layers || [];
    // a layer is on only if it and all its parent layers are on (as Rhino displays it)
    const byId = new Map(layersSrc.map((l) => [l.id, l]));
    const shown = (l) => { for (let k = 0, x = l; x && k < 32; k++, x = byId.get(x.parentLayerId)) if (x.visible === false) return false; return true; };
    const layers = layersSrc.map((l) => ({
      name: l.fullPath || l.name || 'Layer',
      color: l.color ? `rgb(${l.color.r},${l.color.g},${l.color.b})` : '#cccccc',
      visible: shown(l),
    }));
    if (!layers.length) layers.push({ name: 'Default', color: '#cccccc' });
    const objects = [];
    obj.updateMatrixWorld(true);
    let skipped = 0, hiddenObjects = 0;
    obj.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      const at = o.userData?.attributes;
      if (at && (at.visible === false || at.mode?.value === 1)) { hiddenObjects++; return; } // hidden in Rhino
      const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry;
      const pos = g.attributes.position;
      if (!pos || pos.count < 3) return;
      const p = new Float32Array(pos.count * 3);
      const v = new THREE.Vector3();
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
        p[i * 3] = v.x; p[i * 3 + 1] = v.y; p[i * 3 + 2] = v.z;
      }
      const li = o.userData?.attributes?.layerIndex ?? 0;
      objects.push({ layer: li >= 0 && li < layers.length ? li : 0, positions: p });
    });
    // count Brep/Extrusion without render meshes (loader emits empty objects for them)
    skipped = new Set((obj.userData.warnings || []).filter((w) => w.type === 'missing mesh').map((w) => w.guid)).size;
    const m = { name: file.name, layers, objects, skipped, hiddenObjects };
    setModel(m, unitScaleFrom(obj.userData.settings));
  } catch (err) {
    console.error(err);
    $('modelInfo').innerHTML = `<div class="warn">Could not read the file: ${escapeHtml(err.message || String(err))}</div>`;
    setStatus('error');
  }
}

/** Role used for display and calculation: a layer switched off counts as ignored. */
function effRole(L) { return L.on === false ? 'ignore' : L.role; }

function guessRole(name) {
  const n = name.toLowerCase();
  if (/vetr|glass|glaz|window|finestr|serrament|vitr|lucernar|skylight/.test(n)) return 'glass';
  if (/core|nucleo|stair|scal[ae]|lift|elevator|ascensor|shaft|cavedi|vano.?scala/.test(n)) return 'core';
  if (/slab|solai|solet|floor|pavim|impalcat|deck/.test(n)) return 'slab';
  if (/mass|volum|option|opzion|(^|[^a-z])opt[ _-]?\d/.test(n) && !isContextName(n)) return 'mass';
  if (/(^|[^a-z])(dim|dimensions?|quot[ae]|annot\w*|text|testi?|testo|hatch|tratteggi|curve|linee|lines|grid|griglia|assi|axes|camera|lights?|luci)([^a-z]|$)/.test(n)) return 'ignore';
  return 'opaque';
}

/** Names of site / context layers, never guessed as the floor layer. */
function isContextName(name) {
  return /site|context|contest|terrain|terreno|ground|suolo|topo|road|strad|street|sidewalk|marciap|beach|spiaggia|plot|lotto|green|verde|grass|tree|alber|landscape|neighbo|surround|adjacent|existing|esistent|setback|sea|mare|water|acqua|pool/i.test(name);
}

// Typical reflectances by layer name; '' = automatic by orientation
function guessRho(name) {
  const n = name.toLowerCase();
  if (/grass|erba|lawn|prato|veget|tree|alber|landscape|verde/.test(n)) return '0.15';
  if (/terrain|terreno|ground|suolo|soil|topo|asphalt|asfalto|road|strad/.test(n)) return '0.15';
  if (/context|contesto|neighbo|surround|adjacent|edifici|existing|esistent/.test(n)) return '0.3';
  return '';
}

function setModel(raw, autoScale) {
  lastRaw = { model: raw, autoScale };
  const sel = $('units').value;
  const scale = sel === 'auto' ? autoScale : parseFloat(sel);
  const layers = raw.layers.map((l, i) => { const role = guessRole(l.name); return { ...l, on: l.visible !== false, role, rho: guessRho(l.name), tau: role === 'mass' ? 1 : 0.7, tris: 0, index: i }; });
  const objects = raw.objects.map((o) => {
    const p = scale === 1 ? o.positions : o.positions.map((x) => x * scale);
    layers[o.layer].tris += p.length / 9;
    return { layer: o.layer, positions: p };
  });
  // If nothing looks like a slab, pick the visible layer that looks most like stacked floors:
  // horizontal area spread over several levels. Site / context layers are never picked.
  if (!layers.some((l) => l.on && (l.role === 'slab' || l.role === 'mass') && l.tris > 0)) {
    let best = -1, bestS = 0;
    const area = new Float64Array(layers.length), lev = layers.map(() => new Set());
    for (const o of objects) {
      area[o.layer] += horizontalArea(o.positions);
      const p = o.positions;
      for (let i = 2; i < p.length; i += 9) if (Math.abs(p[i] - p[i + 3]) < 0.01 && Math.abs(p[i] - p[i + 6]) < 0.01) lev[o.layer].add(Math.round(p[i] * 2));
    }
    area.forEach((a, i) => {
      const L = layers[i];
      if (!(a > 0) || !L.on || L.role !== 'opaque' || isContextName(L.name)) return;
      const s = a * Math.min(lev[i].size, 60);
      if (s > bestS) { bestS = s; best = i; }
    });
    if (best >= 0) layers[best].role = 'slab';
  }
  model = { name: raw.name, layers, objects, skipped: raw.skipped || 0, hiddenObjects: raw.hiddenObjects || 0, scale };
  result = null;
  clearResults();
  buildModelMeshes();
  renderLayerTable();
  const tris = objects.reduce((s, o) => s + o.positions.length / 9, 0);
  const bb = model.bbox, sz = bb.getSize(new THREE.Vector3());
  let info = `<b>${escapeHtml(raw.name)}</b> · ${objects.length} objects · ${fmtInt(tris)} triangles · ${sz.x.toFixed(1)} × ${sz.y.toFixed(1)} × ${sz.z.toFixed(1)} m`;
  if (model.skipped) info += `<div class="warn">${model.skipped} objects (polysurfaces/extrusions) have no saved render mesh and were skipped. In Rhino, save the file from a <i>Shaded</i> viewport without "Save Small", or convert them with the <code>_Mesh</code> command.</div>`;
  const offLayers = layers.filter((l) => !l.on && l.tris > 0).length;
  if (offLayers || model.hiddenObjects) info += `<div class="info">Matched to your Rhino file: ${offLayers ? `<b>${offLayers} layer${offLayers > 1 ? 's' : ''} switched off</b> in Rhino ${offLayers > 1 ? 'are' : 'is'} off here too` : ''}${offLayers && model.hiddenObjects ? '; ' : ''}${model.hiddenObjects ? `<b>${model.hiddenObjects} hidden object${model.hiddenObjects > 1 ? 's' : ''}</b> left out` : ''}. Off layers are not shown and not calculated; tick them in the Layers table to include them.</div>`;
  if (!tris) info += `<div class="warn">No geometry found in the file.</div>`;
  if (Math.max(sz.x, sz.y, sz.z) > 2000) info += `<div class="warn">The model looks huge: check the units ("Units" menu).</div>`;
  $('modelInfo').innerHTML = info;
  $('empty').style.display = tris ? 'none' : '';
  for (const s of ['s-layers', 's-site', 's-params', 's-run']) $(s).classList.toggle('disabled', !tris);
  $('s-results').classList.add('disabled'); $('s-export').classList.add('disabled');
  updateEstimate();
  setStatus('ready');
}

function horizontalArea(p) {
  let a = 0;
  for (let i = 0; i < p.length; i += 9) {
    const e1x = p[i + 3] - p[i], e1y = p[i + 4] - p[i + 1], e1z = p[i + 5] - p[i + 2];
    const e2x = p[i + 6] - p[i], e2y = p[i + 7] - p[i + 1], e2z = p[i + 8] - p[i + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz);
    if (l > 0 && nz / l > 0.98) a += l / 2;
  }
  return a;
}

// ------------------------------------------------------------------ model display
function buildModelMeshes() {
  disposeGroup(modelGroup);
  const bbox = new THREE.Box3();
  const byLayer = new Map();
  for (const o of model.objects) {
    if (!byLayer.has(o.layer)) byLayer.set(o.layer, []);
    byLayer.get(o.layer).push(o.positions);
  }
  for (const [li, arrs] of byLayer) {
    const n = arrs.reduce((s, a) => s + a.length, 0);
    const p = new Float32Array(n); let off = 0;
    for (const a of arrs) { p.set(a, off); off += a.length; }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(p, 3));
    g.computeVertexNormals();
    g.computeBoundingBox(); bbox.union(g.boundingBox);
    const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, roughness: 0.9, metalness: 0, clippingPlanes: [clipPlane], polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
    mesh.userData.layer = li;
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(g, 25), new THREE.LineBasicMaterial({ color: 0x55524c, transparent: true, opacity: 0.35, clippingPlanes: [clipPlane] }));
    edges.userData.layer = li;
    modelGroup.add(mesh, edges);
  }
  model.bbox = bbox;
  buildNorthArrow();
  styleModel();
  fitCamera('3d');
}

function styleModel() {
  if (!model) return;
  for (const m of modelGroup.children) {
    const L = model.layers[m.userData.layer];
    m.visible = effRole(L) !== 'ignore';
    if (m.isMesh) {
      const mat = m.material;
      const c = new THREE.Color(L.color);
      if (L.role === 'glass' || (L.role === 'mass' && m.userData.glass)) { mat.color.set(0x7fb2dd); mat.transparent = true; mat.opacity = 0.28; mat.depthWrite = false; }
      else {
        mat.color.copy(c).lerp(new THREE.Color(0xffffff), 0.45);
        mat.transparent = ghost; mat.opacity = ghost ? 0.18 : 1; mat.depthWrite = !ghost;
      }
      mat.needsUpdate = true;
    } else {
      m.material.opacity = ghost ? 0.2 : 0.35;
    }
  }
}

function fitCamera(mode) {
  if (!model || model.bbox.isEmpty()) return;
  let bb = model.bbox;
  if (result) { // frame the analysed slabs, not the context
    bb = new THREE.Box3(); const S = result.sensors, lv = currentLevel(), v = new THREE.Vector3();
    const ids = lv ? lv.idx : null, n = ids ? ids.length : S.count;
    for (let j = 0; j < n; j++) { const i = ids ? ids[j] : j; bb.expandByPoint(v.set(S.x[i], S.y[i], S.zs[i])); bb.expandByPoint(v.set(S.x[i], S.y[i], S.z[i] + 1)); }
  }
  const c = bb.getCenter(new THREE.Vector3()), s = bb.getSize(new THREE.Vector3());
  const r = Math.max(s.x, s.y, s.z * 1.5) || 10;
  const lv = currentLevel();
  if (lv && !result) c.z = lv.z;
  controls.target.copy(c);
  const fov = THREE.MathUtils.degToRad(camera.fov), fitR = Math.max(s.y, s.x / camera.aspect) / 2 / Math.tan(fov / 2);
  if (mode === 'plan') camera.position.set(c.x, c.y - 0.001, c.z + fitR * 1.15 + s.z);
  else camera.position.set(c.x + r * 0.9, c.y - r * 1.25, c.z + r * 0.85);
  camera.near = r / 500; camera.far = r * 50; camera.updateProjectionMatrix();
  controls.update();
}

$('v3d').onclick = () => { setSeg('v3d', 'vPlan'); fitCamera('3d'); };
$('vPlan').onclick = () => { setSeg('vPlan', 'v3d'); fitCamera('plan'); };
const MODES = { zone: 'mZone', df: 'mDF', lux: 'mLux', sun: 'mSun', rad: 'mRad' };
const SUBS = {
  sun: [['mar', '21 March'], ['jun', '21 June'], ['dec', '21 December'], ['year', 'Whole year']],
  rad: [['year', 'Year'], ['summer', 'Summer (Jun–Aug)'], ['winter', 'Winter (Dec–Feb)']],
};
let subKey = { sun: 'mar', rad: 'year' };
function setMode(m) {
  if (result && !metricAvailable(m)) return;
  displayMode = m;
  for (const [k, id] of Object.entries(MODES)) $(id).classList.toggle('on', k === m);
  const sub = $('sub');
  sub.hidden = !SUBS[m];
  if (SUBS[m]) { sub.innerHTML = SUBS[m].map(([k, l]) => `<option value="${k}">${l}</option>`).join(''); sub.value = subKey[m]; }
  syncLegendRange(); recolor(); buildContours(); renderStats();
}
$('sub').onchange = () => { subKey[displayMode] = $('sub').value; syncLegendRange(); recolor(); renderStats(); };
$('mSun').onclick = () => setMode('sun');
$('mRad').onclick = () => setMode('rad');

/** Values and display info for the current map mode. */
function metric(mode = displayMode) {
  if (mode === 'sun') {
    const k = subKey.sun, lbl = SUBS.sun.find((x) => x[0] === k)[1];
    return { values: result.sun[k], title: `Direct sun hours · ${lbl}`, unit: ' h', dec: k === 'year' ? 0 : 1, pal: CMAP_SUN, key: 'sun-' + k };
  }
  if (mode === 'rad') {
    const k = subKey.rad, lbl = SUBS.rad.find((x) => x[0] === k)[1];
    return { values: result.rad[k], title: `Solar radiation on the floor · ${lbl} (kWh/m²)`, unit: ' kWh/m²', dec: 0, pal: CMAP_RAD, key: 'rad-' + k };
  }
  if (mode === 'lux') {
    const kx = result.eext / 100, v = Float32Array.from(result.df, (x) => x * kx);
    return { values: v, title: 'Illuminance (lux exceeded for half of daylight hours)', unit: ' lx', dec: 0, pal: CMAP, key: 'lux' };
  }
  return { values: result.df, title: 'Daylight Factor (%)', unit: '%', dec: 1, pal: CMAP, key: 'df' };
}
$('mZone').onclick = () => setMode('zone');
$('mDF').onclick = () => setMode('df');
$('mLux').onclick = () => setMode('lux');
$('ghost').onclick = () => { ghost = !ghost; $('ghost').textContent = 'Model: ' + (ghost ? 'transparent' : 'solid'); styleModel(); };
$('level').onchange = () => { applyLevel(); fitCamera($('vPlan').classList.contains('on') ? 'plan' : '3d'); };
function setSeg(on, off) { $(on).classList.add('on'); $(off).classList.remove('on'); }

// ------------------------------------------------------------------ layer table
function renderLayerTable() {
  renderCmpList();
  const tb = $('layerRows'); tb.innerHTML = '';
  model.layers.forEach((L) => {
    if (!L.tris) return;
    const tr = document.createElement('tr');
    const rhoCell = L.role === 'glass' || L.role === 'ignore' ? '<span class="na">–</span>'
      : `<input type="number" min="0" max="0.98" step="0.05" placeholder="auto" value="${L.rho}" title="Empty = auto by orientation: floors 0.2, walls 0.5, ceilings 0.7">`;
    const tauCell = L.role === 'glass' || L.role === 'mass' ? `<input type="number" min="0" max="1" step="0.05" value="${L.tau}" title="${L.role === 'mass' ? 'Façade openness: 1 = open, no façade (default); lower it to test a future façade, e.g. 0.6 ≈ mostly glazed, 0.35 ≈ half glazed' : 'Visible light transmittance of the glazing'}">` : '<span class="na">–</span>';
    if (L.on === false) tr.className = 'off';
    tr.innerHTML = `<td class="on"><input type="checkbox" ${L.on !== false ? 'checked' : ''} title="${L.on !== false ? 'On: shown and calculated' : 'Off: hidden and not calculated'}"></td><td class="name" title="${escapeHtml(L.name)}"><span class="sw" style="background:${L.color}"></span>${escapeHtml(L.name)}</td>
      <td><select>${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === L.role ? 'selected' : ''}>${v}</option>`).join('')}</select></td>
      <td class="adv-col">${rhoCell}</td><td class="adv-col">${tauCell}</td>`;
    const sel = tr.querySelector('select');
    const onBox = tr.querySelector('td.on input');
    onBox.onchange = () => { L.on = onBox.checked; renderLayerTable(); styleModel(); updateEstimate(); buildNorthArrow(); };
    const [rho, tau] = [tr.children[3].querySelector('input'), tr.children[4].querySelector('input')];
    sel.onchange = () => { L.role = sel.value; renderLayerTable(); styleModel(); updateEstimate(); buildNorthArrow(); };
    if (rho) rho.onchange = () => { L.rho = rho.value; };
    if (tau) tau.onchange = () => { L.tau = parseFloat(tau.value) || 0; };
    tb.appendChild(tr);
  });
}

// ------------------------------------------------------------------ sensors & scene assembly
function getOpts() {
  const [samples, maxBounces] = $('quality').value.split(',').map(Number);
  return {
    spacing: Math.max(0.05, parseFloat($('spacing').value) || 0.5),
    height: Math.max(0, parseFloat($('height').value) || 0),
    groundRho: clamp(parseFloat($('ground').value), 0, 1, 0.2),
    eext: parseFloat($('eext').value) || 19200,
    samples, maxBounces,
    indoorOnly: $('indoorOnly').checked,
    north: parseFloat($('north').value) || 0,
    minAlt: clamp(parseFloat($('minAlt').value), 0, 40, 0),
    solidFilter: $('solidFilter').checked,
  };
}

function buildSlabTriangles() {
  // Upward-facing horizontal triangles of slab objects. If an object only has downward ones
  // (single surface with flipped normal), flip them.
  const out = [], ids = [];
  model.objects.forEach((o, oi) => {
    const role = effRole(model.layers[o.layer]);
    if (role !== 'slab' && role !== 'mass') return;
    const p = o.positions, up = [], down = [];
    for (let i = 0; i < p.length; i += 9) {
      const e1x = p[i + 3] - p[i], e1y = p[i + 4] - p[i + 1], e1z = p[i + 5] - p[i + 2];
      const e2x = p[i + 6] - p[i], e2y = p[i + 7] - p[i + 1], e2z = p[i + 8] - p[i + 2];
      const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      const l = Math.hypot(nx, ny, nz); if (!l) continue;
      if (nz / l > 0.98) up.push(i); else if (nz / l < -0.98) down.push(i);
    }
    // Massing: each storey solid's underside is its own floor (the top is the ceiling)
    if (role === 'mass' && down.length) up.length = 0;
    if (up.length) for (const i of up) { out.push(...p.subarray(i, i + 9)); ids.push(oi); }
    else for (const i of down) { out.push(p[i], p[i + 1], p[i + 2], p[i + 6], p[i + 7], p[i + 8], p[i + 3], p[i + 4], p[i + 5]); ids.push(oi); }
  });
  return { pos: new Float32Array(out), ids: new Int32Array(ids) };
}

function buildTraceScene() {
  const mats = { type: [], rho: [], tau: [], core: [], hollow: [] }, matOf = new Map(), glassOf = new Map();
  model.layers.forEach((L, i) => {
    if (effRole(L) === 'ignore') return;
    if (L.role === 'mass') { // massing: opaque floors/ceilings + glazed vertical faces; the inside is room, not solid
      const r = parseFloat(L.rho);
      matOf.set(i, mats.type.length);
      mats.type.push(MAT_OPAQUE); mats.rho.push(isFinite(r) ? clamp(r, 0, 0.98, 0.5) : -1); mats.tau.push(0); mats.core.push(0); mats.hollow.push(1);
      glassOf.set(i, mats.type.length);
      mats.type.push(MAT_GLASS); mats.rho.push(0); mats.tau.push(clamp(L.tau, 0, 1, 1)); mats.core.push(0); mats.hollow.push(1);
      return;
    }
    mats.hollow.push(0);
    matOf.set(i, mats.type.length);
    mats.type.push(L.role === 'glass' ? MAT_GLASS : MAT_OPAQUE);
    const r = parseFloat(L.rho);
    mats.rho.push(L.role === 'glass' ? 0 : (isFinite(r) ? clamp(r, 0, 0.98, 0.5) : -1));
    mats.tau.push(L.role === 'glass' ? clamp(L.tau, 0, 1, 0.7) : 0);
    mats.core.push(L.role === 'core' ? 1 : 0);
  });
  const objs = model.objects;
  let n = 0;
  for (const o of objs) if (matOf.has(o.layer)) n += o.positions.length;
  const positions = new Float32Array(n), triMat = new Int32Array(n / 9);
  let off = 0;
  for (const o of objs) {
    if (!matOf.has(o.layer)) continue;
    positions.set(o.positions, off);
    triMat.fill(matOf.get(o.layer), off / 9, (off + o.positions.length) / 9);
    if (glassOf.has(o.layer)) markVertical(o.positions, triMat, off / 9, glassOf.get(o.layer));
    off += o.positions.length;
  }
  return { positions, triMat, mats };
}

/** Massing: vertical faces (façade) get the glass material. */
function markVertical(p, triMat, t0, mGlass) {
  for (let i = 0, t = t0; i < p.length; i += 9, t++) {
    const e1x = p[i + 3] - p[i], e1y = p[i + 4] - p[i + 1], e1z = p[i + 5] - p[i + 2];
    const e2x = p[i + 6] - p[i], e2y = p[i + 7] - p[i + 1], e2z = p[i + 8] - p[i + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz);
    if (l && Math.abs(nz / l) < 0.5) triMat[t] = mGlass;
  }
}

function updateEstimate() {
  if (!model) return;
  const o = getOpts();
  const slab = buildSlabTriangles();
  let area = 0;
  for (let i = 0; i < slab.pos.length; i += 9) area += horizontalArea(slab.pos.subarray(i, i + 9));
  if ($('spacingAuto').checked && area > 0) { o.spacing = autoSpacing(area); $('spacing').value = o.spacing; }
  const pts = area / (o.spacing * o.spacing);
  const cores = navigator.hardwareConcurrency || 4;
  const sec = (pts * o.samples * (1.6 + o.maxBounces * 0.12)) / (1.2e6 * cores);
  $('estimate').innerHTML = slab.pos.length
    ? `≈ ${fmtInt(pts)} points on ${fmtNum(area, 0)} m² of slabs · Daylight Factor ≈ ${sec < 60 ? Math.max(1, Math.round(sec)) + ' s' : Math.round(sec / 60) + ' min'} (${cores} cores); sun hours and radiation take about as long again each`
    : `<span class="warn" style="display:block">No layer set as <b>Slab</b> with horizontal surfaces.</span>`;
}
for (const id of ['spacing', 'quality']) $(id).addEventListener('input', updateEstimate);
/** Automatic grid: 0.5 m unless the floor area would need more than ~150,000 points. */
function autoSpacing(area) { return [0.5, 0.6, 0.75, 1, 1.25, 1.5, 2, 2.5, 3].find((sp) => area / (sp * sp) <= 150000) || 3; }
$('spacingAuto').onchange = () => { $('spacing').disabled = $('spacingAuto').checked; updateEstimate(); };
$('s-adv').addEventListener('toggle', () => document.body.classList.toggle('adv', $('s-adv').open));

// ------------------------------------------------------------------ run
let workers = [], running = false, runningKind = null;
const RUN_LABEL = { df: 'Daylight', sun: 'Direct sun', rad: 'Solar radiation' };
for (const k of Object.keys(RUN_LABEL)) $('run-' + k).onclick = () => (running ? (runningKind === k && cancel()) : run(k));
function setRunButtons() {
  for (const k of Object.keys(RUN_LABEL)) {
    const b = $('run-' + k);
    b.textContent = running && runningKind === k ? 'Cancel' : RUN_LABEL[k] + (result && result[k === 'sun' ? 'sun' : k === 'rad' ? 'rad' : 'df'] ? ' ✓' : '');
    b.classList.toggle('busy', running && runningKind === k);
    b.disabled = running && runningKind !== k;
  }
}

function cancel() {
  workers.forEach((w) => w.terminate()); workers = [];
  running = false; runningKind = null; setRunButtons(); setStatus('cancelled'); setBar(0);
}

/** Everything that changes the grid or the geometry: if it changes, earlier results are discarded. */
function gridKey(o) {
  return JSON.stringify([model.name, model.scale, o.spacing, o.height, o.indoorOnly, o.solidFilter,
    model.layers.map((l) => [effRole(l), l.rho, l.tau])]);
}

async function run(kind) {
  if ($('spacingAuto').checked) updateEstimate();
  const o = getOpts();
  if (kind !== 'df' && site.lat == null) { setStatus('set a location first (step 3)'); return; }
  if (kind === 'rad' && !(site.hourly && site.hourly.length)) { setStatus('radiation needs an EPW weather file: upload it in step 3'); return; }
  let key = gridKey(o), autoNote = '';
  const fresh = !result || result.key !== key;
  prevHadResults = fresh && !!result;
  let sensors = null;
  if (fresh) {
    const slab = buildSlabTriangles();
    if (!slab.pos.length) { setStatus('no slab to analyse'); return; }
    sensors = makeSensorGrid(slab.pos, slab.ids, o.spacing, o.height);
    if (!sensors.count) { setStatus('empty grid: reduce the grid spacing'); return; }
    if (sensors.count > MAX_POINTS) {
      // too fine for this model: coarsen the grid automatically instead of stopping
      let sp = o.spacing;
      while (sensors.count > MAX_POINTS && sp < 20) {
        sp = Math.ceil(sp * Math.sqrt(sensors.count / (MAX_POINTS * 0.9)) * 20) / 20;
        sensors = makeSensorGrid(slab.pos, slab.ids, sp, o.height);
      }
      if (sensors.count > MAX_POINTS) { setStatus(`too many points (${fmtInt(sensors.count)}): check which layer is the floor layer in step 2`); return; }
      autoNote = `grid spacing raised from ${o.spacing} m to ${sp} m to keep the calculation within ${fmtInt(MAX_POINTS)} points`;
      $('spacing').value = sp; o.spacing = sp; key = gridKey(o);
    }
  }
  running = true; runningKind = kind; setRunButtons();
  const t0 = performance.now();
  const sc = buildTraceScene();
  const nW = Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 4)));
  setStatus(`preparing scene (${fmtInt(sc.triMat.length)} triangles, ${nW} threads)…`);
  workers = Array.from({ length: nW }, () => new Worker(new URL('./worker.js?v=202612141203', import.meta.url), { type: 'module' }));
  try {
    await Promise.all(workers.map((w) => call(w, { type: 'init', ...sc }, 'ready')));
    let base = result;
    if (fresh) {
      const { cls } = await call(workers[0], { type: 'classify', sensors }, 'classified');
      const keep = [], coreZs = [];
      let outdoor = 0, solid = 0;
      for (let i = 0; i < sensors.count; i++) {
        if (cls[i] === 3) { coreZs.push(sensors.zs[i]); continue; }
        if (cls[i] === 0 && o.indoorOnly) { outdoor++; continue; }
        if (cls[i] === 2 && o.solidFilter) { solid++; continue; }
        keep.push(i);
      }
      if (!keep.length) throw new Error('All points were removed by the filters. Try turning off "Skip points inside walls and solids".');
      const S = subsetSensors(sensors, keep);
      base = { key, sensors: S, spacing: o.spacing, eext: o.eext, outdoor, solid, opts: o };
      base.levels = makeLevels(S);
      base.coreZs = coreZs.filter((z) => base.levels.some((l) => z >= l.z - 0.05 && z <= l.max + 0.05));
    }
    const S = base.sensors;
    base.opts = { ...base.opts, north: o.north, minAlt: o.minAlt, samples: o.samples, maxBounces: o.maxBounces, groundRho: o.groundRho };

    // generic chunked job runner
    const runJobs = async (label, make, expect, G, onChunk) => {
      const CH = Math.max(8, Math.min(256, Math.ceil(S.count / (nW * 14))));
      let next = 0, done = 0; const t1 = performance.now();
      await Promise.all(workers.map(async (w) => {
        while (running && next < S.count) {
          const a = next, b = Math.min(S.count, next + CH); next = b;
          const r = await call(w, make(a, b), expect);
          onChunk(a, r.values);
          done += b - a; setBar(done / S.count);
          const el = (performance.now() - t1) / 1000, eta = el / done * (S.count - done);
          setStatus(`${label} ${fmtInt(done)} / ${fmtInt(S.count)} points · ${eta > 1 ? '~' + fmtDur(eta) + ' left' : 'almost done'}`);
        }
      }));
      return running;
    };
    const dfJob = (opts) => (a, b) => ({ type: 'df', jobId: a, x: S.x.slice(a, b), y: S.y.slice(a, b), z: S.z.slice(a, b), opts, seed: 12345 + a });

    if (kind === 'df') {
      const df = new Float32Array(S.count);
      if (!(await runJobs('Daylight Factor', dfJob(o), 'result', 1, (a, v) => df.set(v, a)))) return;
      base.raw = df; base.df = smooth(S, df, o.spacing); base.eext = o.eext;
      const sorted = Float32Array.from(base.df).sort();
      base.dfMax = 5; // fixed 0–5% scale: 2–3% (acceptable–good) reads mid-grey, 5%+ (very well lit) white
    } else {
      const smp = buildSunSamples({ lat: site.lat, lon: site.lon, tz: site.tz, hourly: kind === 'rad' ? site.hourly : null, north: o.north, minAlt: o.minAlt });
      const G = smp.G;
      // keep only the directions this analysis needs
      const want = kind === 'sun' ? [0, 1, 2, 3] : [4, 5, 6];
      const di = [], wi = [];
      for (let k = 0; k < smp.dirs.length / 3; k++) {
        if (!want.some((g) => smp.w[k * G + g] > 0)) continue;
        di.push(smp.dirs[k * 3], smp.dirs[k * 3 + 1], smp.dirs[k * 3 + 2]);
        for (let g = 0; g < G; g++) wi.push(want.includes(g) ? smp.w[k * G + g] : 0);
      }
      const dirs = Float32Array.from(di), w = Float32Array.from(wi);
      const raw = new Float32Array(S.count * G);
      const label = kind === 'sun' ? `Sun hours (${fmtInt(dirs.length / 3)} sun positions)` : `Radiation (${fmtInt(dirs.length / 3)} sun positions)`;
      if (!(await runJobs(label, (a, b) => ({ type: 'sun', jobId: a, x: S.x.slice(a, b), y: S.y.slice(a, b), z: S.z.slice(a, b), dirs, w, binary: smp.binary, G }), 'sunresult', G, (a, v) => raw.set(v, a * G)))) return;
      const col = (g) => { const arr = new Float32Array(S.count); for (let i = 0; i < S.count; i++) arr[i] = raw[i * G + g]; return arr; };
      const meta = { site: site.label, lat: site.lat, north: o.north, minAlt: o.minAlt };
      if (kind === 'sun') {
        base.sun = { mar: smooth(S, col(0), o.spacing), jun: smooth(S, col(1), o.spacing), dec: smooth(S, col(2), o.spacing), year: smooth(S, col(3), o.spacing) };
        base.sunMeta = meta;
      } else {
        // diffuse part: Daylight Factor × diffuse horizontal radiation; quick sky calculation if DF was not run
        let sky = base.raw;
        if (!sky) {
          sky = new Float32Array(S.count);
          if (!(await runJobs('Radiation · diffuse sky', dfJob({ ...o, samples: 64, maxBounces: 3 }), 'result', 1, (a, v) => sky.set(v, a)))) return;
        }
        const rad = (g, dif) => { const d = col(g); for (let i = 0; i < S.count; i++) d[i] = (d[i] + sky[i] / 100 * dif) / 1000; return smooth(S, d, o.spacing); };
        base.rad = { year: rad(4, smp.diffuse.year), summer: rad(5, smp.diffuse.summer), winter: rad(6, smp.diffuse.winter) };
        base.radMeta = meta;
      }
    }
    const secs = (performance.now() - t0) / 1000;
    let msg = `${RUN_LABEL[kind]} done in ${fmtDur(secs)} · ${fmtInt(S.count)} points`;
    if (fresh) {
      if (base.outdoor) msg += ` · ${fmtInt(base.outdoor)} outdoor skipped`;
      if (base.solid) msg += ` · ${fmtInt(base.solid)} inside solids skipped`;
      if (base.coreZs.length) msg += ` · ${fmtNum(base.coreZs.length * o.spacing * o.spacing, 0)} m² of core excluded`;
      if (prevHadResults) msg += ' · settings changed, earlier results cleared';
      if (autoNote) msg += ' · ' + autoNote;
    }
    result = base;
    if (fresh) showResults(); else refreshAfterRun();
    setMode(kind === 'df' ? 'zone' : kind);
    setStatus(msg);
  } catch (err) {
    console.error(err);
    setStatus('error: ' + (err.message || err));
  } finally {
    workers.forEach((w) => w.terminate()); workers = [];
    running = false; runningKind = null; setRunButtons();
  }
}
let prevHadResults = false;

function call(w, msg, expect) {
  return new Promise((res, rej) => {
    w.onmessage = (e) => { if (e.data.type === expect) res(e.data); };
    w.onerror = (e) => rej(new Error(e.message || 'worker error'));
    w.postMessage(msg);
  });
}

function subsetSensors(s, keep) {
  const pick = (a) => { const o = new a.constructor(keep.length); keep.forEach((k, i) => (o[i] = a[k])); return o; };
  return { x: pick(s.x), y: pick(s.y), z: pick(s.z), zs: pick(s.zs), id: pick(s.id), count: keep.length };
}

// Light 3x3 smoothing on the grid (same surface height) to reduce Monte Carlo noise.
function smooth(S, df, h) {
  const key = (gi, gj, z) => gi + ',' + gj + ',' + z;
  const map = new Map(), gi = new Int32Array(S.count), gj = new Int32Array(S.count), gz = new Int32Array(S.count);
  for (let i = 0; i < S.count; i++) {
    gi[i] = Math.round(S.x[i] / h - 0.5); gj[i] = Math.round(S.y[i] / h - 0.5); gz[i] = Math.round(S.zs[i] * 20);
    map.set(key(gi[i], gj[i], gz[i]), i);
  }
  const out = new Float32Array(S.count);
  for (let i = 0; i < S.count; i++) {
    let sum = df[i] * 4, w = 4;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      if (!a && !b) continue;
      const k = map.get(key(gi[i] + a, gj[i] + b, gz[i]));
      if (k !== undefined) { const wt = a && b ? 1 : 2; sum += df[k] * wt; w += wt; }
    }
    out[i] = sum / w;
  }
  return out;
}

function makeLevels(S) {
  const zs = Array.from(new Set(Array.from(S.zs, (z) => Math.round(z * 20) / 20))).sort((a, b) => a - b);
  const clusters = [];
  for (const z of zs) {
    const c = clusters[clusters.length - 1];
    if (c && z - c.max < 0.6) c.max = z; else clusters.push({ min: z, max: z });
  }
  const levels = clusters.map((c, i) => ({ i, z: c.min, max: c.max, idx: [] }));
  for (let k = 0; k < S.count; k++) {
    const z = S.zs[k];
    let li = levels.findIndex((l) => z >= l.z - 0.03 && z <= l.max + 0.03);
    if (li < 0) li = 0;
    levels[li].idx.push(k);
  }
  return levels.filter((l) => l.idx.length);
}

// ------------------------------------------------------------------ results display
let cells = null;
function clearResults() {
  disposeGroup(resultGroup); cells = null;
  for (const c of [...contourGroup.children]) { c.geometry.dispose(); c.material.dispose(); contourGroup.remove(c); }
  $('legend').style.display = 'none';
  $('level').innerHTML = '<option value="all">All levels</option>';
  clipPlane.constant = 1e9;
}

function showResults() {
  const { sensors: S, spacing } = result;
  const geo = new THREE.PlaneGeometry(spacing * 0.94, spacing * 0.94);
  const mat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, toneMapped: false });
  cells = new THREE.InstancedMesh(geo, mat, S.count);
  const m = new THREE.Matrix4();
  for (let i = 0; i < S.count; i++) { m.makeTranslation(S.x[i], S.y[i], S.zs[i] + 0.03); cells.setMatrixAt(i, m); }
  cells.instanceMatrix.needsUpdate = true;
  resultGroup.add(cells);
  const sel = $('level');
  sel.innerHTML = '<option value="all">All levels</option>' + result.levels.map((l, i) => `<option value="${i}">${levelName(i)}</option>`).join('');
  if (result.levels.length > 1) sel.value = '0';
  syncLegendRange();
  ghost = true; $('ghost').textContent = 'Model: transparent'; styleModel();
  $('legend').style.display = 'block';
  $('s-results').classList.remove('disabled'); $('s-export').classList.remove('disabled');
  levelNames = result.levels.map(() => '');
  updateModeButtons();
  renderLevelNames();
  applyLevel();
  setSeg('vPlan', 'v3d'); fitCamera('plan');
}

function metricAvailable(m) { return m === 'sun' ? !!result.sun : m === 'rad' ? !!result.rad : !!result.df; }
function updateModeButtons() {
  for (const id of ['mZone', 'mDF', 'mLux']) $(id).disabled = !result.df;
  $('mSun').disabled = !result.sun; $('mRad').disabled = !result.rad;
  $('sunBox').hidden = !(result.sun || result.rad);
}
function refreshAfterRun() { updateModeButtons(); applyLevel(); }

function syncLegendRange() {
  if (!result || displayMode === 'zone') return;
  let hi;
  if (displayMode === 'df' || displayMode === 'lux') hi = result.dfMax * (displayMode === 'lux' ? result.eext / 100 : 1);
  else {
    const m = metric(), sorted = Float32Array.from(m.values).sort();
    const p98 = sorted[Math.floor(sorted.length * 0.98)] || 1;
    const mag = Math.pow(10, Math.floor(Math.log10(Math.max(p98, 1e-6))));
    hi = Math.ceil(p98 / mag) * mag;
    if (displayMode === 'sun' && subKey.sun !== 'year') hi = Math.min(Math.max(hi, 2), 16);
  }
  $('lgMin').value = 0; $('lgMax').value = +hi.toFixed(displayMode === 'df' ? 1 : 0);
  $('lgMin').step = $('lgMax').step = displayMode === 'df' || displayMode === 'sun' ? 0.5 : 50;
}
$('lgMin').onchange = $('lgMax').onchange = () => recolor();


function currentLevel() {
  const v = $('level').value;
  return result && v !== 'all' ? result.levels[+v] : null;
}

function applyLevel() {
  if (!result || !cells) return;
  const lv = currentLevel();
  clipPlane.constant = lv ? lv.max + Math.max(1.2, result.opts.height + 0.5) : 1e9;
  const vis = new Uint8Array(result.sensors.count);
  if (lv) for (const k of lv.idx) vis[k] = 1; else vis.fill(1);
  const m = new THREE.Matrix4(), S = result.sensors, zero = new THREE.Matrix4().makeScale(0, 0, 0);
  for (let i = 0; i < S.count; i++) { if (vis[i]) m.makeTranslation(S.x[i], S.y[i], S.zs[i] + 0.03); cells.setMatrixAt(i, vis[i] ? m : zero); }
  cells.instanceMatrix.needsUpdate = true;
  cells.computeBoundingSphere();
  result.visible = vis;
  recolor();
  renderStats();
  buildContours();
}

function recolor() {
  if (!result || !cells) return;
  if (!metricAvailable(displayMode)) return;
  const c = new THREE.Color();
  const zoneMode = displayMode === 'zone';
  $('lgZones').style.display = zoneMode ? '' : 'none';
  $('lgRng').style.display = $('lgBar').style.display = $('lgTicks').style.display = zoneMode ? 'none' : '';
  if (zoneMode) {
    const bands = useBands();
    for (let i = 0; i < result.sensors.count; i++) cells.setColorAt(i, c.set(bands[bandOf(result.df[i], bands)].fill));
    cells.instanceColor.needsUpdate = true;
    $('lgTitle').textContent = `Zones by use · ${USES[useKey].name}`;
    renderZoneLegend();
    return;
  }
  const lo = parseFloat($('lgMin').value) || 0, hi = Math.max(lo + 1e-6, parseFloat($('lgMax').value) || 1);
  const M = metric();
  for (let i = 0; i < result.sensors.count; i++) {
    colormap((M.values[i] - lo) / (hi - lo), c, M.pal); cells.setColorAt(i, c);
  }
  cells.instanceColor.needsUpdate = true;
  // legend
  const stops = [];
  for (let i = 0; i <= 10; i++) { colormap(i / 10, c, M.pal); stops.push(`#${c.getHexString()} ${i * 10}%`); }
  $('lgBar').style.background = `linear-gradient(90deg, ${stops.join(',')})`;
  const ticks = [];
  const nT = tickCount(lo, hi);
  for (let i = 0; i <= nT; i++) ticks.push(`<span>${fmtNum(lo + (hi - lo) * i / nT, tickDec(lo, hi, nT))}${i === nT ? '+' : ''}</span>`);
  $('lgTicks').innerHTML = ticks.join('');
  $('lgTitle').textContent = M.title;
}

const CMAP = [[0.13, 0.13, 0.14], [1.0, 1.0, 1.0]]; // Daylight Factor / lux: charcoal → white
// Sun hours: blue → red; radiation: light → yellow → red
const CMAP_SUN = [[0.294, 0.420, 0.663], [0.451, 0.576, 0.792], [0.667, 0.784, 0.969], [0.757, 0.835, 0.816], [0.961, 0.937, 0.404], [0.988, 0.902, 0.290], [0.937, 0.612, 0.082], [0.918, 0.482, 0.000], [0.918, 0.290, 0.000], [0.918, 0.149, 0.000]]; // blue → red (Ladybug-style)
const CMAP_RAD = [[0.95, 0.94, 0.91], [1.0, 0.93, 0.63], [1.0, 0.82, 0.42], [0.99, 0.64, 0.29], [0.97, 0.43, 0.20], [0.89, 0.20, 0.13], [0.72, 0.03, 0.15], [0.45, 0.0, 0.17]];
function colormap(t, out, pal = CMAP) {
  const P = pal;
  t = Math.min(1, Math.max(0, t)) * (P.length - 1);
  const i = Math.min(P.length - 2, Math.floor(t)), f = t - i, a = P[i], b = P[i + 1];
  return out.setRGB(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, THREE.SRGBColorSpace);
}

// ------------------------------------------------------------------ site & use
const USES = {
  res: {
    name: 'Residential', height: 0.85, rest: 'bathrooms, storage, corridors, stairs and shafts',
    note: 'Daylight Factor bands used as a design guideline (not legal thresholds). The lux each room needs, from the UK National Annex to EN 17037, is listed with the results.',
    lines: [
      { df: 0.5, label: 'Poor', color: '#8a5aa8' },
      { df: 1, label: 'Moderate', color: '#2f6fb0' },
      { df: 2, label: 'Generally acceptable', color: '#2e9b72' },
      { df: 3, label: 'Good', color: '#e0892b' },
    ],
    bands: [
      ['Very dark', 'likely to need artificial lighting'],
      ['Poor', 'poor natural daylight'],
      ['Moderate', 'moderate daylight'],
      ['Generally acceptable', 'generally acceptable daylight'],
      ['Good', 'good natural daylight'],
    ],
    needs: [['Kitchen', 200], ['Living room', 150], ['Bedroom', 100], ['Services (bathrooms, storage, corridors)', null]],
  },
  off: {
    name: 'Office', height: 0.75, rest: 'cores, toilets, archives, plant rooms and storage',
    note: 'EN 17037 levels: a space meets them when at least half of its floor area is inside the line.',
    lines: [
      { lux: 300, label: 'Office (EN 17037 minimum)', color: '#d07a1f' },
      { lux: 500, label: 'Continuous desk work (EN 17037 medium)', color: '#b8336a' },
    ],
  },
  ind: {
    name: 'Industrial', height: 0.85, rest: 'warehouse, storage, plant and services',
    note: 'EN 17037 levels applied to work areas: an area meets them when at least half of its floor area is inside the line.',
    lines: [
      { lux: 300, label: 'Production (EN 17037 minimum)', color: '#d07a1f' },
      { lux: 500, label: 'Fine work (EN 17037 medium)', color: '#b8336a' },
      { lux: 750, label: 'Quality control (EN 17037 high)', color: '#5b2a86' },
    ],
  },
};
let useKey = 'res';
let useLines = USES.res.lines.map((l) => ({ ...l, on: true }));
let showLines = true;
// Default location: Tirana, Albania, from the EPW file shipped with the app (data/).
const DEFAULT_EPW = { file: 'data/ALB_TI_Tirana-Laprake.136010_TMYx.epw.txt', label: 'Tirana-Laprake, Albania' };
let defaultClimate = null;
let site = { label: 'Tirana-Laprake, Albania', country: 'Albania', E: 14900, source: 'loading the built-in Tirana weather file…', lat: 41.333, lon: 19.8, tz: 1, hourly: null };

function initSite() {
  const sel = $('loc');
  const caps = [...EN17037_CAPITALS].sort((a, b) => a.city.localeCompare(b.city, 'en'));
  sel.innerHTML = `<optgroup label="EN 17037 values (European capitals)">${caps.map((c) => `<option value="cap:${c.city}">${c.city}, ${c.country} · ${fmtInt(c.E)} lx</option>`).join('')}</optgroup>
    <optgroup label="Other"><option value="epw" disabled>From EPW file (upload below)</option><option value="manual">Manual value</option></optgroup>`;
  sel.insertAdjacentHTML('afterbegin', `<optgroup label="Built-in weather file (default)"><option value="default">${DEFAULT_EPW.label} · EPW</option></optgroup>`);
  sel.value = 'default';
  loadDefaultClimate();
  sel.onchange = () => {
    const v = sel.value;
    if (v.startsWith('cap:')) {
      const c = EN17037_CAPITALS.find((x) => x.city === v.slice(4));
      setSite({ label: `${c.city}, ${c.country}`, country: c.country, E: c.E, source: 'EN 17037, table A.3 · upload an EPW for radiation', lat: c.lat, lon: null, tz: null, hourly: null });
    } else if (v === 'manual') setSite({ ...site, label: 'Manual value', country: '', source: 'manual' });
    else if (v === 'default' && defaultClimate) setSite(defaultClimate);
  };
  const drop = $('epwDrop'), input = $('epwFile');
  drop.onclick = (e) => { if (e.target.tagName !== 'A') input.click(); };
  input.onchange = () => input.files[0] && loadEPW(input.files[0]);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) loadEPW(f); };
  $('eext').onchange = () => {
    const E = parseFloat($('eext').value);
    if (!(E > 0)) return;
    sel.value = 'manual';
    setSite({ ...site, label: 'Manual value', E, source: 'manual' });
  };
  $('use').onchange = () => setUse($('use').value);
  $('lines').onclick = () => { showLines = !showLines; $('lines').textContent = 'Lines: ' + (showLines ? 'on' : 'off'); buildContours(); };
  setUse('res'); setSite(site);
}

function siteFromEPW(r, label) {
  return { label: label || `${r.city}, ${r.country}`, country: r.country, E: r.E, lat: r.lat, lon: r.lon, tz: r.tz, hourly: r.hourly,
    source: `EPW · ${fmtNum(Math.abs(r.lat), 1)}°${r.lat >= 0 ? 'N' : 'S'} ${fmtNum(Math.abs(r.lon), 1)}°${r.lon >= 0 ? 'E' : 'W'} · ${fmtInt(r.hours)} daylight hours · from ${r.source}` };
}

async function loadDefaultClimate() {
  try {
    const res = await fetch(new URL('../' + DEFAULT_EPW.file, import.meta.url));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const r = parseEPW(await res.text());
    defaultClimate = siteFromEPW(r, DEFAULT_EPW.label);
    defaultClimate.country = 'Albania';
    if ($('loc').value === 'default') setSite(defaultClimate);
    const opt = $('loc').querySelector('option[value="default"]');
    if (opt) opt.textContent = `${DEFAULT_EPW.label} · EPW · ${fmtInt(r.E)} lx`;
  } catch (err) {
    // weather file unavailable: fall back to the EN 17037 value for Rome, the nearest tabulated capital
    const opt = $('loc').querySelector('option[value="default"]'); if (opt) opt.disabled = true;
    $('loc').value = 'cap:Rome'; $('loc').onchange();
    $('locInfo').innerHTML = `<span style="color:var(--warn)">Built-in Tirana weather file could not be loaded (${escapeHtml(err.message)}); upload an EPW below.</span>`;
  }
}

async function loadEPW(file) {
  try {
    const r = parseEPW(await file.text());
    const opt = $('loc').querySelector('option[value="epw"]');
    opt.disabled = false; opt.textContent = `${r.city}, ${r.country} (EPW) · ${fmtInt(r.E)} lx`;
    $('loc').value = 'epw';
    setSite(siteFromEPW(r));
  } catch (err) {
    $('locInfo').innerHTML = `<span style="color:var(--warn)">${escapeHtml(err.message)}</span>`;
  }
}

function setSite(s) {
  site = s;
  $('eext').value = s.E;
  $('locInfo').textContent = s.source;
  if (result) { result.eext = s.E; refreshResults(); }
}

function setUse(key) {
  useKey = key;
  const U = USES[key];
  useLines = U.lines.map((l) => ({ ...l, on: true }));
  $('use').value = key;
  $('height').value = U.height;
  $('useNote').textContent = U.note;
  renderThrTable();
  if (result) refreshResults();
}

function renderThrTable() {
  const tb = $('thrRows'); tb.innerHTML = '';
  useLines.forEach((l) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td style="width:22px"><input type="checkbox" ${l.on ? 'checked' : ''} style="accent-color:${l.color}"></td>
      <td><span class="lsw" style="border-color:${l.color}"></span>${escapeHtml(l.label)}</td>
      <td style="text-align:right"><input type="number" min="${l.df != null ? 0.1 : 10}" step="${l.df != null ? 0.1 : 10}" value="${l.df != null ? l.df : l.lux}" title="${l.df != null ? 'Daylight Factor %' : 'lux'}"> <span class="hint" style="margin:0">${l.df != null ? '%' : 'lx'}</span></td>`;
    const [cb, inp] = tr.querySelectorAll('input');
    cb.onchange = () => { l.on = cb.checked; if (result) refreshResults(); };
    inp.onchange = () => {
      if (l.df != null) l.df = Math.max(0.05, parseFloat(inp.value) || l.df); else l.lux = Math.max(1, parseFloat(inp.value) || l.lux);
      if (result) refreshResults();
    };
    tb.appendChild(tr);
  });
}

function refreshResults() { recolor(); renderStats(); buildContours(); }

function lineDF(l) { return l.df != null ? l.df : dfOf(l.lux); }
function thrText(l) { return l.df != null ? `DF ${fmtNum(l.df, l.df % 1 ? 1 : 0)}%` : `${fmtInt(l.lux)} lx`; }
function activeLines() { return useLines.filter((l) => l.on).sort((a, b) => lineDF(a) - lineDF(b)); }
const dfOf = (lux) => lux / result.eext * 100;

// Bands between consecutive thresholds, for the zone map
function useBands() {
  const L = activeLines(), U = USES[useKey];
  if (U.bands && L.length === U.lines.length) {
    const vals = L.map(lineDF), fmt = (v) => fmtNum(v, v % 1 ? 1 : 0);
    return U.bands.map(([name, desc], i) => ({
      min: i === 0 ? -Infinity : vals[i - 1], fill: i === 0 ? '#cfcac1' : mix(L[i - 1].color, 0.45), color: i === 0 ? '#9e978c' : L[i - 1].color,
      label: i === 0 ? `DF < ${fmt(vals[0])}%` : i === vals.length ? `DF > ${fmt(vals[i - 1])}%` : `DF ${fmt(vals[i - 1])}–${fmt(vals[i])}%`,
      desc, short: name,
    }));
  }
  const bands = [{ min: -Infinity, fill: '#cfcac1', label: `Below ${L.length ? thrText(L[0]) : '–'}`, desc: U.rest, short: 'services / core' }];
  L.forEach((l, i) => {
    const fits = L.slice(0, i + 1).map((x) => x.label.split(' (')[0].toLowerCase());
    bands.push({ min: lineDF(l), fill: mix(l.color, 0.45), color: l.color, label: `≥ ${thrText(l)}`, desc: 'suits ' + fits.reverse().join(', '), short: l.label.split(' (')[0] });
  });
  return bands;
}
function bandOf(v, bands) { let k = 0; for (let i = 1; i < bands.length; i++) if (v >= bands[i].min) k = i; return k; }
function mix(hex, t) { const c = new THREE.Color(hex); c.lerp(new THREE.Color(0xffffff), t); return '#' + c.getHexString(); }

function coreArea(lv) {
  if (!result.coreZs || !result.coreZs.length) return 0;
  const h2 = result.spacing * result.spacing;
  if (!lv) return result.coreZs.length * h2;
  return result.coreZs.filter((z) => z >= lv.z - 0.05 && z <= lv.max + 0.05).length * h2;
}

/** Daylight rating of a floor: band of its median DF (residential) or share meeting the first use line. */
function floorRating(st) {
  const U = USES[useKey], B = useBands(), L = activeLines();
  if (U.bands && B.length === U.bands.length) {
    const k = bandOf(st.med, B);
    return { label: B[k].short, cls: k >= 3 ? 'ok' : k === 2 ? 'mid' : 'ko', pass: k >= 3, why: `median DF ${fmtNum(st.med, 2)}% → ${B[k].label}` };
  }
  if (!L.length) return { label: '–', cls: 'mid', pass: false, why: '' };
  const f = st.frac(lineDF(L[0])), name = L[0].label.split(' (')[0];
  return { label: f >= 0.5 ? 'Good' : f >= 0.4 ? 'Borderline' : 'Not enough', cls: f >= 0.5 ? 'ok' : f >= 0.4 ? 'mid' : 'ko', pass: f >= 0.5,
    why: `${Math.round(f * 100)}% of the floor ≥ ${thrText(L[0])} (${name}); 50% needed` };
}

function areaStats(idx) {
  const { df, spacing } = result;
  const n = idx.length; if (!n) return null;
  const v = Float32Array.from(idx, (k) => df[k]).sort();
  const mean = v.reduce((s, x) => s + x, 0) / n;
  const pct = (p) => v[Math.min(n - 1, Math.max(0, Math.floor(p * (n - 1))))];
  const frac = (dfT) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (v[m] < dfT) lo = m + 1; else hi = m; } return (n - lo) / n; };
  return { n, area: n * spacing * spacing, mean, med: pct(0.5), p5: pct(0.05), frac };
}

function renderStats() {
  if (!result) return;
  if (!result.df) {
    $('summary').innerHTML = '<div class="sumhead"><div class="t">Daylight not calculated yet</div><div class="m">Press “Daylight” to add it; it reuses the same grid.</div></div>';
    $('stats').innerHTML = '';
    renderSunStats();
    return;
  }
  const lv = currentLevel(), U = USES[useKey], L = activeLines();
  const all = Array.from({ length: result.sensors.count }, (_, i) => i);
  const st = areaStats(lv ? lv.idx : all);
  const where = lv ? levelName(result.levels.indexOf(lv)) : (result.levels.length > 1 ? 'All levels' : 'Analysed slab');
  const rt = floorRating(st);
  let html = `<div class="sumhead"><div class="t">${where} · ${U.name} <span class="pill ${rt.cls}" title="${escapeHtml(rt.why)}" style="margin-left:6px">${rt.pass ? '✓' : rt.cls === 'mid' ? '~' : '✗'} ${rt.label}</span></div><div class="m">${fmtNum(st.area, 0)} m² analysed${coreArea(lv) ? ` (+ ${fmtNum(coreArea(lv), 0)} m² core excluded)` : ''} · ${escapeHtml(site.label)} · median diffuse E ${fmtInt(result.eext)} lx</div></div>`;
  const bandsNow = useBands();
  if (U.bands && bandsNow.length === U.bands.length) {
    // exclusive ranges between the DF lines
    for (let i = bandsNow.length - 1; i >= 0; i--) {
      const B = bandsNow[i], f = st.frac(B.min) - (i + 1 < bandsNow.length ? st.frac(bandsNow[i + 1].min) : 0);
      html += `<div class="usebar"><div class="top"><span><span class="lsw" style="border-color:${B.color}"></span><b>${B.short}</b> · ${B.label}</span><span style="font-family:var(--mono)">${fmtNum(f * st.area, 0)} m² · ${Math.round(f * 100)}%</span></div>
        <div class="track"><div style="width:${f * 100}%;background:${B.color}"></div></div></div>`;
    }
    if (U.needs) {
      html += `<table class="needs"><thead><tr><th>Daylight needed</th><th>lux</th><th>DF here</th><th>floor meeting it</th></tr></thead><tbody>` +
        U.needs.map(([room, lux]) => lux
          ? `<tr><td>${room}</td><td>${fmtInt(lux)} lx</td><td>${fmtNum(dfOf(lux), 1)}%</td><td>${Math.round(st.frac(dfOf(lux)) * 100)}%</td></tr>`
          : `<tr><td>${room}</td><td colspan="3" style="text-align:left;color:var(--muted)">no daylight requirement</td></tr>`).join('') +
        `</tbody></table><p class="hint" style="margin-top:4px">lux exceeded for half of the daylight hours over at least half of the room (UK National Annex to EN 17037); DF converted with ${fmtInt(result.eext)} lx at ${escapeHtml(site.label)}.</p>`;
    }
  } else {
  for (const l of [...L].reverse()) {
    const f = st.frac(lineDF(l));
    html += `<div class="usebar"><div class="top"><span><span class="lsw" style="border-color:${l.color}"></span><b>${escapeHtml(l.label.split(' (')[0])}</b> · ≥ ${thrText(l)}</span><span style="font-family:var(--mono)">${fmtNum(f * st.area, 0)} m² · ${Math.round(f * 100)}%</span></div>
      <div class="track"><div style="width:${f * 100}%;background:${l.color}"></div></div></div>`;
  }
  if (L.length) {
    const below = 1 - st.frac(lineDF(L[0]));
    html += `<div class="usebar"><div class="top"><span><span class="lsw" style="border-color:#bdb7ad"></span><b>Below ${thrText(L[0])}</b> · ${U.rest}</span><span style="font-family:var(--mono)">${fmtNum(below * st.area, 0)} m² · ${Math.round(below * 100)}%</span></div>
      <div class="track"><div style="width:${below * 100}%;background:#bdb7ad"></div></div></div>`;
  }
  }
  if (U.bands && bandsNow.length === U.bands.length) {
    const nd = (U.needs || []).filter((n) => n[1]).map(([r, lux]) => `${r.toLowerCase()} where DF ≥ ${fmtNum(dfOf(lux), 1)}%`).join(', ');
    html += `<p class="hint" style="margin-top:10px">Coloured lines mark DF ${activeLines().map((l) => fmtNum(l.df, l.df % 1 ? 1 : 0) + '%').join(' / ')}; the fills show the band between them. To meet the room targets here, place ${nd}, with at least half of each room inside that zone; ${U.rest} can go in the darkest areas.</p>`;
  } else
  html += `<p class="hint" style="margin-top:10px">Each line encloses the area that receives at least that illuminance for half of the daylight hours in a year. Lay out rooms so that at least half of their floor area is inside the right line; areas outside the lines suit ${U.rest}.</p>`;

  // informative checks
  const th = { d100: dfOf(100), d300: dfOf(300), d500: dfOf(500), d750: dfOf(750) };
  const en = st.med >= th.d750 && st.p5 >= th.d500 ? 'high' : st.med >= th.d500 && st.p5 >= th.d300 ? 'medium' : st.med >= th.d300 && st.p5 >= th.d100 ? 'minimum' : null;
  const checks = [`<li><span class="ic mid">i</span><span><b>Mean DF ${fmtNum(st.mean, 2)}%</b> · median DF ${fmtNum(st.med, 2)}% (≈ ${fmtInt(st.med / 100 * result.eext)} lx on half of the area)</span></li>`,
    `<li><span class="ic ${en ? 'ok' : 'mid'}">${en ? '✓' : 'i'}</span><span><b>EN 17037 over the whole ${lv ? 'floor' : 'building'}:</b> ${en ? en + ' level' : 'minimum level not met over the whole area'} (targets for ${escapeHtml(site.label)}: 300 lx = DF ${fmtNum(th.d300, 1)}%, 100 lx = DF ${fmtNum(th.d100, 1)}%).</span></li>`];
  if (/^(ita|italia|italy)$/i.test(site.country) && useKey !== 'ind')
    checks.push(`<li><span class="ic mid">i</span><span><b>Italy, D.M. 5/7/1975:</b> mean DF ≥ 2% in every habitable room${useKey === 'off' ? ' (often adopted by local building codes for offices)' : ''}. To be checked room by room; over the whole floor the mean DF is ${fmtNum(st.mean, 2)}%.</span></li>`);
  html += `<ul class="checks">${checks.join('')}</ul>`;
  const tips = suggestions(st, L);
  if (tips.length) html += `<div style="margin-top:12px;font-weight:600;font-size:12.5px">To enlarge the usable area</div><ul class="tips">${tips.map((t) => `<li>${t}</li>`).join('')}</ul>`;
  $('summary').innerHTML = html;
  renderSimple();
  $('lgCount').textContent = `${fmtInt(st.n)} points · ${fmtNum(st.area, 0)} m²`;

  const rows = result.levels.map((l, i) => [escapeHtml(levelName(i)), areaStats(l.idx)]);
  if (rows.length > 1) rows.push(['Total', areaStats(all)]);
  const hasCore = result.coreZs && result.coreZs.length;
  $('stats').innerHTML = `<tr><th></th><th>m²</th>${hasCore ? '<th title="Core area excluded">core</th>' : ''}<th>mean DF</th><th title="Daylight rating of the floor">rating</th>${L.map((l) => `<th title="${escapeHtml(l.label)}"><span class="lsw" style="border-color:${l.color};width:10px"></span>≥${l.df != null ? fmtNum(l.df, l.df % 1 ? 1 : 0) + '%' : fmtInt(l.lux)}</th>`).join('')}</tr>` +
    rows.map(([nm, e], i) => `<tr><td>${nm}</td><td>${fmtNum(e.area, 0)}</td>${hasCore ? `<td>${fmtNum(coreArea(i < result.levels.length ? result.levels[i] : null), 0)}</td>` : ''}<td>${fmtNum(e.mean, 2)}</td><td>${(() => { const r = floorRating(e); return `<span class="pill ${r.cls}" title="${escapeHtml(r.why)}">${r.pass ? '✓' : r.cls === 'mid' ? '~' : '✗'} ${r.label}</span>`; })()}</td>${L.map((l) => `<td>${Math.round(e.frac(lineDF(l)) * 100)}%</td>`).join('')}</tr>`).join('') +
    `<tr><td colspan="${4 + (hasCore ? 1 : 0) + L.length}" style="text-align:left;font-family:inherit;color:var(--muted);font-size:11px;border-top:none;padding-top:6px">${USES[useKey].bands ? 'Rating = band of the floor’s median DF (half of the floor is at least that bright): ✓ generally acceptable or good, ~ moderate, ✗ poor or very dark.' : 'Rating: ✓ when at least half of the floor reaches the first line.'}</td></tr>`;
  if (displayMode === 'zone') renderZoneLegend();
  renderSunStats();
}

// ------------------------------------------------------------------ sun & radiation summary
function meanOf(arr, idx) { let s = 0; for (const k of idx) s += arr[k]; return idx.length ? s / idx.length : 0; }
function fracAbove(arr, idx, t) { let n = 0; for (const k of idx) if (arr[k] >= t) n++; return idx.length ? n / idx.length : 0; }
function renderSunStats() {
  if (!result || !(result.sun || result.rad)) return;
  const lv = currentLevel(), all = Array.from({ length: result.sensors.count }, (_, i) => i), idx = lv ? lv.idx : all;
  const S = result.sun, R = result.rad, M = result.sunMeta || result.radMeta;
  const where = lv ? levelName(result.levels.indexOf(lv)) : 'All levels';
  let h = `<div class="hint" style="margin:0">${escapeHtml(where)} · ${escapeHtml(M.site)} · True North ${fmtNum(M.north, 0)}° · direct sun through glazing, ${fmtInt(result.sensors.count)} points</div>`;
  const stale = [result.sunMeta, result.radMeta].some((m) => m && Math.abs(angleDiff(m.north, getNorth())) > 0.05);
  if (stale) h = `<div class="warn" style="margin:0 0 8px">True North is now ${fmtNum(getNorth(), 0)}°, but these results were calculated with ${fmtNum(M.north, 0)}°. Press <b>Sun hours</b> / <b>Radiation</b> again to update them.</div>` + h;
  h += '<ul class="checks">';
  if (S) {
    h = h.replace('<ul class="checks">', '') + `<div class="mini"><div><b>${fmtNum(meanOf(S.mar, idx), 1)} h</b><span>21 March</span></div><div><b>${fmtNum(meanOf(S.jun, idx), 1)} h</b><span>21 June</span></div><div><b>${fmtNum(meanOf(S.dec, idx), 1)} h</b><span>21 December</span></div><div><b>${fmtInt(meanOf(S.year, idx))} h</b><span>whole year</span></div></div><ul class="checks">`;
    const f15 = fracAbove(S.mar, idx, 1.5), f3 = fracAbove(S.mar, idx, 3), f4 = fracAbove(S.mar, idx, 4), fdec0 = 1 - fracAbove(S.dec, idx, 0.05);
    h += `<li><span class="ic mid">i</span><span><b>EN 17037 sunlight (21 March${result.sunMeta.minAlt ? `, sun above ${fmtNum(result.sunMeta.minAlt, 0)}°` : ''}):</b> ${Math.round(f15 * 100)}% of the floor gets ≥ 1.5 h (minimum), ${Math.round(f3 * 100)}% ≥ 3 h (medium), ${Math.round(f4 * 100)}% ≥ 4 h (high). The standard checks one point per dwelling at the window; here every floor point is shown.</span></li>
      <li><span class="ic mid">i</span><span><b>No direct sun on 21 December:</b> ${Math.round(fdec0 * 100)}% of the floor.</span></li>`;
  } else h += `<li><span class="ic mid">i</span><span><b>Sun hours:</b> not calculated yet — press “Sun hours”.</span></li>`;
  if (R) h += `<li><span class="ic mid">i</span><span><b>Solar radiation on the floor:</b> ${fmtInt(meanOf(R.year, idx))} kWh/m² per year on average (summer ${fmtInt(meanOf(R.summer, idx))}, winter ${fmtInt(meanOf(R.winter, idx))}). Direct sun through glazing plus diffuse sky light; high summer values flag overheating risk, winter values useful solar gains.</span></li>`;
  else h += `<li><span class="ic mid">i</span><span><b>Solar radiation:</b> not calculated yet — press “Radiation” (needs an EPW file).</span></li>`;
  h += '</ul>';
  $('sunSummary').innerHTML = h;
  const rows = result.levels.map((l, i) => [escapeHtml(levelName(i)), l.idx]);
  if (rows.length > 1) rows.push(['Total', all]);
  $('stats2').innerHTML = `<tr><th></th>${S ? '<th title="mean direct sun hours on 21 March">Mar h</th><th title="share of floor with ≥ 1.5 h on 21 March">≥1.5h</th><th title="mean direct sun hours on 21 December">Dec h</th><th title="mean annual direct sun hours">Year h</th>' : ''}${R ? '<th title="kWh/m² per year">kWh yr</th><th title="kWh/m² in summer">summer</th><th title="kWh/m² in winter">winter</th>' : ''}</tr>` +
    rows.map(([nm, ix]) => `<tr><td>${nm}</td>${S ? `<td>${fmtNum(meanOf(S.mar, ix), 1)}</td><td>${Math.round(fracAbove(S.mar, ix, 1.5) * 100)}%</td><td>${fmtNum(meanOf(S.dec, ix), 1)}</td><td>${fmtInt(meanOf(S.year, ix))}</td>` : ''}${R ? `<td>${fmtInt(meanOf(R.year, ix))}</td><td>${fmtInt(meanOf(R.summer, ix))}</td><td>${fmtInt(meanOf(R.winter, ix))}</td>` : ''}</tr>`).join('');
}

function suggestions(st, L) {
  const t = [];
  if (st.frac(dfOf(750)) > 0.35) t.push('Large areas exceed 750 lx: plan adjustable shading against glare and summer overheating.');
  if (!L.length || st.frac(lineDF(L[L.length - 1])) >= 0.6) return t;
  t.push('To bring light deeper, raise the window heads or take windows up to the ceiling (rule of thumb: daylit depth ≈ 2–2.5 × window head height).');
  t.push('Deep areas far from the façades can host services; on the top floor, rooflights or light wells make them usable.');
  t.push('Reduce deep overhangs and balconies in front of main windows and use light interior finishes. You can test this by changing the reflectance in the layer table.');
  return t;
}

function renderZoneLegend() {
  const lv = currentLevel();
  const all = Array.from({ length: result.sensors.count }, (_, i) => i);
  const st = areaStats(lv ? lv.idx : all), bands = useBands();
  const fr = bands.map((b, i) => (i + 1 < bands.length ? st.frac(b.min) - st.frac(bands[i + 1].min) : st.frac(b.min)));
  fr[0] = 1 - (bands.length > 1 ? st.frac(bands[1].min) : 0);
  $('lgZones').innerHTML = bands.map((b, i) => `<div class="zrow"><i style="background:${b.fill}"></i><span><b>${b.label}</b> <span style="color:var(--muted)">${b.desc}</span></span><span style="font-family:var(--mono)">${Math.round(fr[i] * 100)}%</span></div>`).reverse().join('')
    + (showLines ? activeLines().map((l) => `<div class="zrow"><i style="background:none;border-top:3px solid ${l.color};height:0;margin-top:5px"></i><span>line ${thrText(l)} · ${escapeHtml(l.label.split(' (')[0])}</span><span></span></div>`).reverse().join('') : '');
}

// iso-lines per level
function buildContours() {
  for (const c of [...contourGroup.children]) { c.geometry.dispose(); c.material.dispose(); contourGroup.remove(c); }
  if (!result || !result.df || !showLines || displayMode === 'sun' || displayMode === 'rad') return;
  const S = result.sensors, h = result.spacing, lv = currentLevel();
  const levels = lv ? [lv] : result.levels;
  const r = renderer.domElement.getBoundingClientRect();
  for (const L of activeLines()) {
    const pos = [];
    for (const level of levels) {
      const pts = { gi: [], gj: [], v: [] };
      let zsum = 0;
      for (const k of level.idx) { pts.gi.push(Math.round(S.x[k] / h - 0.5)); pts.gj.push(Math.round(S.y[k] / h - 0.5)); pts.v.push(result.df[k]); zsum += S.zs[k]; }
      const z = zsum / level.idx.length + 0.07;
      const seg = contourSegments(pts, h, lineDF(L));
      for (let i = 0; i < seg.length; i += 4) pos.push(seg[i], seg[i + 1], z, seg[i + 2], seg[i + 3], z);
    }
    if (!pos.length) continue;
    const g = new LineSegmentsGeometry(); g.setPositions(pos);
    const m = new LineMaterial({ color: L.color, linewidth: 3.5, worldUnits: false });
    m.resolution.set(r.width, r.height);
    const line = new LineSegments2(g, m); line.renderOrder = 2;
    contourGroup.add(line);
  }
}

initSite();

// hover tooltip
const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), tip = $('tip');
renderer.domElement.addEventListener('pointermove', (e) => {
  if (!cells) { tip.style.display = 'none'; return; }
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  const hit = ray.intersectObject(cells)[0];
  if (hit && hit.instanceId != null && result.visible[hit.instanceId]) {
    const id = hit.instanceId;
    let t = '';
    if (result.df) {
      const v = result.df[id], bands = useBands(), b = bands[bandOf(v, bands)];
      t = `DF ${fmtNum(v, 2)}%  ·  ${fmtInt(v / 100 * result.eext)} lx  ·  ${b.short}`;
    }
    if (result.sun) t += `${t ? '  ·  ' : ''}sun ${fmtNum(result.sun.mar[id], 1)} h Mar / ${fmtNum(result.sun.dec[id], 1)} h Dec`;
    if (result.rad) t += `${t ? '  ·  ' : ''}${fmtInt(result.rad.year[id])} kWh/m²·yr`;
    tip.textContent = t;
    tip.style.left = (e.clientX - r.left) + 'px'; tip.style.top = (e.clientY - r.top) + 'px'; tip.style.display = 'block';
  } else tip.style.display = 'none';
});
renderer.domElement.addEventListener('pointerleave', () => (tip.style.display = 'none'));

// ------------------------------------------------------------------ export
function csvText() {
  const S = result.sensors, bands = useBands();
  const head = ['x_m,y_m,z_workplane_m,z_slab_m,level' + (result.df ? ',DF_pct,lux,zone' : '')];
  if (result.sun) head.push('sun_21mar_h,sun_21jun_h,sun_21dec_h,sun_year_h');
  if (result.rad) head.push('rad_year_kWh_m2,rad_summer_kWh_m2,rad_winter_kWh_m2');
  const lines = [head.join(',')];
  const lvOf = new Int32Array(S.count);
  result.levels.forEach((l, i) => l.idx.forEach((k) => (lvOf[k] = i)));
  for (let i = 0; i < S.count; i++)
    lines.push([S.x[i].toFixed(3), S.y[i].toFixed(3), S.z[i].toFixed(3), S.zs[i].toFixed(3), '"' + levelName(lvOf[i]) + '"',
      ...(result.df ? [result.df[i].toFixed(3), Math.round(result.df[i] / 100 * result.eext), '"' + bands[bandOf(result.df[i], bands)].short + '"'] : []),
      ...(result.sun ? [result.sun.mar[i].toFixed(2), result.sun.jun[i].toFixed(2), result.sun.dec[i].toFixed(2), result.sun.year[i].toFixed(0)] : []),
      ...(result.rad ? [result.rad.year[i].toFixed(1), result.rad.summer[i].toFixed(1), result.rad.winter[i].toFixed(1)] : [])].join(','));
  return lines.join('\n');
}
function download(name, blob) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const baseName = () => (model?.name || 'model').replace(/\.3dm$/i, '');
$('csv').onclick = () => download(baseName() + '_daylight.csv', new Blob([csvText()], { type: 'text/csv' }));
$('csvCopy').onclick = async () => {
  try { await navigator.clipboard.writeText(csvText()); setStatus('CSV copied to clipboard'); }
  catch { setStatus('copy not allowed by this browser'); }
};
$('png').onclick = () => { if (!hasGL) { setStatus('screenshots need the 3D view (WebGL), which is off in this browser'); return; } renderer.render(scene, camera); renderer.domElement.toBlob((b) => download(baseName() + '_daylight.png', b)); };

// ------------------------------------------------------------------ exploded axonometric
function renderLevelNames() {
  const box = $('lvNames'); box.innerHTML = '';
  result.levels.forEach((l, i) => {
    const row = document.createElement('label'); row.className = 'lvrow';
    row.innerHTML = `<span>${fmtZ(l.z)}</span><input type="text" placeholder="Level ${fmtZ(l.z)}" value="${escapeHtml(levelNames[i] || '')}">`;
    const inp = row.querySelector('input');
    inp.oninput = () => {
      levelNames[i] = inp.value;
      const opt = $('level').querySelector(`option[value="${i}"]`); if (opt) opt.textContent = levelName(i);
      renderStats();
    };
    box.appendChild(row);
  });
}

function exportBands() { return useBands().map((b, i) => ({ ...b, fill: i === 0 ? '#c9c4bb' : mix(activeLines()[i - 1].color, 0.25) })); }

function exportRamp() {
  // colours of the current map mode, as a function of DF
  if (displayMode === 'zone') {
    const bands = exportBands(), L = activeLines();
    const hi = Math.max(1, (L.length ? lineDF(L[L.length - 1]) : 2) * 2);
    const c = new THREE.Color();
    return { lo: 0, hi, fn: (t) => { c.set(bands[bandOf(t * hi, bands)].fill); const o = c.getRGB({}, THREE.SRGBColorSpace); return [o.r, o.g, o.b]; } };
  }
  const lo = parseFloat($('lgMin').value) || 0, hi = Math.max(lo + 1e-6, parseFloat($('lgMax').value) || 1);
  const c = new THREE.Color(), pal = metric().pal;
  return { lo, hi, fn: (t) => { colormap(t, c, pal); const o = c.getRGB({}, THREE.SRGBColorSpace); return [o.r, o.g, o.b]; } };
}

function exportLegend() {
  const L = activeLines(), lineItems = $('exLines').checked ? L.map((l) => ({ type: 'line', color: l.color, label: `${thrText(l)} line · ${l.label.split(' (')[0]}` })).reverse() : [];
  if (displayMode === 'zone') {
    const bands = exportBands();
    return { title: 'Daylight · lux exceeded for 50% of daylight hours',
      items: [...bands.map((b) => ({ type: 'fill', color: b.fill, label: `${b.label} · ${b.desc}` })).reverse(), ...lineItems] };
  }
  const c = new THREE.Color(), stops = [], M = metric();
  for (let i = 0; i <= 10; i++) { colormap(i / 10, c, M.pal); stops.push(['#' + c.getHexString(), i / 10]); }
  const lo = parseFloat($('lgMin').value) || 0, hi = parseFloat($('lgMax').value) || 1;
  const items = (displayMode === 'df' || displayMode === 'lux') ? lineItems : [];
  return { title: M.title, gradient: stops, items2: items,
    ticks: Array.from({ length: tickCount(lo, hi) + 1 }, (_, i) => { const n = tickCount(lo, hi); return fmtNum(lo + (hi - lo) * i / n, tickDec(lo, hi, n)) + M.unit + (i === n ? '+' : ''); }) };
}

/** Render the exploded axonometric of the current result; returns { blob, width, height, key }. */
async function makeExploded(titleExtra = '') {
    const L = activeLines(), U = USES[useKey];
    const layers = [];
    model.objects.forEach((o) => {
      const role = effRole(model.layers[o.layer]);
      // the drawing shows the analysed building only: site / context layers still shade the calculation but are not drawn
      if (role !== 'ignore' && !isContextName(model.layers[o.layer].name)) layers.push({ positions: o.positions, kind: role === 'glass' ? 'glass' : 'opaque' });
    });
    const sunMode = displayMode === 'sun' || displayMode === 'rad';
    const M = displayMode === 'zone' ? null : metric();
    const stats = result.levels.map((lv) => {
      if (!$('exStats').checked) return [];
      const st = areaStats(lv.idx);
      if (displayMode === 'sun') {
        const arr = M.values, mean = meanOf(arr, lv.idx);
        const extra = subKey.sun === 'mar' ? [`${Math.round(fracAbove(arr, lv.idx, 1.5) * 100)}% ≥ 1.5 h (EN 17037 minimum)`] : [];
        return [`${fmtNum(st.area, 0)} m² analysed`, `mean ${fmtNum(mean, M.dec)} h of direct sun`, ...extra];
      }
      if (displayMode === 'rad') {
        let mx = 0; for (const k of lv.idx) mx = Math.max(mx, M.values[k]);
        return [`${fmtNum(st.area, 0)} m² analysed`, `mean ${fmtInt(meanOf(M.values, lv.idx))} kWh/m²`, `peak ${fmtInt(mx)} kWh/m²`];
      }
      const BB = useBands(), rt = floorRating(st);
      if (USES[useKey].bands && BB.length === USES[useKey].bands.length)
        return [`${fmtNum(st.area, 0)} m² analysed · daylight: ${rt.label.toLowerCase()} ${rt.pass ? '✓' : rt.cls === 'mid' ? '~' : '✗'}`, ...BB.map((B, i) => ({ color: B.color, text: `${Math.round((st.frac(B.min) - (i + 1 < BB.length ? st.frac(BB[i + 1].min) : 0)) * 100)}% ${B.short.toLowerCase()} · ${B.label}` })).reverse()];
      return [`${fmtNum(st.area, 0)} m² analysed`, ...[...L].reverse().map((l) => ({ color: l.color, text: `${Math.round(st.frac(lineDF(l)) * 100)}% ≥ ${thrText(l)} · ${l.label.split(' (')[0]}` }))];
    });
    const viewDir = $('exSaved').checked && savedView
      ? new THREE.Vector3().fromArray(savedView.pos).sub(new THREE.Vector3().fromArray(savedView.target))
      : camera.position.clone().sub(controls.target);
    const out = await renderExploded({
      layers, sensors: result.sensors, df: M ? M.values : result.df, levels: result.levels, spacing: result.spacing, north: getNorth(),
      names: result.levels.map((_, i) => levelName(i)), stats,
      ramp: exportRamp(), lines: $('exLines').checked && !sunMode ? L.map((l) => ({ df: displayMode === 'lux' ? lineDF(l) * result.eext / 100 : lineDF(l), color: l.color })) : [],
      gap: $('exAuto').checked ? -1 : Math.max(0, parseFloat($('exGap').value) || 0), width: parseInt($('exWidth').value, 10), roof: $('exRoof').checked, slabs: $('exSlabs').checked,
      viewDir, legend: exportLegend(),
      title: baseName() + (titleExtra ? ' · ' + titleExtra : ''), subtitle: sunMode ? `${(result.sunMeta || result.radMeta).site} · ${U.name} · ${M.title} · True North ${fmtNum(getNorth(), 0)}°` : `${site.label} · ${U.name} · CIE overcast sky, median diffuse illuminance ${fmtInt(result.eext)} lx (EN 17037)`,
    });
    if ($('exAuto').checked && out.gapUsed != null) $('exGap').value = out.gapUsed.toFixed(1);
    return { ...out, key: M ? M.key : 'zones' };
}

$('exRun').onclick = async () => {
  if (!result) return;
  if (!hasGL) { setStatus('the exploded view needs WebGL, which is off in this browser: open the app in a normal browser tab'); return; }
  const btn = $('exRun'); btn.disabled = true; btn.textContent = 'Rendering…';
  await new Promise((r) => setTimeout(r, 30));
  try {
    const out = await makeExploded();
    const url = URL.createObjectURL(out.blob);
    $('mImg').src = url; $('mInfo').textContent = `${out.width} × ${out.height} px`;
    $('modal').hidden = false;
    $('mDownload').onclick = () => download(baseName() + `_exploded_${out.key}.png`, out.blob);
    $('mClose').onclick = () => { $('modal').hidden = true; URL.revokeObjectURL(url); };
  } catch (err) {
    console.error(err); setStatus('export error: ' + (err.message || err));
  } finally { btn.disabled = false; btn.textContent = 'Create exploded view'; }
};

// ------------------------------------------------------------------ north arrow
// True North = angle counter-clockwise from the model +Y axis (Ladybug convention).
function getNorth() { return parseFloat($('north').value) || 0; }
function angleDiff(a, b) { return ((a - b) % 360 + 540) % 360 - 180; }
function setNorth(v) {
  v = Math.round((((v % 360) + 540) % 360 - 180) * 10) / 10;
  $('north').value = v;
  onNorthChange();
}
function onNorthChange() {
  buildNorthArrow();
  $('compVal').textContent = `${fmtNum(getNorth(), getNorth() % 1 ? 1 : 0)}°`;
  if (result && (result.sun || result.rad)) renderSunStats();
}
$('north').addEventListener('input', onNorthChange);
$('compL').onclick = () => setNorth(getNorth() + 15);
$('compR').onclick = () => setNorth(getNorth() - 15);

// ticks every 30°
$('compTicks').innerHTML = Array.from({ length: 12 }, (_, i) => { const a = i * Math.PI / 6, r0 = i % 3 ? 49 : 45; return `<line class="tick" x1="${Math.sin(a) * r0}" y1="${-Math.cos(a) * r0}" x2="${Math.sin(a) * 54}" y2="${-Math.cos(a) * 54}"/>`; }).join('');

// the compass panel is shown once a model is loaded (no arrow is drawn in the 3D scene)
function buildNorthArrow() { $('compass').hidden = !model || model.bbox.isEmpty(); }

// on-screen compass: shows north for the current view, drag to set it
const _c0 = new THREE.Vector3(), _c1 = new THREE.Vector3();
function screenDir(world) { // pixel vector of a unit world vector at the orbit target
  _c0.copy(controls.target).project(camera); _c1.copy(controls.target).add(world).project(camera);
  const r = renderer.domElement.getBoundingClientRect();
  return [(_c1.x - _c0.x) * r.width / 2, -(_c1.y - _c0.y) * r.height / 2];
}
let lastCompass = '';
function updateCompass() {
  if ($('compass').hidden) return;
  const th = getNorth() * Math.PI / 180;
  const [dx, dy] = screenDir(new THREE.Vector3(-Math.sin(th), Math.cos(th), 0));
  const ang = Math.atan2(dx, -dy) * 180 / Math.PI;
  const key = ang.toFixed(1);
  if (key !== lastCompass) { $('compArrow').setAttribute('transform', `rotate(${key})`); lastCompass = key; }
}
(function compassDrag() {
  const svg = $('compSvg');
  let dragging = false;
  const fromEvent = (e) => {
    const r = svg.getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    if (Math.hypot(dx, dy) < 6) return;
    // solve a·ex + b·ey = d for the horizontal world direction shown at this screen direction
    const ex = screenDir(new THREE.Vector3(1, 0, 0)), ey = screenDir(new THREE.Vector3(0, 1, 0));
    const det = ex[0] * ey[1] - ey[0] * ex[1];
    if (Math.abs(det) < 1e-9) return;
    const a = (dx * ey[1] - ey[0] * dy) / det, b = (ex[0] * dy - dx * ex[1]) / det;
    let deg = Math.atan2(-a, b) * 180 / Math.PI;
    deg = e.shiftKey ? Math.round(deg / 15) * 15 : Math.round(deg);
    setNorth(deg);
  };
  svg.addEventListener('pointerdown', (e) => { dragging = true; svg.classList.add('drag'); svg.setPointerCapture(e.pointerId); fromEvent(e); e.preventDefault(); });
  svg.addEventListener('pointermove', (e) => { if (dragging) fromEvent(e); });
  const end = () => { dragging = false; svg.classList.remove('drag'); };
  svg.addEventListener('pointerup', end); svg.addEventListener('pointercancel', end);
})();

// ------------------------------------------------------------------ utils
function disposeGroup(g) {
  for (const c of [...g.children]) { c.geometry?.dispose(); c.material?.dispose?.(); g.remove(c); }
}
function setStatus(t) { $('status').textContent = t; }
function setBar(f) { $('bar').style.width = (f * 100).toFixed(1) + '%'; }
function clamp(v, a, b, d) { return isFinite(v) ? Math.min(b, Math.max(a, v)) : d; }
function niceCeil(v) { const s = [1, 2, 2.5, 3, 4, 5, 6, 8, 10]; return s.find((x) => x >= v) || 10; }
function fmtNum(v, d) { return Number(v).toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d }); }
function fmtInt(v) { return Math.round(v).toLocaleString('en-GB'); }
function fmtZ(z) { return (z >= 0 ? '+' : '−') + Math.abs(z).toFixed(2); }
/** Number of legend intervals: whole steps when the range is a small whole number (0–5 → 5), otherwise 4. */
function tickCount(lo, hi) { const r = hi - lo; return Math.abs(r - Math.round(r)) < 1e-9 && r >= 2 && r <= 8 ? Math.round(r) : 4; }
function tickDec(lo, hi, n) { const st = (hi - lo) / n; return st >= 5 ? 0 : Math.abs(st - Math.round(st)) < 1e-9 && Math.abs(lo - Math.round(lo)) < 1e-9 ? 0 : 1; }
function fmtDur(s) { return s < 60 ? Math.round(s) + ' s' : Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s'; }
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// expose for automated tests
window.__daylight = { setNorth, getNorth, get levelNames() { return levelNames; }, setUse, loadEPW, run, loadFile, get result() { return result; }, get model() { return model; }, setModel, makeDemo };


// ------------------------------------------------------------------ saved camera view
let savedView = null;
try { savedView = JSON.parse(localStorage.getItem('dsa.savedView') || 'null'); } catch { savedView = null; }
function updateViewUI() {
  $('viewGo').disabled = !savedView;
  $('exSavedInfo').textContent = savedView ? `(saved at ${savedView.when})` : '(no view saved yet)';
  if (!$('exSaved').dataset.touched) $('exSaved').checked = !!savedView;
}
function applySavedView() {
  if (!savedView) return;
  camera.position.fromArray(savedView.pos); controls.target.fromArray(savedView.target);
  const d = camera.position.distanceTo(controls.target) || 10;
  camera.near = d / 800; camera.far = d * 40; camera.updateProjectionMatrix();
  setSeg('v3d', 'vPlan'); controls.update();
}
$('viewSave').onclick = () => {
  savedView = { pos: camera.position.toArray(), target: controls.target.toArray(), when: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) };
  try { localStorage.setItem('dsa.savedView', JSON.stringify(savedView)); } catch { /* storage unavailable: keep it for this session */ }
  updateViewUI();
  setStatus('view saved: “Saved view” brings the camera back; exports and the comparison use this angle');
};
$('viewGo').onclick = applySavedView;
$('exSaved').onchange = () => { $('exSaved').dataset.touched = '1'; };
$('exAuto').onchange = () => { $('exGap').disabled = $('exAuto').checked; };
updateViewUI();

// ------------------------------------------------------------------ compare massing options
const cmpSkip = new Set();
let cmpRunning = false, cmpStop = false, cmpLast = null;
const massLayers = () => (model ? model.layers.filter((L) => L.role === 'mass' && L.tris > 0)
  .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })) : []);
const shortName = (n) => n.split('::').pop().trim();
const safeName = (n) => shortName(n).replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'option';
function renderCmpList() {
  const box = $('cmpList'); if (!box) return;
  const M = massLayers();
  $('s-compare').classList.toggle('disabled', M.length < 1);
  if (cmpRunning) return;
  box.innerHTML = M.length ? '' : '<p class="hint">No layer has the Massing role.</p>';
  M.forEach((L) => {
    const lab = document.createElement('label');
    lab.innerHTML = `<input type="checkbox" ${cmpSkip.has(L.index) ? '' : 'checked'}><span class="sw" style="background:${L.color}"></span><span title="${escapeHtml(L.name)}">${escapeHtml(shortName(L.name))}</span><span class="st"></span>`;
    lab.querySelector('input').onchange = (e) => { if (e.target.checked) cmpSkip.delete(L.index); else cmpSkip.add(L.index); };
    lab.dataset.layer = L.index;
    box.appendChild(lab);
  });
}
function cmpMark(L, text) {
  const lab = $('cmpList').querySelector(`label[data-layer="${L.index}"] .st`); if (lab) lab.textContent = text;
}

/** The line an option is judged against: DF 2% (residential), otherwise the first lux line. */
function targetLine() {
  const L = activeLines(); if (!L.length) return null;
  return L.find((l) => l.df === 2) || (USES[useKey].bands ? L[Math.max(0, L.length - 2)] : L[0]);
}

/** One summary row (+ per-level rows) for the result on screen. */
function summariseOption(L) {
  const S = result.sensors, all = Array.from({ length: S.count }, (_, i) => i), st = areaStats(all), lines = activeLines();
  const T = targetLine(), tDF = T ? lineDF(T) : 2;
  const floors = result.levels.map((lv, i) => {
    const f = areaStats(lv.idx), r = floorRating(f), ok = f.frac(tDF);
    return { level: levelName(i), z: lv.z, area: f.area, mean: f.mean, med: f.med, p5: f.p5, rating: r.label, pass: r.pass,
      fr: lines.map((l) => f.frac(lineDF(l))), ok, below: f.area * (1 - ok), below1: f.area * (1 - f.frac(Math.min(1, tDF))) };
  });
  const below = floors.reduce((a, f) => a + f.below, 0);
  const B = useBands(), bandFr = B.map((b, i) => (i ? st.frac(b.min) : 1) - (i + 1 < B.length ? st.frac(B[i + 1].min) : 0));
  // dark = below the line under the target (DF 1% for residential), else below half the target
  const tIdx = lines.indexOf(T), darkDF = tIdx > 0 ? lineDF(lines[tIdx - 1]) : tDF / 2;
  const lit = st.area * st.frac(tDF), dark = st.area * (1 - st.frac(darkDF));
  return { name: shortName(L.name), full: L.name, area: st.area, mean: st.mean, med: st.med, spacing: result.spacing, bandFr,
    A: lit, B: st.mean, C: lit - dark, dark, darkTxt: T && T.df != null ? `DF ${fmtNum(darkDF, darkDF % 1 ? 1 : 0)}%` : `${fmtInt(darkDF * (result.eext || 0) / 100)} lx`,
    fr: lines.map((l) => st.frac(lineDF(l))), ok: st.frac(tDF), below, good: floors.filter((f) => f.pass).length, nFloors: floors.length, floors,
    target: T ? thrText(T) : 'DF 2%' };
}

/** Plain-language diagnosis of one option. */
function diagnose(r) {
  const F = r.floors, worst = [...F].sort((a, b) => a.ok - b.ok || a.mean - b.mean)[0];
  const weak = F.filter((f) => f.below > 0.5 && f.ok < 0.995).sort((a, b) => b.below - a.below);
  const half = Math.floor(F.length / 2), lowMean = F.slice(0, half).reduce((a, f) => a + f.mean, 0) / Math.max(1, half);
  const upMean = F.slice(half).reduce((a, f) => a + f.mean, 0) / Math.max(1, F.length - half);
  const pctTxt = (x) => `${Math.round(x * 100)}%`;
  let issue, advice;
  if (!weak.length) {
    issue = `No daylight problem: every floor reaches ${r.target} on (almost) all of its area.`;
    advice = `Weakest floor is ${worst.level} (mean DF ${fmtNum(worst.mean, 1)}%). There is room to make floors deeper or the façade less glazed.`;
  } else {
    const names = weak.slice(0, 4).map((f) => `${f.level} (${fmtInt(f.below)} m², ${pctTxt(1 - f.ok)} of the floor)`).join(', ');
    issue = `${fmtInt(r.below)} m² (${pctTxt(r.below / r.area)} of the building) is below ${r.target}, mainly on ${names}${weak.length > 4 ? ` and ${weak.length - 4} more floor${weak.length - 4 > 1 ? 's' : ''}` : ''}.`;
    const lower = lowMean < upMean * 0.85;
    advice = lower
      ? `The lower floors are the darkest (shaded by the floors above and the context). Reduce the floor-plate depth there, add a courtyard, light well or recesses, or raise the floor-to-floor height of those levels.`
      : `The dark areas are the deep centres of the floor plates. Reduce the plan depth (aim for about 6–8 m from the façade to the darkest point) or open the plan with a courtyard or light well; place bathrooms, storage and cores in the darkest zones.`;
  }
  return { worst, issue, advice };
}

/** Scores out of 100 (100 = best option on that measure) and the overall score (equal weights). */
function rankRows(rows) {
  const ok = rows.filter((r) => !r.error);
  const mA = Math.max(...ok.map((r) => r.A), 1e-9), mB = Math.max(...ok.map((r) => r.B), 1e-9), mC = Math.max(...ok.map((r) => r.C), 1e-9);
  for (const r of ok) {
    r.sA = 100 * Math.max(0, r.A) / mA; r.sB = 100 * Math.max(0, r.B) / mB; r.sC = mC > 0 ? 100 * Math.max(0, r.C) / mC : 0;
    r.score = (r.sA + r.sB + r.sC) / 3;
  }
  return rankByMean() ? ok.sort((a, b) => b.B - a.B || b.med - a.med) : ok.sort((a, b) => b.score - a.score || b.A - a.A);
}
const rankByMean = () => ($('cmpRank') ? $('cmpRank').value === 'mean' : false);
const MEAN_HELP = [
  ['Mean Daylight Factor', 'the average Daylight Factor over all the floor area of the option (CIE overcast sky, EN 17037). Higher = more daylight inside, whatever the size of the building.'],
  ['How to read it', 'DF 2% is the level recommended for living spaces and DF 3% is good daylight; values above 5% are very bright, usually close to large windows.'],
];
function cmpButtons() {
  return (cmpLast && cmpLast.chartUrl ? `<img src="${cmpLast.chartUrl}" alt="Comparison chart" style="width:100%;margin-top:8px;border:1px solid #e6e2da;border-radius:8px;cursor:zoom-in" id="cmpChart">` : '') +
    (cmpLast ? '<div class="runs" style="grid-template-columns:1fr 1fr 1fr;margin-top:6px"><button id="cmpCsv">Excel</button><button id="cmpPng">Chart (PNG)</button><button id="cmpZip">All (.zip)</button></div>' : '');
}
function renderCmpTableMean(rows, ranked, cur) {
  const best = ranked[0], T = best ? best.target : 'DF 2%';
  $('cmpOut').innerHTML = `<table class="cmp"><tr><th>#</th><th></th><th>Option</th><th title="${escapeHtml(MEAN_HELP[0][1])}">mean DF</th><th>median</th><th>m²</th></tr>` +
    ranked.map((r, k) => `<tr class="${r === best ? 'best' : ''}${r.name === cur ? ' cur' : ''}"><td>${k + 1}</td><td>${r.thumbUrl ? `<img src="${r.thumbUrl}" alt="" style="width:46px;height:31px;object-fit:contain;display:block">` : ''}</td><td title="${escapeHtml(r.full)}">${escapeHtml(r.name)}</td><td><b>${fmtNum(r.B, 1)}%</b></td><td>${fmtNum(r.med, 1)}%</td><td>${fmtInt(r.area)}</td></tr>`).join('') +
    rows.filter((r) => r.error).map((r) => `<tr><td></td><td></td><td>${escapeHtml(r.name)}</td><td colspan="3" style="text-align:left;color:#b0412e">${escapeHtml(r.error)}</td></tr>`).join('') +
    '</table>' +
    (best ? `<p class="hint" style="margin-top:6px"><b>Most daylight: ${escapeHtml(best.name)}</b> (mean DF ${fmtNum(best.B, 1)}%).</p><ul class="hint" style="margin:4px 0 0;padding-left:16px">${MEAN_HELP.map(([h, t]) => `<li><b>${escapeHtml(h)}</b>: ${escapeHtml(t)}</li>`).join('')}</ul>` : '') +
    cmpButtons();
  bindCmpButtons();
}

/** Plain explanation of the scores (panel, chart, Excel). */
function scoreHelp(r) {
  const T = r ? r.target : 'DF 2%', D = r ? r.darkTxt : 'DF 1%';
  return [
    ['A · Daylit area', `m² of floor with at least ${T} (well lit for living spaces, EN 17037). More lit, sellable area scores higher.`],
    ['B · Average daylight', 'mean Daylight Factor of all floors: the light quality, whatever the size of the building.'],
    ['C · Daylit minus dark area', `m² with at least ${T} minus m² below ${D} (likely to need electric light all day). Rewards lit area, penalises deep dark plans.`],
    ['Scores', 'each measure is scaled to 100 for the best option; the overall score is the average of A, B and C (equal weights).'],
  ];
}

function renderCmpTable(rows, cur) {
  const ranked = rankRows(rows), best = ranked[0];
  if (rankByMean()) return renderCmpTableMean(rows, ranked, cur);
  const help = scoreHelp(best);
  $('cmpOut').innerHTML = `<table class="cmp"><tr><th>#</th><th></th><th>Option</th><th title="${escapeHtml(help[0][1])}">A m²</th><th title="${escapeHtml(help[1][1])}">B DF</th><th title="${escapeHtml(help[2][1])}">C m²</th><th title="${escapeHtml(help[3][1])}">score</th></tr>` +
    ranked.map((r, k) => `<tr class="${r === best ? 'best' : ''}${r.name === cur ? ' cur' : ''}"><td>${k + 1}</td><td>${r.thumbUrl ? `<img src="${r.thumbUrl}" alt="" style="width:46px;height:31px;object-fit:contain;display:block">` : ''}</td><td title="${escapeHtml(r.full)}">${escapeHtml(r.name)}</td><td>${fmtInt(r.A)}</td><td>${fmtNum(r.B, 1)}%</td><td>${fmtInt(r.C)}</td><td><b>${Math.round(r.score)}</b></td></tr>`).join('') +
    rows.filter((r) => r.error).map((r) => `<tr><td></td><td></td><td>${escapeHtml(r.name)}</td><td colspan="4" style="text-align:left;color:#b0412e">${escapeHtml(r.error)}</td></tr>`).join('') +
    '</table>' +
    (best ? `<p class="hint" style="margin-top:6px"><b>Best overall: ${escapeHtml(best.name)}</b> (score ${Math.round(best.score)}/100).</p><ul class="hint" style="margin:4px 0 0;padding-left:16px">${help.map(([h, t]) => `<li><b>${escapeHtml(h)}</b>: ${escapeHtml(t)}</li>`).join('')}</ul>` : '') +
    cmpButtons();
  bindCmpButtons();
}
function bindCmpButtons() {
  if (cmpLast) {
    $('cmpCsv').onclick = () => download(baseName() + '_options_daylight.xlsx', new Blob([cmpLast.xl], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    $('cmpZip').onclick = () => download(baseName() + '_options_daylight.zip', new Blob([cmpLast.zip], { type: 'application/zip' }));
    $('cmpPng').onclick = () => cmpLast.chart && download(baseName() + '_options_chart.png', cmpLast.chart);
    if ($('cmpChart')) $('cmpChart').onclick = () => {
      $('mImg').src = cmpLast.chartUrl; $('mInfo').textContent = 'Comparison chart'; $('modal').hidden = false;
      $('mDownload').onclick = () => download(baseName() + '_options_chart.png', cmpLast.chart);
      $('mClose').onclick = () => { $('modal').hidden = true; };
    };
  }
}

/** Excel, chart, zip and table for a finished comparison (also re-run when "Rank by" changes). */
async function finishComparison(rows, images) {
  const files = { ...images };
  const xl = excelForComparison(rows);
  files[baseName() + '_options_daylight.xlsx'] = xl;
  let chart = null, chartUrl = null;
  try {
    const cv = drawComparisonChart(rows);
    if (cv) { chart = await new Promise((res) => cv.toBlob(res, 'image/png')); chartUrl = URL.createObjectURL(chart); files[baseName() + '_options_chart.png'] = new Uint8Array(await chart.arrayBuffer()); }
  } catch (err) { console.error(err); }
  if (cmpLast && cmpLast.chartUrl) URL.revokeObjectURL(cmpLast.chartUrl);
  cmpLast = { rows, images, xl, chart, chartUrl, zip: zipSync(files, { level: 0 }) };
  renderCmpTable(rows);
}
$('cmpRank').onchange = () => { if (cmpLast && !cmpRunning) finishComparison(cmpLast.rows, cmpLast.images); };

$('cmpRun').onclick = async () => {
  if (cmpRunning) { cmpStop = true; if (running) cancel(); return; }
  if (running) { setStatus('wait for the current calculation to finish'); return; }
  const opts = massLayers().filter((L) => !cmpSkip.has(L.index));
  if (!opts.length) { setStatus('tick at least one massing option'); return; }
  const images = $('cmpImages').checked && hasGL;
  if ($('cmpImages').checked && !hasGL) setStatus('images need WebGL, which is off in this browser: running the numbers only');
  cmpRunning = true; cmpStop = false; cmpLast = null;
  const btn = $('cmpRun'); btn.textContent = 'Stop'; btn.classList.add('busy');
  const rows = [], files = {}, t0 = performance.now(), keepMode = $('cmpMode').value;
  $('cmpOut').innerHTML = '';
  opts.forEach((L) => cmpMark(L, 'waiting'));
  try {
    for (let k = 0; k < opts.length && !cmpStop; k++) {
      const L = opts[k];
      for (const M of massLayers()) M.on = M === L;
      renderLayerTable(); // list keeps its progress marks while running
      styleModel(); updateEstimate();
      const el = (performance.now() - t0) / 1000, eta = k ? ` · about ${fmtDur(el / k * (opts.length - k))} left` : '';
      $('cmpEta').textContent = `Option ${k + 1} of ${opts.length}: ${shortName(L.name)}${eta}`;
      cmpMark(L, 'running…');
      await run('df');
      if (result && result.df) setMode(keepMode);
      if (cmpStop) { cmpMark(L, 'stopped'); break; }
      if (!result || !result.df || result.key !== gridKey(getOpts())) {
        rows.push({ name: shortName(L.name), full: L.name, error: $('status').textContent || 'failed' }); cmpMark(L, 'failed');
      } else {
        const row = summariseOption(L); rows.push(row);
        if (hasGL) try { const t = renderThumb(L); if (t) { row.thumb = t; row.thumbUrl = t.toDataURL('image/png'); } } catch (err) { console.error(err); }
        cmpMark(L, `mean ${fmtNum(row.mean, 1)}% · ${Math.round(row.ok * 100)}% ≥ ${row.target.replace("DF ", "")}`);
        if (images) {
          cmpMark(L, 'image…');
          await new Promise((r) => setTimeout(r, 30));
          try {
            const out = await makeExploded(shortName(L.name));
            files[`${String(k + 1).padStart(2, '0')}_${safeName(L.name)}_exploded_${out.key}.png`] = new Uint8Array(await out.blob.arrayBuffer());
          } catch (err) { console.error(err); }
          cmpMark(L, `mean ${fmtNum(row.mean, 1)}% · ${Math.round(row.ok * 100)}% ≥ ${row.target.replace("DF ", "")}`);
        }
      }
      renderCmpTable(rows, shortName(L.name));
    }
    await finishComparison(rows, files);
    const n = rows.filter((r) => !r.error).length;
    $('cmpEta').textContent = `${cmpStop ? 'Stopped' : 'Done'}: ${n} option${n === 1 ? '' : 's'} in ${fmtDur((performance.now() - t0) / 1000)}${images ? `, ${Object.keys(files).length} images` : ''}. The last option stays switched on in the Layers table.`;
  } finally {
    cmpRunning = false; btn.textContent = 'Run comparison'; btn.classList.remove('busy');
  }
};


// ------------------------------------------------------------------ simple results (for everyone)
function renderSimple() {
  const box = $('simple'); if (!box) return;
  if (!result || !result.df) { box.innerHTML = ''; return; }
  const r = summariseOption({ name: baseName() }), d = diagnose(r), U = USES[useKey];
  const T = r.target, okPct = Math.round(r.ok * 100);
  const goodTxt = r.nFloors > 1 ? `${r.good} of ${r.nFloors} floors have good daylight` : (r.good ? 'Good daylight on this floor' : 'Not enough daylight on this floor');
  const what = U.bands ? 'the level recommended for living spaces' : 'the level recommended for this use';
  const floors = r.floors.map((f, i) => {
    const cls = f.ok >= 0.9 ? 'ok' : f.ok >= 0.6 ? 'mid' : 'ko';
    return `<li class="${cls}" data-i="${i}" title="Mean DF ${fmtNum(f.mean, 1)}% · ${escapeHtml(f.rating)}"><span class="dot"></span><span>${escapeHtml(f.level)}</span><span class="v">${Math.round(f.ok * 100)}% ≥ ${escapeHtml(T)}</span></li>`;
  }).reverse();
  box.innerHTML = `<div class="simplecard">
      <div class="big">${goodTxt}</div>
      <div class="lead"><b>${okPct}%</b> of the floor area (${fmtInt(r.area - r.below)} of ${fmtInt(r.area)} m²) gets at least ${escapeHtml(T)}, ${what} (EN 17037${U.bands ? ' / UK National Annex' : ''}).</div>
      <div class="tip">${shortTip(r, d)}</div>
      <ul class="fl-list">${floors.join('')}</ul>
      <p class="hint" style="margin:8px 0 0"><span style="color:#2e9b72">●</span> 90% or more of the floor &nbsp;<span style="color:#e0a32b">●</span> 60–90% &nbsp;<span style="color:#c2412d">●</span> under 60% · click a floor to see it</p>
    </div>`;
  box.querySelectorAll('.fl-list li').forEach((li) => { li.onclick = () => {
    const sel = $('level'), opt = [...sel.options].find((o) => o.value === li.dataset.i);
    if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change')); }
  }; });
}

/** One or two short sentences for the results card (the Excel file has the full diagnosis). */
function shortTip(r, d) {
  const weak = r.floors.filter((f) => f.ok < 0.9).sort((a, b) => a.ok - b.ok);
  if (!weak.length) return `Every floor is well lit. The weakest is ${escapeHtml(d.worst.level)} (mean DF ${fmtNum(d.worst.mean, 1)}%), so there is room for deeper floors or less glazing.`;
  const names = weak.slice(0, 3).map((f, i) => escapeHtml(i ? f.level.replace('Level ', '') : f.level));
  const list = names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0];
  const lo = Math.round(weak[0].ok * 100), hi = Math.round(weak[Math.min(2, weak.length - 1)].ok * 100);
  const more = weak.length > 3 ? ` (+${weak.length - 3} more)` : '';
  return `<b>Darkest: ${list}</b>${more}, where only ${lo === hi ? lo : `${lo}–${hi}`}% of the floor reaches ${escapeHtml(r.target)}. ${escapeHtml(d.advice.split('. ')[0].replace(/\.$/, ''))}.`;
}

// ------------------------------------------------------------------ Excel export
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
function excelForRun() {
  const sheets = [], lines = activeLines(), U = USES[useKey];
  if (result.df) {
    const r = summariseOption({ name: baseName() }), d = diagnose(r);
    sheets.push({ name: 'Summary', freeze: false, widths: [34, 90], rows: [
      ['Daylight summary', baseName()],
      ['Location', site.label], ['Building use', U.name], ['Sky', `CIE overcast · median diffuse illuminance ${fmtInt(result.eext)} lx (EN 17037)`],
      ['Target used', `${r.target} on the floor area`], ['Grid spacing (m)', result.spacing], [],
      { bold: true, cells: ['Result'] },
      ['Floors with good daylight', `${r.good} of ${r.nFloors}`],
      [`Floor area reaching ${r.target}`, `${Math.round(r.ok * 100)}% (${fmtInt(r.area - r.below)} of ${fmtInt(r.area)} m²)`],
      ['Mean Daylight Factor', `${fmtNum(r.mean, 2)}%`], ['Median Daylight Factor', `${fmtNum(r.med, 2)}%`],
      ['Weakest floor', `${d.worst.level} (mean DF ${fmtNum(d.worst.mean, 1)}%)`], [],
      { bold: true, cells: ['Main problem'] }, [d.issue], [],
      { bold: true, cells: ['How to improve'] }, [d.advice], [],
      ['Indicative results (Monte Carlo, CIE overcast sky); verify with validated software for formal submissions.'],
    ] });
    sheets.push({ name: 'Per floor', widths: [16, 14, 12, 13, 22, ...lines.map(() => 16), 18], rows: [
      ['Level', 'Floor area (m²)', 'Mean DF (%)', 'Median DF (%)', 'Rating', ...lines.map((l) => `Area ≥ ${thrText(l)} (%)`), `Area below ${r.target} (m²)`],
      ...r.floors.map((f) => [f.level, Math.round(f.area), +f.mean.toFixed(2), +f.med.toFixed(2), f.rating, ...f.fr.map((x) => +(x * 100).toFixed(1)), Math.round(f.below)]),
      { bold: true, cells: ['Whole building', Math.round(r.area), +r.mean.toFixed(2), +r.med.toFixed(2), `${r.good} of ${r.nFloors} floors good`, ...r.fr.map((x) => +(x * 100).toFixed(1)), Math.round(r.below)] },
    ] });
  }
  if (result.sun || result.rad) {
    const rows = [['Level', 'Floor area (m²)', ...(result.sun ? ['Sun 21 Mar (h, mean)', 'Sun 21 Jun (h, mean)', 'Sun 21 Dec (h, mean)', 'Sun year (h, mean)'] : []), ...(result.rad ? ['Radiation year (kWh/m², mean)', 'Summer', 'Winter'] : [])]];
    result.levels.forEach((lv, i) => rows.push([levelName(i), Math.round(lv.idx.length * result.spacing ** 2),
      ...(result.sun ? ['mar', 'jun', 'dec', 'year'].map((k) => +meanOf(result.sun[k], lv.idx).toFixed(k === 'year' ? 0 : 2)) : []),
      ...(result.rad ? ['year', 'summer', 'winter'].map((k) => Math.round(meanOf(result.rad[k], lv.idx))) : [])]));
    sheets.push({ name: 'Sun & radiation', widths: [16, 14, 18, 18, 18, 18, 26, 12, 12], rows });
  }
  const S = result.sensors, lvOf = new Int32Array(S.count), bands = useBands();
  result.levels.forEach((l, i) => l.idx.forEach((k) => (lvOf[k] = i)));
  const pts = [['x (m)', 'y (m)', 'z work plane (m)', 'Level', ...(result.df ? ['DF (%)', 'lux', 'Zone'] : []),
    ...(result.sun ? ['Sun 21 Mar (h)', 'Sun 21 Jun (h)', 'Sun 21 Dec (h)', 'Sun year (h)'] : []), ...(result.rad ? ['Rad. year (kWh/m²)', 'Rad. summer', 'Rad. winter'] : [])]];
  for (let i = 0; i < S.count; i++) pts.push([+S.x[i].toFixed(2), +S.y[i].toFixed(2), +S.z[i].toFixed(2), levelName(lvOf[i]),
    ...(result.df ? [+result.df[i].toFixed(2), Math.round(result.df[i] / 100 * result.eext), bands[bandOf(result.df[i], bands)].short] : []),
    ...(result.sun ? [+result.sun.mar[i].toFixed(2), +result.sun.jun[i].toFixed(2), +result.sun.dec[i].toFixed(2), Math.round(result.sun.year[i])] : []),
    ...(result.rad ? [+result.rad.year[i].toFixed(1), +result.rad.summer[i].toFixed(1), +result.rad.winter[i].toFixed(1)] : [])]);
  sheets.push({ name: 'All points', widths: [10, 10, 14, 16, 10, 10, 20, 14, 14, 14, 14, 16, 12, 12], rows: pts });
  return makeXlsx(sheets);
}
$('xlsx').onclick = () => {
  if (!result) return;
  try { download(baseName() + '_daylight.xlsx', new Blob([excelForRun()], { type: XLSX_TYPE })); }
  catch (err) { console.error(err); setStatus('Excel export error: ' + (err.message || err)); }
};

function excelMean(rows, ranked, lines, T) {
  const rk = [['Rank', 'Option', 'Mean DF (%)', 'Median DF (%)', 'Total floor area (m²)', `Share of area ≥ ${T} (%)`, 'Weakest floor', 'Mean DF weakest floor (%)']];
  ranked.forEach((r, k) => { const d = diagnose(r); rk.push([k + 1, r.name, +r.B.toFixed(2), +r.med.toFixed(2), Math.round(r.area), +(r.ok * 100).toFixed(1), d.worst.level, +d.worst.mean.toFixed(1)]); });
  rows.filter((x) => x.error).forEach((r) => rk.push(['–', r.name, 'not calculated: ' + r.error]));
  rk.push([]);
  if (ranked[0]) rk.push({ bold: true, cells: [`Most daylight: ${ranked[0].name}`, '', +ranked[0].B.toFixed(2)] });
  rk.push([]);
  rk.push({ bold: true, cells: ['How to read it'] });
  for (const [h, t] of MEAN_HELP) rk.push([h, t]);
  rk.push([`${site.label} · ${USES[useKey].name} · CIE overcast sky (EN 17037) · ranked by mean Daylight Factor`]);
  return makeXlsx([
    { name: 'Ranking', widths: [26, 24, 12, 13, 18, 18, 15, 20], rows: rk },
    { name: 'Diagnosis', widths: [24, 80, 80], rows: [['Option', 'Main problem', 'How to improve'], ...ranked.map((r) => { const d = diagnose(r); return [r.name, d.issue, d.advice]; })] },
    { name: 'Per floor', widths: [24, 16, 14, 11, 12, 22, ...lines.map(() => 16), 16], rows: [['Option', 'Level', 'Floor area (m²)', 'Mean DF (%)', 'Median DF (%)', 'Rating', ...lines.map((l) => `Area ≥ ${thrText(l)} (%)`), `Area below ${T} (m²)`],
      ...ranked.flatMap((r) => [...r.floors.map((f) => [r.name, f.level, Math.round(f.area), +f.mean.toFixed(2), +f.med.toFixed(2), f.rating, ...f.fr.map((x) => +(x * 100).toFixed(1)), Math.round(f.below)]),
        { bold: true, cells: [r.name, 'Whole building', Math.round(r.area), +r.mean.toFixed(2), +r.med.toFixed(2), `${r.good} of ${r.nFloors} floors good`, ...r.fr.map((x) => +(x * 100).toFixed(1)), Math.round(r.below)] }])] },
  ]);
}

/** Comparison workbook: ranking, diagnosis, per floor. */
function excelForComparison(rows) {
  const lines = activeLines(), ranked = rankRows(rows), T = ranked[0] ? ranked[0].target : 'DF 2%', D = ranked[0] ? ranked[0].darkTxt : 'DF 1%';
  const best = ranked[0];
  if (rankByMean()) return excelMean(rows, ranked, lines, T);
  const rk = [['Rank', 'Option', 'Overall score (/100)', `A · Daylit area ≥ ${T} (m²)`, 'A score', 'B · Mean DF (%)', 'B score', `C · Daylit minus dark < ${D} (m²)`, 'C score', 'Total floor area (m²)', `Share of area ≥ ${T} (%)`, 'Weakest floor']];
  ranked.forEach((r, k) => { const d = diagnose(r); rk.push([k + 1, r.name, Math.round(r.score), Math.round(r.A), Math.round(r.sA), +r.B.toFixed(2), Math.round(r.sB), Math.round(r.C), Math.round(r.sC), Math.round(r.area), +(r.ok * 100).toFixed(1), d.worst.level]); });
  rows.filter((x) => x.error).forEach((r) => rk.push(['–', r.name, 'not calculated: ' + r.error]));
  rk.push([]);
  if (best) rk.push({ bold: true, cells: [`Best overall: ${best.name}`, '', Math.round(best.score)] });
  rk.push([]);
  rk.push({ bold: true, cells: ['How to read the scores'] });
  for (const [h, t] of scoreHelp(best)) rk.push([h, t]);
  rk.push([`${site.label} · ${USES[useKey].name} · CIE overcast sky (EN 17037)`]);
  const dg = [['Option', 'Main problem', 'How to improve']];
  ranked.forEach((r) => { const d = diagnose(r); dg.push([r.name, d.issue, d.advice]); });
  const pf = [['Option', 'Level', 'Floor area (m²)', 'Mean DF (%)', 'Median DF (%)', 'Rating', ...lines.map((l) => `Area ≥ ${thrText(l)} (%)`), `Area below ${T} (m²)`]];
  for (const r of ranked) {
    for (const f of r.floors) pf.push([r.name, f.level, Math.round(f.area), +f.mean.toFixed(2), +f.med.toFixed(2), f.rating, ...f.fr.map((x) => +(x * 100).toFixed(1)), Math.round(f.below)]);
    pf.push({ bold: true, cells: [r.name, 'Whole building', Math.round(r.area), +r.mean.toFixed(2), +r.med.toFixed(2), `${r.good} of ${r.nFloors} floors good`, ...r.fr.map((x) => +(x * 100).toFixed(1)), Math.round(r.below)] });
  }
  return makeXlsx([
    { name: 'Ranking', widths: [26, 24, 16, 20, 9, 14, 9, 24, 9, 18, 18, 16], rows: rk },
    { name: 'Diagnosis', widths: [24, 80, 80], rows: dg },
    { name: 'Per floor', widths: [24, 16, 14, 11, 12, 22, ...lines.map(() => 16), 16], rows: pf },
  ]);
}


// ------------------------------------------------------------------ massing thumbnail (grey, saved view angle)
let thumbRenderer = null;
function renderThumb(L, w = 420, h = 280) {
  const objs = model.objects.filter((o) => o.layer === L.index);
  if (!objs.length) return null;
  if (!thumbRenderer) {
    thumbRenderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, alpha: false });
    thumbRenderer.setPixelRatio(1);
  }
  thumbRenderer.setSize(w, h, false);
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0xffffff);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xcfcac1, 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.4); sun.position.set(-0.6, -1, 1.4); scene.add(sun);
  const mat = new THREE.MeshLambertMaterial({ color: 0xe4e1da, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  const lineMat = new THREE.LineBasicMaterial({ color: 0x5a5d62 });
  const bb = new THREE.Box3();
  const disposables = [];
  for (const o of objs) {
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(o.positions), 3)); g.computeVertexNormals();
    const m = new THREE.Mesh(g, mat); scene.add(m);
    const e = new THREE.LineSegments(new THREE.EdgesGeometry(g, 30), lineMat); scene.add(e);
    g.computeBoundingBox(); bb.union(g.boundingBox); disposables.push(g, e.geometry);
  }
  let d = savedView ? new THREE.Vector3().fromArray(savedView.pos).sub(new THREE.Vector3().fromArray(savedView.target)) : camera.position.clone().sub(controls.target);
  d.normalize();
  // always an axonometric: keep the view's compass direction, tilt between 25° and 40° (a plan view gets a SE axo)
  const hz = Math.hypot(d.x, d.y), az = hz > 0.1 ? Math.atan2(d.y, d.x) : Math.atan2(-1, 0.75);
  const el = Math.min(40, Math.max(25, Math.asin(Math.max(-1, Math.min(1, d.z))) * 180 / Math.PI)) * Math.PI / 180;
  d = new THREE.Vector3(Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el));
  const c = bb.getCenter(new THREE.Vector3()), R = bb.getSize(new THREE.Vector3()).length() || 10;
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, R * 10);
  cam.up.set(0, 0, 1); cam.position.copy(c).addScaledVector(d, R * 2); cam.lookAt(c); cam.updateMatrixWorld();
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity; const v = new THREE.Vector3();
  for (let k = 0; k < 8; k++) {
    v.set(k & 1 ? bb.max.x : bb.min.x, k & 2 ? bb.max.y : bb.min.y, k & 4 ? bb.max.z : bb.min.z).applyMatrix4(cam.matrixWorldInverse);
    x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y);
  }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, asp = w / h;
  let hw = (x1 - x0) / 2 * 1.08, hh = (y1 - y0) / 2 * 1.08;
  if (hw / hh > asp) hh = hw / asp; else hw = hh * asp;
  cam.left = cx - hw; cam.right = cx + hw; cam.top = cy + hh; cam.bottom = cy - hh; cam.updateProjectionMatrix();
  thumbRenderer.render(scene, cam);
  const out = document.createElement('canvas'); out.width = w; out.height = h;
  out.getContext('2d').drawImage(thumbRenderer.domElement, 0, 0);
  disposables.forEach((g) => g.dispose()); mat.dispose(); lineMat.dispose();
  return out;
}

// ------------------------------------------------------------------ comparison chart (PNG)
/** One row per option (best first): massing thumbnail, overall score, A/B/C score bars, daylight bands;
 *  then a floor-by-floor map and a short explanation of the scores. Returns a canvas. */
function drawComparisonChart(rows) {
  const ranked = rankRows(rows); if (!ranked.length) return null;
  const Bd = useBands(), T = ranked[0].target;
  const k = 2, W = 1800, rowH = 120, padL = 40;
  const levels = [...new Map(ranked.flatMap((r) => r.floors.map((f) => [f.level, f.z]))).entries()].sort((a, b) => a[1] - b[1]);
  const mapL = 300, cellW = Math.min(90, (W - mapL - 60) / Math.max(1, levels.length)), cellH = 34;
  const h1 = 150, s1 = ranked.length * rowH, legH = 60, h2 = 100, s2 = ranked.length * cellH, helpH = 190;
  const H = h1 + s1 + legH + h2 + s2 + 60 + helpH;
  const cv = document.createElement('canvas'); cv.width = W * k; cv.height = H * k;
  const c = cv.getContext('2d'); c.scale(k, k);
  const font = (px, w = 400) => `${w} ${px}px "IBM Plex Sans", "Helvetica Neue", Arial, sans-serif`;
  const trunc = (t, n) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
  c.fillStyle = '#fff'; c.fillRect(0, 0, W, H);
  c.fillStyle = '#1d1f22'; c.font = font(32, 600); c.fillText(`Daylight comparison · ${baseName()}`, padL, 56);
  c.fillStyle = '#6b6e73'; c.font = font(17); const byMean = rankByMean();
  c.fillText(`${site.label} · ${USES[useKey].name} · CIE overcast sky · ${ranked.length} options, best first by ${byMean ? 'mean Daylight Factor' : 'overall score (A, B and C, equal weights)'}`, padL, 88);
  // column headers
  const xT = padL, tW = 165, xN = xT + tW + 20, xS = xN + 250, xBars = xS + 120, barW = 430, xBand = xBars + barW + 150, bandW = W - xBand - 40;
  c.fillStyle = '#8a8d92'; c.font = font(13, 600);
  c.fillText('MASSING', xT, h1 - 16); c.fillText('OPTION', xN, h1 - 16); c.fillText(byMean ? 'MEAN DF' : 'OVERALL', xS, h1 - 16);
  c.fillText(byMean ? 'MEAN DAYLIGHT FACTOR (bar: 100% = best option)' : 'SCORES (100 = best option)', xBars, h1 - 16); c.fillText('FLOOR AREA BY DAYLIGHT LEVEL', xBand, h1 - 16);
  const order = Bd.map((b, i) => i).reverse();
  const scoreCol = ['#e0892b', '#4f7fb5', '#2e9b72'];
  ranked.forEach((r, ri) => {
    const y = h1 + ri * rowH, best = ri === 0;
    if (best) { c.fillStyle = '#eef6ef'; c.fillRect(padL - 10, y - 6, W - 2 * padL + 20, rowH - 8); }
    if (r.thumb) { c.fillStyle = '#fff'; c.fillRect(xT - 4, y - 2, tW + 8, tW * r.thumb.height / r.thumb.width + 4); }
    c.strokeStyle = '#ece9e2'; c.lineWidth = 1; c.beginPath(); c.moveTo(padL - 10, y + rowH - 9); c.lineTo(W - padL + 10, y + rowH - 9); c.stroke();
    if (r.thumb) c.drawImage(r.thumb, xT, y, tW, tW * r.thumb.height / r.thumb.width);
    else { c.fillStyle = '#f3f0ea'; c.fillRect(xT, y, tW, tW * 2 / 3); }
    c.fillStyle = '#1d1f22'; c.font = font(20, 700); c.fillText(`${ri + 1}.`, xN, y + 30);
    c.font = font(17, best ? 700 : 600); c.fillText(trunc(r.name, 22), xN + 38, y + 30);
    c.fillStyle = '#6b6e73'; c.font = font(14);
    c.fillText(`${fmtInt(r.area)} m² total`, xN + 38, y + 54);
    c.fillText(`${Math.round(r.ok * 100)}% of it ≥ ${T}`, xN + 38, y + 74);
    if (best) { c.fillStyle = '#2e9b72'; c.font = font(13, 700); c.fillText(byMean ? 'MOST DAYLIGHT' : 'BEST OVERALL', xN + 38, y + 96); }
    c.fillStyle = best ? '#1f7a56' : '#1d1f22'; c.font = font(byMean ? 34 : 40, 700); c.fillText(byMean ? `${fmtNum(r.B, 1)}%` : String(Math.round(r.score)), xS, y + 56);
    c.fillStyle = '#8a8d92'; c.font = font(13); c.fillText(byMean ? 'mean DF' : '/ 100', xS + 4, y + 78);
    if (byMean) {
      const mB = ranked.reduce((m, x) => Math.max(m, x.B), 1e-9), wv = (barW + 120) * r.B / mB;
      c.fillStyle = '#f0ede6'; c.fillRect(xBars, y + 18, barW + 120, 30);
      c.fillStyle = '#4f7fb5'; c.fillRect(xBars, y + 18, wv, 30);
      c.fillStyle = '#fff'; c.font = font(14, 700); if (wv > 70) c.fillText(`${fmtNum(r.B, 1)}%`, xBars + 8, y + 38);
      c.fillStyle = '#55585d'; c.font = font(13);
      c.fillText(`median DF ${fmtNum(r.med, 1)}% · weakest floor ${diagnose(r).worst.level} (mean ${fmtNum(diagnose(r).worst.mean, 1)}%)`, xBars, y + 72);
    } else [['A', r.sA, `${fmtInt(r.A)} m² daylit`], ['B', r.sB, `mean DF ${fmtNum(r.B, 1)}%`], ['C', r.sC, `${fmtInt(r.C)} m² net`]].forEach(([lab, sc, txt], j) => {
      const yy = y + 12 + j * 30;
      c.fillStyle = '#3a3c40'; c.font = font(14, 700); c.fillText(lab, xBars, yy + 14);
      c.fillStyle = '#f0ede6'; c.fillRect(xBars + 22, yy, barW - 22, 18);
      c.fillStyle = scoreCol[j]; c.fillRect(xBars + 22, yy, (barW - 22) * sc / 100, 18);
      c.fillStyle = '#fff'; c.font = font(12, 700); if (sc > 12) c.fillText(String(Math.round(sc)), xBars + 28, yy + 14);
      c.fillStyle = '#55585d'; c.font = font(13); c.fillText(txt, xBars + barW + 10, yy + 14);
    });
    let x = xBand;
    for (const i of order) {
      const wv = (r.bandFr[i] || 0) * bandW; if (wv <= 0) continue;
      c.fillStyle = Bd[i].color; c.fillRect(x, y + 30, wv, 34);
      if (wv > 34) { c.fillStyle = '#fff'; c.font = font(12, 600); c.fillText(Math.round(r.bandFr[i] * 100) + '%', x + 5, y + 52); }
      x += wv;
    }
  });
  // band legend
  let lx = xBand, ly = h1 + s1 + 26;
  c.font = font(13);
  for (const i of order) {
    const t = `${Bd[i].label} ${Bd[i].short.toLowerCase()}`, tw = c.measureText(t).width;
    if (lx + tw + 30 > W - 20) { lx = xBand; ly += 22; }
    c.fillStyle = Bd[i].color; c.fillRect(lx, ly - 12, 14, 14); c.fillStyle = '#3a3c40'; c.fillText(t, lx + 20, ly);
    lx += 20 + tw + 18;
  }
  // floor map
  const y2 = h1 + s1 + legH + h2;
  c.fillStyle = '#1d1f22'; c.font = font(20, 600); c.fillText(`Where the light is missing: share of each floor reaching ${T}`, padL, y2 - 60);
  c.font = font(12); c.fillStyle = '#6b6e73';
  c.fillText('ground → top', mapL, y2 - 34);
  levels.forEach(([name], j) => { const t = name.replace('Level ', ''); c.fillText(t, mapL + j * cellW + cellW / 2 - c.measureText(t).width / 2, y2 - 12); });
  ranked.forEach((r, ri) => {
    const y = y2 + ri * cellH;
    c.fillStyle = '#1d1f22'; c.font = font(14, ri === 0 ? 700 : 500); c.fillText(trunc(`${ri + 1}. ${r.name}`, 30), padL, y + 22);
    const byName = new Map(r.floors.map((f) => [f.level, f]));
    levels.forEach(([name], j) => {
      const f = byName.get(name), x = mapL + j * cellW;
      if (!f) { c.fillStyle = '#f3f0ea'; c.fillRect(x + 1, y + 1, cellW - 2, cellH - 2); return; }
      c.fillStyle = f.ok >= 0.9 ? '#2e9b72' : f.ok >= 0.6 ? '#e0a32b' : '#c2412d';
      c.globalAlpha = f.ok >= 0.9 ? 0.55 + 0.45 * Math.min(1, (f.ok - 0.9) / 0.1) : 0.9;
      c.fillRect(x + 1, y + 1, cellW - 2, cellH - 2); c.globalAlpha = 1;
      c.fillStyle = '#fff'; c.font = font(12, 600); const t = Math.round(f.ok * 100) + '%';
      c.fillText(t, x + cellW / 2 - c.measureText(t).width / 2, y + 22);
    });
  });
  const yf = y2 + s2 + 30;
  [['#2e9b72', '90% or more of the floor'], ['#e0a32b', '60–90%'], ['#c2412d', 'under 60%']].forEach(([col, t], i) => {
    c.fillStyle = col; c.fillRect(mapL + i * 230, yf - 12, 16, 16); c.fillStyle = '#3a3c40'; c.font = font(13); c.fillText(t, mapL + i * 230 + 22, yf + 1);
  });
  // explanation box
  const yh = yf + 36;
  c.fillStyle = '#f7f5f0'; c.fillRect(padL - 10, yh, W - 2 * padL + 20, helpH - 40);
  c.fillStyle = '#1d1f22'; c.font = font(16, 700); c.fillText(byMean ? 'How to read it' : 'How to read the scores', padL + 6, yh + 30);
  (byMean ? MEAN_HELP : scoreHelp(ranked[0])).forEach(([h, t], i) => {
    const yy = yh + 58 + i * 26;
    c.fillStyle = '#1d1f22'; c.font = font(14, 700); c.fillText(h, padL + 6, yy);
    c.fillStyle = '#3a3c40'; c.font = font(14); c.fillText(t, padL + 230, yy);
  });
  c.fillStyle = '#8a8d92'; c.font = font(12);
  c.fillText('Daylight Factor under the CIE overcast sky (EN 17037). Indicative results: verify with validated software for formal submissions.', padL, H - 14);
  return cv;
}
