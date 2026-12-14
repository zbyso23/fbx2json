/* =====================================================================
   fbx2json: UI, inspector, 3D preview, export.
   ===================================================================== */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { FBXLoader } from './vendor/FBXLoader.js';
import { analyze, clipInfo, readSourceInfo, buildDocument, defaultOptions, makeSpace, validateDocument, FORMAT } from './convert.js';
import { poseAt, worldMatrices } from './player.js';
import { verifyClip, resetRest } from './verify.js';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (x, d = 4) => (Math.abs(x) < 1e-12 ? 0 : x).toFixed(d);
const fmtV = (a, d = 4) => '[' + a.map(x => fmt(x, d)).join(', ') + ']';

/* ------------------------------------------------------------------ state */
const S = {
  file: null,          // { name, size }
  an: null,            // analysis
  source: null,        // GlobalSettings info
  opts: defaultOptions(),
  clipNames: [],       // export names (editable)
  clipSel: [],         // selected for export
  cur: 0,              // clip in preview
  t: 0, playing: false, speed: 1, loop: true,
  doc: null,           // JSON doc for the overlay (built from current options or loaded)
  docFromFile: false,
  selBone: -1,
  pretty: false,
};

/* ------------------------------------------------------------------ log */
function log(msg, cls = '') {
  const d = document.createElement('div');
  d.className = 'logline ' + cls;
  d.textContent = new Date().toLocaleTimeString() + '  ' + msg;
  $('log').prepend(d);
}

/* ------------------------------------------------------------------ 3D preview */
const V = {};
function initView() {
  const host = $('view');
  V.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  V.renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
  host.appendChild(V.renderer.domElement);
  V.scene = new THREE.Scene();
  V.scene.background = new THREE.Color(0x1d2024);
  V.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
  V.camera.position.set(2.2, 1.6, 3.2);
  V.controls = new OrbitControls(V.camera, V.renderer.domElement);
  V.controls.target.set(0, 0.9, 0);
  V.scene.add(new THREE.HemisphereLight(0xffffff, 0x404048, 2.2));
  const dl = new THREE.DirectionalLight(0xffffff, 2.0); dl.position.set(2, 4, 3); V.scene.add(dl);
  V.gridHolder = new THREE.Group(); V.scene.add(V.gridHolder);
  V.world = new THREE.Group(); V.world.matrixAutoUpdate = false; V.scene.add(V.world); // three world of the file -> target space
  V.jsonHolder = new THREE.Group(); V.scene.add(V.jsonHolder);
  V.marker = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffd24a, depthTest: false }));
  V.marker.renderOrder = 10; V.marker.visible = false; V.scene.add(V.marker);
  V.axes = new THREE.AxesHelper(0.3); V.scene.add(V.axes);
  setGrid(1);
  new ResizeObserver(resize).observe(host);
  resize();
  V.clock = new THREE.Clock();
  V.renderer.setAnimationLoop(frame);
}
function setGrid(unit) {
  V.gridHolder.clear();
  const g = new THREE.GridHelper(10 * unit, 20, 0x4a5058, 0x30343a);
  V.gridHolder.add(g);
  V.axes.scale.setScalar(unit);
}
function resize() {
  const host = $('view'), w = host.clientWidth, h = host.clientHeight;
  if (!w || !h) return;
  V.renderer.setSize(w, h, false);
  V.camera.aspect = w / h; V.camera.updateProjectionMatrix();
}

function clearModel() {
  if (S.an) {
    if (V.mixer) { V.mixer.stopAllAction(); V.mixer.uncacheRoot(S.an.root); }
    V.world.remove(S.an.root);
    S.an.root.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => { for (const k in m) if (m[k] && m[k].isTexture) m[k].dispose(); m.dispose(); });
    });
  }
  if (V.fbxHelper) { V.scene.remove(V.fbxHelper); V.fbxHelper.dispose(); V.fbxHelper = null; }
  V.mixer = null; V.action = null;
  S.an = null; S.source = null; S.file = null;
}

/* JSON skeleton overlay: plain bones driven by the reference player */
function buildOverlay() {
  V.jsonHolder.clear();
  if (V.jsonHelper) { V.scene.remove(V.jsonHelper); V.jsonHelper.dispose(); V.jsonHelper = null; }
  V.jsonBones = null;
  const doc = S.doc;
  if (!doc || !doc.skeleton) return;
  const bones = doc.skeleton.bones.map(b => { const o = new THREE.Bone(); o.name = b.name; return o; });
  doc.skeleton.bones.forEach(b => { (b.parent < 0 ? V.jsonHolder : bones[b.parent]).add(bones[b.id]); });
  V.jsonBones = bones;
  V.jsonHelper = new THREE.SkeletonHelper(V.jsonHolder);
  V.jsonHelper.material.color = new THREE.Color(0xff5a4a);
  V.jsonHelper.material.linewidth = 2;
  V.jsonHelper.material.depthTest = false;
  V.jsonHelper.renderOrder = 5;
  V.scene.add(V.jsonHelper);
}

function currentJsonAnim() {
  if (!S.doc || !S.doc.animations) return null;
  if (S.docFromFile) {
    const want = S.an ? S.clipNames[S.cur] : null;
    return S.doc.animations.find(a => a.name === want) || S.doc.animations[S.jsonCur || 0] || null;
  }
  return S.doc.animations[S.cur] || null;
}

function duration() {
  if (S.an && S.an.clips[S.cur]) return S.an.clips[S.cur].duration;
  const a = currentJsonAnim();
  return a ? a.duration : 0;
}

function poseAll() {
  const t = S.t;
  if (V.action) { V.action.paused = false; V.mixer.setTime(t); } // LoopOnce pauses the action at the end
  if (V.jsonBones) {
    const anim = currentJsonAnim();
    const pose = poseAt(S.doc.skeleton, anim, t, { rootMotion: $('optRmPreview').checked });
    pose.forEach((p, i) => { const b = V.jsonBones[i]; b.position.fromArray(p.position); b.quaternion.fromArray(p.rotation); b.scale.fromArray(p.scale); });
    V.jsonHolder.updateMatrixWorld(true);
  }
  // selected bone marker
  if (S.selBone >= 0) {
    const src = V.jsonBones && $('showJson').checked ? V.jsonBones[S.selBone] : (S.an && S.an.joints[S.selBone] ? S.an.joints[S.selBone].object : null);
    if (src) { src.updateWorldMatrix(true, false); V.marker.position.setFromMatrixPosition(src.matrixWorld); V.marker.visible = true; V.marker.scale.setScalar(V.unit * 0.025); }
  } else V.marker.visible = false;
}

function frame() {
  const dt = V.clock.getDelta();
  const dur = duration();
  if (S.playing && dur > 0) {
    S.t += dt * S.speed;
    if (S.t > dur) { if (S.loop) S.t = S.t % dur; else { S.t = dur; S.playing = false; syncPlay(); } }
  }
  if (S.an || S.doc) poseAll();
  syncTime();
  if (S.an) {
    const vis = $('showMesh').checked;
    S.an.root.traverse(o => { if (o.isMesh) o.visible = vis; });
  }
  if (V.fbxHelper) V.fbxHelper.visible = $('showFbxSkel').checked;
  if (V.jsonHelper) V.jsonHelper.visible = $('showJson').checked;
  V.controls.update();
  V.renderer.render(V.scene, V.camera);
}

function fitCamera() {
  const pts = [];
  if (S.doc && S.doc.skeleton) {
    const w = worldMatrices(S.doc.skeleton, poseAt(S.doc.skeleton, null, 0));
    w.forEach(m => pts.push(new THREE.Vector3(m[12], m[13], m[14])));
  } else if (S.an) {
    S.an.joints.forEach(j => { j.object.updateWorldMatrix(true, false); pts.push(new THREE.Vector3().setFromMatrixPosition(j.object.matrixWorld)); });
  }
  if (!pts.length) return;
  const box = new THREE.Box3().setFromPoints(pts);
  const size = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3());
  const h = Math.max(size.x, size.y, size.z, 1e-3);
  V.unit = h / 1.8;
  setGrid(Math.pow(10, Math.round(Math.log10(h / 1.8))));
  V.controls.target.copy(c);
  V.camera.position.copy(c).add(new THREE.Vector3(0.9, 0.45, 1.6).multiplyScalar(h * 1.3));
  V.camera.near = h / 200; V.camera.far = h * 400; V.camera.updateProjectionMatrix();
}

/* ------------------------------------------------------------------ loading FBX */
function readFile(file) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsArrayBuffer(file); });
}

function friendlyError(e) {
  const m = String(e && e.message || e);
  if (/Unknown format/.test(m)) return 'Soubor není FBX (nerozpoznán binární ani ASCII formát).';
  if (/version not supported/.test(m)) return 'Nepodporovaná verze ASCII FBX (' + m.replace(/.*FileVersion: ?/, '') + '). FBXLoader čte FBX 7.0 a novější: starší soubor převeďte (např. Autodesk FBX Converter nebo import/export v Blenderu).';
  if (/Offset is outside|out of bounds|Invalid typed array/.test(m)) return 'Soubor je poškozený nebo neúplný (čtení skončilo mimo data): ' + m;
  return 'Chyba při čtení FBX: ' + m;
}

async function loadFbx(file) {
  if (!/\.fbx$/i.test(file.name)) log('Soubor ' + file.name + ' nemá příponu .fbx, zkouším ho přesto načíst.', 'warn');
  $('status').textContent = 'Načítám ' + file.name + '…';
  await new Promise(r => setTimeout(r, 20));
  let buf;
  try { buf = await readFile(file); } catch (e) { log('Soubor nelze přečíst: ' + e, 'err'); $('status').textContent = ''; return false; }
  return loadBuffer(file.name, buf);
}

function loadBuffer(name, buf) {
  const t0 = performance.now();
  let group;
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(' ')); origWarn.apply(console, a); };
  try {
    const loader = new FBXLoader();
    group = loader.parse(buf, '');
  } catch (e) {
    console.warn = origWarn;
    log(friendlyError(e), 'err');
    $('status').textContent = 'Načtení selhalo';
    return false;
  }
  console.warn = origWarn;
  clearModel();
  S.docFromFile = false;
  S.file = { name, size: buf.byteLength };
  S.source = readSourceInfo(FBXLoader.lastTree);
  FBXLoader.lastTree = null;
  S.an = analyze(group);
  const base = name.replace(/\.[^.]+$/, '');
  // generic stack names (Mixamo "mixamo.com", "Take 001") are replaced by the file name
  const generic = c => !c.name || /^(mixamo\.com|Take \d+|Unreal Take|AnimStack|Scene|Default Take)$/i.test(c.name);
  const used = new Set();
  S.clipNames = S.an.clips.map((c, i) => {
    let n = generic(c) ? base : c.name;
    if (used.has(n)) n = n + '_' + (i + 1);
    used.add(n); return n;
  });
  // clips without motion (Mixamo adds a one-key "Take 001") are listed but not selected for export
  const moving = S.an.clips.map(c => c.tracks.some(t => t.times.length > 1));
  S.clipSel = moving.map(m => m || !moving.some(Boolean));
  S.an.clips.forEach((c, i) => { if (!moving[i]) log('Klip „' + c.name + '“ neobsahuje pohyb (jen 1 klíč na stopu), export je vypnutý.', 'warn'); });
  S.cur = Math.max(0, moving.indexOf(true)); S.t = 0; S.playing = S.an.clips.length > 0; S.selBone = -1;
  V.world.add(group);
  V.fbxHelper = new THREE.SkeletonHelper(group);
  V.fbxHelper.material.color = new THREE.Color(0x58d68d);
  V.fbxHelper.material.depthTest = false; V.fbxHelper.renderOrder = 4;
  V.scene.add(V.fbxHelper);
  V.mixer = new THREE.AnimationMixer(group);
  setClip(S.cur);
  for (const w of new Set(warns)) if (!/TextureLoader|texture|image/i.test(w)) log('FBXLoader: ' + w, 'warn');
  if (warns.some(w => /texture|image/i.test(w))) log('Některé textury nebyly nalezeny (pro převod animací nevadí).', 'warn');
  for (const w of S.an.warnings) log(w, 'warn');
  log('Načteno ' + name + ' (' + (buf.byteLength / 1048576).toFixed(2) + ' MB) za ' + Math.round(performance.now() - t0) + ' ms: ' + S.an.stats.bones + ' kostí, ' + S.an.clips.length + ' klipů.', 'ok');
  if (!S.an.clips.length) log('Soubor neobsahuje žádnou animaci, exportovat lze jen skeleton.', 'warn');
  rebuild(true);
  renderAll();
  $('status').textContent = name;
  return true;
}

function setClip(i) {
  S.cur = i;
  if (V.mixer && S.an.clips[i]) {
    V.mixer.stopAllAction();
    resetRest(S.an);
    V.action = V.mixer.clipAction(S.an.clips[i]);
    V.action.setLoop(THREE.LoopOnce, 1); V.action.clampWhenFinished = true; V.action.play();
  } else V.action = null;
  S.t = Math.min(S.t, duration());
  $('clipSel').value = String(i);
  $('tl').max = String(duration() || 0);
  renderAnimDetail();
}

/* the export document for the current options (also drives the red overlay) */
function exportClips(onlySelected = true) {
  return S.an.clips.map((c, i) => ({ clip: c, i })).filter(x => !onlySelected || S.clipSel[x.i])
    .map(x => ({ name: S.clipNames[x.i], tracks: x.clip.tracks, duration: x.clip.duration, _i: x.i }));
}
function rebuild(fit) {
  if (!S.an) return;
  const space = makeSpace(S.an, S.source, S.opts);
  V.world.matrix.copy(space.G); V.world.matrixWorldNeedsUpdate = true;
  const { doc } = buildDocument(S.an, S.file.name, S.source, S.opts, exportClips(false), 'complete');
  S.doc = JSON.parse(JSON.stringify(doc));
  S.docFromFile = false;
  buildOverlay();
  if (fit) fitCamera();
  renderBoneDetail();
}

/* ------------------------------------------------------------------ inspector panels */
function renderAll() { renderInfo(); renderTree(); renderAnims(); renderClipSelect(); renderBoneDetail(); renderAnimDetail(); }

function renderInfo() {
  const el = $('info');
  if (!S.an) { el.innerHTML = S.doc ? '<p class="dim">Zobrazen JSON bez FBX.</p>' : '<p class="dim">Přetáhněte sem FBX soubor nebo použijte tlačítko „Otevřít FBX“.</p>'; return; }
  const st = S.an.stats, src = S.source;
  const ax = ['X', 'Y', 'Z'];
  const rows = [
    ['Soubor', esc(S.file.name)], ['Velikost', (S.file.size / 1024).toFixed(1) + ' kB'],
    ['Aplikace', esc([src.application, src.applicationVersion].filter(Boolean).join(' ') || src.creator || '?')], ['Creator', esc(src.creator || '?')], ['FBX verze', src.fbxVersion || '?'],
    ['Osa nahoru', src.upAxis === null ? '?' : (src.upAxisSign < 0 ? '-' : '+') + ax[src.upAxis] + (src.upAxis === 2 ? ' (otočeno na +Y)' : '')],
    ['Jednotka', src.unitScaleFactor === null ? '? (bráno jako cm)' : src.unitScaleFactor + ' cm'],
    ['FPS souboru', src.fps ? src.fps + ' (TimeMode ' + src.timeMode + ')' : '?'],
    ['Objektů', st.objects], ['Meshů', st.meshes + (st.skinnedMeshes ? ' (' + st.skinnedMeshes + ' skinned)' : '')], ['Materiálů', st.materials],
    ['Skeletonů', st.skeletons], ['Kostí', st.bones + (S.an.joints.length > st.bones ? ' + ' + (S.an.joints.length - st.bones) + ' pomocných' : '') + (st.duplicateBones ? ' <span class="dim" title="FBXLoader vytváří kopii sdílené kosti pro každý skinned mesh; kopie nejsou exportovány">(+' + st.duplicateBones + ' kopií pro další meshe)</span>' : '')], ['Animačních klipů', st.clips],
  ];
  el.innerHTML = '<table class="kv">' + rows.map(r => '<tr><th>' + r[0] + '</th><td>' + r[1] + '</td></tr>').join('') + '</table>';
}

function renderTree() {
  const el = $('tree');
  const bones = S.doc && S.doc.skeleton ? S.doc.skeleton.bones : [];
  if (!bones.length) { el.innerHTML = '<p class="dim">Žádná kostra.</p>'; return; }
  const root = S.doc.skeleton.rootBone;
  const item = b => '<li><span class="bone' + (b.id === S.selBone ? ' sel' : '') + (b.helper ? ' helper' : '') + '" data-b="' + b.id + '">' + esc(b.name) + (b.id === root ? ' <em>root</em>' : '') + '</span>' +
    (b.children.length ? '<ul>' + b.children.map(c => item(bones[c])).join('') + '</ul>' : '') + '</li>';
  el.innerHTML = '<ul class="tree">' + bones.filter(b => b.parent < 0).map(item).join('') + '</ul>';
  el.querySelectorAll('.bone').forEach(s => s.onclick = () => { S.selBone = +s.dataset.b; renderTree(); renderBoneDetail(); });
}

function mat4Html(m) {
  if (!m) return '<span class="dim">není</span>';
  let h = '<table class="mat">';
  for (let r = 0; r < 4; r++) { h += '<tr>'; for (let c = 0; c < 4; c++) h += '<td>' + fmt(m[c * 4 + r], 4) + '</td>'; h += '</tr>'; }
  return h + '</table>';
}

function renderBoneDetail() {
  const el = $('boneDetail');
  if (!S.doc || !S.doc.skeleton || S.selBone < 0 || !S.doc.skeleton.bones[S.selBone]) { el.innerHTML = '<p class="dim">Klikněte na kost ve stromu.</p>'; return; }
  const b = S.doc.skeleton.bones[S.selBone], B = S.doc.skeleton.bones;
  const j = S.an && S.an.joints[b.id];
  const e = new THREE.Euler().setFromQuaternion(new THREE.Quaternion().fromArray(b.rotation), 'XYZ');
  let h = '<h4>' + esc(b.name) + (b.helper ? ' <span class="dim">(pomocný uzel)</span>' : '') + '</h4><table class="kv">' +
    '<tr><th>ID</th><td>' + b.id + '</td></tr><tr><th>Rodič</th><td>' + (b.parent < 0 ? '–' : esc(B[b.parent].name) + ' (' + b.parent + ')') + '</td></tr>' +
    '<tr><th>Potomci</th><td>' + (b.children.map(c => esc(B[c].name)).join(', ') || '–') + '</td></tr>' +
    '<tr><th colspan=2 class="sub">Výchozí lokální transformace (cíl JSON)</th></tr>' +
    '<tr><th>Pozice</th><td>' + fmtV(b.position) + '</td></tr><tr><th>Rotace q</th><td>' + fmtV(b.rotation) + '</td></tr>' +
    '<tr><th>Euler XYZ°</th><td>' + fmtV([e.x, e.y, e.z].map(x => x * 180 / Math.PI), 2) + '</td></tr><tr><th>Scale</th><td>' + fmtV(b.scale) + '</td></tr>';
  if (j) h += '<tr><th colspan=2 class="sub">Lokální transformace ve FBX (three.js, zdroj)</th></tr>' +
    '<tr><th>Pozice</th><td>' + fmtV(j.rest.position) + '</td></tr><tr><th>Rotace q</th><td>' + fmtV(j.rest.quaternion) + '</td></tr><tr><th>Scale</th><td>' + fmtV(j.rest.scale) + '</td></tr>';
  let same = '';
  if (b.bindPose) {
    const w = worldMatrices(S.doc.skeleton, poseAt(S.doc.skeleton, null, 0))[b.id];
    const diff = Math.max(...w.map((x, i) => Math.abs(x - b.bindPose[i])));
    same = diff < 1e-3 ? ' <span class="ok">= výchozí póza</span>' : ' <span class="warn">liší se od výchozí pózy</span>';
  }
  h += '<tr><th colspan=2 class="sub">Bind pose (světová matice, ' + (b.bindPoseSource === 'skin' ? 'ze skinu' : 'z výchozí pózy') + ')' + same + '</th></tr><tr><td colspan=2>' + mat4Html(b.bindPose) + '</td></tr>' +
    '<tr><th colspan=2 class="sub">Inverse bind matrix</th></tr><tr><td colspan=2>' + mat4Html(b.inverseBindMatrix) + '</td></tr></table>';
  el.innerHTML = h;
}

function renderAnims() {
  const el = $('anims');
  if (!S.an || !S.an.clips.length) { el.innerHTML = '<p class="dim">' + (S.doc && S.doc.animations ? 'Animace z načteného JSON: ' + S.doc.animations.map(a => esc(a.name)).join(', ') : 'Žádné animace.') + '</p>'; return; }
  let h = '<table class="grid small"><tr><th></th><th>Název pro export</th><th>Délka s</th><th>FPS</th><th>Tracks</th><th>Keys</th><th>Kosti</th></tr>';
  S.an.clips.forEach((c, i) => {
    const ci = clipInfo(S.an, c, S.source.fps);
    h += '<tr class="' + (i === S.cur ? 'cur' : '') + (ci.animated ? '' : ' static') + '" data-i="' + i + '" title="' + (ci.animated ? '' : 'bez pohybu') + '"><td><input type="checkbox" data-sel="' + i + '"' + (S.clipSel[i] ? ' checked' : '') + '></td>' +
      '<td><input class="nm" data-nm="' + i + '" value="' + esc(S.clipNames[i]) + '" title="Původní název: ' + esc(c.name) + '"></td><td>' + c.duration.toFixed(3) + ' s</td><td>' + ci.fps.fps + ' <span class="dim">' + ({ keys: 'klíče', file: 'soubor', default: 'výchozí' })[ci.fps.from] + '</span></td><td>' + ci.tracks + '</td><td>' + ci.keys + '</td><td>' + ci.bones.length + '</td></tr>';
  });
  el.innerHTML = h + '</table>';
  el.querySelectorAll('tr[data-i]').forEach(tr => tr.onclick = ev => { if (ev.target.tagName === 'INPUT') return; setClip(+tr.dataset.i); S.t = 0; renderAnims(); });
  el.querySelectorAll('[data-sel]').forEach(c => c.onchange = () => { S.clipSel[+c.dataset.sel] = c.checked; });
  el.querySelectorAll('[data-nm]').forEach(c => c.onchange = () => { S.clipNames[+c.dataset.nm] = c.value.trim() || S.an.clips[+c.dataset.nm].name; rebuild(false); renderClipSelect(); });
}

function renderAnimDetail() {
  const el = $('animDetail');
  if (!S.an || !S.an.clips[S.cur]) { el.innerHTML = ''; return; }
  const ci = clipInfo(S.an, S.an.clips[S.cur], S.source.fps);
  const anim = S.doc && !S.docFromFile && S.doc.animations ? S.doc.animations[S.cur] : null;
  let h = '<table class="kv"><tr><th>Původní název</th><td>' + esc(ci.name) + '</td></tr><tr><th>Délka</th><td>' + ci.duration.toFixed(4) + ' s' + (anim ? ' · ' + anim.frames + ' snímků' : '') + '</td></tr>' +
    '<tr><th>FPS</th><td>' + ci.fps.fps + ' (' + ({ keys: 'z rozestupu klíčů', file: 'z TimeMode souboru', default: 'nezjištěno, výchozí' })[ci.fps.from] + ')</td></tr>' +
    '<tr><th>Kanály</th><td>' + esc(ci.channels.join(', ')) + '</td></tr><tr><th>Animované kosti</th><td>' + ci.bones.length + '</td></tr></table>';
  if (ci.unresolved.length) h += '<p class="warn">Stopy bez kosti: ' + esc([...new Set(ci.unresolved)].join(', ')) + '</p>';
  if (anim) {
    h += '<details><summary>Stopy v JSON (' + anim.tracks.length + ')</summary><table class="grid small"><tr><th>Kost</th><th>Kanál</th><th>Klíčů</th><th>Od–do</th></tr>' +
      anim.tracks.map(t => '<tr><td>' + esc(t.boneName) + '</td><td>' + t.property + '</td><td>' + t.times.length + '</td><td>' + t.times[0] + '–' + t.times[t.times.length - 1] + '</td></tr>').join('') + '</table></details>';
    if (anim.rootMotion) h += '<p>Root motion: ' + anim.rootMotion.mode + ' (' + anim.rootMotion.axes + ')' + (anim.rootMotion.total ? ', odstraněný posun ' + fmtV(anim.rootMotion.total, 3) : '') + (anim.rootMotion.note ? ' – ' + esc(anim.rootMotion.note) : '') + '</p>';
  }
  el.innerHTML = h;
}

function renderClipSelect() {
  const sel = $('clipSel');
  let names = [];
  if (S.an) names = S.clipNames; else if (S.doc && S.doc.animations) names = S.doc.animations.map(a => a.name);
  sel.innerHTML = names.map((n, i) => '<option value="' + i + '">' + esc(n) + '</option>').join('');
  sel.value = String(S.an ? S.cur : (S.jsonCur || 0));
}

/* ------------------------------------------------------------------ timeline */
function syncTime() {
  const dur = duration();
  const tl = $('tl');
  if (document.activeElement !== tl) tl.value = String(S.t);
  const a = currentJsonAnim();
  const fps = a ? a.fps : 30;
  $('tlTime').textContent = S.t.toFixed(3) + ' / ' + dur.toFixed(3) + ' s · snímek ' + Math.round(S.t * fps) + (a ? ' · ' + a.name : '');
}
function syncPlay() { $('bPlay').textContent = S.playing ? '❚❚ Pauza' : '▶ Přehrát'; }

/* ------------------------------------------------------------------ export */
function safeName(s) { return String(s).replace(/[^\p{L}\p{N} ._-]+/gu, '_').replace(/\s+/g, '_').replace(/^_+|_+$/g, '') || 'animation'; }

function download(name, obj) {
  const text = JSON.stringify(obj, null, S.pretty ? 2 : 0);
  const blob = new Blob([text], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  log('Staženo ' + name + ' (' + (text.length / 1024).toFixed(1) + ' kB)', 'ok');
}

function exportKind(kind) {
  if (!S.an) { log('Nejdřív načtěte FBX.', 'err'); return; }
  const base = safeName(S.file.name.replace(/\.[^.]+$/, ''));
  const clips = exportClips(true);
  if (kind !== 'skeleton' && !clips.length) { log('Není vybraný žádný animační klip.', 'err'); return; }
  const files = [];
  const warn = new Set();
  const make = (cl, k) => { const r = buildDocument(S.an, S.file.name, S.source, S.opts, cl, k); r.warnings.forEach(w => warn.add(w)); return r.doc; };
  if (kind === 'complete') files.push([base + '.json', make(clips, 'complete')]);
  else if (kind === 'skeleton') files.push([base + '_skeleton.json', make([], 'skeleton')]);
  else if (kind === 'perAnim') clips.forEach(c => files.push([safeName(c.name) + '.json', make([c], 'animation')]));
  else if (kind === 'animOnly') clips.forEach(c => files.push([safeName(c.name) + '_anim.json', make([c], 'animationOnly')]));
  warn.forEach(w => log(w, 'warn'));
  files.forEach(([n, d], i) => setTimeout(() => download(n, d), i * 350));
}

/* ------------------------------------------------------------------ verification */
function runVerify() {
  if (!S.an || !S.an.clips.length) { log('Ověření potřebuje načtené FBX s animací.', 'err'); return null; }
  const out = $('verifyOut');
  // "inplace" removes motion on purpose; check the conversion with the motion kept aside instead
  const opts = { ...S.opts, rootMotion: S.opts.rootMotion === 'inplace' ? 'separate' : S.opts.rootMotion };
  const clips = exportClips(false);
  let doc, space;
  if (S.docFromFile) { doc = S.doc; space = makeSpace(S.an, S.source, S.opts); }
  else { const r = buildDocument(S.an, S.file.name, S.source, opts, clips, 'complete'); doc = JSON.parse(JSON.stringify(r.doc)); space = r.built.space; }
  doc._precision = opts.precision;
  const results = [];
  S.an.clips.forEach((clip, i) => {
    const anim = (doc.animations || []).find(a => a.name === S.clipNames[i]);
    if (!anim) { results.push({ clip: S.clipNames[i], missing: true }); return; }
    results.push(verifyClip(S.an, clip, doc, anim, space));
  });
  setClip(S.cur);
  const u = S.opts.units === 'meters' ? 'm' : 'j.';
  out.innerHTML = '<table class="grid small"><tr><th>Klip</th><th>Pozice max</th><th>Rotace max</th><th></th></tr>' + results.map(r => r.missing ? '<tr><td>' + esc(r.clip) + '</td><td colspan=3 class="warn">v JSON chybí</td></tr>' :
    '<tr title="' + r.samples + ' vzorků; pozice: ' + esc(r.maxPosBone) + ' @' + r.maxPosTime.toFixed(3) + ' s; rotace: ' + esc(r.maxRotBone) + ' @' + r.maxRotTime.toFixed(3) + ' s"><td>' + esc(r.clip) + ' <span class="dim">(' + r.samples + ')</span></td><td>' + r.maxPos.toExponential(1) + ' ' + u + '</td><td>' + r.maxRot.toExponential(1) + '°</td><td class="' + (r.ok ? 'ok' : 'err') + '">' + (r.ok ? '✔ shoda' : '✘ rozdíl') + '</td></tr>').join('') + '</table>' +
    '<p class="dim">Porovnány světové pozice a rotace všech kostí: FBX přehrávané three.js vs. JSON po JSON.stringify/parse vyhodnocený referenčním přehrávačem (bez three.js).' + (S.opts.rootMotion === 'inplace' ? ' Režim „na místě“ ověřen jako „samostatně“ (posun je záměrně odebrán).' : '') + '</p>';
  results.forEach(r => !r.missing && log('Ověření ' + r.clip + ': ' + (r.ok ? 'shoda' : 'ROZDÍL') + ' (pozice ' + r.maxPos.toExponential(2) + ', rotace ' + r.maxRot.toExponential(2) + '°)', r.ok ? 'ok' : 'err'));
  return results;
}

/* ------------------------------------------------------------------ loading JSON back */
async function loadJson(file) {
  let doc;
  try { doc = JSON.parse(await file.text()); } catch (e) { log('JSON nelze přečíst: ' + e.message, 'err'); return; }
  const errs = validateDocument(doc);
  if (errs.length) { errs.slice(0, 6).forEach(e => log(e, 'err')); return; }
  if (!doc.skeleton) {
    if (S.doc && S.doc.skeleton && doc.skeletonRef && doc.skeletonRef.bones.join('|') === S.doc.skeleton.bones.map(b => b.name).join('|')) { doc.skeleton = S.doc.skeleton; log('JSON bez skeletonu: použit skeleton aktuálního souboru (názvy kostí sedí).', 'ok'); }
    else { log('JSON neobsahuje skeleton a aktuální skeleton k němu nesedí. Načtěte nejdřív odpovídající skeleton nebo FBX.', 'err'); return; }
  }
  if (S.an && doc.skeleton.bones.map(b => b.name).join('|') !== S.an.joints.map(j => j.name).join('|')) {
    log('Kostra v JSON neodpovídá načtenému FBX: zobrazuji JSON samostatně.', 'warn');
    clearModel();
  }
  S.doc = doc; S.docFromFile = true; S.jsonCur = 0; S.t = 0; S.playing = true; S.selBone = -1;
  buildOverlay(); fitCamera(); renderAll();
  if (!S.an) { $('tl').max = String(duration()); $('status').textContent = file.name + ' (JSON)'; }
  log('Načten JSON ' + file.name + ': ' + doc.skeleton.bones.length + ' kostí, ' + (doc.animations || []).length + ' animací.', 'ok');
  if (S.an) { log('Červená kostra = JSON, zelená = FBX. Spouštím ověření proti FBX…'); runVerify(); }
}

/* ------------------------------------------------------------------ wiring */
function readOpts() {
  S.opts.units = $('optUnits').value;
  S.opts.forwardYaw = +$('optYaw').value;
  S.opts.rootMotion = $('optRm').value;
  S.opts.rootMotionAxes = $('optRmAxes').value;
  S.opts.precision = Math.max(2, Math.min(9, +$('optPrec').value || 6));
  S.opts.includeInverseBind = $('optIbm').checked;
  S.pretty = $('optPretty').checked;
}

function wire() {
  const drop = document.body;
  ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); document.body.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); if (ev === 'drop' || e.target === document.body) document.body.classList.remove('drag'); }));
  drop.addEventListener('drop', e => { const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) openAny(f); });
  $('fileFbx').onchange = e => { const f = e.target.files[0]; if (f) openAny(f); e.target.value = ''; };
  $('fileJson').onchange = e => { const f = e.target.files[0]; if (f) loadJson(f); e.target.value = ''; };
  $('bPlay').onclick = () => { S.playing = !S.playing; if (S.playing && S.t >= duration()) S.t = 0; syncPlay(); };
  $('bStop').onclick = () => { S.playing = false; S.t = 0; syncPlay(); };
  $('tl').oninput = e => { S.t = +e.target.value; S.playing = false; syncPlay(); };
  $('speed').onchange = e => { S.speed = +e.target.value; };
  $('loop').onchange = e => { S.loop = e.target.checked; };
  $('clipSel').onchange = e => { if (S.an) { setClip(+e.target.value); renderAnims(); } else { S.jsonCur = +e.target.value; $('tl').max = String(duration()); } S.t = 0; };
  $('bFit').onclick = fitCamera;
  for (const id of ['optUnits', 'optYaw', 'optRm', 'optRmAxes', 'optPrec', 'optIbm', 'optPretty']) $(id).onchange = () => {
    const unitsChanged = id === 'optUnits' || id === 'optYaw';
    readOpts(); if (S.an) { rebuild(unitsChanged); renderAnimDetail(); renderTree(); }
  };
  $('bExpAll').onclick = () => exportKind('complete');
  $('bExpPer').onclick = () => exportKind('perAnim');
  $('bExpSkel').onclick = () => exportKind('skeleton');
  $('bExpAnim').onclick = () => exportKind('animOnly');
  $('bVerify').onclick = () => runVerify();
  addEventListener('keydown', e => { if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return; if (e.code === 'Space') { e.preventDefault(); $('bPlay').click(); } });
}

function openAny(f) { if (/\.json$/i.test(f.name)) loadJson(f); else loadFbx(f); }

function boot() {
  try { initView(); } catch (e) { log('WebGL není dostupné, 3D náhled je vypnutý: ' + e.message, 'err'); V.renderer = null; }
  wire(); readOpts(); renderAll(); syncPlay();
  log('Připraveno. Vše běží lokálně v prohlížeči, nic se nikam neodesílá.');
}

/* small API for automated tests (test/run_tests.py) and the console */
window.FBX2JSON = {
  loadBuffer: (name, buf) => loadBuffer(name, buf),
  options: () => ({ ...S.opts }),
  setOptions(o) { Object.assign(S.opts, o); if (S.an) rebuild(false); },
  document(kind = 'complete', onlySelected = false) { return S.an ? buildDocument(S.an, S.file.name, S.source, S.opts, exportClips(onlySelected), kind).doc : null; },
  verify: () => runVerify(),
  info: () => S.an ? { stats: S.an.stats, source: S.source, clips: S.an.clips.map(c => clipInfo(S.an, c, S.source.fps)), warnings: S.an.warnings } : null,
  FORMAT,
  _state: () => S,
  _view: () => V,
};

if (document.readyState === 'loading') addEventListener('DOMContentLoaded', boot); else boot();
