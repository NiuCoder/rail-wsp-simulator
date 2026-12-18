import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { AXLE_OFFSETS_M } from '../physics.mjs';

export const RAIL_Z = 0.7175;
export const RAIL_TOP = 0.32;
export const WHEEL_RADIUS = 0.42;
export const AXLE_HEIGHT = RAIL_TOP + WHEEL_RADIUS;

// Bake fixed parts into one vertex-coloured buffer per moving assembly.
export function assembly() {
  const parts = [];
  function add(shape, color, x, y, z, rotation = 0) {
    const geometry = shape.index ? shape.toNonIndexed() : shape;
    geometry.deleteAttribute('uv');
    geometry.rotateZ(rotation);
    geometry.translate(x, y, z);
    const tint = new THREE.Color(color);
    const rgb = new Float32Array(geometry.attributes.position.count * 3);
    for (let i = 0; i < rgb.length; i += 3) tint.toArray(rgb, i);
    geometry.setAttribute('color', new THREE.BufferAttribute(rgb, 3));
    parts.push(geometry);
  }
  function box(color, x, y, z, w, h, d, angle = 0, radius = 0) {
    add(radius ? new RoundedBoxGeometry(w, h, d, 1, radius) : new THREE.BoxGeometry(w, h, d), color, x, y, z, angle);
  }
  function geometry() {
    return mergeGeometries(parts);
  }
  return { add, box, geometry };
}

const ink = 0x192c40;
const paint = 0xe5edf4;
const blue = 0x0961b3;
const alloy = 0x98abbc;
const iron = 0x364755;
const gold = 0xffaf32;

function buildBody() {
  const body = assembly();
  const glass = assembly();
  const { box } = body;
  box(paint, -8.85, 2.87, 0, 21.4, 3.02, 2.94, 0, 0.33);
  box(ink, -8.95, 1.42, 0, 20.75, 0.24, 2.76, 0, 0.09);
  // Raked cab with a wrap-around visor and separate light surrounds.
  box(paint, 1.65, 2.24, 0, 2.64, 1.76, 2.93, 0, 0.32);
  box(paint, 1.52, 3.12, 0, 2.05, 2.28, 2.9, 0.49, 0.29);
  glass.box(ink, 2.51, 3.47, 0, 0.16, 1.37, 2.72, 0.49, 0.08);
  box(iron, 2.59, 3.51, 0, 0.04, 1.32, 0.045, 0.49);
  box(blue, 2.95, 2.41, 0, 0.05, 0.43, 2.53);
  box(ink, 2.9, 1.76, 0, 0.15, 0.42, 2.5, 0, 0.07);
  box(iron, 3.03, 1.49, 0, 0.34, 0.36, 0.72);
  for (const side of [-1, 1]) {
    box(ink, 2.99, 2.41, side * 0.84, 0.08, 0.31, 0.72, 0, 0.04);
    box(0xfffbe3, 3.04, 2.43, side * 0.84, 0.04, 0.105, 0.54);
    box(gold, 3.04, 2.31, side * 1.04, 0.04, 0.055, 0.15);
    body.add(new THREE.BoxGeometry(0.045, 0.042, 0.89).rotateY(side * 0.26), ink, 2.8, 3.19, side * 0.64, 0.49);
    box(blue, -8.32, 2.41, side * 1.473, 21.88, 0.43, 0.032);
    box(0x34b4db, -8.34, 2.11, side * 1.474, 21.85, 0.065, 0.032);
    box(ink, -8.76, 3.34, side * 1.471, 20.91, 1.04, 0.028);
    for (const x of [1.04, -2.55, -4.3, -6.05, -7.8, -9.55, -11.3, -13.05, -14.8, -18.32]) {
      glass.box(0x264767, x, 3.34, side * 1.492, 1.49, 0.87, 0.035);
    }
    for (const x of [-0.76, -16.57]) {
      box(ink, x, 2.73, side * 1.502, 1.53, 2.55, 0.032);
      for (const leaf of [-0.37, 0.37]) {
        box(blue, x + leaf, 2.73, side * 1.523, 0.714, 2.47, 0.036);
        glass.box(ink, x + leaf, 3.26, side * 1.55, 0.52, 1.06, 0.03);
      }
      box(gold, x, 1.47, side * 1.52, 1.55, 0.06, 0.1);
    }
    for (const x of [-5, -12.5]) {
      if (side === 1) box(alloy, x, 4.51, 0, 3.5, 0.38, 1.93, 0, 0.14);
      for (let i = -4; i <= 4; i++) box(iron, x + i * 0.31, 4.7, side * 0.43, 0.2, 0.02, 0.68);
    }
    box(iron, -8.66, 4.53, side * 0.48, 2.65, 0.18, 0.14);
    box(0xb33920, -8.71, 5.05, side * 0.42, 1.77, 0.09, 0.09, 0.56);
    box(iron, -8.66, 5.96, side * 0.42, 1.69, 0.08, 0.08, -0.56);
  }
  box(ink, -9.38, 6.39, 0, 0.23, 0.07, 1.89);
  const shell = new THREE.Mesh(body.geometry(), new THREE.MeshPhongMaterial({ vertexColors: true, shininess: 28 }));
  // Static sky/ground reflection, no render-to-texture pass.
  const faces = ['#82aeca', '#82aeca', '#e4f6ff', '#34474a', '#9cc5dd', '#9cc5dd'].map(color => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createLinearGradient(0, 0, 0, 32);
    gradient.addColorStop(0, color);
    gradient.addColorStop(0.49, '#d3e8f5');
    gradient.addColorStop(0.51, '#526964');
    gradient.addColorStop(1, '#213035');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 32, 32);
    return canvas;
  });
  const sky = new THREE.CubeTexture(faces);
  sky.colorSpace = THREE.SRGBColorSpace;
  sky.needsUpdate = true;
  const windows = new THREE.Mesh(glass.geometry(), new THREE.MeshPhongMaterial({
    vertexColors: true, envMap: sky, combine: THREE.MixOperation, reflectivity: 0.25,
  }));
  return [shell, windows];
}

function wheelGeometry(cutaway) {
  const wheel = assembly();
  const disk = (r, thickness, z, color) => wheel.add(
    new THREE.CylinderGeometry(r, r, thickness, 32).rotateX(Math.PI / 2), color, 0, 0, z);
  disk(0.087, cutaway ? 0.92 : 2.36, 0, alloy);
  for (const side of [-1, 1]) {
    disk(0.293, 0.065, side * 0.39, 0xc3cbd0);
    disk(0.178, 0.078, side * 0.39, iron);
    if (cutaway) {
      wheel.box(gold, 0.22, 0, side * 0.43, 0.12, 0.036, 0.022);
      for (let i = 0; i < 8; i++) {
        const a = i * Math.PI / 4;
        wheel.box(0x76818c, Math.cos(a) * 0.133, Math.sin(a) * 0.133, side * 0.44, 0.032, 0.032, 0.028, a);
      }
      continue;
    }
    disk(WHEEL_RADIUS, 0.132, side * RAIL_Z, alloy);
    disk(0.36, 0.15, side * RAIL_Z, iron);
    disk(0.15, 0.21, side * RAIL_Z, alloy);
    wheel.box(gold, 0.25, 0, side * 0.8, 0.28, 0.055, 0.02);
    wheel.box(gold, 0.36, -0.04, side * 0.8, 0.042, 0.095, 0.02, -0.5);
  }
  return wheel.geometry();
}

export function buildTrain() {
  const train = new THREE.Group();
  const body = buildBody();
  const frame = assembly();
  for (const center of [-1.25, -16.25]) {
    frame.box(iron, center, 1.14, 0, 3.65, 0.19, 2.17);
    for (const side of [-1, 1]) {
      frame.box(iron, center, 0.91, side * 1.05, 1.6, 0.29, 0.19);
      frame.add(new THREE.CylinderGeometry(0.29, 0.29, 0.24, 16), ink, center, 1.28, side * 1.03);
    }
  }
  for (const x of [-5.1, -8.8, -12.5]) frame.box(iron, x, 1.02, 0, 3.41, 0.63, 2.18);
  const geometry = wheelGeometry(false);
  const exposedDiscs = wheelGeometry(true);
  const brakes = assembly();
  const rims = assembly();
  const wheelsets = AXLE_OFFSETS_M.map(offset => {
    for (const side of [-1, 1]) {
      rims.add(new THREE.TorusGeometry(WHEEL_RADIUS - 0.021, 0.021, 6, 32), alloy, -offset, AXLE_HEIGHT, side * RAIL_Z);
      frame.box(iron, -offset, AXLE_HEIGHT, side * 1.08, 0.32, 0.3, 0.26);
      frame.add(new THREE.CylinderGeometry(0.11, 0.11, 0.06, 12).rotateX(Math.PI / 2), alloy, -offset, AXLE_HEIGHT, side * 1.22);
      for (let i = 0; i < 4; i++) {
        frame.add(new THREE.CylinderGeometry(0.115, 0.115, 0.043, 10), alloy, -offset, 0.92 + 0.059 * i, side * 1.09);
      }
      brakes.box(0xe26f21, -offset - 0.24, 0.86, side * 0.39, 0.2, 0.25, 0.18);
      brakes.box(iron, -offset - 0.36, 0.91, side * 0.39, 0.13, 0.32, 0.21);
    }
    const wheel = new THREE.Mesh(geometry, new THREE.MeshPhongMaterial({ vertexColors: true, shininess: 55 }));
    wheel.position.set(-offset, AXLE_HEIGHT, 0);
    train.add(wheel);
    return wheel;
  });
  const chassis = new THREE.Mesh(frame.geometry(), new THREE.MeshPhongMaterial({ vertexColors: true }));
  const calipers = new THREE.Mesh(brakes.geometry(), new THREE.MeshPhongMaterial({ vertexColors: true }));
  const outlines = new THREE.Mesh(rims.geometry(), new THREE.MeshBasicMaterial({
    vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false,
  }));
  outlines.visible = false;
  train.add(...body, chassis, calipers, outlines);
  body[0].castShadow = chassis.castShadow = true;
  function setXray(enabled) {
    outlines.visible = enabled;
    for (const wheel of wheelsets) wheel.geometry = enabled ? exposedDiscs : geometry;
    for (const mesh of [...body, chassis]) {
      mesh.material.transparent = enabled;
      mesh.material.depthWrite = !enabled;
      mesh.material.opacity = enabled ? 0.14 : 1;
      mesh.material.needsUpdate = true;
    }
    body[0].castShadow = chassis.castShadow = !enabled;
  }
  return { train, wheelsets, setXray };
}
