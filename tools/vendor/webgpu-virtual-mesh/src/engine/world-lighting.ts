import type { Mat4, Vec3 } from './math.ts';

export const SHADOW_MAP_SIZE = 2048;

/**
 * Compute a texel-snapped orthographic directional shadow view-projection matrix (WebGPU Z in [0, 1])
 * centered around `focusPos` so live shadows stay razor-sharp and shimmer-free during camera motion.
 */
export function computeSunShadowViewProj(
  focusPos: Vec3,
  sunDir: Vec3,
  halfExtent = 210.0,
  depthRange = 640.0
): Mat4 {
  const lx = sunDir[0], ly = sunDir[1], lz = sunDir[2];
  const upX = 0, upY = 1, upZ = 0;
  // Right = normalize(cross(up, sunDir))
  let rx = upY * lz - upZ * ly;
  let ry = upZ * lx - upX * lz;
  let rz = upX * ly - upY * lx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl; ry /= rl; rz /= rl;
  // Orthogonal light up = cross(sunDir, right)
  const ux = ly * rz - lz * ry;
  const uy = lz * rx - lx * rz;
  const uz = lx * ry - ly * rx;

  // Snap focus center to exact shadow-map texel grid in light space to eliminate shadow swimming
  const worldUnitsPerTexel = (halfExtent * 2.0) / SHADOW_MAP_SIZE;
  const cxLS = Math.floor((focusPos[0] * rx + focusPos[1] * ry + focusPos[2] * rz) / worldUnitsPerTexel) * worldUnitsPerTexel;
  const cyLS = Math.floor((focusPos[0] * ux + focusPos[1] * uy + focusPos[2] * uz) / worldUnitsPerTexel) * worldUnitsPerTexel;
  const czLS = focusPos[0] * lx + focusPos[1] * ly + focusPos[2] * lz;

  // Reconstruct snapped world center
  const scx = rx * cxLS + ux * cyLS + lx * czLS;
  const scy = ry * cxLS + uy * cyLS + ly * czLS;
  const scz = rz * cxLS + uz * cyLS + lz * czLS;

  // Place ortho light eye behind focus along +sunDir
  const eyeX = scx + lx * (depthRange * 0.5);
  const eyeY = scy + ly * (depthRange * 0.5);
  const eyeZ = scz + lz * (depthRange * 0.5);

  const tx = -(eyeX * rx + eyeY * ry + eyeZ * rz);
  const ty = -(eyeX * ux + eyeY * uy + eyeZ * uz);
  const tz = -(eyeX * lx + eyeY * ly + eyeZ * lz);

  // WebGPU ortho projection mapping x in [-h,h] -> [-1,1], y in [-h,h] -> [-1,1], z_view in [-depthRange, 0] -> [0, 1]
  const invH = 1.0 / halfExtent;
  const invD = 1.0 / depthRange;

  const out = new Float32Array(16);
  out[0] = rx * invH;
  out[1] = ux * invH;
  out[2] = -lx * invD;
  out[3] = 0;

  out[4] = ry * invH;
  out[5] = uy * invH;
  out[6] = -ly * invD;
  out[7] = 0;

  out[8] = rz * invH;
  out[9] = uz * invH;
  out[10] = -lz * invD;
  out[11] = 0;

  out[12] = tx * invH;
  out[13] = ty * invH;
  out[14] = -tz * invD;
  out[15] = 1;
  return out;
}
