import * as THREE from 'three';
import { assembly, RAIL_Z } from './model.js';

function skyline(scene, random) {
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  const sky = ctx.createLinearGradient(0, 0, 0, 405);
  sky.addColorStop(0, '#477fb3');
  sky.addColorStop(0.7, '#8ec4ed');
  sky.addColorStop(1, '#deecf0');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 2048, 512);
  for (const [color, height] of [['#adc5d5', 46], ['#94afbc', 30], ['#86a8a5', 15]]) {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let x = 0; x <= 2048; x += 4) {
      const ridge = 0.65 + 0.27 * Math.sin(x * Math.PI / 128) + 0.16 * Math.cos(x * Math.PI / 32);
      ctx.lineTo(x, 408 - height * ridge - random() * 6);
    }
    ctx.lineTo(2048, 512);
    ctx.lineTo(0, 512);
    ctx.fill();
  }
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const dome = new THREE.Mesh(new THREE.CylinderGeometry(450, 450, 640, 48, 1, true),
    new THREE.MeshBasicMaterial({ map, side: THREE.BackSide, fog: false, toneMapped: false, depthWrite: false }));
  dome.position.y = 192;
  dome.renderOrder = -1;
  scene.add(dome);
}

export function buildLandscape(scene, random) {
  skyline(scene, random);
  const verge = assembly();
  for (const side of [-1, 1]) {
    for (let i = 0; i < 42; i++) {
      const x = -100 + i * 4.7 + random() * 3;
      const z = side * (26 + random() * 38);
      const h = 3 + random() * 5;
      verge.box(0x685a47, x, 1, z, 0.3, 2, 0.3);
      const leaf = i % 2 ? 0x476955 : 0x607957;
      verge.add(new THREE.ConeGeometry(h * 0.31, h * 0.68, 7), leaf, x, 1 + h * 0.34, z);
      verge.add(new THREE.ConeGeometry(h * 0.23, h * 0.72, 7), leaf, x, 1 + h * 0.64, z);
    }
    for (let i = 0; i < 5; i++) {
      const h = 4 + random() * 4;
      const x = -82 + i * 37;
      verge.box(0xb7c2c4, x, h / 2, side * 72, 26, h, 18);
      verge.box(0x506980, x, h - 2, side * 62.9, 23, 1.4, 0.3);
      verge.box(0x8d9eab, x, h, side * 72, 27, 0.5, 19);
    }
  }
  const scenery = new THREE.InstancedMesh(verge.geometry(), new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true }), 4);
  const matrix = new THREE.Matrix4();
  for (let i = 0; i < 4; i++) scenery.setMatrixAt(i, matrix.makeTranslation((i - 1) * 200, 0, 0));
  scene.add(scenery);

  const pole = assembly();
  const zinc = 0x667787;
  pole.box(zinc, 0, 3.85, -3.65, 0.19, 7.7, 0.21);
  pole.box(0xa8abaa, 0, 0.42, -3.65, 0.52, 0.84, 0.52);
  pole.box(zinc, 0, 7.31, -1.62, 0.11, 0.11, 4.1);
  pole.add(new THREE.BoxGeometry(0.08, 0.08, 3.8).rotateX(-0.44), zinc, 0, 6.48, -1.95);
  pole.box(zinc, 0, 6.88, 0, 0.037, 0.87, 0.037);
  pole.box(0xe8ab36, 0, 1.51, -3.65, 0.21, 0.3, 0.23);
  for (const y of [6.45, 7.23]) pole.box(0x474e53, 25, y, 0, 50, 0.031, 0.031);
  for (let i = 1; i < 5; i++) pole.box(zinc, i * 10, 6.84, 0, 0.016, 0.78, 0.016);
  const masts = new THREE.InstancedMesh(pole.geometry(), new THREE.MeshLambertMaterial({ vertexColors: true }), 13);
  for (let i = 0; i < 13; i++) masts.setMatrixAt(i, matrix.makeTranslation(-300 + i * 50, 0, 0));
  scene.add(masts);

  const clamps = assembly();
  for (const z of [-RAIL_Z, RAIL_Z]) {
    clamps.box(0x424d53, 0, 0.161, z, 0.21, 0.022, 0.34);
    for (const side of [-1, 1]) clamps.box(0x956544, 0, 0.192, z + side * 0.092, 0.11, 0.055, 0.072);
  }
  const fasteners = new THREE.InstancedMesh(clamps.geometry(), new THREE.MeshLambertMaterial({ vertexColors: true }), 64);
  for (let i = 0; i < 64; i++) fasteners.setMatrixAt(i, matrix.makeTranslation(i - 40, 0, 0));
  scene.add(fasteners);

  const signs = Array.from({ length: 3 }, () => {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 192;
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(0.72, 1.08), new THREE.MeshBasicMaterial({ map, side: THREE.DoubleSide }));
    sign.position.set(0, 0.54, -2.65);
    sign.rotation.y = -0.74;
    scene.add(sign);
    return sign;
  });
  return (distance, detail) => {
    scenery.position.x = -(distance % 200);
    masts.position.x = -(distance % 50);
    fasteners.position.x = -(distance % 1);
    fasteners.visible = detail;
    signs.forEach((sign, i) => {
      const index = Math.floor(distance / 100) + i - 1;
      sign.position.x = index * 100 - distance;
      sign.visible = index >= 0;
      if (sign.userData.index === index) return;
      sign.userData.index = index;
      const map = sign.material.map;
      const ctx = map.image.getContext('2d');
      ctx.fillStyle = '#f5f5ed';
      ctx.fillRect(0, 0, 128, 192);
      ctx.fillStyle = '#183345';
      ctx.fillRect(0, 134, 128, 58);
      ctx.font = 'bold 58px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText((index / 10).toFixed(1), 64, 91, 118);
      ctx.font = 'bold 38px sans-serif';
      ctx.fillStyle = 'white';
      ctx.fillText('km', 64, 177);
      map.needsUpdate = true;
    });
  };
}
