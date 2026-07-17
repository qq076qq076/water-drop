import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { EnvironmentManager } from './environment-manager';
import type { LiquidPoolManager } from './liquid-pool-manager';
import { WORLD_GRAVITY } from './physics';
import type { DropSpawnOptions, WaterDrop } from './types';
import { applyWaterDisplayColor } from './water-appearance';

const UP = new THREE.Vector3(0, 1, 0);

type SurfaceState = {
  drop: WaterDrop;
  tangentVelocity: THREE.Vector3;
  normalVelocity: number;
};

export class DropManager {
  private readonly drops: WaterDrop[] = [];
  private readonly geometry = this.createGeometry();
  private readonly planeNormal = new THREE.Vector3();
  private readonly gravity = new THREE.Vector3(WORLD_GRAVITY.x, WORLD_GRAVITY.y, WORLD_GRAVITY.z);
  private colorfulWater = false;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly world: RAPIER.World,
    private readonly environment: EnvironmentManager,
  ) {}

  get count() {
    return this.drops.length;
  }

  get normal() {
    return this.planeNormal.copy(this.environment.normal);
  }

  setColorfulWater(enabled: boolean) {
    this.colorfulWater = enabled;
    for (const drop of this.drops) {
      applyWaterDisplayColor(
        (drop.mesh.material as THREE.MeshPhysicalMaterial).color,
        drop.color,
        enabled,
      );
    }
  }

  spawn(point: THREE.Vector3, options: DropSpawnOptions = {}) {
    const radius = options.radius ?? THREE.MathUtils.randFloat(0.11, 0.17);
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(point.x, point.y, point.z)
        .setLinearDamping(0.025)
        .setAngularDamping(0.08)
        .setCanSleep(true),
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.ball(radius).setRestitution(0.04).setFriction(0.26).setDensity(1.2),
      body,
    );
    if (options.velocity) body.setLinvel(options.velocity, true);

    const color = options.color?.clone() ?? this.createColor();
    const mesh = new THREE.Mesh(this.geometry, this.createMaterial(color));
    mesh.scale.setScalar(radius);
    mesh.castShadow = true;
    this.scene.add(mesh);
    this.drops.push({
      body,
      mesh,
      color,
      flowFactor: options.flowFactor ?? THREE.MathUtils.randFloat(0.65, 1.45),
      surfaceBlend: 0,
      radius,
      born: performance.now(),
      lastMerge: 0,
      impact: 0,
      splashIndex: 0,
      wobble: 0,
      wobbleVelocity: 0,
    });
  }

  clear() {
    for (const drop of [...this.drops]) this.remove(drop);
  }

  transferToLiquidPools(liquidPools: LiquidPoolManager) {
    for (const drop of [...this.drops]) {
      const position = drop.body.translation();
      const velocity = drop.body.linvel();
      const absorbed = liquidPools.tryAbsorb({
        position,
        velocity,
        radius: drop.radius,
        color: drop.color,
      });
      if (absorbed) this.remove(drop);
    }
  }

  stepInteractions(now: number) {
    this.mergeDrops(now);
    this.splitDrops(now);
  }

  removeFallenDrops() {
    const normal = this.normal;
    for (const drop of [...this.drops]) {
      const position = drop.body.translation();
      const distanceFromPlane = this.environment.distanceFromSurface(position);
      if (distanceFromPlane < -2) this.remove(drop);
    }
  }

  stepSurfaceDynamics(deltaTime: number) {
    const normal = this.normal;
    const tangentGravity = this.gravity.clone().addScaledVector(normal, -this.gravity.dot(normal));
    const surfaceStates: SurfaceState[] = [];

    for (const drop of this.drops) {
      const position = drop.body.translation();
      const velocity = drop.body.linvel();
      const normalVelocity = velocity.x * normal.x + velocity.y * normal.y + velocity.z * normal.z;
      const distanceToSurface = this.environment.distanceFromSurface(position);
      const isOnSurface =
        this.environment.isWithinSurfaceBounds(position) &&
        distanceToSurface <= drop.radius + 0.035 &&
        normalVelocity < 0.7;
      const targetSurfaceBlend = isOnSurface ? 1 : 0;
      drop.surfaceBlend += (targetSurfaceBlend - drop.surfaceBlend) * Math.min(1, deltaTime * 12);

      if (isOnSurface && normalVelocity < -0.7) {
        const normalImpactSpeed = Math.abs(normalVelocity);
        const impactStrength = Math.min(1, normalImpactSpeed / 7);
        drop.impact = Math.max(drop.impact, impactStrength);
        drop.splashIndex = Math.max(
          drop.splashIndex,
          drop.radius * normalImpactSpeed * normalImpactSpeed,
        );
        drop.wobbleVelocity += impactStrength * 4.5;
      }

      const wobbleAcceleration = -42 * drop.wobble - 9 * drop.wobbleVelocity;
      drop.wobbleVelocity += wobbleAcceleration * deltaTime;
      drop.wobble += drop.wobbleVelocity * deltaTime;
      drop.impact *= Math.exp(-5.5 * deltaTime);
      drop.splashIndex *= Math.exp(-3.2 * deltaTime);

      if (!isOnSurface) {
        this.applyAirDrag(drop, velocity, deltaTime);
        continue;
      }

      const tangentVelocity = new THREE.Vector3(velocity.x, velocity.y, velocity.z).addScaledVector(
        normal,
        -normalVelocity,
      );
      tangentVelocity.multiplyScalar(Math.exp(-1.8 * deltaTime));
      tangentVelocity.addScaledVector(tangentGravity, deltaTime * drop.flowFactor);
      surfaceStates.push({ drop, tangentVelocity, normalVelocity });
    }

    this.applyPairwiseSurfaceForces(surfaceStates, normal, deltaTime);

    for (const state of surfaceStates) {
      state.tangentVelocity.clampLength(0, 2.4);
      const constrainedNormalVelocity = Math.min(state.normalVelocity, 0) * 0.16;
      state.drop.body.setLinvel(
        {
          x: state.tangentVelocity.x + normal.x * constrainedNormalVelocity,
          y: state.tangentVelocity.y + normal.y * constrainedNormalVelocity,
          z: state.tangentVelocity.z + normal.z * constrainedNormalVelocity,
        },
        true,
      );
    }
  }

  syncVisuals() {
    const normal = this.normal;
    for (const drop of this.drops) {
      const position = drop.body.translation();
      const velocity = drop.body.linvel();
      const normalVelocity = velocity.x * normal.x + velocity.y * normal.y + velocity.z * normal.z;

      // 從落下的水滴輪廓平滑過渡成貼著平面的扁平水膜。
      const fallingStretch = THREE.MathUtils.clamp(Math.abs(normalVelocity) / 10, 0, 0.34);
      const airNormalScale = THREE.MathUtils.clamp(
        1 + fallingStretch - drop.impact * 0.18,
        0.62,
        1.34,
      );
      const airTangentScale = THREE.MathUtils.clamp(1 - (airNormalScale - 1) * 0.42, 0.82, 1.08);
      const restingNormalScale = THREE.MathUtils.clamp(
        0.47 - (drop.radius - 0.15) * 0.24,
        0.34,
        0.48,
      );
      const wobbleScale = drop.wobble * 0.08 * drop.surfaceBlend;
      const normalScale = THREE.MathUtils.clamp(
        THREE.MathUtils.lerp(airNormalScale, restingNormalScale, drop.surfaceBlend) + wobbleScale,
        0.3,
        1.34,
      );
      const tangentScale = THREE.MathUtils.lerp(
        airTangentScale,
        Math.sqrt(1 / normalScale),
        drop.surfaceBlend,
      );

      drop.mesh.position.set(position.x, position.y, position.z);
      // 水滴輪廓的底部約位於 -0.72，因此把視覺模型下移到碰撞球體的接觸面。
      const visualBottomOffset = drop.radius * (0.72 * normalScale - 1);
      drop.mesh.position.addScaledVector(normal, visualBottomOffset);
      drop.mesh.quaternion.setFromUnitVectors(UP, normal);
      drop.mesh.scale.set(
        drop.radius * tangentScale,
        drop.radius * normalScale,
        drop.radius * tangentScale,
      );
    }
  }

  private mergeDrops(now: number) {
    for (let i = 0; i < this.drops.length; i += 1) {
      for (let j = i + 1; j < this.drops.length; j += 1) {
        const first = this.drops[i];
        const second = this.drops[j];
        if (
          now - first.born < 180 ||
          now - second.born < 180 ||
          now - first.lastMerge < 450 ||
          now - second.lastMerge < 450
        ) {
          continue;
        }

        const firstPosition = first.body.translation();
        const secondPosition = second.body.translation();
        const dx = firstPosition.x - secondPosition.x;
        const dy = firstPosition.y - secondPosition.y;
        const dz = firstPosition.z - secondPosition.z;
        // Rapier 的碰撞體會阻止水滴完全重疊，因此使用接觸範圍而不是深度重疊判定。
        if (dx * dx + dy * dy + dz * dz > (first.radius + second.radius) ** 2 * 1.2) {
          continue;
        }

        const firstVelocity = first.body.linvel();
        const secondVelocity = second.body.linvel();
        const relativeVelocityX = firstVelocity.x - secondVelocity.x;
        const relativeVelocityY = firstVelocity.y - secondVelocity.y;
        const relativeVelocityZ = firstVelocity.z - secondVelocity.z;
        const relativeSpeedSquared =
          relativeVelocityX * relativeVelocityX +
          relativeVelocityY * relativeVelocityY +
          relativeVelocityZ * relativeVelocityZ;
        const bothOnSurface = first.surfaceBlend > 0.5 && second.surfaceBlend > 0.5;
        const mergeSpeedLimit = bothOnSurface ? 2.2 : 1.1;
        if (relativeSpeedSquared > mergeSpeedLimit * mergeSpeedLimit) continue;

        const firstVolume = first.radius ** 3;
        const secondVolume = second.radius ** 3;
        const totalVolume = firstVolume + secondVolume;
        const radius = Math.cbrt(totalVolume);
        if (radius > this.environment.maxMergedRadius) continue;
        const color = first.color
          .clone()
          .multiplyScalar(firstVolume)
          .add(second.color.clone().multiplyScalar(secondVolume))
          .multiplyScalar(1 / totalVolume);
        const point = new THREE.Vector3(
          (firstPosition.x * firstVolume + secondPosition.x * secondVolume) / totalVolume,
          (firstPosition.y * firstVolume + secondPosition.y * secondVolume) / totalVolume,
          (firstPosition.z * firstVolume + secondPosition.z * secondVolume) / totalVolume,
        );
        const velocity = {
          x: (firstVelocity.x * firstVolume + secondVelocity.x * secondVolume) / totalVolume,
          y: (firstVelocity.y * firstVolume + secondVelocity.y * secondVolume) / totalVolume,
          z: (firstVelocity.z * firstVolume + secondVelocity.z * secondVolume) / totalVolume,
        };
        const flowFactor =
          (first.flowFactor * firstVolume + second.flowFactor * secondVolume) / totalVolume;
        this.remove(second);
        this.remove(first);
        this.spawn(point, { radius, velocity, color, flowFactor });
        const merged = this.drops[this.drops.length - 1];
        merged.lastMerge = now;
        return;
      }
    }
  }

  private applyPairwiseSurfaceForces(
    states: SurfaceState[],
    normal: THREE.Vector3,
    deltaTime: number,
  ) {
    for (let firstIndex = 0; firstIndex < states.length; firstIndex += 1) {
      for (let secondIndex = firstIndex + 1; secondIndex < states.length; secondIndex += 1) {
        const first = states[firstIndex];
        const second = states[secondIndex];
        const firstPosition = first.drop.body.translation();
        const secondPosition = second.drop.body.translation();
        const direction = new THREE.Vector3(
          secondPosition.x - firstPosition.x,
          secondPosition.y - firstPosition.y,
          secondPosition.z - firstPosition.z,
        );
        direction.addScaledVector(normal, -direction.dot(normal));
        const distance = direction.length();
        const range = (first.drop.radius + second.drop.radius) * 2.2;
        if (distance < 0.001 || distance >= range) continue;

        direction.multiplyScalar(1 / distance);
        const kernel = (1 - distance / range) ** 2;
        const firstVolume = first.drop.radius ** 3;
        const secondVolume = second.drop.radius ** 3;
        const totalVolume = firstVolume + secondVolume;
        const firstWeight = secondVolume / totalVolume;
        const secondWeight = firstVolume / totalVolume;

        const cohesionDelta = 1.6 * kernel * deltaTime;
        first.tangentVelocity.addScaledVector(direction, cohesionDelta * firstWeight);
        second.tangentVelocity.addScaledVector(direction, -cohesionDelta * secondWeight);

        const relativeVelocity = second.tangentVelocity.clone().sub(first.tangentVelocity);
        const viscosityDelta = Math.min(0.45, 4.5 * kernel * deltaTime);
        first.tangentVelocity.addScaledVector(relativeVelocity, viscosityDelta * firstWeight);
        second.tangentVelocity.addScaledVector(relativeVelocity, -viscosityDelta * secondWeight);
      }
    }
  }

  private applyAirDrag(drop: WaterDrop, velocity: RAPIER.Vector3, deltaTime: number) {
    const speed = Math.hypot(velocity.x, velocity.y, velocity.z);
    if (speed < 0.001) return;
    const dragRate = (0.008 / Math.max(drop.radius, 0.05)) * speed;
    const dragFactor = Math.exp(-dragRate * deltaTime);
    drop.body.setLinvel(
      {
        x: velocity.x * dragFactor,
        y: velocity.y * dragFactor,
        z: velocity.z * dragFactor,
      },
      true,
    );
  }

  private splitDrops(now: number) {
    for (const drop of [...this.drops]) {
      const velocity = drop.body.linvel();
      if (drop.radius < 0.24 || drop.splashIndex < 3.2 || now - drop.born < 180) continue;

      const position = drop.body.translation();
      const childCount = drop.radius >= 0.36 && drop.splashIndex >= 7 ? 3 : 2;
      const childRadius = drop.radius / Math.cbrt(childCount);
      const normal = this.normal.clone();
      const tangentA = new THREE.Vector3(1, 0, 0).addScaledVector(normal, -normal.x);
      if (tangentA.lengthSq() < 0.001) tangentA.set(0, 0, 1).addScaledVector(normal, -normal.z);
      tangentA.normalize();
      const tangentB = new THREE.Vector3().crossVectors(normal, tangentA).normalize();
      const phase = Math.random() * Math.PI * 2;
      const normalImpactSpeed = Math.sqrt(drop.splashIndex / drop.radius);
      const splashSpeed = THREE.MathUtils.clamp(0.22 + normalImpactSpeed * 0.12, 0.4, 1.35);
      const reboundSpeed = THREE.MathUtils.clamp(normalImpactSpeed * 0.08, 0.18, 0.55);
      const color = drop.color.clone();
      const flowFactor = drop.flowFactor;
      this.remove(drop);
      for (let index = 0; index < childCount; index += 1) {
        const angle = phase + (index / childCount) * Math.PI * 2;
        const direction = tangentA
          .clone()
          .multiplyScalar(Math.cos(angle))
          .addScaledVector(tangentB, Math.sin(angle));
        const childPosition = new THREE.Vector3(position.x, position.y, position.z)
          .addScaledVector(direction, childRadius * 1.15)
          .addScaledVector(normal, 0.035);
        this.spawn(childPosition, {
          radius: childRadius,
          color,
          flowFactor: THREE.MathUtils.clamp(
            flowFactor * THREE.MathUtils.randFloat(0.9, 1.1),
            0.55,
            1.55,
          ),
          velocity: {
            x: velocity.x + direction.x * splashSpeed + normal.x * reboundSpeed,
            y: velocity.y + direction.y * splashSpeed + normal.y * reboundSpeed,
            z: velocity.z + direction.z * splashSpeed + normal.z * reboundSpeed,
          },
        });
      }
    }
  }

  private remove(drop: WaterDrop) {
    this.scene.remove(drop.mesh);
    (drop.mesh.material as THREE.Material).dispose();
    this.world.removeRigidBody(drop.body);
    const index = this.drops.indexOf(drop);
    if (index >= 0) this.drops.splice(index, 1);
  }

  private createColor() {
    return new THREE.Color(
      THREE.MathUtils.randFloat(0.2, 1),
      THREE.MathUtils.randFloat(0.2, 1),
      THREE.MathUtils.randFloat(0.2, 1),
    );
  }

  private createMaterial(color: THREE.Color) {
    const displayColor = applyWaterDisplayColor(new THREE.Color(), color, this.colorfulWater);
    return new THREE.MeshPhysicalMaterial({
      color: displayColor,
      roughness: 0.06,
      metalness: 0.02,
      transmission: 0.38,
      transparent: true,
      opacity: 0.88,
      clearcoat: 1,
      clearcoatRoughness: 0.08,
    });
  }

  private createGeometry() {
    const geometry = new THREE.LatheGeometry(
      [
        new THREE.Vector2(0.05, -0.72),
        new THREE.Vector2(0.64, -0.62),
        new THREE.Vector2(0.96, -0.28),
        new THREE.Vector2(1, 0.12),
        new THREE.Vector2(0.78, 0.48),
        new THREE.Vector2(0.42, 0.78),
        new THREE.Vector2(0.12, 0.98),
        new THREE.Vector2(0, 1.04),
      ],
      24,
    );
    geometry.computeVertexNormals();
    return geometry;
  }
}
