import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import './style.css';
import { BallManager } from './ball-manager';
import { CameraController } from './camera-controller';
import { DropManager } from './drop-manager';
import { EnvironmentManager, type SceneMode } from './environment-manager';
import { LiquidPoolManager } from './liquid-pool-manager';
import { createPhysicsWorld } from './physics';
import { RainController } from './rain-controller';
import { createScene } from './scene';

const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <main class="stage">
    <div class="panel">
      <p class="eyebrow">Rapier × Three.js</p>
      <h1>Water Drop</h1>
      <p class="hint">左鍵點擊生成水滴。右鍵拖曳旋轉鏡頭，滾輪縮放；手機使用點擊與雙指操作。</p>
      <div class="controls">
        <label>
          場景
          <select id="sceneMode">
            <option value="plane">斜面</option>
            <option value="container">四方容器</option>
          </select>
        </label>
        <button id="clear" type="button">清空場景</button>
        <button id="rain" type="button" aria-pressed="false">開始下雨</button>
        <button id="ballRain" type="button" aria-pressed="false">開始下球球</button>
        <label class="switch-control">
          <input id="colorfulWater" type="checkbox" role="switch">
          彩色水
        </label>
        <label>
          生成頻率
          <input id="spawnRate" type="range" min="1" max="1000" value="7" step="1">
          <span id="spawnRateValue">7 個/秒</span>
        </label>
        <label>
          平面傾角
          <input id="tilt" type="range" min="-25" max="25" value="5" step="1">
          <span id="tiltValue">5°</span>
        </label>
      </div>
      <div class="stats" id="stats">正在初始化物理世界…</div>
    </div>
    <div id="viewport"></div>
  </main>
`;

const viewport = document.querySelector<HTMLDivElement>('#viewport')!;
const stats = document.querySelector<HTMLDivElement>('#stats')!;
const sceneModeSelect = document.querySelector<HTMLSelectElement>('#sceneMode')!;
const clearButton = document.querySelector<HTMLButtonElement>('#clear')!;
const rainButton = document.querySelector<HTMLButtonElement>('#rain')!;
const ballRainButton = document.querySelector<HTMLButtonElement>('#ballRain')!;
const colorfulWaterInput = document.querySelector<HTMLInputElement>('#colorfulWater')!;
const spawnRateInput = document.querySelector<HTMLInputElement>('#spawnRate')!;
const spawnRateValue = document.querySelector<HTMLSpanElement>('#spawnRateValue')!;
const tiltInput = document.querySelector<HTMLInputElement>('#tilt')!;
const tiltValue = document.querySelector<HTMLSpanElement>('#tiltValue')!;

await RAPIER.init();

const { scene, camera, renderer } = createScene();
viewport.append(renderer.domElement);
const { world } = createPhysicsWorld();
const environment = new EnvironmentManager(
  scene,
  world,
  THREE.MathUtils.degToRad(Number(tiltInput.value)),
);
const drops = new DropManager(scene, world, environment);
const balls = new BallManager(scene, world, environment);
const liquidPools = new LiquidPoolManager(scene, environment);

function applyTilt() {
  environment.setPlaneTilt(THREE.MathUtils.degToRad(Number(tiltInput.value)));
}

function getSpawnPoint(event: PointerEvent) {
  const rect = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((event.clientX - rect.left) / rect.width) * 2 - 1,
    -((event.clientY - rect.top) / rect.height) * 2 + 1,
  );
  const raycaster = new THREE.Raycaster();
  raycaster.setFromCamera(ndc, camera);
  return environment.getPointerSpawnPoint(raycaster.ray);
}

function getRandomFallingPoint() {
  return environment.createRandomFallingPoint();
}

const cameraController = new CameraController(
  camera,
  renderer.domElement,
  getSpawnPoint,
  (point) => {
    drops.spawn(point);
  },
);

const rain = new RainController(
  rainButton,
  getRandomFallingPoint,
  (point) => drops.spawn(point),
  Number(spawnRateInput.value),
);

const ballRain = new RainController(
  ballRainButton,
  getRandomFallingPoint,
  (point) => balls.spawn(point),
  Number(spawnRateInput.value),
  { start: '開始下球球', stop: '停止下球球' },
);

clearButton.addEventListener('click', () => {
  drops.clear();
  balls.clear();
  liquidPools.clear();
});
colorfulWaterInput.addEventListener('change', () => {
  drops.setColorfulWater(colorfulWaterInput.checked);
  liquidPools.setColorfulWater(colorfulWaterInput.checked);
});
spawnRateInput.addEventListener('input', () => {
  const rate = Number(spawnRateInput.value);
  spawnRateValue.textContent = `${rate} 個/秒`;
  rain.setRate(rate);
  ballRain.setRate(rate);
});
tiltInput.addEventListener('input', () => {
  tiltValue.textContent = `${tiltInput.value}°`;
  applyTilt();
});
sceneModeSelect.addEventListener('change', () => {
  drops.clear();
  balls.clear();
  liquidPools.clear();
  environment.switchMode(sceneModeSelect.value as SceneMode);
  const isContainer = environment.mode === 'container';
  tiltInput.disabled = isContainer;
  rain.setLabels(
    isContainer ? { start: '開始注水', stop: '停止注水' } : { start: '開始下雨', stop: '停止下雨' },
  );
});
addEventListener('resize', () => {
  cameraController.resize();
  renderer.setSize(innerWidth, innerHeight);
});

applyTilt();
let lastTime = performance.now();
let accumulator = 0;
function animate(now: number) {
  requestAnimationFrame(animate);
  accumulator += Math.min(now - lastTime, 50) / 1000;
  lastTime = now;
  while (accumulator >= 1 / 60) {
    world.step();
    liquidPools.updateBallDisplacement(balls.displacementSamples);
    drops.transferToLiquidPools(liquidPools);
    drops.stepSurfaceDynamics(1 / 60);
    liquidPools.step(1 / 60);
    accumulator -= 1 / 60;
  }
  drops.stepInteractions(now);
  liquidPools.emitOverflow((point, options) => drops.spawn(point, options));
  drops.removeFallenDrops();
  balls.removeFallenBalls();
  drops.syncVisuals();
  balls.syncVisuals();
  stats.textContent = `場景：${environment.label} · 空中水滴：${drops.count} · 液體容積：${liquidPools.volume.toFixed(2)} · 球：${balls.count}${environment.mode === 'plane' ? ` · 平面傾角：${tiltInput.value}°` : ` · 球體排水上升：${liquidPools.displacementRise.toFixed(4)}`}`;
  renderer.render(scene, camera);
}

stats.textContent = '物理世界已啟動 · 點擊場景生成水滴';
animate(performance.now());
