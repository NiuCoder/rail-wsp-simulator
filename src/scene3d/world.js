import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { buildTrain, RAIL_TOP, RAIL_Z } from './model.js';
import { buildLandscape } from './landscape.js';
export { WHEEL_RADIUS, AXLE_HEIGHT } from './model.js';

export const TAG_HEIGHT = 1.42;

const SLEEPER_SPACING = 1;
const SLEEPER_COUNT = 340;
const GROUND_TILE = 8;
const BALLAST_TILE = 1.6;
const STATE_EMISSIVE = { rolling: 0x000000, sliding: 0x8a4a08, locked: 0xa01408, spinning: 0x0f4c85 };
// The 3D view shares the CPU with the simulation service, so a sustained slow frame rate
// steps resolution and shadows down instead of starving the 1 ms simulation loop.
const QUALITY_LEVELS = [
  { ratio: 2, shadows: true, label: '高' },
  { ratio: 1.5, shadows: true, label: '中' },
  { ratio: 1, shadows: true, label: '标准' },
  { ratio: 1, shadows: false, label: '无阴影' },
  { ratio: 0.75, shadows: false, label: '省电' },
];

export const CAMERA_PRESETS = {
  chase: { position: [14, 7.4, 22], target: [-6.2, 2.2, 0] },
  side: { position: [-8.8, 3.2, 35], target: [-8.8, 2.1, 0] },
  top: { position: [-8.8, 38, 0.01], target: [-8.8, 0, 0] },
  bogie: { position: [-1.25, 1.34, 7.2], target: [-1.25, 0.7, 0] },
  rear: { position: [-16.25, 1.34, 7.2], target: [-16.25, 0.7, 0] },
  cab: { position: [3.18, 3.4, 0.7], target: [40, 2.6, 0.2] },
};

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function noiseTexture({ size = 256, base, spread, seed = 1, repeat = [1, 1] }) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  const image = context.createImageData(size, size);
  const random = seededRandom(seed);
  for (let i = 0; i < size * size; i += 1) {
    const delta = (random() - 0.5) * spread;
    image.data[i * 4] = Math.max(0, Math.min(255, base[0] + delta));
    image.data[i * 4 + 1] = Math.max(0, Math.min(255, base[1] + delta));
    image.data[i * 4 + 2] = Math.max(0, Math.min(255, base[2] + delta));
    image.data[i * 4 + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeat[0], repeat[1]);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

function zoneMaterial() {
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 128;
  const context = canvas.getContext('2d');
  context.fillStyle = 'rgba(255,255,255,0.29)';
  context.fillRect(0, 0, 4, 128);
  context.fillStyle = 'white';
  for (const y of [0, 36, 90, 126]) context.fillRect(0, y, 4, 2);
  return new THREE.MeshPhongMaterial({
    map: new THREE.CanvasTexture(canvas), shininess: 95, specular: 0xcee8ff,
    transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true,
  });
}

export function createWorld(canvas, invalidate) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.shadowMap.enabled = true;
  // Only the fixed chassis and body cast shadows in train-relative space.
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x9db4c4);
  scene.fog = new THREE.Fog(0xc6d9de, 55, 270);

  const camera = new THREE.PerspectiveCamera(42, 1, 0.3, 700);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.minDistance = 2.5;
  controls.maxDistance = 140;

  scene.add(new THREE.HemisphereLight(0xe6eff5, 0x918b80, 1.65));
  const sun = new THREE.DirectionalLight(0xfff1d6, 2.3);
  sun.position.set(26, 42, 22);
  sun.target.position.set(-9, 0, 0);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -30;
  sun.shadow.camera.right = 30;
  sun.shadow.camera.top = 24;
  sun.shadow.camera.bottom = -24;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 160;
  sun.shadow.bias = -0.0006;
  scene.add(sun, sun.target);

  // Start at 1x and raise resolution only after sustained fast frames.
  let quality = 2;
  let qualityCeiling = 0;
  let frameCount = 0;
  let frameTotal = 0;
  let fastFrames = 0;
  let lastUpgradeAt = -Infinity;
  let transition = null;
  let lastRenderAt = performance.now();

  function applyQuality() {
    const level = QUALITY_LEVELS[quality];
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, level.ratio));
    sun.castShadow = level.shadows;
    renderer.shadowMap.needsUpdate = level.shadows;
    resize();
  }

  function adaptQuality(frameMs, now) {
    // A single fast frame should not erase a sustained overload.
    frameTotal += frameMs;
    frameCount++;
    if (frameCount < 30) return;
    const average = frameTotal / frameCount;
    frameCount = frameTotal = 0;
    fastFrames = average < 20 ? fastFrames + 30 : 0;
    if (average > 34 && quality < QUALITY_LEVELS.length - 1) {
      // Downgrading right after an upgrade means the higher level does not hold here.
      if (now - lastUpgradeAt < 8000) qualityCeiling = quality + 1;
      quality += 1;
      applyQuality();
    } else if (fastFrames >= 600 && quality > qualityCeiling) {
      quality -= 1;
      fastFrames = 0;
      lastUpgradeAt = now;
      applyQuality();
    }
  }

  const groundTexture = noiseTexture({ base: [114, 135, 89], spread: 58, seed: 7, repeat: [900 / GROUND_TILE, 75] });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(900, 600), new THREE.MeshLambertMaterial({ map: groundTexture }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  const ballastTexture = noiseTexture({ base: [128, 124, 118], spread: 122, seed: 21, repeat: [900 / BALLAST_TILE, 3] });
  const ballast = new THREE.Mesh(new THREE.PlaneGeometry(900, 4.6), new THREE.MeshLambertMaterial({ map: ballastTexture }));
  ballast.rotation.x = -Math.PI / 2;
  ballast.position.y = 0.05;
  ballast.receiveShadow = true;
  scene.add(ballast);

  const railMaterial = new THREE.MeshStandardMaterial({ color: 0x8d959c, roughness: 0.32, metalness: 0.34 });
  for (const z of [-RAIL_Z, RAIL_Z]) {
    const rail = new THREE.Mesh(new THREE.BoxGeometry(900, RAIL_TOP - 0.15, 0.07), railMaterial);
    rail.position.set(0, 0.15 + (RAIL_TOP - 0.15) / 2, z);

    rail.receiveShadow = true;
    scene.add(rail);
  }

  const sleeperGroup = new THREE.Group();
  const sleepers = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 0.1, 2.6),
    new THREE.MeshStandardMaterial({ color: 0x6d655c, roughness: 0.95 }),
    SLEEPER_COUNT,
  );
  sleepers.receiveShadow = true;
  sleeperGroup.add(sleepers);
  scene.add(sleeperGroup);
  const dummy = new THREE.Object3D();
  let lastSmear = -1;
  const layoutSleepers = (length) => {
    for (let i = 0; i < SLEEPER_COUNT; i += 1) {
      dummy.position.set(-170 + i * SLEEPER_SPACING, 0.1, 0);
      dummy.scale.set(length, 1, 1);
      dummy.updateMatrix();
      sleepers.setMatrixAt(i, dummy.matrix);
    }
    sleepers.instanceMatrix.needsUpdate = true;
  };

  const landscape = buildLandscape(scene, seededRandom(41));
  const { train, wheelsets, setXray: showCutaway } = buildTrain();
  scene.add(train);
  const contacts = new THREE.InstancedMesh(new THREE.BoxGeometry(0.43, 0.043, 0.24),
    new THREE.MeshBasicMaterial({ toneMapped: false }), 8);
  contacts.frustumCulled = false;
  scene.add(contacts);
  const indicators = { rolling: 0x26caac, sliding: 0xffa329, locked: 0xff3425, spinning: 0x309bff };
  // Up to four boundary points per zone, including both colour thresholds.
  const zones = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 3.4).rotateX(-Math.PI / 2), zoneMaterial(), 33 * 4);
  zones.frustumCulled = false;
  zones.renderOrder = 2;
  scene.add(zones);
  const tint = new THREE.Color();
  let currentDistance = 0;

  function addZone(start, end, color) {
    const from = start - currentDistance;
    const to = end - currentDistance;
    if (to < -270 || from > 270) return;
    dummy.position.set((from + to) / 2, RAIL_TOP + 0.006, 0);
    dummy.scale.set(to - from, 1, 1);
    dummy.updateMatrix();
    zones.setMatrixAt(zones.count, dummy.matrix);
    zones.setColorAt(zones.count++, tint.set(color));
  }

  function update({ distance, speed, angles }, { axles }, inspecting, bands) {
    currentDistance = distance;
    groundTexture.offset.x = (distance / GROUND_TILE) % 1;
    ballastTexture.offset.x = (distance / BALLAST_TILE) % 1;
    sleeperGroup.position.x = -(distance % SLEEPER_SPACING);
    landscape(distance, quality < 4 || inspecting);
    // Stretch sleepers with speed so fast motion reads as blur instead of strobing.
    const smear = 0.26 + Math.min(0.37, Math.abs(speed) * 0.013);
    if (Math.abs(smear - lastSmear) > 0.04) {
      lastSmear = smear;
      layoutSleepers(smear);
    }
    contacts.count = 0;
    for (let i = 0; i < wheelsets.length; i++) {
      const wheel = wheelsets[i];
      const { state } = axles[i];
      wheel.rotation.z = angles[i];
      wheel.material.emissive.setHex(STATE_EMISSIVE[state] ?? 0);
      if (inspecting || state !== 'rolling') {
        tint.setHex(indicators[state]);
        for (const side of [-1, 1]) {
          contacts.setMatrixAt(contacts.count, dummy.matrix.makeTranslation(wheel.position.x, RAIL_TOP + 0.026, side * RAIL_Z));
          contacts.setColorAt(contacts.count++, tint);
        }
      }
    }
    contacts.visible = contacts.count > 0;
    if (contacts.visible) {
      contacts.instanceMatrix.needsUpdate = contacts.instanceColor.needsUpdate = true;
    }
    zones.count = 0;
    for (const zone of bands) addZone(zone.start, zone.end, zone.color);
    zones.visible = zones.count > 0;
    if (zones.visible) {
      zones.instanceMatrix.needsUpdate = zones.instanceColor.needsUpdate = true;
    }
  }

  function render(now, advancing) {
    const frameMs = now - lastRenderAt;
    lastRenderAt = now;
    if (advancing && frameMs > 0 && frameMs < 250) adaptQuality(frameMs, now);
    if (transition) {
      const t = THREE.MathUtils.smoothstep(now - transition.start, 0, 560);
      camera.position.lerpVectors(transition.from, transition.to, t);
      // Swing outside the body when entering or leaving the cab.
      if (transition.viaCab) camera.position.z += 32 * t * (1 - t);
      controls.target.lerpVectors(transition.focus, transition.target, t);
      if (t === 1) transition = null;
      else invalidate();
    }
    controls.update();
    renderer.render(scene, camera);
  }

  function setCamera(name, animate = true) {
    const preset = CAMERA_PRESETS[name] || CAMERA_PRESETS.chase;
    if (animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      transition = {
        viaCab: name === 'cab' || controls.target.x > 10,
        start: performance.now(), from: camera.position.clone(), focus: controls.target.clone(),
        to: new THREE.Vector3(...preset.position), target: new THREE.Vector3(...preset.target),
      };
    } else {
      transition = null;
      camera.position.set(...preset.position);
      controls.target.set(...preset.target);
      controls.update();
    }
    invalidate();
  }

  controls.addEventListener('start', () => { transition = null; });
  controls.addEventListener('change', invalidate);
  let width, height;
  function resize() {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.zoom = Math.min(1.46, camera.aspect * 1.08);
    camera.updateProjectionMatrix();
    invalidate();
  }

  const projected = new THREE.Vector3();
  function project(x, y, z) {
    projected.set(x, y, z).project(camera);
    return {
      x: (projected.x * 0.5 + 0.5) * width,
      y: (-projected.y * 0.5 + 0.5) * height,
      visible: projected.z > -1 && projected.z < 1,
    };
  }

  const listeners = new Set();
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const trackPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -RAIL_TOP);
  const hit = new THREE.Vector3();
  let press = null;
  canvas.addEventListener('pointerdown', (event) => { press = { x: event.clientX, y: event.clientY }; });
  canvas.addEventListener('pointerup', (event) => {
    if (!press) return;
    const moved = Math.hypot(event.clientX - press.x, event.clientY - press.y);
    press = null;
    if (moved > 5) return;
    const rect = canvas.getBoundingClientRect();
    pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(pointer, camera);
    if (raycaster.ray.intersectPlane(trackPlane, hit)) {
      const position = hit.x + currentDistance;
      listeners.forEach((listener) => listener(position));
    }
  });

  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  applyQuality();
  setCamera('chase', false);

  return {
    update,
    render,
    setCamera,
    setXray(enabled) {
      showCutaway(enabled);
      renderer.shadowMap.needsUpdate = true;
      invalidate();
    },
    project,
    quality: () => ({ index: quality, label: QUALITY_LEVELS[quality].label, ratio: renderer.getPixelRatio(), shadows: sun.castShadow }),
    onTrackClick(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
