import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { EnvironmentManager } from './environment-manager';

type Ball = {
  body: RAPIER.RigidBody;
  mesh: THREE.Mesh;
  radius: number;
};

export type BallDisplacementSample = {
  id: number;
  position: RAPIER.Vector3;
  velocity: RAPIER.Vector3;
  radius: number;
};

export class BallManager {
  private readonly balls: Ball[] = [];
  private readonly geometry = new THREE.SphereGeometry(1, 24, 16);

  constructor(
    private readonly scene: THREE.Scene,
    private readonly world: RAPIER.World,
    private readonly environment: EnvironmentManager,
  ) {}

  get count() {
    return this.balls.length;
  }

  get displacementSamples(): BallDisplacementSample[] {
    return this.balls.map((ball) => ({
      id: ball.body.handle,
      position: ball.body.translation(),
      velocity: ball.body.linvel(),
      radius: ball.radius,
    }));
  }

  spawn(point: THREE.Vector3) {
    const radius = THREE.MathUtils.randFloat(0.11, 0.17);
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(point.x, point.y, point.z)
        .setLinearDamping(0.01)
        .setAngularDamping(0.02)
        .setCanSleep(true),
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.ball(radius).setRestitution(0.72).setFriction(0.42).setDensity(1.2),
      body,
    );

    const material = new THREE.MeshStandardMaterial({
      color: new THREE.Color(Math.random(), Math.random(), Math.random()),
      roughness: 0.34,
      metalness: 0.06,
    });
    const mesh = new THREE.Mesh(this.geometry, material);
    mesh.scale.setScalar(radius);
    mesh.castShadow = true;
    this.scene.add(mesh);
    this.balls.push({ body, mesh, radius });
  }

  clear() {
    for (const ball of [...this.balls]) this.remove(ball);
  }

  syncVisuals() {
    for (const ball of this.balls) {
      const position = ball.body.translation();
      const rotation = ball.body.rotation();
      ball.mesh.position.set(position.x, position.y, position.z);
      ball.mesh.quaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
    }
  }

  removeFallenBalls() {
    for (const ball of [...this.balls]) {
      const position = ball.body.translation();
      const distanceFromPlane = this.environment.distanceFromSurface(position);
      if (distanceFromPlane < -2) this.remove(ball);
    }
  }

  private remove(ball: Ball) {
    this.scene.remove(ball.mesh);
    (ball.mesh.material as THREE.Material).dispose();
    this.world.removeRigidBody(ball.body);
    const index = this.balls.indexOf(ball);
    if (index >= 0) this.balls.splice(index, 1);
  }
}
