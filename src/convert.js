/* =====================================================================
   FBX (as loaded by three.js FBXLoader) -> UniversalAnimation JSON.

   Target space (written into every file as "coordinateSystem"):
     right-handed, +Y up, character faces +Z, its left side is +X,
     metres (or the source unit when "keep units" is chosen),
     quaternions [x,y,z,w], matrices column-major, local = T*R*S.

   How the source is brought into it, without per-axis sign flipping:
   1. FBXLoader already turns a Z-up file into Y-up by rotating its root
      group; that rotation and every other transform above the top bone
      (Armature nulls, their scale) form the matrix A. A is baked into
      the root bone: L_root' = A * L_root.
   2. A uniform scale in A, and the file unit (UnitScaleFactor, cm per
      unit) are applied to translations only (k = unitToMetres * sA).
      Uniform scale commutes with rotation, so scaling every translation
      equals scaling the whole posed skeleton.
   3. An optional extra turn about +Y (forward axis fix) is a proper
      rotation M applied by conjugation, L' = M L M^-1, to every bone:
      world' = M world M^-1 for the whole hierarchy.
   ===================================================================== */
import * as THREE from 'three';

export const FORMAT = 'UniversalAnimation';
export const FORMAT_VERSION = 1;
export const GENERATOR = 'fbx2json 1.0';

const TIME_MODES = { 1: 120, 2: 100, 3: 60, 4: 50, 5: 48, 6: 30, 7: 30, 8: 29.97, 9: 29.97, 10: 25, 11: 24, 12: 1000, 13: 23.976, 15: 96, 16: 72, 17: 59.94, 18: 119.88 };

/* ------------------------------------------------------------------ reading the FBX tree */
function gsValue(tree, key) {
  const g = tree && tree.GlobalSettings;
  return g && g[key] !== undefined ? g[key].value : undefined;
}

export function readSourceInfo(tree) {
  const info = { fbxVersion: null, creator: null, application: null, upAxis: null, upAxisSign: null, frontAxis: null,
    frontAxisSign: null, coordAxis: null, coordAxisSign: null, unitScaleFactor: null, timeMode: null, fps: null };
  if (!tree) return info;
  const h = tree.FBXHeaderExtension || {};
  info.fbxVersion = (h.FBXVersion && (h.FBXVersion.value !== undefined ? h.FBXVersion.value : h.FBXVersion)) || null;
  const str = v => v === undefined || v === null ? null : typeof v === 'object' ? (v.value ?? null) : String(v);
  info.creator = str(h.Creator) || str(tree.Creator);
  const si = h.SceneInfo || {};
  const prop = k => { const v = si[k] || (si.Properties70 || {})[k]; return v === undefined ? null : (typeof v === 'object' ? v.value ?? null : v); };
  info.application = prop('Original|ApplicationName') || prop('LastSaved|ApplicationName') || null;
  info.applicationVendor = prop('Original|ApplicationVendor') || prop('LastSaved|ApplicationVendor') || null;
  info.applicationVersion = prop('Original|ApplicationVersion') || prop('LastSaved|ApplicationVersion') || null;
  if (info.applicationVersion && /\$URL\$|^\s*$/.test(info.applicationVersion)) info.applicationVersion = null;
  if (/mixamo/i.test((info.application || '') + (info.applicationVendor || ''))) info.application = 'Mixamo';
  for (const k of ['UpAxis', 'UpAxisSign', 'FrontAxis', 'FrontAxisSign', 'CoordAxis', 'CoordAxisSign', 'UnitScaleFactor', 'TimeMode']) {
    const v = gsValue(tree, k);
    info[k[0].toLowerCase() + k.slice(1)] = v === undefined ? null : Number(v);
  }
  if (info.timeMode === 14) info.fps = Number(gsValue(tree, 'CustomFrameRate')) || null;
  else if (info.timeMode !== null) info.fps = TIME_MODES[info.timeMode] || null;
  if (!info.application && info.creator && /mixamo/i.test(String(info.creator))) info.application = 'Mixamo';
  return info;
}

/* ------------------------------------------------------------------ analysis */
/**
 * Inspects a loaded FBX group: skeleton joints, meshes, materials, clips.
 * Must be called right after loading, before any animation is applied,
 * because it records the rest (default) transforms of every joint.
 */
export function analyze(root, opts = {}) {
  root.updateMatrixWorld(true);
  const stats = { objects: 0, meshes: 0, skinnedMeshes: 0, materials: 0, skeletons: 0, bones: 0, clips: (root.animations || []).length };
  const mats = new Set();
  const boneInverse = new Map();
  const skeletons = new Set();
  root.traverse(o => {
    stats.objects++;
    if (o.isMesh) {
      stats.meshes++;
      (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m && mats.add(m));
    }
    if (o.isSkinnedMesh && o.skeleton) {
      stats.skinnedMeshes++;
      skeletons.add(o.skeleton);
      o.skeleton.bones.forEach((b, i) => { if (!boneInverse.has(b)) boneInverse.set(b, o.skeleton.boneInverses[i]); });
    }
  });
  stats.materials = mats.size;

  // FBXLoader gives a bone shared by several skinned meshes one extra Bone per mesh, added as a child of the
  // real one with an identity transform and the same FBX ID; those copies are not joints of their own
  const isDuplicate = o => o.isBone && o.parent && o.parent.isBone && o.ID !== undefined && o.parent.ID === o.ID;
  let duplicates = 0;
  root.traverse(o => { if (isDuplicate(o)) duplicates++; });
  // joints: bones; if the file has none, animated non-mesh nodes
  const animatedNames = new Set();
  for (const clip of root.animations || []) for (const t of clip.tracks) animatedNames.add(THREE.PropertyBinding.parseTrackName(t.name).nodeName);
  let isJoint = o => o.isBone && !isDuplicate(o);
  let jointCount = 0;
  root.traverse(o => { if (isJoint(o)) jointCount++; });
  if (!jointCount) isJoint = o => o !== root && !o.isMesh && !o.isLight && !o.isCamera && animatedNames.has(o.name);

  const joints = new Set();
  root.traverse(o => { if (isJoint(o)) joints.add(o); });
  stats.duplicateBones = duplicates;
  // non-bone nodes sitting between two joints become joints too (marked as helpers), so nothing is lost
  for (const j of [...joints]) {
    const path = [];
    for (let p = j.parent; p && p !== root.parent; p = p.parent) {
      if (joints.has(p)) { path.forEach(n => joints.add(n)); break; }
      if (!isDuplicate(p)) path.push(p);
    }
  }
  const list = [];
  root.traverse(o => { if (joints.has(o)) list.push(o); }); // pre-order: parents first
  const index = new Map(list.map((o, i) => [o, i]));

  const jointsInfo = list.map((o, i) => {
    let parent = -1;
    for (let p = o.parent; p; p = p.parent) if (index.has(p)) { parent = index.get(p); break; }
    return {
      id: i, object: o,
      name: o.userData.originalName || o.name || 'joint_' + i,
      threeName: o.name,
      parent,
      helper: !o.isBone && jointCount > 0,
      rest: { position: o.position.toArray(), quaternion: o.quaternion.toArray(), scale: o.scale.toArray() },
      inverseBind: boneInverse.has(o) ? boneInverse.get(o).clone() : null,
    };
  });
  jointsInfo.forEach(j => { j.children = jointsInfo.filter(c => c.parent === j.id).map(c => c.id); });
  // the matrix above every top-level joint (loader's Z-up turn, Armature, ...)
  for (const j of jointsInfo) if (j.parent < 0) {
    j.object.parent.updateMatrixWorld(true);
    j.above = j.object.parent.matrixWorld.clone();
  }
  stats.skeletons = skeletons.size || (jointsInfo.length ? 1 : 0);
  stats.bones = jointsInfo.filter(j => !j.helper).length;

  const warnings = [];
  const animatedAbove = new Set();
  for (const j of jointsInfo) if (j.parent < 0) for (let p = j.object.parent; p; p = p.parent) if (animatedNames.has(p.name) && p.name) animatedAbove.add(p.name);
  if (animatedAbove.size) warnings.push('Animované uzly nad kostrou (' + [...animatedAbove].join(', ') + ') se do JSON nepřenesou: jejich pohyb není součástí kostí.');
  if (!jointsInfo.length) warnings.push('Soubor neobsahuje kostru ani animované uzly.');
  const roots = jointsInfo.filter(j => j.parent < 0);
  if (roots.length > 1) warnings.push('Kostra má ' + roots.length + ' kořenové kosti: ' + roots.map(r => r.name).join(', '));

  return { root, stats, joints: jointsInfo, index, clips: root.animations || [], warnings, jointCount };
}

/** clip details for the inspector */
export function clipInfo(an, clip, sourceFps) {
  let keys = 0;
  const bones = new Set(), channels = new Set();
  const unresolved = [];
  for (const t of clip.tracks) {
    keys += t.times.length;
    const pb = THREE.PropertyBinding.parseTrackName(t.name);
    channels.add(pb.propertyName + (pb.propertyIndex !== undefined ? '[' + pb.propertyIndex + ']' : ''));
    const j = an.joints.find(j => j.threeName === pb.nodeName);
    if (j) bones.add(j.name); else unresolved.push(pb.nodeName);
  }
  const animated = clip.tracks.some(t => t.times.length > 1);
  return { name: clip.name, duration: clip.duration, tracks: clip.tracks.length, keys, bones: [...bones], channels: [...channels], unresolved, fps: detectFps(clip, sourceFps), animated };
}

/** fps: from the key spacing when keys are evenly spaced, otherwise the file's TimeMode */
export function detectFps(clip, sourceFps) {
  const deltas = [];
  for (const t of clip.tracks) for (let i = 1; i < t.times.length; i++) deltas.push(t.times[i] - t.times[i - 1]);
  if (deltas.length) {
    deltas.sort((a, b) => a - b);
    const med = deltas[deltas.length >> 1];
    if (med > 1e-5) {
      const f = 1 / med;
      const known = [24, 25, 30, 48, 50, 60, 72, 96, 100, 120, 23.976, 29.97, 59.94];
      const near = known.find(k => Math.abs(k - f) / k < 0.01);
      const uniform = deltas.filter(d => Math.abs(d - med) / med < 0.02).length / deltas.length > 0.9;
      if (uniform) return { fps: near || Math.round(f * 1000) / 1000, from: 'keys' };
    }
  }
  if (sourceFps) return { fps: sourceFps, from: 'file' };
  return { fps: 30, from: 'default' };
}

/* ------------------------------------------------------------------ conversion */
export function defaultOptions() {
  return { units: 'meters', forwardYaw: 0, rootMotion: 'keep', rootMotionAxes: 'xz', precision: 6, includeInverseBind: true };
}

/** the transforms that take three.js world space of the loaded file into the target space */
export function makeSpace(an, source, opts) {
  const unitScale = source.unitScaleFactor || 1; // centimetres per file unit
  const toTarget = opts.units === 'meters' ? unitScale / 100 : 1;
  const qM = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (opts.forwardYaw || 0) * Math.PI / 180);
  const mM = new THREE.Matrix4().makeRotationFromQuaternion(qM);
  const absM = mM.clone(); // |M| for scale vectors (M only permutes axes for multiples of 90 deg)
  absM.elements = absM.elements.map(Math.abs);
  // G: three world -> target world (similarity: rotation M, uniform scale toTarget)
  const G = new THREE.Matrix4().makeScale(toTarget, toTarget, toTarget).premultiply(mM);
  return { toTarget, qM, qMi: qM.clone().invert(), mM, absM, G, unitLabel: opts.units === 'meters' ? 'meter' : 'source (' + unitScale + ' cm)' };
}

/** per-joint transforms: returns functions converting local position/rotation/scale of that joint */
function jointConverters(an, space) {
  const conv = new Map();
  const topOf = j => { while (j.parent >= 0) j = an.joints[j.parent]; return j; };
  const tops = new Map();
  for (const j of an.joints) if (j.parent < 0) {
    const tA = new THREE.Vector3(), qA = new THREE.Quaternion(), sAv = new THREE.Vector3();
    j.above.decompose(tA, qA, sAv);
    const sA = (sAv.x + sAv.y + sAv.z) / 3;
    const uniform = Math.max(Math.abs(sAv.x - sA), Math.abs(sAv.y - sA), Math.abs(sAv.z - sA)) < 1e-4 * Math.abs(sA);
    tops.set(j.id, { tA, qA, sA, uniform });
  }
  const v = new THREE.Vector3(), q = new THREE.Quaternion();
  for (const j of an.joints) {
    const top = tops.get(topOf(j).id);
    const isRoot = j.parent < 0;
    const k = space.toTarget * top.sA;
    conv.set(j.id, {
      position(p) {
        v.fromArray(p);
        if (isRoot) v.multiplyScalar(top.sA).applyQuaternion(top.qA).add(top.tA).multiplyScalar(space.toTarget);
        else v.multiplyScalar(k);
        return v.applyQuaternion(space.qM).toArray();
      },
      rotation(r) {
        q.fromArray(r);
        if (isRoot) q.premultiply(top.qA);
        q.premultiply(space.qM).multiply(space.qMi).normalize();
        return q.toArray();
      },
      scale(s) {
        v.fromArray(s).applyMatrix4(space.absM);
        return v.toArray();
      },
      sA: top.sA, uniform: top.uniform,
    });
  }
  return conv;
}

const rnd = (x, d) => { const f = Math.pow(10, d); const r = Math.round(x * f) / f; return r === 0 ? 0 : r; };
const rndA = (a, d) => a.map(x => rnd(x, d));

/** skeleton block of the JSON */
export function buildSkeleton(an, source, opts) {
  const space = makeSpace(an, source, opts);
  const conv = jointConverters(an, space);
  const d = opts.precision;
  const warnings = [];
  for (const j of an.joints) if (j.parent < 0 && !conv.get(j.id).uniform) warnings.push('Nerovnoměrné měřítko nad kostí ' + j.name + ' nelze přesně převést, použit průměr.');
  const bones = an.joints.map(j => {
    const c = conv.get(j.id);
    return { id: j.id, name: j.name, parent: j.parent, children: j.children.slice(),
      position: rndA(c.position(j.rest.position), d), rotation: rndA(c.rotation(j.rest.quaternion), d), scale: rndA(c.scale(j.rest.scale), d),
      ...(j.helper ? { helper: true } : {}) };
  });
  // rest world matrices from the converted locals
  const worlds = [];
  const m = new THREE.Matrix4();
  for (const b of bones) {
    m.compose(new THREE.Vector3().fromArray(b.position), new THREE.Quaternion().fromArray(b.rotation), new THREE.Vector3().fromArray(b.scale));
    worlds[b.id] = b.parent < 0 ? m.clone() : worlds[b.parent].clone().multiply(m);
  }
  // bind pose: from the skin (inverse of three's boneInverse, brought into target space), otherwise the rest pose
  const Gi = space.G.clone().invert();
  let fromSkin = 0;
  for (const b of bones) {
    const j = an.joints[b.id];
    let bind;
    if (j.inverseBind) {
      // boneInverse comes from the FBX TransformLink (FBX global space); FBXLoader turns Z-up files only
      // afterwards by rotating its root group, so that turn has to be added here
      bind = j.inverseBind.clone().invert();
      if (source.upAxis === 2) bind.premultiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
      bind.premultiply(space.G).multiply(Gi);
      const sA = conv.get(b.id).sA; // the scale above the skeleton lives in translations, not in bone axes
      if (Math.abs(sA - 1) > 1e-9) bind.multiply(new THREE.Matrix4().makeScale(1 / sA, 1 / sA, 1 / sA));
      fromSkin++;
    } else bind = worlds[b.id];
    b.bindPose = rndA(bind.elements, d);
    if (opts.includeInverseBind) b.inverseBindMatrix = rndA(bind.clone().invert().elements, Math.max(d, 6));
    b.bindPoseSource = j.inverseBind ? 'skin' : 'rest';
  }
  const rootBone = pickRoot(an);
  return { skeleton: { name: guessSkeletonName(an), rootBone, bones }, space, conv, warnings, bindFromSkin: fromSkin };
}

function guessSkeletonName(an) {
  const n = an.joints.map(j => j.name);
  if (n.some(x => /^mixamorig\d*:/.test(x))) return 'MixamoSkeleton';
  const r = an.joints.find(j => j.parent < 0);
  return r ? r.name + 'Skeleton' : 'Skeleton';
}

/** root bone: the top-level joint (or its first descendant) that looks like hips/pelvis, else the first top-level joint */
export function pickRoot(an) {
  const tops = an.joints.filter(j => j.parent < 0);
  if (!tops.length) return -1;
  const re = /(^|[:_\s])(hips?|pelvis|root)$/i;
  for (const t of tops) {
    if (re.test(t.name)) return t.id;
    let c = t;
    for (let i = 0; i < 3 && c.children.length === 1; i++) { c = an.joints[c.children[0]]; if (re.test(c.name)) return c.id; }
  }
  return tops[0].id;
}

/** one animation block of the JSON */
export function buildAnimation(an, clip, source, opts, built) {
  const { conv } = built;
  const d = opts.precision;
  const fpsInfo = detectFps(clip, source.fps);
  const tracks = [];
  const skipped = [];
  for (const t of clip.tracks) {
    const pb = THREE.PropertyBinding.parseTrackName(t.name);
    const j = an.joints.find(j => j.threeName === pb.nodeName);
    const prop = { position: 'position', quaternion: 'rotation', scale: 'scale' }[pb.propertyName];
    if (!j || !prop) { skipped.push(t.name); continue; }
    const c = conv.get(j.id);
    const n = t.values.length / t.times.length;
    const times = [], values = [];
    let prev = null;
    for (let i = 0; i < t.times.length; i++) {
      const raw = Array.from(t.values.subarray ? t.values.subarray(i * n, i * n + n) : t.values.slice(i * n, i * n + n));
      let v = c[prop](raw);
      if (prop === 'rotation' && prev && prev[0] * v[0] + prev[1] * v[1] + prev[2] * v[2] + prev[3] * v[3] < 0) v = v.map(x => -x);
      prev = v;
      times.push(rnd(t.times[i], 6));
      values.push(rndA(v, d));
    }
    const interp = t.getInterpolation ? t.getInterpolation() : THREE.InterpolateLinear;
    tracks.push({ bone: j.id, boneName: j.name, property: prop, interpolation: interp === THREE.InterpolateDiscrete ? 'step' : 'linear', times, values });
  }
  tracks.sort((a, b) => a.bone - b.bone || ['position', 'rotation', 'scale'].indexOf(a.property) - ['position', 'rotation', 'scale'].indexOf(b.property));
  const duration = rnd(clip.duration, 6);
  const anim = { name: clip.name, duration, fps: fpsInfo.fps, fpsSource: fpsInfo.from, frames: Math.round(duration * fpsInfo.fps) + 1, tracks };
  applyRootMotion(anim, built.skeleton, opts);
  return { anim, skipped };
}

/**
 * Root motion.
 * keep:     translation stays in the root bone track (default, what the FBX contains)
 * separate: the travel of the root bone (relative to its first key) moves into anim.rootMotion,
 *           the bone track keeps only the first-key value on those axes -> nothing is counted twice
 * inplace:  like separate, but the travel is dropped (animation in place)
 */
export function applyRootMotion(anim, skeleton, opts) {
  const mode = opts.rootMotion || 'keep';
  const root = skeleton.rootBone;
  const tr = anim.tracks.find(t => t.bone === root && t.property === 'position');
  if (mode === 'keep' || !tr) {
    if (mode !== 'keep' && !tr) anim.rootMotion = { mode, bone: root, axes: opts.rootMotionAxes, times: [], values: [], note: 'kořenová kost nemá poziční stopu' };
    return;
  }
  const axes = opts.rootMotionAxes === 'xyz' ? [0, 1, 2] : [0, 2];
  const base = tr.values[0].slice();
  const d = opts.precision;
  const delta = tr.values.map(v => [0, 1, 2].map(i => axes.includes(i) ? rnd(v[i] - base[i], d) : 0));
  tr.values = tr.values.map(v => v.map((x, i) => axes.includes(i) ? base[i] : x));
  anim.rootMotion = { mode, bone: root, boneName: skeleton.bones[root].name, axes: opts.rootMotionAxes === 'xyz' ? 'xyz' : 'xz',
    space: 'parent of root bone (= target world)', times: tr.times.slice(), values: mode === 'separate' ? delta : [] };
  if (mode === 'inplace') { anim.rootMotion.times = []; anim.rootMotion.total = delta[delta.length - 1]; }
}

/* ------------------------------------------------------------------ documents */
export function coordinateSystem(space) {
  return { handedness: 'right', up: '+Y', forward: '+Z', left: '+X', units: space.unitLabel,
    quaternion: '[x,y,z,w], Hamilton, unit length', matrices: 'column-major 4x4, column vectors',
    localTransform: 'T * R * S', world: 'parentWorld * local',
    interpolation: 'position/scale linear, rotation slerp, values held outside the key range' };
}

function sourceBlock(fileName, source) {
  return { format: 'FBX', file: fileName, application: source.application, applicationVendor: source.applicationVendor || null, creator: source.creator ? String(source.creator) : null,
    fbxVersion: source.fbxVersion, upAxis: source.upAxis, unitScaleFactor: source.unitScaleFactor, timeMode: source.timeMode };
}

/**
 * kind: 'complete' | 'skeleton' | 'animation' (with skeleton) | 'animationOnly' (skeleton referenced by name only)
 */
export function buildDocument(an, fileName, source, opts, clips, kind = 'complete') {
  const built = buildSkeleton(an, source, opts);
  const warnings = built.warnings.slice();
  const doc = { format: FORMAT, version: FORMAT_VERSION, generator: GENERATOR, source: sourceBlock(fileName, source), coordinateSystem: coordinateSystem(built.space) };
  if (kind !== 'animationOnly') doc.skeleton = built.skeleton;
  else doc.skeletonRef = { name: built.skeleton.name, boneCount: built.skeleton.bones.length, rootBone: built.skeleton.rootBone, bones: built.skeleton.bones.map(b => b.name) };
  if (kind !== 'skeleton') {
    doc.animations = clips.map(c => {
      const { anim, skipped } = buildAnimation(an, c, source, opts, built);
      if (skipped.length) warnings.push('Klip ' + c.name + ': vynechány stopy bez kosti nebo nepodporované (' + skipped.length + '): ' + skipped.slice(0, 5).join(', ') + (skipped.length > 5 ? '…' : ''));
      return anim;
    });
  }
  return { doc, warnings, built };
}

/** reads a UniversalAnimation document (validation for loading JSON back) */
export function validateDocument(doc) {
  const errs = [];
  if (!doc || doc.format !== FORMAT) errs.push('Není to UniversalAnimation JSON (pole "format").');
  if (doc && doc.version > FORMAT_VERSION) errs.push('Novější verze formátu: ' + doc.version);
  if (doc && doc.skeleton) doc.skeleton.bones.forEach((b, i) => { if (b.id !== i) errs.push('Kost ' + b.name + ' má id ' + b.id + ', čekáno ' + i); if (b.parent >= i) errs.push('Rodič kosti ' + b.name + ' není před ní'); });
  for (const a of (doc && doc.animations) || []) for (const t of a.tracks) {
    if (t.times.length !== t.values.length) errs.push(a.name + ': stopa ' + t.boneName + '.' + t.property + ' má jiný počet časů a hodnot');
    for (let i = 1; i < t.times.length; i++) if (t.times[i] < t.times[i - 1]) { errs.push(a.name + ': stopa ' + t.boneName + '.' + t.property + ' nemá rostoucí časy'); break; }
  }
  return errs;
}
