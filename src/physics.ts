import RAPIER from '@dimforge/rapier3d-compat';

export function createPhysicsWorld() {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  return { world };
}
