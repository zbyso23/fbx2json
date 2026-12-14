/* =====================================================================
   Verification: plays the clip on the loaded FBX with three.js and
   evaluates the exported JSON with the plain-JS reference player, then
   compares world positions and rotations of every joint.
   The JSON goes through JSON.stringify / JSON.parse first, so this is
   exactly what an engine would read back from the file.
   ===================================================================== */
import * as THREE from 'three';
import { poseAt, worldMatrices } from './player.js';

export function resetRest(an) {
  for (const j of an.joints) {
    j.object.position.fromArray(j.rest.position);
    j.object.quaternion.fromArray(j.rest.quaternion);
    j.object.scale.fromArray(j.rest.scale);
  }
}

/** angle between two rotations, stable for nearly equal quaternions (2*acos(dot) is not: a 1e-6 error in
    the norm already reads as 0.1 deg) */
export function quatAngleDeg(a, b) {
  const qa = a.clone().normalize(), qb = b.clone().normalize();
  const d = qa.invert().multiply(qb);
  return 2 * Math.atan2(Math.hypot(d.x, d.y, d.z), Math.abs(d.w)) * 180 / Math.PI;
}

/** sample times: every key of the JSON clip plus the midpoints, capped */
function sampleTimes(anim, max = 400) {
  const s = new Set([0, anim.duration]);
  for (const t of anim.tracks) for (let i = 0; i < t.times.length; i++) {
    s.add(t.times[i]);
    if (i) s.add((t.times[i] + t.times[i - 1]) / 2);
  }
  let arr = [...s].filter(t => t >= 0 && t <= anim.duration + 1e-9).sort((a, b) => a - b);
  if (arr.length > max) { const step = arr.length / max; arr = Array.from({ length: max }, (_, i) => arr[Math.floor(i * step)]).concat(arr[arr.length - 1]); }
  return arr;
}

/**
 * an: analysis of the loaded FBX, clip: three AnimationClip, doc: parsed JSON with skeleton,
 * anim: the doc's animation for this clip, space: makeSpace() result used for the export.
 */
export function verifyClip(an, clip, doc, anim, space) {
  const parent = an.root.parent;
  if (parent) parent.remove(an.root);
  resetRest(an); // joints the clip does not animate must sit in the rest pose, as in the JSON
  const mixer = new THREE.AnimationMixer(an.root);
  const action = mixer.clipAction(clip);
  action.setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  const times = sampleTimes(anim);
  const res = { clip: anim.name, samples: times.length, maxPos: 0, maxPosBone: '', maxPosTime: 0, maxRot: 0, maxRotBone: '', maxRotTime: 0, height: 0 };
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  const pj = new THREE.Vector3(), qj = new THREE.Quaternion(), sj = new THREE.Vector3(), mj = new THREE.Matrix4();
  let minY = Infinity, maxY = -Infinity;
  const rm = !!(anim.rootMotion && anim.rootMotion.mode === 'separate');
  try {
    for (const t of times) {
      action.paused = false; // LoopOnce pauses the action once it reaches the end
      mixer.setTime(t);
      an.root.updateMatrixWorld(true);
      const worlds = worldMatrices(doc.skeleton, poseAt(doc.skeleton, anim, t, { rootMotion: rm }));
      for (const j of an.joints) {
        j.object.matrixWorld.decompose(p, q, s);
        p.applyMatrix4(space.G);
        q.premultiply(space.qM).multiply(space.qMi);
        mj.fromArray(worlds[j.id]).decompose(pj, qj, sj);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
        const dp = p.distanceTo(pj);
        if (dp > res.maxPos) { res.maxPos = dp; res.maxPosBone = j.name; res.maxPosTime = t; }
        const da = quatAngleDeg(q, qj);
        if (da > res.maxRot) { res.maxRot = da; res.maxRotBone = j.name; res.maxRotTime = t; }
      }
    }
  } finally {
    action.stop();
    mixer.stopAllAction();
    mixer.uncacheRoot(an.root);
    resetRest(an);
    if (parent) parent.add(an.root);
    an.root.updateMatrixWorld(true);
  }
  res.height = maxY - minY;
  // tolerance: rounding of the export (precision) plus float32 storage of three.js tracks
  const tolPos = Math.max(1e-4 * Math.max(res.height, 1e-3), 2 * Math.pow(10, -(doc._precision || 6)) * 10);
  res.tolPos = tolPos;
  res.ok = res.maxPos <= tolPos && res.maxRot <= 0.01;
  return res;
}
