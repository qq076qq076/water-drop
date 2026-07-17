import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

export type SceneMode = 'plane' | 'container';

const SURFACE_HEIGHT = 0.08;
const PLANE_HALF_SIZE = 5;
const CONTAINER_HALF_SIZE = 1.5;
const CONTAINER_WALL_HEIGHT = 2;
const WALL_THICKNESS = 0.16;

export class EnvironmentManager {
  private group = new THREE.Group();
  private body: RAPIER.RigidBody | undefined;
  private currentMode: SceneMode = 'plane';
  private planeTilt = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly world: RAPIER.World,
    initialTilt: number,
  ) {
    this.planeTilt = initialTilt;
    this.buildEnvironment();
  }

  get mode() {
    return this.currentMode;
  }

  get label() {
    return this.currentMode === 'plane' ? '斜面' : '四方容器';
  }

  get normal() {
    this.group.updateWorldMatrix(true, false);
    const quaternion = this.group.getWorldQuaternion(new THREE.Quaternion());
    return new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion).normalize();
  }

  get maxMergedRadius() {
    return this.currentMode === 'container' ? 0.28 : Number.POSITIVE_INFINITY;
  }

  get surfaceHeight() {
    return SURFACE_HEIGHT;
  }

  get containerHalfSize() {
    return CONTAINER_HALF_SIZE;
  }

  get containerWallHeight() {
    return CONTAINER_WALL_HEIGHT;
  }

  get containerArea() {
    return (CONTAINER_HALF_SIZE * 2) ** 2;
  }

  switchMode(mode: SceneMode) {
    if (mode === this.currentMode) return;
    this.disposeEnvironment();
    this.currentMode = mode;
    this.buildEnvironment();
  }

  setPlaneTilt(tilt: number) {
    this.planeTilt = tilt;
    if (this.currentMode !== 'plane' || !this.body) return;
    this.group.rotation.z = tilt;
    this.body.setRotation({ x: 0, y: 0, z: Math.sin(tilt / 2), w: Math.cos(tilt / 2) }, true);
  }

  isWithinSurfaceBounds(position: RAPIER.Vector3) {
    const localPosition = this.worldToLocal(position);
    const halfSize = this.currentMode === 'plane' ? PLANE_HALF_SIZE : CONTAINER_HALF_SIZE;
    return Math.abs(localPosition.x) <= halfSize && Math.abs(localPosition.z) <= halfSize;
  }

  distanceFromSurface(position: RAPIER.Vector3) {
    return this.worldToLocal(position).y - SURFACE_HEIGHT;
  }

  worldToLocal(position: { x: number; y: number; z: number }) {
    this.group.updateWorldMatrix(true, false);
    return this.group.worldToLocal(new THREE.Vector3(position.x, position.y, position.z));
  }

  localToWorld(position: THREE.Vector3) {
    this.group.updateWorldMatrix(true, false);
    return this.group.localToWorld(position.clone());
  }

  worldDirectionToLocal(direction: THREE.Vector3) {
    const quaternion = this.group.getWorldQuaternion(new THREE.Quaternion()).invert();
    return direction.clone().applyQuaternion(quaternion);
  }

  localDirectionToWorld(direction: THREE.Vector3) {
    const quaternion = this.group.getWorldQuaternion(new THREE.Quaternion());
    return direction.clone().applyQuaternion(quaternion);
  }

  createOverflowOutlet() {
    const side = Math.floor(Math.random() * 4);
    const edge = CONTAINER_HALF_SIZE + WALL_THICKNESS + 0.04;
    const offset = THREE.MathUtils.randFloat(
      -CONTAINER_HALF_SIZE * 0.88,
      CONTAINER_HALF_SIZE * 0.88,
    );
    const localPoint = new THREE.Vector3(0, CONTAINER_WALL_HEIGHT + 0.06, 0);
    const localDirection = new THREE.Vector3();
    if (side === 0) {
      localPoint.set(edge, CONTAINER_WALL_HEIGHT + 0.06, offset);
      localDirection.set(1, 0, 0);
    } else if (side === 1) {
      localPoint.set(-edge, CONTAINER_WALL_HEIGHT + 0.06, offset);
      localDirection.set(-1, 0, 0);
    } else if (side === 2) {
      localPoint.set(offset, CONTAINER_WALL_HEIGHT + 0.06, edge);
      localDirection.set(0, 0, 1);
    } else {
      localPoint.set(offset, CONTAINER_WALL_HEIGHT + 0.06, -edge);
      localDirection.set(0, 0, -1);
    }
    const quaternion = this.group.getWorldQuaternion(new THREE.Quaternion());
    return {
      point: this.localToWorld(localPoint),
      direction: localDirection.applyQuaternion(quaternion).normalize(),
    };
  }

  createOverflowOutletAt(localX: number, localZ: number) {
    const edge = CONTAINER_HALF_SIZE + WALL_THICKNESS + 0.04;
    const offsetLimit = CONTAINER_HALF_SIZE * 0.96;
    const localPoint = new THREE.Vector3(0, CONTAINER_WALL_HEIGHT + 0.06, 0);
    const localDirection = new THREE.Vector3();
    const closestToXWall =
      CONTAINER_HALF_SIZE - Math.abs(localX) <= CONTAINER_HALF_SIZE - Math.abs(localZ);
    if (closestToXWall) {
      const side = Math.sign(localX) || (Math.random() < 0.5 ? -1 : 1);
      localPoint.set(
        side * edge,
        CONTAINER_WALL_HEIGHT + 0.06,
        THREE.MathUtils.clamp(localZ, -offsetLimit, offsetLimit),
      );
      localDirection.set(side, 0, 0);
    } else {
      const side = Math.sign(localZ) || (Math.random() < 0.5 ? -1 : 1);
      localPoint.set(
        THREE.MathUtils.clamp(localX, -offsetLimit, offsetLimit),
        CONTAINER_WALL_HEIGHT + 0.06,
        side * edge,
      );
      localDirection.set(0, 0, side);
    }
    return {
      point: this.localToWorld(localPoint),
      direction: this.localDirectionToWorld(localDirection).normalize(),
    };
  }

  updatePlaneClippingPlanes(planes: THREE.Plane[]) {
    const boundaries = [
      { normal: new THREE.Vector3(-1, 0, 0), point: new THREE.Vector3(5, 0, 0) },
      { normal: new THREE.Vector3(1, 0, 0), point: new THREE.Vector3(-5, 0, 0) },
      { normal: new THREE.Vector3(0, 0, -1), point: new THREE.Vector3(0, 0, 5) },
      { normal: new THREE.Vector3(0, 0, 1), point: new THREE.Vector3(0, 0, -5) },
    ];
    for (let index = 0; index < boundaries.length; index += 1) {
      const boundary = boundaries[index];
      planes[index].setFromNormalAndCoplanarPoint(
        this.localDirectionToWorld(boundary.normal).normalize(),
        this.localToWorld(boundary.point),
      );
    }
  }

  createRandomFallingPoint() {
    const halfRange = this.currentMode === 'plane' ? 4.5 : CONTAINER_HALF_SIZE * 0.88;
    const localHeight = this.currentMode === 'plane' ? 2 : CONTAINER_WALL_HEIGHT + 0.7;
    return this.group.localToWorld(
      new THREE.Vector3(
        THREE.MathUtils.randFloat(-halfRange, halfRange),
        localHeight,
        THREE.MathUtils.randFloat(-halfRange, halfRange),
      ),
    );
  }

  getPointerSpawnPoint(ray: THREE.Ray) {
    const normal = this.normal;
    const surfacePoint = this.group.localToWorld(new THREE.Vector3(0, SURFACE_HEIGHT, 0));
    const hit = ray.intersectPlane(
      new THREE.Plane().setFromNormalAndCoplanarPoint(normal, surfacePoint),
      new THREE.Vector3(),
    );
    const localPoint = hit ? this.group.worldToLocal(hit) : new THREE.Vector3();
    const halfRange = this.currentMode === 'plane' ? 4.8 : CONTAINER_HALF_SIZE * 0.88;
    localPoint.x = THREE.MathUtils.clamp(localPoint.x, -halfRange, halfRange);
    localPoint.z = THREE.MathUtils.clamp(localPoint.z, -halfRange, halfRange);
    localPoint.y = this.currentMode === 'plane' ? 1.5 : CONTAINER_WALL_HEIGHT + 0.45;
    return this.group.localToWorld(localPoint);
  }

  private buildEnvironment() {
    this.group =
      this.currentMode === 'plane' ? this.createPlaneVisual() : this.createContainerVisual();
    this.scene.add(this.group);
    this.body = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());

    if (this.currentMode === 'plane') {
      this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(PLANE_HALF_SIZE, SURFACE_HEIGHT, PLANE_HALF_SIZE),
        this.body,
      );
      this.setPlaneTilt(this.planeTilt);
      return;
    }

    const outerHalfSize = CONTAINER_HALF_SIZE + WALL_THICKNESS / 2;
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(outerHalfSize, SURFACE_HEIGHT, outerHalfSize),
      this.body,
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(
        WALL_THICKNESS / 2,
        CONTAINER_WALL_HEIGHT / 2,
        outerHalfSize,
      ).setTranslation(CONTAINER_HALF_SIZE + WALL_THICKNESS / 2, CONTAINER_WALL_HEIGHT / 2, 0),
      this.body,
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(
        WALL_THICKNESS / 2,
        CONTAINER_WALL_HEIGHT / 2,
        outerHalfSize,
      ).setTranslation(-(CONTAINER_HALF_SIZE + WALL_THICKNESS / 2), CONTAINER_WALL_HEIGHT / 2, 0),
      this.body,
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(
        outerHalfSize,
        CONTAINER_WALL_HEIGHT / 2,
        WALL_THICKNESS / 2,
      ).setTranslation(0, CONTAINER_WALL_HEIGHT / 2, CONTAINER_HALF_SIZE + WALL_THICKNESS / 2),
      this.body,
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(
        outerHalfSize,
        CONTAINER_WALL_HEIGHT / 2,
        WALL_THICKNESS / 2,
      ).setTranslation(0, CONTAINER_WALL_HEIGHT / 2, -(CONTAINER_HALF_SIZE + WALL_THICKNESS / 2)),
      this.body,
    );
  }

  private createPlaneVisual() {
    const group = new THREE.Group();
    const plane = new THREE.Mesh(
      new THREE.BoxGeometry(PLANE_HALF_SIZE * 2, SURFACE_HEIGHT * 2, PLANE_HALF_SIZE * 2),
      new THREE.MeshStandardMaterial({ color: 0x19435c, roughness: 0.32, metalness: 0.1 }),
    );
    plane.receiveShadow = true;
    group.add(plane);
    const grid = new THREE.GridHelper(PLANE_HALF_SIZE * 2, 20, 0x5ab4d4, 0x1f5870);
    grid.position.y = SURFACE_HEIGHT + 0.01;
    group.add(grid);
    return group;
  }

  private createContainerVisual() {
    const group = new THREE.Group();
    const outerSize = CONTAINER_HALF_SIZE * 2 + WALL_THICKNESS;
    const floorMaterial = new THREE.MeshStandardMaterial({
      color: 0x163f57,
      roughness: 0.28,
      metalness: 0.12,
    });
    const wallMaterial = new THREE.MeshPhysicalMaterial({
      color: 0x6bc8e8,
      roughness: 0.12,
      transmission: 0.32,
      transparent: true,
      opacity: 0.38,
      side: THREE.DoubleSide,
    });
    const floor = new THREE.Mesh(
      new THREE.BoxGeometry(outerSize, SURFACE_HEIGHT * 2, outerSize),
      floorMaterial,
    );
    floor.receiveShadow = true;
    group.add(floor);

    const wallXGeometry = new THREE.BoxGeometry(WALL_THICKNESS, CONTAINER_WALL_HEIGHT, outerSize);
    const wallZGeometry = new THREE.BoxGeometry(outerSize, CONTAINER_WALL_HEIGHT, WALL_THICKNESS);
    for (const x of [
      -(CONTAINER_HALF_SIZE + WALL_THICKNESS / 2),
      CONTAINER_HALF_SIZE + WALL_THICKNESS / 2,
    ]) {
      const wall = new THREE.Mesh(wallXGeometry, wallMaterial);
      wall.position.set(x, CONTAINER_WALL_HEIGHT / 2, 0);
      wall.receiveShadow = true;
      group.add(wall);
    }
    for (const z of [
      -(CONTAINER_HALF_SIZE + WALL_THICKNESS / 2),
      CONTAINER_HALF_SIZE + WALL_THICKNESS / 2,
    ]) {
      const wall = new THREE.Mesh(wallZGeometry, wallMaterial);
      wall.position.set(0, CONTAINER_WALL_HEIGHT / 2, z);
      wall.receiveShadow = true;
      group.add(wall);
    }
    return group;
  }

  private disposeEnvironment() {
    if (this.body) this.world.removeRigidBody(this.body);
    this.group.traverse((object) => {
      const renderObject = object as THREE.Object3D & {
        geometry?: THREE.BufferGeometry;
        material?: THREE.Material | THREE.Material[];
      };
      renderObject.geometry?.dispose();
      if (!renderObject.material) return;
      const materials = Array.isArray(renderObject.material)
        ? renderObject.material
        : [renderObject.material];
      for (const material of materials) material.dispose();
    });
    this.scene.remove(this.group);
  }
}
