/* =====================================================================
   UniversalAnimation reference player: plain JavaScript, no three.js.
   Evaluates a UniversalAnimation JSON document (skeleton + animations)
   at any time and produces local and world transforms per bone.

   This file is deliberately self-contained so it can be copied as-is
   into a Vanilla JS / WebGL engine.

   Conventions (same as the JSON, see "coordinateSystem" in the file):
   - vectors [x,y,z], quaternions [x,y,z,w] (Hamilton, unit length)
   - matrices: 16 numbers, column-major (WebGL layout), column vectors
   - local = T * R * S, world = parentWorld * local
   - position/scale keys: linear, rotation keys: slerp (shortest path)
   - before the first key / after the last key the value is held
   ===================================================================== */

/** index of the last key with time <= t (binary search), -1 if t is before the first key */
function keyIndex(times, t) {
  let lo = 0, hi = times.length - 1;
  if (t < times[0]) return -1;
  if (t >= times[hi]) return hi;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid; else hi = mid;
  }
  return lo;
}

export function lerp3(a, b, u) {
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
}

export function slerp(a, b, u) {
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];
  let d = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (d < 0) { d = -d; bx = -bx; by = -by; bz = -bz; bw = -bw; }
  let k0, k1;
  if (d > 0.9995) { k0 = 1 - u; k1 = u; } else {
    const th = Math.acos(d), s = Math.sin(th);
    k0 = Math.sin((1 - u) * th) / s; k1 = Math.sin(u * th) / s;
  }
  const x = a[0] * k0 + bx * k1, y = a[1] * k0 + by * k1, z = a[2] * k0 + bz * k1, w = a[3] * k0 + bw * k1;
  const n = Math.hypot(x, y, z, w) || 1;
  return [x / n, y / n, z / n, w / n];
}

/** value of one track at time t */
export function sampleTrack(track, t) {
  const { times, values } = track;
  const i = keyIndex(times, t);
  if (i < 0) return values[0].slice();
  if (i >= times.length - 1) return values[times.length - 1].slice();
  const t0 = times[i], t1 = times[i + 1];
  const u = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
  if (track.interpolation === 'step') return values[i].slice();
  return track.property === 'rotation' ? slerp(values[i], values[i + 1], u) : lerp3(values[i], values[i + 1], u);
}

/**
 * Local pose of every bone at time t.
 * opts.rootMotion: when the animation carries a separate rootMotion block, true adds it back
 * onto the root bone (gives the original motion); false leaves the bone in place.
 * Returns [{position, rotation, scale}] indexed by bone id.
 */
export function poseAt(skeleton, anim, t, opts = {}) {
  const pose = skeleton.bones.map(b => ({ position: b.position.slice(), rotation: b.rotation.slice(), scale: b.scale.slice() }));
  if (anim) {
    for (const tr of anim.tracks) {
      const p = pose[tr.bone];
      if (p) p[tr.property] = sampleTrack(tr, t);
    }
    const rm = anim.rootMotion;
    if (opts.rootMotion && rm && rm.mode === 'separate' && rm.times.length) {
      const d = sampleTrack({ times: rm.times, values: rm.values, property: 'position' }, t);
      const p = pose[rm.bone].position;
      pose[rm.bone].position = [p[0] + d[0], p[1] + d[1], p[2] + d[2]];
    }
  }
  return pose;
}

/** column-major 4x4 from T*R*S */
export function compose(p, q, s) {
  const [x, y, z, w] = q, x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  return [
    (1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
    (xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0,
    (xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0,
    p[0], p[1], p[2], 1];
}

export function mul(a, b) {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++)
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}

/** world matrices for a local pose; bones are ordered so that a parent always comes before its children */
export function worldMatrices(skeleton, pose) {
  const out = new Array(skeleton.bones.length);
  for (const b of skeleton.bones) {
    const l = compose(pose[b.id].position, pose[b.id].rotation, pose[b.id].scale);
    out[b.id] = b.parent < 0 ? l : mul(out[b.parent], l);
  }
  return out;
}

/** skinning matrices (world * inverseBind) ready for a GPU uniform array */
export function skinMatrices(skeleton, worlds) {
  return skeleton.bones.map(b => mul(worlds[b.id], b.inverseBindMatrix));
}
