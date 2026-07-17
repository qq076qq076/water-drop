import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

export type DropSpawnOptions = {
  radius?: number;
  velocity?: RAPIER.Vector3;
  color?: THREE.Color;
  flowFactor?: number;
};

export type WaterDrop = {
  body: RAPIER.RigidBody;
  mesh: THREE.Mesh;
  color: THREE.Color;
  flowFactor: number;
  surfaceBlend: number;
  radius: number;
  born: number;
  lastMerge: number;
  impact: number;
  splashIndex: number;
  wobble: number;
  wobbleVelocity: number;
};
