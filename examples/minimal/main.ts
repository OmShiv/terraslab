import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { TerrainEngine } from "terraslab/wasm";
import { ReliefSlab } from "terraslab/three";
import { ElevationProfileCanvas } from "terraslab/profile";

/**
 * Minimal plug-and-play example: drops a 3D flat-Earth topography + translucent
 * ocean cutaway slab and 2D peak-to-trench cross-section widget into any Three.js app.
 */
export async function mountEarthSlab(
  canvas: HTMLCanvasElement,
  profileCanvas: HTMLCanvasElement,
  demImg: HTMLImageElement,
  satelliteTex: THREE.Texture,
  bathymetryTex: THREE.Texture
) {
  const engine = await TerrainEngine.load();

  // Decode Terrarium PNG image into float32 meters inside Rust WASM
  const off = document.createElement("canvas");
  off.width = demImg.naturalWidth;
  off.height = demImg.naturalHeight;
  const ctx = off.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(demImg, 0, 0);
  const elevMeters = engine.ingestTerrariumRGBA(off.width, off.height, ctx.getImageData(0, 0, off.width, off.height).data);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setSize(window.innerWidth, window.innerHeight);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.2, 2400);
  camera.position.set(58, 162, 278);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.56;

  // 1. Add 3D Relief Slab + Geological Cutaway + Physical Translucent Ocean Volume
  const slab = new ReliefSlab({
    engine,
    elevationMeters: elevMeters,
    satelliteTexture: satelliteTex,
    bathymetryTexture: bathymetryTex,
    exaggeration: 48,
    waterEnabled: true,
    waterOpacity: 0.74,
  });
  scene.add(slab.group);

  // 2. Render 2D Sideways Peak-to-Trench Cross-Section Envelope
  const profile = new ElevationProfileCanvas(profileCanvas, engine);
  profile.render({ u0: 0, v0: 0, u1: 1, v1: 1, label: "Global Peak & Trench Envelope" }, 0);

  function frame(now: number) {
    requestAnimationFrame(frame);
    controls.update();
    slab.update(now * 0.001);
    renderer.render(scene, camera);
  }
  requestAnimationFrame(frame);
  return { engine, slab, profile };
}
