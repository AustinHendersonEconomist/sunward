/* Sunward Walk3D — interactive zero-backend WebGL 3D terrain overview for any
 * walk, beach, park or reserve. Fetches the same AWS Open Data Terrain Tiles
 * (Mapzen Terrarium) and Esri World Imagery tiles Sunward already uses,
 * decodes 16-bit elevation into Float32 BEFORE resampling (preventing 256 m
 * RGB carry-seam spikes), and renders real-time GPU ray-marched solar shadows
 * driven by SunMath.sunPosition.
 *
 * Plain script, attaches window.Walk3D = { open, close }.
 */

"use strict";

(function (root) {
  const TERRARIUM_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
  const ESRI_SAT_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
  const GRID = 144;
  const SAT_PX = 512;
  const DEG = Math.PI / 180;
  const WALK_CACHE_MAX = 4;

  /* ---- tile & geo helpers ------------------------------------------------ */

  function latLonToTileFloat(lat, lon, z) {
    const latRad = lat * DEG;
    const n = Math.pow(2, z);
    const x = ((lon + 180) / 360) * n;
    const y = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n;
    return [x, y];
  }

  function loadImageCORS(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`Tile failed: ${url}`));
      img.src = url;
    });
  }

  function computeWalkBBox(points) {
    let minLat = Infinity, maxLat = -Infinity;
    let minLon = Infinity, maxLon = -Infinity;
    for (const p of points) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
    const cLat = (minLat + maxLat) * 0.5;
    const cLon = (minLon + maxLon) * 0.5;
    const cosLat = Math.max(0.2, Math.cos(cLat * DEG));
    const hKm = (maxLat - minLat) * 111.32;
    const wKm = (maxLon - minLon) * 111.32 * cosLat;
    // Give generous surrounding terrain for cast shadows from neighbouring ridges
    const spanKm = Math.max(2.8, Math.min(18.0, Math.max(hKm, wKm) * 1.9 + 1.4));
    const dLat = (spanKm * 0.5) / 111.32;
    const dLon = (spanKm * 0.5) / (111.32 * cosLat);
    return {
      cLat, cLon, spanKm,
      latS: cLat - dLat, latN: cLat + dLat,
      lonW: cLon - dLon, lonE: cLon + dLon,
    };
  }

  function pickZoom(spanKm, maxTilesPerAxis, minZ, maxZ) {
    // At NZ latitudes (~42S), zoom 12 ~ 7.3 km/tile, 13 ~ 3.6 km, 14 ~ 1.8 km
    for (let z = maxZ; z >= minZ; z--) {
      const tileKm = 40075 * 0.74 / Math.pow(2, z);
      if (spanKm / tileKm + 1 <= maxTilesPerAxis) return z;
    }
    return minZ;
  }

  async function stitchDEM(bbox) {
    const z = pickZoom(bbox.spanKm, 4, 11, 13);
    const [x0f, y0f] = latLonToTileFloat(bbox.latN, bbox.lonW, z);
    const [x1f, y1f] = latLonToTileFloat(bbox.latS, bbox.lonE, z);
    const tx0 = Math.floor(x0f), tx1 = Math.floor(x1f);
    const ty0 = Math.floor(y0f), ty1 = Math.floor(y1f);
    const cols = tx1 - tx0 + 1;
    const rows = ty1 - ty0 + 1;

    const jobs = [];
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const url = TERRARIUM_URL.replace("{z}", z).replace("{x}", tx).replace("{y}", ty);
        jobs.push(loadImageCORS(url).then((img) => ({ tx, ty, img })).catch(() => ({ tx, ty, img: null })));
      }
    }
    const tiles = await Promise.all(jobs);
    const canvas = document.createElement("canvas");
    canvas.width = cols * 256;
    canvas.height = rows * 256;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    let loaded = 0;
    for (const t of tiles) {
      if (t.img) {
        ctx.drawImage(t.img, (t.tx - tx0) * 256, (t.ty - ty0) * 256);
        loaded++;
      }
    }
    if (!loaded) throw new Error("Could not load elevation tiles for this area.");

    const rawW = canvas.width;
    const rawH = canvas.height;
    const pixels = ctx.getImageData(0, 0, rawW, rawH).data;

    // Decode Terrarium RGB -> Float32 metres FIRST (avoids 256m carry-seam spikes!)
    const rawElev = new Float32Array(rawW * rawH);
    for (let i = 0, p = 0; i < rawElev.length; i++, p += 4) {
      const m = (pixels[p] * 256 + pixels[p + 1] + pixels[p + 2] / 256) - 32768;
      rawElev[i] = Math.max(-5, Math.min(4000, m));
    }

    // Crop bbox & bilinearly resample decoded Float32 elevation into GRID x GRID
    const px0 = (x0f - tx0) * 256;
    const py0 = (y0f - ty0) * 256;
    const px1 = (x1f - tx0) * 256;
    const py1 = (y1f - ty0) * 256;

    const elev = new Float32Array(GRID * GRID);
    let elevMin = Infinity, elevMax = -Infinity;
    for (let j = 0; j < GRID; j++) {
      const fy = py0 + (j / (GRID - 1)) * (py1 - py0);
      const y0 = Math.max(0, Math.min(rawH - 2, Math.floor(fy)));
      const ty = Math.max(0, Math.min(1, fy - y0));
      for (let i = 0; i < GRID; i++) {
        const fx = px0 + (i / (GRID - 1)) * (px1 - px0);
        const x0 = Math.max(0, Math.min(rawW - 2, Math.floor(fx)));
        const tx = Math.max(0, Math.min(1, fx - x0));
        const h00 = rawElev[y0 * rawW + x0];
        const h10 = rawElev[y0 * rawW + x0 + 1];
        const h01 = rawElev[(y0 + 1) * rawW + x0];
        const h11 = rawElev[(y0 + 1) * rawW + x0 + 1];
        const h = (h00 * (1 - tx) + h10 * tx) * (1 - ty) + (h01 * (1 - tx) + h11 * tx) * ty;
        elev[j * GRID + i] = h;
        if (h < elevMin) elevMin = h;
        if (h > elevMax) elevMax = h;
      }
    }

    // Keep flat coastal/park scenes well-proportioned
    const span = Math.max(20, elevMax - elevMin);
    const u16 = new Uint16Array(GRID * GRID);
    for (let i = 0; i < elev.length; i++) {
      u16[i] = Math.max(0, Math.min(65535, Math.round(((elev[i] - elevMin) / span) * 65535)));
    }
    return { elev, u16, elevMin, elevMax: elevMin + span, realElevMax: elevMax };
  }

  async function stitchSatellite(bbox) {
    const z = pickZoom(bbox.spanKm, 4, 12, 14);
    const [x0f, y0f] = latLonToTileFloat(bbox.latN, bbox.lonW, z);
    const [x1f, y1f] = latLonToTileFloat(bbox.latS, bbox.lonE, z);
    const tx0 = Math.floor(x0f), tx1 = Math.floor(x1f);
    const ty0 = Math.floor(y0f), ty1 = Math.floor(y1f);
    const cols = tx1 - tx0 + 1;
    const rows = ty1 - ty0 + 1;

    const jobs = [];
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const url = ESRI_SAT_URL.replace("{z}", z).replace("{x}", tx).replace("{y}", ty);
        jobs.push(loadImageCORS(url).then((img) => ({ tx, ty, img })).catch(() => ({ tx, ty, img: null })));
      }
    }
    const tiles = await Promise.all(jobs);
    const raw = document.createElement("canvas");
    raw.width = cols * 256;
    raw.height = rows * 256;
    const rctx = raw.getContext("2d");
    let loaded = 0;
    for (const t of tiles) {
      if (t.img) {
        rctx.drawImage(t.img, (t.tx - tx0) * 256, (t.ty - ty0) * 256);
        loaded++;
      }
    }
    if (!loaded) return null;

    const px0 = (x0f - tx0) * 256;
    const py0 = (y0f - ty0) * 256;
    const pw = (x1f - x0f) * 256;
    const ph = (y1f - y0f) * 256;

    const out = document.createElement("canvas");
    out.width = SAT_PX;
    out.height = SAT_PX;
    const octx = out.getContext("2d");
    octx.drawImage(raw, px0, py0, pw, ph, 0, 0, SAT_PX, SAT_PX);
    return out;
  }

  /* ---- math & solar helpers ---------------------------------------------- */

  function fmtTime(mins) {
    const m = Math.round(mins);
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  }

  function compassName(deg) {
    const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    return dirs[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
  }

  function sunVector(lat, lon, dateStr, minutes) {
    const epoch = SunMath.nzEpoch(dateStr, fmtTime(minutes));
    const s = SunMath.sunPosition(lat, lon, epoch);
    const alt = s.elevation * DEG;
    const az = s.azimuth * DEG;
    const cosAlt = Math.cos(alt);
    return {
      altDeg: s.elevation,
      azDeg: s.azimuth,
      // World: +X East, +Y Up, -Z North
      dir: [Math.sin(az) * cosAlt, Math.sin(alt), -Math.cos(az) * cosAlt],
    };
  }

  function mat4Perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2);
    const nf = 1 / (near - far);
    return new Float32Array([
      f / aspect, 0, 0, 0,
      0, f, 0, 0,
      0, 0, (far + near) * nf, -1,
      0, 0, 2 * far * near * nf, 0,
    ]);
  }

  function mat4LookAt(eye, center, up) {
    let zx = eye[0] - center[0], zy = eye[1] - center[1], zz = eye[2] - center[2];
    let len = Math.hypot(zx, zy, zz) || 1;
    zx /= len; zy /= len; zz /= len;
    let xx = up[1] * zz - up[2] * zy;
    let xy = up[2] * zx - up[0] * zz;
    let xz = up[0] * zy - up[1] * zx;
    len = Math.hypot(xx, xy, xz) || 1;
    xx /= len; xy /= len; xz /= len;
    const yx = zy * xz - zz * xy;
    const yy = zz * xx - zx * xz;
    const yz = zx * xy - zy * xx;
    return new Float32Array([
      xx, yx, zx, 0,
      xy, yy, zy, 0,
      xz, yz, zz, 0,
      -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
      -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
      -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
      1,
    ]);
  }

  function mat4Mul(a, b) {
    const out = new Float32Array(16);
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        out[j * 4 + i] =
          a[i] * b[j * 4] +
          a[4 + i] * b[j * 4 + 1] +
          a[8 + i] * b[j * 4 + 2] +
          a[12 + i] * b[j * 4 + 3];
      }
    }
    return out;
  }

  function project3D(mvp, p, w, h) {
    const x = mvp[0] * p[0] + mvp[4] * p[1] + mvp[8] * p[2] + mvp[12];
    const y = mvp[1] * p[0] + mvp[5] * p[1] + mvp[9] * p[2] + mvp[13];
    const z = mvp[2] * p[0] + mvp[6] * p[1] + mvp[10] * p[2] + mvp[14];
    const cw = mvp[3] * p[0] + mvp[7] * p[1] + mvp[11] * p[2] + mvp[15];
    if (cw <= 0.001) return null;
    return { x: (x / cw * 0.5 + 0.5) * w, y: (0.5 - y / cw * 0.5) * h, z: z / cw };
  }

  function sampleElevCPU(scene, u, v) {
    const gx = Math.max(0, Math.min(GRID - 1.001, u * (GRID - 1)));
    const gy = Math.max(0, Math.min(GRID - 1.001, v * (GRID - 1)));
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    const fx = gx - x0, fy = gy - y0;
    const e = scene.elev;
    const h00 = e[y0 * GRID + x0];
    const h10 = e[y0 * GRID + x0 + 1];
    const h01 = e[(y0 + 1) * GRID + x0];
    const h11 = e[(y0 + 1) * GRID + x0 + 1];
    return (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
  }

  function isPointInSunCPU(scene, u, v, sunDir) {
    if (sunDir[1] <= 0.01) return false;
    const h0 = sampleElevCPU(scene, u, v) + 2.5;
    const horiz = Math.hypot(sunDir[0], sunDir[2]);
    if (horiz < 1e-4) return true;
    const du = sunDir[0] / horiz;
    const dv = sunDir[2] / horiz;
    const slopeTan = sunDir[1] / horiz;
    for (let i = 1; i <= 40; i++) {
      const f = i / 40;
      const distUV = 0.008 + f * f * 0.72;
      const su = u + du * distUV;
      const sv = v + dv * distUV;
      if (su < 0 || su > 1 || sv < 0 || sv > 1) break;
      if (sampleElevCPU(scene, su, sv) > h0 + distUV * scene.spanMeters * slopeTan) return false;
    }
    return true;
  }

  function computeHorizonProfile(scene, u, v, rays = 72) {
    const h0 = sampleElevCPU(scene, u, v) + 2.0;
    const out = new Float32Array(rays);
    for (let r = 0; r < rays; r++) {
      const az = (r / rays) * Math.PI * 2;
      const du = Math.sin(az);
      const dv = -Math.cos(az);
      let maxA = 0;
      for (let s = 1; s <= 26; s++) {
        const f = s / 26;
        const distUV = 0.01 + f * f * 0.65;
        const su = u + du * distUV;
        const sv = v + dv * distUV;
        if (su < 0 || su > 1 || sv < 0 || sv > 1) break;
        const ang = Math.atan2(sampleElevCPU(scene, su, sv) - h0, distUV * scene.spanMeters) / DEG;
        if (ang > maxA) maxA = ang;
      }
      out[r] = Math.max(0, maxA);
    }
    return out;
  }

  function resampleTrackUV(points, bbox, targetCount = 96) {
    const raw = points.map((p) => [
      Math.max(0.02, Math.min(0.98, (p.lon - bbox.lonW) / (bbox.lonE - bbox.lonW))),
      Math.max(0.02, Math.min(0.98, (bbox.latN - p.lat) / (bbox.latN - bbox.latS))),
    ]);
    if (raw.length < 2) return raw.map(([u, v]) => ({ u, v }));
    // Resample by arc length so elevation profile & hiker speed stay uniform
    const cum = [0];
    for (let i = 1; i < raw.length; i++) {
      cum.push(cum[i - 1] + Math.hypot(raw[i][0] - raw[i - 1][0], raw[i][1] - raw[i - 1][1]));
    }
    const total = cum[cum.length - 1] || 1;
    const out = [];
    let seg = 0;
    for (let k = 0; k < targetCount; k++) {
      const d = (k / (targetCount - 1)) * total;
      while (seg < raw.length - 2 && cum[seg + 1] < d) seg++;
      const segLen = Math.max(1e-8, cum[seg + 1] - cum[seg]);
      const t = Math.max(0, Math.min(1, (d - cum[seg]) / segLen));
      out.push({
        u: raw[seg][0] + (raw[seg + 1][0] - raw[seg][0]) * t,
        v: raw[seg][1] + (raw[seg + 1][1] - raw[seg][1]) * t,
      });
    }
    return out;
  }

  /* ---- WebGL shaders ----------------------------------------------------- */

  const TERRAIN_VS = `
    attribute vec3 aPos;
    attribute vec2 aUv;
    attribute float aKind;
    uniform mat4 uMVP;
    uniform float uHeightScale;
    uniform float uExag;
    varying vec2 vUv;
    varying float vKind;
    varying vec3 vWorld;
    void main() {
      float y = (aPos.y < -0.5) ? -0.10 : (aPos.y * uHeightScale * uExag);
      vec3 wp = vec3(aPos.x, y, aPos.z);
      vUv = aUv;
      vKind = aKind;
      vWorld = wp;
      gl_Position = uMVP * vec4(wp, 1.0);
    }
  `;

  const TERRAIN_FS = `
    precision highp float;
    uniform sampler2D uDemTex;
    uniform sampler2D uSatTex;
    uniform float uGrid;
    uniform float uElevMin;
    uniform float uElevMax;
    uniform float uSpanMeters;
    uniform float uWaterLevel;
    uniform vec3 uSunDir;
    uniform vec3 uCamPos;
    uniform int uStyle;
    uniform float uShadeMode;
    varying vec2 vUv;
    varying float vKind;
    varying vec3 vWorld;

    float decodeRaw(vec2 tc) {
      vec4 c = texture2D(uDemTex, tc);
      return (c.r * 255.0 * 256.0 + c.g * 255.0) / 65535.0;
    }

    float sampleElevNorm(vec2 uv) {
      vec2 p = clamp(uv, 0.0, 1.0) * (uGrid - 1.0);
      vec2 f = fract(p);
      vec2 base = (floor(p) + 0.5) / uGrid;
      float s = 1.0 / uGrid;
      float h00 = decodeRaw(base);
      float h10 = decodeRaw(base + vec2(s, 0.0));
      float h01 = decodeRaw(base + vec2(0.0, s));
      float h11 = decodeRaw(base + vec2(s, s));
      return mix(mix(h00, h10, f.x), mix(h01, h11, f.x), f.y);
    }

    float sampleElevM(vec2 uv) {
      return mix(uElevMin, uElevMax, sampleElevNorm(uv));
    }

    vec3 computeNormal(vec2 uv) {
      float eps = 1.0 / uGrid;
      float hL = sampleElevM(uv - vec2(eps, 0.0));
      float hR = sampleElevM(uv + vec2(eps, 0.0));
      float hU = sampleElevM(uv - vec2(0.0, eps));
      float hD = sampleElevM(uv + vec2(0.0, eps));
      float dM = (2.0 * uSpanMeters) / uGrid;
      return normalize(vec3(hL - hR, dM, hU - hD));
    }

    float computeTerrainShadow(vec2 uv, float h0) {
      if (uSunDir.y <= 0.012) return 0.0;
      float horiz = length(uSunDir.xz);
      if (horiz < 0.001) return 1.0;
      vec2 dirUV = uSunDir.xz / horiz;
      float tanAlt = uSunDir.y / horiz;
      float shadow = 1.0;
      for (int i = 1; i <= 40; i++) {
        float t = float(i) / 40.0;
        float distUV = 0.006 + t * t * 0.62;
        vec2 p = uv + dirUV * distUV;
        if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0) break;
        float rayH = h0 + 2.0 + distUV * uSpanMeters * tanAlt;
        float terH = sampleElevM(p);
        float diff = rayH - terH;
        if (diff < 0.0) return 0.0;
        shadow = min(shadow, smoothstep(0.0, 18.0 + distUV * 90.0, diff));
      }
      return shadow;
    }

    vec3 topoColor(float hM, float slope, float isWater) {
      if (isWater > 0.5) return vec3(0.11, 0.37, 0.53);
      float t = clamp((hM - uWaterLevel) / max(120.0, uElevMax - uWaterLevel), 0.0, 1.0);
      vec3 cLow = vec3(0.18, 0.42, 0.24);
      vec3 cMid = vec3(0.45, 0.53, 0.28);
      vec3 cTussock = vec3(0.66, 0.59, 0.36);
      vec3 cAlpine = vec3(0.54, 0.52, 0.50);
      vec3 cPeak = vec3(0.84, 0.85, 0.87);
      vec3 col = mix(cLow, cMid, smoothstep(0.0, 0.35, t));
      col = mix(col, cTussock, smoothstep(0.32, 0.66, t));
      col = mix(col, cAlpine, smoothstep(0.62, 0.88, t));
      col = mix(col, cPeak, smoothstep(0.86, 1.0, t));
      col = mix(col, vec3(0.42, 0.40, 0.38), smoothstep(0.45, 0.85, slope) * 0.45);
      float c25 = abs(fract(hM / 25.0 + 0.5) - 0.5);
      float c100 = abs(fract(hM / 100.0 + 0.5) - 0.5);
      float line25 = 1.0 - smoothstep(0.02, 0.06, c25);
      float line100 = 1.0 - smoothstep(0.015, 0.045, c100);
      col = mix(col, col * 0.72, line25 * 0.32);
      col = mix(col, vec3(0.18, 0.16, 0.14), line100 * 0.45);
      return col;
    }

    void main() {
      if (vKind > 0.5) {
        float strata = 0.88 + 0.12 * sin(vWorld.y * 95.0);
        vec3 baseCol = mix(vec3(0.13, 0.16, 0.21), vec3(0.24, 0.27, 0.32), smoothstep(-0.10, 0.15, vWorld.y)) * strata;
        float sideShade = 0.75 + 0.25 * clamp(dot(normalize(vec3(vWorld.x, 0.2, vWorld.z)), uSunDir), 0.0, 1.0);
        gl_FragColor = vec4(baseCol * sideShade, 1.0);
        return;
      }

      float hM = sampleElevM(vUv);
      vec3 N = computeNormal(vUv);
      float slope = 1.0 - clamp(N.y, 0.0, 1.0);
      float isWater = (hM <= uWaterLevel + 0.6) ? 1.0 : 0.0;
      vec3 nEff = mix(N, vec3(0.0, 1.0, 0.0), isWater);

      float ndotl = max(0.0, dot(nEff, uSunDir));
      float shadow = computeTerrainShadow(vUv, hM);
      float sunElevSmooth = smoothstep(0.0, 0.16, uSunDir.y);
      float direct = ndotl * shadow * sunElevSmooth;

      float golden = smoothstep(0.32, 0.05, uSunDir.y) * smoothstep(-0.02, 0.06, uSunDir.y);
      vec3 sunColor = mix(vec3(1.06, 1.02, 0.94), vec3(1.25, 0.76, 0.42), golden);
      vec3 skyAmbient = mix(vec3(0.26, 0.34, 0.48), vec3(0.34, 0.32, 0.44), golden);
      if (uSunDir.y < 0.02) skyAmbient = vec3(0.12, 0.16, 0.26);

      vec3 albedo;
      if (uStyle == 0) {
        albedo = texture2D(uSatTex, vUv).rgb;
        albedo = pow(albedo, vec3(1.04)) * 1.06;
        if (isWater > 0.5) albedo = mix(albedo, vec3(0.09, 0.30, 0.46), 0.35);
      } else if (uStyle == 1) {
        albedo = topoColor(hM, slope, isWater);
      } else {
        float expo = clamp(direct * 1.18, 0.0, 1.0);
        if (uShadeMode > 0.5) {
          vec3 cRefuge = vec3(0.05, 0.48, 0.46);
          vec3 cMid = vec3(0.20, 0.36, 0.46);
          vec3 cBurn = vec3(0.95, 0.36, 0.26);
          albedo = mix(cRefuge, cMid, smoothstep(0.0, 0.45, expo));
          albedo = mix(albedo, cBurn, smoothstep(0.45, 0.95, expo));
        } else {
          vec3 cCold = vec3(0.14, 0.22, 0.38);
          vec3 cWarm = vec3(0.88, 0.48, 0.12);
          vec3 cHot = vec3(1.00, 0.88, 0.34);
          albedo = mix(cCold, cWarm, smoothstep(0.0, 0.52, expo));
          albedo = mix(albedo, cHot, smoothstep(0.52, 0.96, expo));
        }
        if (isWater > 0.5) albedo = mix(albedo, vec3(0.08, 0.22, 0.35), 0.65);
        float c50 = 1.0 - smoothstep(0.02, 0.055, abs(fract(hM / 50.0 + 0.5) - 0.5));
        albedo = mix(albedo, vec3(1.0), c50 * 0.14);
      }

      vec3 lit;
      if (uStyle == 2) {
        lit = albedo * (0.78 + 0.28 * N.y);
      } else {
        float ao = 0.80 + 0.20 * N.y;
        lit = albedo * (skyAmbient * ao * 0.82 + sunColor * direct * 1.18);
        lit = mix(lit * vec3(0.88, 0.94, 1.08), lit, 0.35 + 0.65 * shadow);
        if (isWater > 0.5 && shadow > 0.5 && uSunDir.y > 0.03) {
          vec3 V = normalize(uCamPos - vWorld);
          vec3 H = normalize(uSunDir + V);
          float spec = pow(max(0.0, dot(vec3(0.0, 1.0, 0.0), H)), 48.0);
          lit += sunColor * spec * 0.55;
        }
      }

      float camDist = length(uCamPos - vWorld);
      vec3 fogCol = mix(vec3(0.06, 0.09, 0.15), vec3(0.16, 0.11, 0.14), golden);
      lit = mix(lit, fogCol, smoothstep(2.6, 5.2, camDist) * 0.45);
      float edge = max(abs(vUv.x - 0.5), abs(vUv.y - 0.5));
      lit *= (1.0 - smoothstep(0.492, 0.50, edge) * 0.25);

      gl_FragColor = vec4(lit, 1.0);
    }
  `;

  const TRAIL_VS = `
    attribute vec3 aPos;
    attribute vec4 aColor;
    uniform mat4 uMVP;
    varying vec4 vColor;
    void main() {
      vColor = aColor;
      gl_Position = uMVP * vec4(aPos, 1.0);
    }
  `;

  const TRAIL_FS = `
    precision mediump float;
    varying vec4 vColor;
    void main() { gl_FragColor = vColor; }
  `;

  /* ---- controller & WebGL lifecycle -------------------------------------- */

  const sceneCache = new Map();
  let dialog = null;
  let gl = null;
  let glCanvas = null;
  let hudCanvas = null;
  let hudCtx = null;
  let terrainProg = null;
  let trailProg = null;
  let terrainBuf = null;
  let terrainIdxBuf = null;
  let terrainIndexCount = 0;
  let terrainIndexType = 0;
  let trailBuf = null;
  let trailVertCount = 0;
  let demTex = null;
  let satTex = null;
  let rafId = 0;
  let openToken = 0;

  const st = {
    scene: null,
    dateStr: "",
    minTime: 330,
    maxTime: 1260,
    minutes: 660,
    style: "sat",
    shadeMode: false,
    showWind: true,
    flyover: false,
    playing: false,
    exag: 1.5,
    hikerT: 0.3,
    yaw: -35 * DEG,
    pitch: 32 * DEG,
    dist: 1.6,
    targetYaw: -35 * DEG,
    targetPitch: 32 * DEG,
    targetDist: 1.6,
    look: [0, 0.12, 0],
    targetLook: [0, 0.12, 0],
    trailEval: [],
    horizon: null,
    onTimeChange: null,
  };

  function q(sel) { return dialog.querySelector(sel); }

  function initWebGL() {
    if (gl) return true;
    glCanvas = q("#w3d-gl");
    hudCanvas = q("#w3d-hud");
    hudCtx = hudCanvas.getContext("2d");
    gl = glCanvas.getContext("webgl", { antialias: true, alpha: false });
    if (!gl) return false;

    function compile(type, src) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      return sh;
    }
    function link(vs, fs) {
      const p = gl.createProgram();
      gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
      gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      return p;
    }

    terrainProg = link(TERRAIN_VS, TERRAIN_FS);
    trailProg = link(TRAIL_VS, TRAIL_FS);
    terrainBuf = gl.createBuffer();
    terrainIdxBuf = gl.createBuffer();
    trailBuf = gl.createBuffer();
    demTex = gl.createTexture();
    satTex = gl.createTexture();
    return true;
  }

  function uploadSceneToGPU(scene) {
    const N = GRID;
    const span = Math.max(1, scene.elevMax - scene.elevMin);
    const verts = new Float32Array((N * N + N * 2 * 4) * 6);
    let ptr = 0;
    for (let j = 0; j < N; j++) {
      const v = j / (N - 1);
      const z = (v - 0.5) * 2;
      for (let i = 0; i < N; i++) {
        const u = i / (N - 1);
        const x = (u - 0.5) * 2;
        const hNorm = (scene.elev[j * N + i] - scene.elevMin) / span;
        verts[ptr++] = x; verts[ptr++] = hNorm; verts[ptr++] = z;
        verts[ptr++] = u; verts[ptr++] = v; verts[ptr++] = 0;
      }
    }
    const indices = [];
    for (let j = 0; j < N - 1; j++) {
      for (let i = 0; i < N - 1; i++) {
        const a = j * N + i, b = a + 1, c = a + N, d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
    function addSkirt(fn, flip) {
      const base = ptr / 6;
      for (let k = 0; k < N; k++) {
        const [i, j] = fn(k);
        const u = i / (N - 1), v = j / (N - 1);
        const x = (u - 0.5) * 2, z = (v - 0.5) * 2;
        const hNorm = (scene.elev[j * N + i] - scene.elevMin) / span;
        verts[ptr++] = x; verts[ptr++] = hNorm; verts[ptr++] = z;
        verts[ptr++] = u; verts[ptr++] = v; verts[ptr++] = 1;
        verts[ptr++] = x; verts[ptr++] = -1; verts[ptr++] = z;
        verts[ptr++] = u; verts[ptr++] = v; verts[ptr++] = 1;
      }
      for (let k = 0; k < N - 1; k++) {
        const a = base + k * 2, b = a + 1, c = a + 2, d = a + 3;
        if (flip) indices.push(a, c, b, b, c, d);
        else indices.push(a, b, c, b, d, c);
      }
    }
    addSkirt((k) => [k, 0], false);
    addSkirt((k) => [k, N - 1], true);
    addSkirt((k) => [0, k], true);
    addSkirt((k) => [N - 1, k], false);

    gl.bindBuffer(gl.ARRAY_BUFFER, terrainBuf);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

    const extUint = gl.getExtension("OES_element_index_uint");
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, terrainIdxBuf);
    if (extUint) {
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(indices), gl.STATIC_DRAW);
      terrainIndexType = gl.UNSIGNED_INT;
    } else {
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
      terrainIndexType = gl.UNSIGNED_SHORT;
    }
    terrainIndexCount = indices.length;

    const rgba = new Uint8Array(N * N * 4);
    for (let i = 0; i < N * N; i++) {
      const val = scene.u16[i];
      rgba[i * 4] = (val >> 8) & 255;
      rgba[i * 4 + 1] = val & 255;
      rgba[i * 4 + 2] = 0;
      rgba[i * 4 + 3] = 255;
    }
    gl.bindTexture(gl.TEXTURE_2D, demTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, N, N, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);

    gl.bindTexture(gl.TEXTURE_2D, satTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (scene.satCanvas) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, scene.satCanvas);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([46, 98, 62, 255]));
    }
  }

  function rebuildTrail() {
    const scene = st.scene;
    if (!scene) return;
    const sun = sunVector(scene.bbox.cLat, scene.bbox.cLon, st.dateStr, st.minutes);
    const span = Math.max(1, scene.elevMax - scene.elevMin);
    const canopyFrac = scene.canopyFrac || 0;

    st.trailEval = [];
    let cDirect = 0, cCanopy = 0, cShadow = 0;
    const worldPts = scene.trackUV.map((p, idx) => {
      const elevM = sampleElevCPU(scene, p.u, p.v);
      const inSun = isPointInSunCPU(scene, p.u, p.v, sun.dir);
      // Match LCDB canopy_frac across sunlit points without claiming 100% when partial
      const underCanopy = canopyFrac >= 0.98
        || (canopyFrac > 0.05 && (((idx * 37 + 13) % 100) / 100) < canopyFrac);
      let light = "shadow";
      if (inSun) {
        if (underCanopy) { light = "canopy"; cCanopy++; }
        else { light = "direct"; cDirect++; }
      } else {
        cShadow++;
      }
      st.trailEval.push({ u: p.u, v: p.v, elevM, inSun, state: light });
      return {
        x: (p.u - 0.5) * 2,
        y: ((elevM - scene.elevMin) / span) * scene.worldHeightScale * st.exag,
        z: (p.v - 0.5) * 2,
        light,
      };
    });

    const total = Math.max(1, worldPts.length);
    const pctDirect = Math.round((cDirect / total) * 100);
    const pctCanopy = Math.round((cCanopy / total) * 100);
    const pctShadow = Math.max(0, 100 - pctDirect - pctCanopy);

    q("#w3d-bar-sun").style.width = `${pctDirect}%`;
    q("#w3d-bar-bush").style.width = `${pctCanopy}%`;
    q("#w3d-bar-shade").style.width = `${pctShadow}%`;
    q("#w3d-pct-sun").textContent = `${pctDirect}%`;
    q("#w3d-pct-bush").textContent = `${pctCanopy}%`;
    q("#w3d-pct-shade").textContent = `${pctShadow}%`;
    q("#w3d-score").textContent = st.shadeMode ? `${pctCanopy + pctShadow}%` : `${pctDirect + pctCanopy}%`;
    q("#w3d-score-sub").textContent = st.shadeMode
      ? `shade / bush at ${fmtTime(st.minutes)}`
      : `terrain sun at ${fmtTime(st.minutes)}`;

    const data = [];
    const halfW = 0.015;
    const hoverY = 0.014;
    function colorFor(light) {
      if (st.shadeMode) {
        if (light === "canopy") return [0.08, 0.86, 0.72, 1];
        if (light === "shadow") return [0.22, 0.68, 0.92, 1];
        return [0.98, 0.44, 0.28, 0.92];
      }
      if (light === "direct") return [1.0, 0.78, 0.14, 1];
      if (light === "canopy") return [0.22, 0.82, 0.42, 1];
      return [0.46, 0.56, 0.70, 0.95];
    }
    function push(x, y, z, c, a) { data.push(x, y, z, c[0], c[1], c[2], a ?? c[3]); }

    for (let i = 0; i < worldPts.length - 1; i++) {
      const a = worldPts[i], b = worldPts[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const l = Math.hypot(dx, dz) || 1;
      const nx = (-dz / l) * halfW, nz = (dx / l) * halfW;
      const ca = colorFor(a.light), cb = colorFor(b.light);
      const ay = a.y + hoverY, by = b.y + hoverY;
      push(a.x - nx, ay, a.z - nz, ca); push(a.x + nx, ay, a.z + nz, ca); push(b.x - nx, by, b.z - nz, cb);
      push(b.x - nx, by, b.z - nz, cb); push(a.x + nx, ay, a.z + nz, ca); push(b.x + nx, by, b.z + nz, cb);
      push(a.x, ay, a.z, ca, 0.45); push(a.x, a.y + 0.001, a.z, ca, 0.05); push(b.x, by, b.z, cb, 0.45);
      push(b.x, by, b.z, cb, 0.45); push(a.x, a.y + 0.001, a.z, ca, 0.05); push(b.x, b.y + 0.001, b.z, cb, 0.05);
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, trailBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.DYNAMIC_DRAW);
    trailVertCount = data.length / 7;

    updateHikerUI();
  }

  function updateHikerUI() {
    const scene = st.scene;
    if (!scene || !st.trailEval.length) return;
    const idx = Math.min(st.trailEval.length - 1, Math.max(0, Math.round(st.hikerT * (st.trailEval.length - 1))));
    const pt = st.trailEval[idx];
    q("#w3d-hiker-elev").textContent = `${Math.round(pt.elevM)} m`;
    const statusEl = q("#w3d-hiker-state");
    if (pt.state === "direct") {
      statusEl.textContent = st.shadeMode ? "☀ Exposed" : "☀ Direct sun";
      statusEl.style.color = st.shadeMode ? "#ea580c" : "#d97706";
    } else if (pt.state === "canopy") {
      statusEl.textContent = "🌿 Bush canopy";
      statusEl.style.color = "#15803d";
    } else {
      statusEl.textContent = "⛰ Terrain shade";
      statusEl.style.color = "#64748b";
    }

    st.horizon = computeHorizonProfile(scene, pt.u, pt.v, 72);
    const windEl = q("#w3d-wind-status");
    if (scene.wx && scene.wx.wind_kmh != null) {
      const ray = Math.round((((scene.wx.wind_from % 360) + 360) % 360) / 360 * 72) % 72;
      const ridge = Math.round(st.horizon[ray]);
      const dir = compassName(scene.wx.wind_from);
      const kmh = Math.round(scene.wx.wind_kmh);
      if (ridge >= 10) windEl.textContent = `🌬 Sheltered from ${kmh} km/h ${dir} (${ridge}° lee ridge)`;
      else if (scene.canopyFrac >= 0.5) windEl.textContent = `🌬 Bush-buffered ${kmh} km/h ${dir} wind`;
      else windEl.textContent = `🌬 Exposed to ${kmh} km/h ${dir} wind`;
    } else {
      windEl.textContent = `🏔 Terrain window: ${scene.bbox.spanKm.toFixed(1)} km across`;
    }

    let sunMins = 0;
    for (let m = st.minTime; m <= st.maxTime; m += 15) {
      const s = sunVector(scene.bbox.cLat, scene.bbox.cLon, st.dateStr, m);
      const rIdx = Math.round((s.azDeg / 360) * 72) % 72;
      if (s.altDeg > st.horizon[rIdx] + 0.25) sunMins += 15;
    }
    q("#w3d-day-hours").textContent = `${(sunMins / 60).toFixed(1)} h sun`;
    drawProfileCanvas();
    drawSkylineCanvas();
  }

  function drawProfileCanvas() {
    const c = q("#w3d-profile");
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = c.clientWidth || 280, h = c.clientHeight || 78;
    c.width = w * dpr; c.height = h * dpr;
    const ctx = c.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    const ev = st.trailEval;
    if (!ev.length) return;
    const elevs = ev.map((p) => p.elevM);
    const minE = Math.min(...elevs);
    const maxE = Math.max(minE + 25, Math.max(...elevs));
    const padT = 10, padB = 13, plotH = h - padT - padB;
    const barW = w / ev.length;
    for (let i = 0; i < ev.length; i++) {
      const p = ev[i];
      const bh = Math.max(3, ((p.elevM - minE) / (maxE - minE)) * plotH);
      ctx.fillStyle = st.shadeMode
        ? (p.state === "canopy" ? "#14b8a6" : p.state === "shadow" ? "#38bdf8" : "#f97316")
        : (p.state === "direct" ? "#f59e0b" : p.state === "canopy" ? "#22c55e" : "#64748b");
      ctx.fillRect(i * barW, padT + (plotH - bh), Math.ceil(barW) + 0.5, bh);
    }
    const hx = st.hikerT * w;
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(hx, 2); ctx.lineTo(hx, h - padB); ctx.stroke();
    ctx.fillStyle = "#64748b";
    ctx.font = "11px ui-monospace, monospace";
    ctx.fillText(`${Math.round(minE)}m`, 3, h - 2);
    const hiLbl = `${Math.round(Math.max(...elevs))}m`;
    ctx.fillText(hiLbl, w - ctx.measureText(hiLbl).width - 3, 10);
  }

  function drawSkylineCanvas() {
    const c = q("#w3d-skyline");
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = c.clientWidth || 280, h = c.clientHeight || 74;
    c.width = w * dpr; c.height = h * dpr;
    const ctx = c.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    if (!st.horizon || !st.scene) return;
    const azToX = (az) => (((90 - az + 360) % 360) / 360) * w;
    const altToY = (alt) => h - 3 - (Math.max(0, Math.min(82, alt)) / 82) * (h - 8);

    ctx.strokeStyle = st.shadeMode ? "rgba(20,184,166,0.9)" : "rgba(245,158,11,0.95)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    let started = false, prevX = 0;
    for (let m = st.minTime; m <= st.maxTime; m += 10) {
      const s = sunVector(st.scene.bbox.cLat, st.scene.bbox.cLon, st.dateStr, m);
      if (s.altDeg < -1) { started = false; continue; }
      const x = azToX(s.azDeg), y = altToY(s.altDeg);
      if (!started || Math.abs(x - prevX) > w * 0.4) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
      prevX = x;
    }
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let px = 0; px <= w; px += 3) {
      const az = (90 - (px / w) * 360 + 360) % 360;
      const r = Math.round((az / 360) * st.horizon.length) % st.horizon.length;
      ctx.lineTo(px, altToY(st.horizon[r]));
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = "rgba(51,65,85,0.26)";
    ctx.fill();
    ctx.strokeStyle = "rgba(51,65,85,0.6)";
    ctx.lineWidth = 1.2;
    ctx.stroke();

    const cur = sunVector(st.scene.bbox.cLat, st.scene.bbox.cLon, st.dateStr, st.minutes);
    if (cur.altDeg > -1) {
      ctx.beginPath();
      ctx.arc(azToX(cur.azDeg), altToY(cur.altDeg), 4.5, 0, Math.PI * 2);
      ctx.fillStyle = st.shadeMode ? "#14b8a6" : "#f59e0b";
      ctx.fill();
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  function renderLoop(now) {
    if (!dialog || !dialog.open) { rafId = 0; return; }
    const scene = st.scene;
    if (!scene || !gl) { rafId = requestAnimationFrame(renderLoop); return; }

    if (st.playing) {
      st.minutes += 1.6;
      if (st.minutes > st.maxTime) st.minutes = st.minTime;
      q("#w3d-time").value = Math.round(st.minutes);
      q("#w3d-time-out").textContent = fmtTime(st.minutes);
      rebuildTrail();
    }

    if (st.flyover && st.trailEval.length > 3) {
      st.hikerT = (st.hikerT + 0.0018) % 1.0;
      const idx = Math.min(st.trailEval.length - 1, Math.floor(st.hikerT * st.trailEval.length));
      const p = st.trailEval[idx];
      const nextP = st.trailEval[Math.min(st.trailEval.length - 1, idx + 3)];
      const span = Math.max(1, scene.elevMax - scene.elevMin);
      const wx = (p.u - 0.5) * 2, wz = (p.v - 0.5) * 2;
      const wy = ((p.elevM - scene.elevMin) / span) * scene.worldHeightScale * st.exag;
      st.targetLook = [wx * 0.55, wy * 0.7 + 0.06, wz * 0.55];
      st.targetYaw = Math.atan2(nextP.u - p.u, nextP.v - p.v) + Math.PI * 0.85 + Math.sin(now * 0.0005) * 0.35;
      st.targetPitch = 28 * DEG;
      st.targetDist = 1.15;
      updateHikerUI();
    }

    st.yaw += (st.targetYaw - st.yaw) * 0.1;
    st.pitch += (st.targetPitch - st.pitch) * 0.1;
    st.dist += (st.targetDist - st.dist) * 0.1;
    for (let k = 0; k < 3; k++) st.look[k] += (st.targetLook[k] - st.look[k]) * 0.1;

    const wrap = q("#w3d-stage");
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = wrap.clientWidth || 640;
    const cssH = wrap.clientHeight || 420;
    if (glCanvas.width !== Math.round(cssW * dpr) || glCanvas.height !== Math.round(cssH * dpr)) {
      glCanvas.width = Math.round(cssW * dpr);
      glCanvas.height = Math.round(cssH * dpr);
      hudCanvas.width = glCanvas.width;
      hudCanvas.height = glCanvas.height;
    }
    gl.viewport(0, 0, glCanvas.width, glCanvas.height);

    const sun = sunVector(scene.bbox.cLat, scene.bbox.cLon, st.dateStr, st.minutes);
    const dayFrac = Math.max(0, Math.min(1, (sun.altDeg + 4) / 30));
    const golden = Math.max(0, 1 - Math.abs(sun.altDeg - 8) / 14) * (sun.altDeg > -3 ? 1 : 0);
    gl.clearColor(0.05 + 0.09 * golden + 0.03 * dayFrac, 0.07 + 0.04 * golden + 0.06 * dayFrac, 0.12 + 0.01 * golden + 0.11 * dayFrac, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);

    const eye = [
      st.look[0] + Math.sin(st.yaw) * Math.cos(st.pitch) * st.dist * 1.45,
      st.look[1] + Math.sin(st.pitch) * st.dist * 1.45,
      st.look[2] + Math.cos(st.yaw) * Math.cos(st.pitch) * st.dist * 1.45,
    ];
    const mvp = mat4Mul(mat4Perspective(42 * DEG, cssW / cssH, 0.05, 20), mat4LookAt(eye, st.look, [0, 1, 0]));

    gl.useProgram(terrainProg);
    gl.bindBuffer(gl.ARRAY_BUFFER, terrainBuf);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, terrainIdxBuf);
    const locPos = gl.getAttribLocation(terrainProg, "aPos");
    const locUv = gl.getAttribLocation(terrainProg, "aUv");
    const locKind = gl.getAttribLocation(terrainProg, "aKind");
    gl.enableVertexAttribArray(locPos);
    gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(locUv);
    gl.vertexAttribPointer(locUv, 2, gl.FLOAT, false, 24, 12);
    gl.enableVertexAttribArray(locKind);
    gl.vertexAttribPointer(locKind, 1, gl.FLOAT, false, 24, 20);

    gl.uniformMatrix4fv(gl.getUniformLocation(terrainProg, "uMVP"), false, mvp);
    gl.uniform1f(gl.getUniformLocation(terrainProg, "uHeightScale"), scene.worldHeightScale);
    gl.uniform1f(gl.getUniformLocation(terrainProg, "uExag"), st.exag);
    gl.uniform1f(gl.getUniformLocation(terrainProg, "uGrid"), GRID);
    gl.uniform1f(gl.getUniformLocation(terrainProg, "uElevMin"), scene.elevMin);
    gl.uniform1f(gl.getUniformLocation(terrainProg, "uElevMax"), scene.elevMax);
    gl.uniform1f(gl.getUniformLocation(terrainProg, "uSpanMeters"), scene.spanMeters);
    gl.uniform1f(gl.getUniformLocation(terrainProg, "uWaterLevel"), scene.waterLevel);
    gl.uniform3fv(gl.getUniformLocation(terrainProg, "uSunDir"), sun.dir);
    gl.uniform3fv(gl.getUniformLocation(terrainProg, "uCamPos"), eye);
    gl.uniform1i(gl.getUniformLocation(terrainProg, "uStyle"), st.style === "sat" ? 0 : st.style === "topo" ? 1 : 2);
    gl.uniform1f(gl.getUniformLocation(terrainProg, "uShadeMode"), st.shadeMode ? 1 : 0);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, demTex);
    gl.uniform1i(gl.getUniformLocation(terrainProg, "uDemTex"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, satTex);
    gl.uniform1i(gl.getUniformLocation(terrainProg, "uSatTex"), 1);

    gl.drawElements(gl.TRIANGLES, terrainIndexCount, terrainIndexType, 0);

    if (trailVertCount > 0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(trailProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, trailBuf);
      const tPos = gl.getAttribLocation(trailProg, "aPos");
      const tCol = gl.getAttribLocation(trailProg, "aColor");
      gl.enableVertexAttribArray(tPos);
      gl.vertexAttribPointer(tPos, 3, gl.FLOAT, false, 28, 0);
      gl.enableVertexAttribArray(tCol);
      gl.vertexAttribPointer(tCol, 4, gl.FLOAT, false, 28, 12);
      gl.uniformMatrix4fv(gl.getUniformLocation(trailProg, "uMVP"), false, mvp);
      gl.drawArrays(gl.TRIANGLES, 0, trailVertCount);
      gl.disable(gl.BLEND);
    }

    drawHud(scene, sun, mvp, cssW, cssH, dpr, now);
    q("#w3d-sun-angles").textContent =
      `ALT ${Math.max(0, Math.round(sun.altDeg))}° · AZ ${String(Math.round(sun.azDeg)).padStart(3, "0")}° ${compassName(sun.azDeg)}`;
    q("#w3d-sun-note").textContent = sun.altDeg < 0
      ? "Below horizon (twilight)"
      : sun.altDeg < 14 ? "Golden-hour low sun" : `${st.dateStr} · NZ north-sky arc`;

    rafId = requestAnimationFrame(renderLoop);
  }

  function drawHud(scene, sun, mvp, w, h, dpr, now) {
    hudCtx.save();
    hudCtx.scale(dpr, dpr);
    hudCtx.clearRect(0, 0, w, h);
    const span = Math.max(1, scene.elevMax - scene.elevMin);

    // Compass badges
    const dirs = [
      { l: "N", p: [0, 0.04, -1.12], hi: true },
      { l: "S", p: [0, 0.04, 1.12], hi: false },
      { l: "E", p: [1.12, 0.04, 0], hi: false },
      { l: "W", p: [-1.12, 0.04, 0], hi: false },
    ];
    hudCtx.font = "bold 11px system-ui, sans-serif";
    hudCtx.textAlign = "center";
    hudCtx.textBaseline = "middle";
    for (const d of dirs) {
      const sc = project3D(mvp, d.p, w, h);
      if (!sc) continue;
      hudCtx.fillStyle = d.hi ? (st.shadeMode ? "#14b8a6" : "#f59e0b") : "rgba(226,232,240,0.65)";
      hudCtx.beginPath(); hudCtx.arc(sc.x, sc.y, 10, 0, Math.PI * 2); hudCtx.fill();
      hudCtx.fillStyle = "#0b1120";
      hudCtx.fillText(d.l, sc.x, sc.y + 0.5);
    }

    // North-sky solar arc & glowing sun orb
    const arcR = 1.46;
    hudCtx.strokeStyle = st.shadeMode ? "rgba(20,184,166,0.45)" : "rgba(251,191,36,0.55)";
    hudCtx.lineWidth = 1.5;
    hudCtx.setLineDash([4, 4]);
    hudCtx.beginPath();
    let started = false;
    for (let m = st.minTime; m <= st.maxTime; m += 20) {
      const s = sunVector(scene.bbox.cLat, scene.bbox.cLon, st.dateStr, m);
      if (s.altDeg < 1) { started = false; continue; }
      const sc = project3D(mvp, [s.dir[0] * arcR, Math.max(0.05, s.dir[1] * arcR), s.dir[2] * arcR], w, h);
      if (!sc) continue;
      if (!started) { hudCtx.moveTo(sc.x, sc.y); started = true; }
      else hudCtx.lineTo(sc.x, sc.y);
    }
    hudCtx.stroke();
    hudCtx.setLineDash([]);

    if (sun.altDeg > 0) {
      const sc = project3D(mvp, [sun.dir[0] * arcR, sun.dir[1] * arcR, sun.dir[2] * arcR], w, h);
      if (sc) {
        const g = hudCtx.createRadialGradient(sc.x, sc.y, 2, sc.x, sc.y, 22);
        g.addColorStop(0, "rgba(254,240,138,0.95)");
        g.addColorStop(0.45, "rgba(245,158,11,0.45)");
        g.addColorStop(1, "rgba(245,158,11,0)");
        hudCtx.fillStyle = g;
        hudCtx.beginPath(); hudCtx.arc(sc.x, sc.y, 22, 0, Math.PI * 2); hudCtx.fill();
        hudCtx.fillStyle = "#fef08a";
        hudCtx.beginPath(); hudCtx.arc(sc.x, sc.y, 6.5, 0, Math.PI * 2); hudCtx.fill();
      }
    }

    // Wind streamlines (if forecast wind exists)
    if (st.showWind && scene.wx && scene.wx.wind_from != null) {
      const toRad = ((scene.wx.wind_from + 180) % 360) * DEG;
      const wx = Math.sin(toRad), wz = -Math.cos(toRad);
      const phase = (now * 0.00055) % 1;
      hudCtx.strokeStyle = "rgba(125,211,252,0.45)";
      hudCtx.lineWidth = 1.5;
      for (let k = -2; k <= 2; k++) {
        const off = k * 0.36;
        const t0 = -0.85 + phase * 1.4, t1 = t0 + 0.34;
        const s0 = project3D(mvp, [wx * t0 - wz * off, 0.45, wz * t0 + wx * off], w, h);
        const s1 = project3D(mvp, [wx * t1 - wz * off, 0.45, wz * t1 + wx * off], w, h);
        if (s0 && s1) {
          hudCtx.beginPath(); hudCtx.moveTo(s0.x, s0.y); hudCtx.lineTo(s1.x, s1.y); hudCtx.stroke();
          const ang = Math.atan2(s1.y - s0.y, s1.x - s0.x);
          hudCtx.beginPath();
          hudCtx.moveTo(s1.x, s1.y);
          hudCtx.lineTo(s1.x - Math.cos(ang - 0.45) * 6, s1.y - Math.sin(ang - 0.45) * 6);
          hudCtx.moveTo(s1.x, s1.y);
          hudCtx.lineTo(s1.x - Math.cos(ang + 0.45) * 6, s1.y - Math.sin(ang + 0.45) * 6);
          hudCtx.stroke();
        }
      }
    }

    // Start, Peak & pulsing Hiker pins
    const ev = st.trailEval;
    if (ev.length) {
      function pin(pt, label) {
        const y = ((pt.elevM - scene.elevMin) / span) * scene.worldHeightScale * st.exag + 0.03;
        const sc = project3D(mvp, [(pt.u - 0.5) * 2, y, (pt.v - 0.5) * 2], w, h);
        if (!sc) return;
        hudCtx.font = "600 11px system-ui, sans-serif";
        const tw = hudCtx.measureText(label).width + 12;
        hudCtx.fillStyle = "rgba(15,23,42,0.82)";
        hudCtx.beginPath();
        if (hudCtx.roundRect) hudCtx.roundRect(sc.x - tw / 2, sc.y - 25, tw, 19, 6);
        else hudCtx.rect(sc.x - tw / 2, sc.y - 25, tw, 19);
        hudCtx.fill();
        hudCtx.fillStyle = "#fff";
        hudCtx.textAlign = "center";
        hudCtx.fillText(label, sc.x, sc.y - 15.5);
        hudCtx.beginPath(); hudCtx.arc(sc.x, sc.y, 3.8, 0, Math.PI * 2); hudCtx.fill();
      }
      pin(ev[0], "Start");
      let hi = ev[0];
      for (const p of ev) if (p.elevM > hi.elevM) hi = p;
      if (hi !== ev[0] && hi.elevM - ev[0].elevM > 15) pin(hi, `Peak ${Math.round(hi.elevM)}m`);

      const hIdx = Math.min(ev.length - 1, Math.max(0, Math.round(st.hikerT * (ev.length - 1))));
      const hp = ev[hIdx];
      const hy = ((hp.elevM - scene.elevMin) / span) * scene.worldHeightScale * st.exag + 0.028;
      const hsc = project3D(mvp, [(hp.u - 0.5) * 2, hy, (hp.v - 0.5) * 2], w, h);
      if (hsc) {
        const pulse = 7.5 + Math.sin(now * 0.006) * 3.5;
        hudCtx.strokeStyle = st.shadeMode ? "rgba(20,184,166,0.8)" : "rgba(250,204,21,0.9)";
        hudCtx.lineWidth = 2;
        hudCtx.beginPath(); hudCtx.arc(hsc.x, hsc.y, pulse, 0, Math.PI * 2); hudCtx.stroke();
        hudCtx.fillStyle = "#fff";
        hudCtx.beginPath(); hudCtx.arc(hsc.x, hsc.y, 5, 0, Math.PI * 2); hudCtx.fill();
        hudCtx.fillStyle = st.shadeMode ? "#0d9488" : "#d97706";
        hudCtx.beginPath(); hudCtx.arc(hsc.x, hsc.y, 3, 0, Math.PI * 2); hudCtx.fill();
      }
    }
    hudCtx.restore();
  }

  /* ---- DOM construction & event wiring ----------------------------------- */

  function ensureDialog() {
    if (dialog) return;
    dialog = document.getElementById("walk3d-dialog");
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.id = "walk3d-dialog";
      dialog.className = "walk3d-dialog";
      dialog.setAttribute("aria-labelledby", "w3d-title");
      document.body.appendChild(dialog);
    }
    dialog.innerHTML = `
      <div class="w3d-shell">
        <div class="w3d-head">
          <div class="w3d-title-wrap">
            <h2 id="w3d-title">3D Terrain Overview</h2>
            <span id="w3d-sub" class="w3d-sub">Loading terrain…</span>
          </div>
          <div class="w3d-head-actions">
            <button type="button" id="w3d-shade" class="w3d-chip">🦇 Shade Mode</button>
            <button type="button" id="w3d-fly" class="w3d-chip">🚁 Fly Walk</button>
            <button type="button" id="w3d-close" class="detail-close" aria-label="Close 3D view">×</button>
          </div>
        </div>

        <div class="w3d-body">
          <div class="w3d-main">
            <div id="w3d-stage" class="w3d-stage">
              <canvas id="w3d-gl"></canvas>
              <canvas id="w3d-hud"></canvas>
              <div id="w3d-loading" class="w3d-loading">
                <div class="w3d-spinner"></div>
                <span id="w3d-load-msg">Fetching AWS terrain &amp; satellite tiles…</span>
              </div>

              <div class="w3d-hud-tl">
                <div class="w3d-glass w3d-seg">
                  <button type="button" data-style="sat" class="active">🛰 Satellite</button>
                  <button type="button" data-style="topo">🗺 Topo</button>
                  <button type="button" data-style="solar">🔥 Solar</button>
                </div>
                <button type="button" id="w3d-wind-btn" class="w3d-glass w3d-mini active">🌬 Wind</button>
                <button type="button" id="w3d-reset" class="w3d-glass w3d-mini">⟲ Reset</button>
              </div>

              <div class="w3d-glass w3d-hud-tr">
                <div id="w3d-sun-angles" class="w3d-mono">—</div>
                <div id="w3d-sun-note" class="w3d-muted">—</div>
              </div>

              <div class="w3d-glass w3d-hud-bl">Drag to orbit · Scroll to zoom · Double-click to reset</div>
            </div>

            <div class="w3d-dock">
              <button type="button" id="w3d-play" class="w3d-play" title="Play/Pause solar day">▶</button>
              <div class="w3d-slider-wrap">
                <div class="w3d-slider-top">
                  <span>Sun time</span>
                  <output id="w3d-time-out" class="w3d-mono">11:00</output>
                </div>
                <input type="range" id="w3d-time" min="330" max="1260" step="5" value="660">
              </div>
              <label class="w3d-relief">
                <span>Relief</span>
                <input type="range" id="w3d-exag" min="1.0" max="2.4" step="0.1" value="1.5">
                <output id="w3d-exag-out" class="w3d-mono">1.5×</output>
              </label>
            </div>
          </div>

          <aside class="w3d-side">
            <div class="w3d-score-box">
              <div>
                <div id="w3d-score" class="w3d-score">—%</div>
                <div id="w3d-score-sub" class="w3d-sub">terrain sun</div>
              </div>
              <div id="w3d-elev-range" class="w3d-mono w3d-elev-chip">—</div>
            </div>

            <div class="w3d-card">
              <div class="w3d-card-head"><span>Track light breakdown</span></div>
              <div class="w3d-3bar">
                <i id="w3d-bar-sun" style="background:#f59e0b"></i>
                <i id="w3d-bar-bush" style="background:#22c55e"></i>
                <i id="w3d-bar-shade" style="background:#64748b"></i>
              </div>
              <div class="w3d-3legend">
                <span><i style="background:#f59e0b"></i>Sun <b id="w3d-pct-sun">0%</b></span>
                <span><i style="background:#22c55e"></i>Bush <b id="w3d-pct-bush">0%</b></span>
                <span><i style="background:#64748b"></i>Shade <b id="w3d-pct-shade">0%</b></span>
              </div>
            </div>

            <div class="w3d-card">
              <div class="w3d-card-head">
                <span>3D trail profile <small>(scrub hiker)</small></span>
                <span id="w3d-hiker-state" class="w3d-mono">—</span>
              </div>
              <canvas id="w3d-profile" class="w3d-chart"></canvas>
              <div class="w3d-card-foot">
                <span id="w3d-wind-status">—</span>
                <strong id="w3d-hiker-elev" class="w3d-mono">— m</strong>
              </div>
            </div>

            <div class="w3d-card">
              <div class="w3d-card-head">
                <span>360° horizon at hiker</span>
                <span id="w3d-day-hours" class="w3d-mono">— h sun</span>
              </div>
              <canvas id="w3d-skyline" class="w3d-chart"></canvas>
              <div class="w3d-compass-axis"><span>E</span><span>N (noon)</span><span>W</span><span>S</span></div>
            </div>
          </aside>
        </div>
      </div>
    `;

    q("#w3d-close").addEventListener("click", close);
    dialog.addEventListener("close", () => {
      st.playing = false;
      st.flyover = false;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    });
    dialog.addEventListener("click", (e) => { if (e.target === dialog) close(); });

    // Orbit, zoom & touch controls
    const stage = q("#w3d-stage");
    const pointers = new Map();
    let pinchDist = 0;
    stage.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      stage.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      st.flyover = false;
      q("#w3d-fly").classList.remove("active");
      q("#w3d-fly").textContent = "🚁 Fly Walk";
    });
    stage.addEventListener("pointermove", (e) => {
      if (!pointers.has(e.pointerId)) return;
      const prev = pointers.get(e.pointerId);
      const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) {
        st.targetYaw -= dx * 0.0075;
        st.targetPitch = Math.max(0.14, Math.min(1.42, st.targetPitch + dy * 0.0065));
      } else if (pointers.size === 2) {
        const pts = Array.from(pointers.values());
        const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        if (pinchDist > 0) {
          st.targetDist = Math.max(0.7, Math.min(2.6, st.targetDist * (pinchDist / Math.max(10, d))));
        }
        pinchDist = d;
      }
    });
    const dropPtr = (e) => { pointers.delete(e.pointerId); if (pointers.size < 2) pinchDist = 0; };
    stage.addEventListener("pointerup", dropPtr);
    stage.addEventListener("pointercancel", dropPtr);
    stage.addEventListener("wheel", (e) => {
      e.preventDefault();
      st.targetDist = Math.max(0.7, Math.min(2.6, st.targetDist + e.deltaY * 0.0012));
    }, { passive: false });
    stage.addEventListener("dblclick", resetCamera);

    q("#w3d-reset").addEventListener("click", resetCamera);
    q("#w3d-time").addEventListener("input", (e) => {
      st.minutes = Number(e.target.value);
      q("#w3d-time-out").textContent = fmtTime(st.minutes);
      rebuildTrail();
      if (st.onTimeChange) st.onTimeChange(st.minutes);
    });
    q("#w3d-play").addEventListener("click", (e) => {
      st.playing = !st.playing;
      e.currentTarget.textContent = st.playing ? "⏸" : "▶";
    });
    q("#w3d-exag").addEventListener("input", (e) => {
      st.exag = Number(e.target.value);
      q("#w3d-exag-out").textContent = `${st.exag.toFixed(1)}×`;
      rebuildTrail();
    });
    dialog.querySelectorAll("[data-style]").forEach((btn) => {
      btn.addEventListener("click", () => {
        st.style = btn.dataset.style;
        dialog.querySelectorAll("[data-style]").forEach((b) => b.classList.toggle("active", b === btn));
      });
    });
    q("#w3d-wind-btn").addEventListener("click", (e) => {
      st.showWind = !st.showWind;
      e.currentTarget.classList.toggle("active", st.showWind);
    });
    q("#w3d-shade").addEventListener("click", (e) => {
      st.shadeMode = !st.shadeMode;
      e.currentTarget.classList.toggle("active", st.shadeMode);
      dialog.classList.toggle("w3d-shade", st.shadeMode);
      rebuildTrail();
    });
    q("#w3d-fly").addEventListener("click", (e) => {
      st.flyover = !st.flyover;
      e.currentTarget.classList.toggle("active", st.flyover);
      e.currentTarget.textContent = st.flyover ? "⏹ Stop Fly" : "🚁 Fly Walk";
      if (!st.flyover) { st.targetLook = [0, 0.12, 0]; st.targetDist = 1.6; }
    });

    const prof = q("#w3d-profile");
    let scrubProf = false;
    const onScrub = (e) => {
      const r = prof.getBoundingClientRect();
      st.hikerT = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
      updateHikerUI();
    };
    prof.addEventListener("pointerdown", (e) => { scrubProf = true; onScrub(e); });
    window.addEventListener("pointermove", (e) => { if (scrubProf) onScrub(e); });
    window.addEventListener("pointerup", () => { scrubProf = false; });
  }

  function resetCamera() {
    st.flyover = false;
    q("#w3d-fly").classList.remove("active");
    q("#w3d-fly").textContent = "🚁 Fly Walk";
    st.targetYaw = -35 * DEG;
    st.targetPitch = 32 * DEG;
    st.targetDist = 1.6;
    st.targetLook = [0, 0.12, 0];
  }

  async function buildScene(detail, wx) {
    const cacheKey = `${detail.id}`;
    if (sceneCache.has(cacheKey)) {
      const cached = sceneCache.get(cacheKey);
      cached.wx = wx || cached.wx;
      return cached;
    }
    const bbox = computeWalkBBox(detail.points);
    const [dem, satCanvas] = await Promise.all([
      stitchDEM(bbox),
      stitchSatellite(bbox).catch(() => null),
    ]);
    const trackUV = resampleTrackUV(detail.points, bbox, 96);
    const spanMeters = bbox.spanKm * 1000;
    const worldHeightScale = Math.min(0.65, Math.max(0.06, (dem.elevMax - dem.elevMin) / (spanMeters * 0.5)));
    // Water plane at sea level (or lake floor when minimum terrain sits flat above sea level)
    const waterLevel = dem.elevMin <= 4 ? 1.5 : -999;

    const scene = {
      id: detail.id,
      bbox,
      spanMeters,
      worldHeightScale,
      elev: dem.elev,
      u16: dem.u16,
      elevMin: dem.elevMin,
      elevMax: dem.elevMax,
      realElevMax: dem.realElevMax,
      waterLevel,
      satCanvas,
      trackUV,
      canopyFrac: detail.canopy_frac || 0,
      wx: wx || null,
    };
    if (sceneCache.size >= WALK_CACHE_MAX) {
      sceneCache.delete(sceneCache.keys().next().value);
    }
    sceneCache.set(cacheKey, scene);
    return scene;
  }

  async function open({ detail, title, dateStr, minutes, shadeMode, wx, onTimeChange }) {
    if (!detail || !detail.points || detail.points.length < 2) return;
    ensureDialog();
    const token = ++openToken;

    st.dateStr = dateStr;
    st.minutes = minutes;
    st.shadeMode = !!shadeMode;
    st.playing = false;
    st.flyover = false;
    st.hikerT = 0.3;
    st.onTimeChange = onTimeChange || null;

    // Dynamic daylight range matching Sunward's Engine.daylightWindow
    const p0 = detail.points[0];
    if (typeof Engine !== "undefined" && Engine.daylightWindow) {
      const w = Engine.daylightWindow(p0.lat, p0.lon, dateStr);
      const toMin = (ms) => {
        const hhmm = SunMath.isoNZ(ms).slice(11, 16).split(":").map(Number);
        return hhmm[0] * 60 + hhmm[1];
      };
      st.minTime = Math.max(240, toMin(w.startMs));
      st.maxTime = Math.min(1380, toMin(w.endMs));
    } else {
      st.minTime = 330;
      st.maxTime = 1260;
    }
    st.minutes = Math.max(st.minTime, Math.min(st.maxTime, minutes));

    q("#w3d-title").textContent = title || detail.name || "3D Terrain Overview";
    q("#w3d-sub").textContent = [detail.region, detail.difficulty, detail.length_m >= 1000
      ? `${(detail.length_m / 1000).toFixed(1)} km` : detail.length_m ? `${Math.round(detail.length_m)} m` : null]
      .filter(Boolean).join(" · ");
    q("#w3d-time").min = st.minTime;
    q("#w3d-time").max = st.maxTime;
    q("#w3d-time").value = Math.round(st.minutes);
    q("#w3d-time-out").textContent = fmtTime(st.minutes);
    q("#w3d-play").textContent = "▶";
    q("#w3d-fly").classList.remove("active");
    q("#w3d-fly").textContent = "🚁 Fly Walk";
    q("#w3d-shade").classList.toggle("active", st.shadeMode);
    dialog.classList.toggle("w3d-shade", st.shadeMode);
    q("#w3d-loading").hidden = false;
    q("#w3d-load-msg").textContent = "Fetching AWS terrain & satellite tiles…";
    q("#w3d-wind-btn").hidden = !(wx && wx.wind_from != null);

    if (!dialog.open) dialog.showModal();
    if (!initWebGL()) {
      q("#w3d-load-msg").textContent = "WebGL is not available in this browser.";
      return;
    }

    resetCamera();
    st.yaw = st.targetYaw;
    st.pitch = st.targetPitch;
    st.dist = st.targetDist;
    st.look = st.targetLook.slice();

    try {
      const scene = await buildScene(detail, wx);
      if (token !== openToken || !dialog.open) return;
      st.scene = scene;
      // If satellite tiles failed (e.g. offline/CORS), smoothly fall back to Topo
      if (!scene.satCanvas && st.style === "sat") {
        st.style = "topo";
        dialog.querySelectorAll("[data-style]").forEach((b) =>
          b.classList.toggle("active", b.dataset.style === "topo"));
      }
      q("#w3d-elev-range").textContent = `${Math.max(0, Math.round(scene.elevMin))}–${Math.round(scene.realElevMax)} m`;
      uploadSceneToGPU(scene);
      rebuildTrail();
      q("#w3d-loading").hidden = true;
      if (!rafId) rafId = requestAnimationFrame(renderLoop);
    } catch (err) {
      if (token !== openToken) return;
      q("#w3d-load-msg").textContent = err.message || "Could not load 3D terrain.";
    }
  }

  function close() {
    if (dialog && dialog.open) dialog.close();
  }

  root.Walk3D = { open, close };
})(typeof window !== "undefined" ? window : this);
