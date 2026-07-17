import RAPIER from '@dimforge/rapier3d-compat';

export const WORLD_GRAVITY = { x: 0, y: -9.81, z: 0 } as const;

export function createPhysicsWorld() {
  const world = new RAPIER.World(WORLD_GRAVITY);
  return { world };
}
