import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { EnvironmentManager } from './environment-manager';
import { WORLD_GRAVITY } from './physics';
import { SurfaceLiquidGrid, type GridOutlet } from './surface-liquid-grid';
import type { DropSpawnOptions } from './types';
import { applyWaterDisplayColor } from './water-appearance';

type LiquidDeposit = {
  position: RAPIER.Vector3;
  velocity: RAPIER.Vector3;
  radius: number;
  color: THREE.Color;
};

type BallDisplacementSample = {
  id: number;
  position: { x: number; y: number; z: number };
  velocity: { x: number; y: number; z: number };
  radius: number;
};

type PendingEmission = {
  volume: number;
  color: THREE.Color;
  waitingFrames: number;
  point: THREE.Vector3;
  direction: THREE.Vector3;
};

type SurfaceRipple = {
  x: number;
  z: number;
  age: number;
  amplitude: number;
  speed: number;
  width: number;
  suppressCenter: boolean;
};

const SPHERE_VOLUME_FACTOR = (4 / 3) * Math.PI;
const TARGET_EMISSION_RADIUS = 0.14;
const MIN_EMISSION_RADIUS = 0.07;
const GRID_RESOLUTION = 100;
const PLANE_RENDER_RESOLUTION = 220;
const PLANE_HALF_SIZE = 5;

export class LiquidPoolManager {
  private readonly containerGrid: SurfaceLiquidGrid;
  private readonly planeGrid: SurfaceLiquidGrid;
  private readonly pendingEmissions: PendingEmission[] = [];
  private readonly ripples: SurfaceRipple[] = [];
  private readonly submergedBallIds = new Set<number>();
  private readonly currentSubmergedBallIds = new Set<number>();
  private currentBallSamples: readonly BallDisplacementSample[] = [];
  private liquidColor = new THREE.Color(0.25, 0.65, 1);
  private colorfulWater = false;
  private displacementDepth = 0;
  private physicalDisplacementDepth = 0;
  private impactSurgeDepth = 0;
  private mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial> | undefined;
  private meshMode: 'plane' | 'container' | undefined;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly environment: EnvironmentManager,
  ) {
    this.containerGrid = new SurfaceLiquidGrid({
      halfSize: environment.containerHalfSize,
      resolution: GRID_RESOLUTION,
    });
    this.planeGrid = new SurfaceLiquidGrid({
      halfSize: PLANE_HALF_SIZE,
      resolution: GRID_RESOLUTION,
      levelingRate: 4.6,
      spreadRate: 0.8,
    });
  }

  get volume() {
    const pendingVolume = this.pendingEmissions.reduce(
      (total, emission) => total + emission.volume,
      0,
    );
    return this.activeGrid.volume + pendingVolume;
  }

  get displacementRise() {
    return this.displacementDepth;
  }

  private get activeGrid() {
    return this.environment.mode === 'container' ? this.containerGrid : this.planeGrid;
  }

  setColorfulWater(enabled: boolean) {
    this.colorfulWater = enabled;
    if (this.mesh) this.applyLiquidMaterialColor(this.mesh.material, this.liquidColor);
  }

  updateBallDisplacement(balls: readonly BallDisplacementSample[]) {
    this.currentBallSamples = balls;
    if (this.environment.mode !== 'container' || this.containerGrid.volume <= 0) {
      this.displacementDepth = 0;
      this.physicalDisplacementDepth = 0;
      this.submergedBallIds.clear();
      return;
    }

    let nextDepth = this.displacementDepth;
    for (let iteration = 0; iteration < 4; iteration += 1) {
      let displacedVolume = 0;
      for (const ball of balls) {
        const local = this.environment.worldToLocal(ball.position);
        if (!this.containerGrid.contains(local.x, local.z)) continue;
        const baseDepth = this.containerGrid.getDepthAt(local.x, local.z);
        if (baseDepth < this.containerGrid.wetDepth) continue;
        const waterSurface = this.environment.surfaceHeight + baseDepth + nextDepth;
        const submergedHeight = THREE.MathUtils.clamp(
          waterSurface - (local.y - ball.radius),
          0,
          ball.radius * 2,
        );
        displacedVolume += Math.PI * submergedHeight ** 2 * (ball.radius - submergedHeight / 3);
      }
      nextDepth = displacedVolume / this.environment.containerArea;
    }
    this.physicalDisplacementDepth = nextDepth;
    this.displacementDepth = THREE.MathUtils.lerp(this.displacementDepth, nextDepth, 0.32);
    this.updateBallEntryRipples(balls);
  }

  tryAbsorb(deposit: LiquidDeposit) {
    const local = this.environment.worldToLocal(deposit.position);
    const grid = this.activeGrid;
    if (!grid.contains(local.x, local.z)) return false;

    const baseDepth = grid.getDepthAt(local.x, local.z);
    const liquidTop =
      this.environment.surfaceHeight +
      baseDepth +
      (this.environment.mode === 'container' && baseDepth > 0 ? this.displacementDepth : 0);
    const bottomTouchesSurface = local.y - deposit.radius <= this.environment.surfaceHeight + 0.035;
    const touchesLiquid =
      baseDepth >= grid.wetDepth && local.y - deposit.radius <= liquidTop + 0.035;
    const touchesBall = this.touchesBall(deposit);
    const touchesWall = this.touchesContainerWall(local, deposit.radius);
    if (!bottomTouchesSurface && !touchesLiquid && !touchesBall && !touchesWall) return false;

    this.addToGrid(deposit, local);
    return true;
  }

  step(deltaTime: number) {
    const grid = this.activeGrid;
    const localGravity = this.environment.worldDirectionToLocal(
      new THREE.Vector3(WORLD_GRAVITY.x, WORLD_GRAVITY.y, WORLD_GRAVITY.z),
    );
    const normalGravity = Math.max(0.001, Math.abs(localGravity.y));
    const downhillSlope = new THREE.Vector2(
      localGravity.x / normalGravity,
      localGravity.z / normalGravity,
    );
    const tangentGravity = new THREE.Vector2(localGravity.x, localGravity.z);
    grid.step(deltaTime, downhillSlope);
    grid.relaxHydrostaticSurface(downhillSlope, 1 - Math.exp(-10 * deltaTime));

    if (this.environment.mode === 'container') {
      this.releaseContainerOverflow();
    } else {
      for (const outlet of grid.releaseOpenBoundary(deltaTime, tangentGravity)) {
        this.queueGridOutlet(outlet, false);
      }
    }
    this.stepRipples(deltaTime);
    this.syncMesh();
  }

  emitOverflow(spawn: (point: THREE.Vector3, options: DropSpawnOptions) => void) {
    for (const pending of this.pendingEmissions) pending.waitingFrames += 1;
    let emitted = 0;
    while (this.pendingEmissions.length > 0 && emitted < 12) {
      const minimumVolume = this.getSphereVolume(MIN_EMISSION_RADIUS);
      const pendingIndex = this.pendingEmissions.findIndex(
        (emission) => emission.volume >= minimumVolume || emission.waitingFrames >= 30,
      );
      if (pendingIndex < 0) break;
      const pending = this.pendingEmissions[pendingIndex];
      const emissionVolume = Math.min(pending.volume, this.getSphereVolume(TARGET_EMISSION_RADIUS));
      const radius = Math.cbrt(emissionVolume / SPHERE_VOLUME_FACTOR);
      const spawnPoint = pending.point
        .clone()
        .addScaledVector(pending.direction, radius + 0.045)
        .add(new THREE.Vector3(0, -radius * 0.2, 0));
      const velocity = pending.direction.clone().multiplyScalar(0.22);
      // 離開支撐面後只給向外與向下速度，絕不把溢流當成向上的噴射。
      velocity.y = Math.min(velocity.y, -0.72);
      spawn(spawnPoint, {
        radius,
        color: pending.color,
        velocity: { x: velocity.x, y: velocity.y, z: velocity.z },
      });
      pending.volume -= emissionVolume;
      pending.waitingFrames = 0;
      emitted += 1;
      if (pending.volume <= 1e-9) this.pendingEmissions.splice(pendingIndex, 1);
    }
  }

  clear() {
    this.containerGrid.clear();
    this.planeGrid.clear();
    this.pendingEmissions.length = 0;
    this.ripples.length = 0;
    this.submergedBallIds.clear();
    this.currentSubmergedBallIds.clear();
    this.currentBallSamples = [];
    this.displacementDepth = 0;
    this.physicalDisplacementDepth = 0;
    this.impactSurgeDepth = 0;
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh.material.dispose();
      this.mesh = undefined;
      this.meshMode = undefined;
    }
  }

  private addToGrid(deposit: LiquidDeposit, local: THREE.Vector3) {
    const grid = this.activeGrid;
    const volume = this.getSphereVolume(deposit.radius);
    const oldVolume = grid.volume;
    this.liquidColor = this.mixColor(this.liquidColor, oldVolume, deposit.color, volume);
    const localVelocity = this.environment.worldDirectionToLocal(
      new THREE.Vector3(deposit.velocity.x, deposit.velocity.y, deposit.velocity.z),
    );
    const impactSpeed = Math.max(0, -localVelocity.y);
    const x = THREE.MathUtils.clamp(
      local.x,
      -grid.halfSize + grid.cellSize / 2,
      grid.halfSize - grid.cellSize / 2,
    );
    const z = THREE.MathUtils.clamp(
      local.z,
      -grid.halfSize + grid.cellSize / 2,
      grid.halfSize - grid.cellSize / 2,
    );
    grid.addDeposit(x, z, volume, deposit.radius, impactSpeed);
    this.addRipple(x, z, impactSpeed, deposit.radius);
  }

  private releaseContainerOverflow() {
    const grid = this.containerGrid;
    const maximumDepth = this.environment.containerWallHeight - this.environment.surfaceHeight;
    const boundaryOutlets = grid.findBoundaryOutlets();
    if (boundaryOutlets.length > 0) {
      // 注水增加真實格網容積，球體則增加等效排水容積；兩者共用同一容量溢流公式。
      const effectiveVolume =
        grid.volume +
        (this.physicalDisplacementDepth + this.impactSurgeDepth) * this.environment.containerArea;
      const capacity = maximumDepth * this.environment.containerArea;
      const overflowVolume = grid.removeProportionally(Math.max(0, effectiveVolume - capacity));
      if (overflowVolume > 0) {
        let remainingVolume = overflowVolume;
        for (let index = 0; index < boundaryOutlets.length; index += 1) {
          const outlet = boundaryOutlets[index];
          const share =
            index === boundaryOutlets.length - 1
              ? remainingVolume
              : overflowVolume / boundaryOutlets.length;
          remainingVolume -= share;
          this.queueGridOutlet({ ...outlet, volume: share }, true);
        }
      }
    }
    this.impactSurgeDepth = 0;
    // 尚未整平的局部水量仍可直接越過牆緣，但不再重複加入球體排水高度。
    for (const outlet of grid.releaseClosedBoundary(maximumDepth)) {
      this.queueGridOutlet(outlet, true);
    }
  }

  private touchesContainerWall(local: THREE.Vector3, radius: number) {
    if (this.environment.mode !== 'container') return false;
    if (
      local.y + radius < this.environment.surfaceHeight ||
      local.y - radius > this.environment.containerWallHeight
    ) {
      return false;
    }
    const wallDistance = Math.min(
      this.environment.containerHalfSize - Math.abs(local.x),
      this.environment.containerHalfSize - Math.abs(local.z),
    );
    return wallDistance <= radius + 0.04;
  }

  private touchesBall(deposit: LiquidDeposit) {
    for (const ball of this.currentBallSamples) {
      const localBall = this.environment.worldToLocal(ball.position);
      if (!this.activeGrid.contains(localBall.x, localBall.z, ball.radius)) continue;
      const dx = deposit.position.x - ball.position.x;
      const dy = deposit.position.y - ball.position.y;
      const dz = deposit.position.z - ball.position.z;
      const contactDistance = (deposit.radius + ball.radius) * 1.08;
      if (dx * dx + dy * dy + dz * dz <= contactDistance ** 2) return true;
    }
    return false;
  }

  private updateBallEntryRipples(balls: readonly BallDisplacementSample[]) {
    this.currentSubmergedBallIds.clear();
    for (const ball of balls) {
      const local = this.environment.worldToLocal(ball.position);
      if (!this.containerGrid.contains(local.x, local.z)) continue;
      const baseDepth = this.containerGrid.getDepthAt(local.x, local.z);
      if (baseDepth < this.containerGrid.wetDepth) continue;
      const waterSurface = this.environment.surfaceHeight + baseDepth + this.displacementDepth;
      if (waterSurface - (local.y - ball.radius) <= 0.004) continue;
      this.currentSubmergedBallIds.add(ball.id);
      if (this.submergedBallIds.has(ball.id)) continue;
      const localVelocity = this.environment.worldDirectionToLocal(
        new THREE.Vector3(ball.velocity.x, ball.velocity.y, ball.velocity.z),
      );
      const impactSpeed = Math.max(0, -localVelocity.y);
      const surgeSpeed = Math.max(0, impactSpeed - 1.4);
      this.impactSurgeDepth += THREE.MathUtils.clamp(
        surgeSpeed ** 2 * ball.radius * 0.0025,
        0,
        0.08,
      );
      this.addRipple(local.x, local.z, impactSpeed, ball.radius, true);
    }
    this.submergedBallIds.clear();
    for (const id of this.currentSubmergedBallIds) this.submergedBallIds.add(id);
  }

  private addRipple(
    x: number,
    z: number,
    impactSpeed: number,
    radius: number,
    suppressCenter = false,
  ) {
    this.ripples.push({
      x,
      z,
      age: 0,
      amplitude: THREE.MathUtils.clamp(0.006 + impactSpeed * 0.0035 + radius * 0.025, 0.008, 0.04),
      speed: 1.25 + Math.min(impactSpeed, 8) * 0.045,
      width: 0.16 + radius * 0.55,
      suppressCenter,
    });
    if (this.ripples.length > 24) this.ripples.shift();
  }

  private stepRipples(deltaTime: number) {
    for (let index = this.ripples.length - 1; index >= 0; index -= 1) {
      this.ripples[index].age += deltaTime;
      if (this.ripples[index].age > 2.2) this.ripples.splice(index, 1);
    }
  }

  private getRippleOffset(localX: number, localZ: number) {
    let offset = 0;
    for (const ripple of this.ripples) {
      const distance = Math.hypot(localX - ripple.x, localZ - ripple.z);
      const waveFront = distance - ripple.speed * ripple.age;
      const envelope =
        Math.exp(-(waveFront ** 2) / (2 * ripple.width ** 2)) * Math.exp(-ripple.age * 1.65);
      const centerFactor = ripple.suppressCenter
        ? THREE.MathUtils.smoothstep(distance, ripple.width * 0.35, ripple.width * 1.35)
        : 1;
      offset += Math.cos(waveFront * 17) * ripple.amplitude * envelope * centerFactor;
    }
    return THREE.MathUtils.clamp(offset, -0.055, 0.055);
  }

  private syncMesh() {
    const grid = this.activeGrid;
    const renderResolution = this.getRenderResolution();
    if (grid.volume <= 0) {
      if (this.mesh) this.mesh.visible = false;
      return;
    }
    if (!this.mesh || this.meshMode !== this.environment.mode) {
      if (this.mesh) {
        this.scene.remove(this.mesh);
        this.mesh.geometry.dispose();
        this.mesh.material.dispose();
      }
      this.mesh = new THREE.Mesh(
        this.createSurfaceGeometry(renderResolution),
        this.createLiquidMaterial(),
      );
      this.mesh.receiveShadow = true;
      this.mesh.frustumCulled = false;
      this.scene.add(this.mesh);
      this.meshMode = this.environment.mode;
    }
    this.mesh.visible = true;
    this.applyLiquidMaterialColor(this.mesh.material, this.liquidColor);
    const positions = this.mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const indices: number[] = [];
    const rowSize = renderResolution + 1;
    const renderCellSize = grid.size / renderResolution;
    for (let z = 0; z <= renderResolution; z += 1) {
      for (let x = 0; x <= renderResolution; x += 1) {
        const localX = -grid.halfSize + x * renderCellSize;
        const localZ = -grid.halfSize + z * renderCellSize;
        const baseDepth = grid.getInterpolatedDepthAt(localX, localZ);
        const displacement =
          this.environment.mode === 'container' && baseDepth > 0 ? this.displacementDepth : 0;
        const renderedDepth = Math.max(
          0,
          baseDepth + displacement + this.getRippleOffset(localX, localZ),
        );
        positions.setXYZ(
          z * rowSize + x,
          localX,
          this.environment.surfaceHeight + renderedDepth + 0.002,
          localZ,
        );
      }
    }
    for (let z = 0; z < renderResolution; z += 1) {
      for (let x = 0; x < renderResolution; x += 1) {
        const localX = -grid.halfSize + (x + 0.5) * renderCellSize;
        const localZ = -grid.halfSize + (z + 0.5) * renderCellSize;
        if (grid.getInterpolatedDepthAt(localX, localZ) < grid.wetDepth * 0.35) continue;
        const topLeft = z * rowSize + x;
        const topRight = topLeft + 1;
        const bottomLeft = topLeft + rowSize;
        const bottomRight = bottomLeft + 1;
        indices.push(topLeft, bottomLeft, topRight, topRight, bottomLeft, bottomRight);
      }
    }
    this.mesh.geometry.setIndex(indices);
    positions.needsUpdate = true;
    this.mesh.geometry.computeVertexNormals();
    this.mesh.geometry.computeBoundingSphere();
    this.mesh.position.set(0, 0, 0);
    this.mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), this.environment.normal);
  }

  private createSurfaceGeometry(renderResolution: number) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array((renderResolution + 1) ** 2 * 3), 3),
    );
    return geometry;
  }

  private getRenderResolution() {
    return this.environment.mode === 'plane' ? PLANE_RENDER_RESOLUTION : GRID_RESOLUTION;
  }

  private queueGridOutlet(outlet: GridOutlet, isContainer: boolean) {
    if (outlet.volume <= 0) return;
    const grid = isContainer ? this.containerGrid : this.planeGrid;
    const edgeOffset = isContainer ? 0.16 : 0.09;
    const localPoint = new THREE.Vector3(
      THREE.MathUtils.clamp(outlet.localX, -grid.halfSize, grid.halfSize),
      isContainer ? this.environment.containerWallHeight + 0.015 : this.environment.surfaceHeight,
      THREE.MathUtils.clamp(outlet.localZ, -grid.halfSize, grid.halfSize),
    ).addScaledVector(outlet.localDirection, edgeOffset);
    this.queueEmission(
      outlet.volume,
      this.liquidColor,
      this.environment.localToWorld(localPoint),
      this.environment.localDirectionToWorld(outlet.localDirection).normalize(),
    );
  }

  private queueEmission(
    volume: number,
    color: THREE.Color,
    point: THREE.Vector3,
    direction: THREE.Vector3,
  ) {
    const existing = this.pendingEmissions.find(
      (emission) =>
        emission.point.distanceTo(point) < 0.65 && emission.direction.dot(direction) > 0.7,
    );
    if (existing) {
      const combinedVolume = existing.volume + volume;
      existing.color = this.mixColor(existing.color, existing.volume, color, volume);
      existing.point
        .multiplyScalar(existing.volume)
        .addScaledVector(point, volume)
        .multiplyScalar(1 / combinedVolume);
      existing.direction.add(direction).normalize();
      existing.volume = combinedVolume;
      return;
    }
    this.pendingEmissions.push({
      volume,
      color: color.clone(),
      waitingFrames: 0,
      point: point.clone(),
      direction: direction.clone(),
    });
  }

  private getSphereVolume(radius: number) {
    return SPHERE_VOLUME_FACTOR * radius ** 3;
  }

  private mixColor(
    first: THREE.Color,
    firstVolume: number,
    second: THREE.Color,
    secondVolume: number,
  ) {
    const totalVolume = firstVolume + secondVolume;
    if (totalVolume <= 0) return second.clone();
    return first
      .clone()
      .multiplyScalar(firstVolume)
      .add(second.clone().multiplyScalar(secondVolume))
      .multiplyScalar(1 / totalVolume);
  }

  private createLiquidMaterial() {
    const displayColor = applyWaterDisplayColor(
      new THREE.Color(),
      this.liquidColor,
      this.colorfulWater,
    );
    return new THREE.MeshPhysicalMaterial({
      color: displayColor,
      roughness: 0.04,
      metalness: 0.01,
      transmission: 0.42,
      transparent: true,
      opacity: 0.78,
      clearcoat: 1,
      clearcoatRoughness: 0.06,
      side: THREE.DoubleSide,
    });
  }

  private applyLiquidMaterialColor(material: THREE.MeshPhysicalMaterial, sourceColor: THREE.Color) {
    applyWaterDisplayColor(material.color, sourceColor, this.colorfulWater);
  }
}
