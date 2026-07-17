import * as THREE from 'three';

export class CameraController {
  private theta = 0.65;
  private phi = 1.02;
  private distance = 8.7;
  private readonly target = new THREE.Vector3(0, 0.2, 0);
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private dragging = false;
  private previous = { x: 0, y: 0 };
  private pinchDistance = 0;

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly canvas: HTMLCanvasElement,
    private readonly getSpawnPoint: (event: PointerEvent) => THREE.Vector3,
    private readonly spawn: (point: THREE.Vector3) => void,
  ) {
    this.update();
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('pointercancel', this.onPointerUp);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
  }

  resize() {
    this.camera.aspect = innerWidth / innerHeight;
    this.camera.updateProjectionMatrix();
  }

  private readonly onPointerDown = (event: PointerEvent) => {
    this.canvas.setPointerCapture(event.pointerId);
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (event.pointerType === 'touch' && this.pointers.size === 1) {
      this.spawn(this.getSpawnPoint(event));
      return;
    }
    if (this.pointers.size === 1 && event.button === 2) {
      this.dragging = true;
      this.previous = { x: event.clientX, y: event.clientY };
    }
    if (this.pointers.size === 2) {
      const values = [...this.pointers.values()];
      this.pinchDistance = Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y);
      this.dragging = true;
    }
    if (event.pointerType === 'mouse' && event.button === 0) {
      this.spawn(this.getSpawnPoint(event));
    }
  };

  private readonly onPointerMove = (event: PointerEvent) => {
    if (!this.pointers.has(event.pointerId)) return;
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (!this.dragging) return;

    const values = [...this.pointers.values()];
    if (values.length === 2) {
      const nextDistance = Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y);
      this.distance = THREE.MathUtils.clamp(
        (this.distance * this.pinchDistance) / Math.max(nextDistance, 1),
        3.5,
        15,
      );
      this.pinchDistance = nextDistance;
      this.theta -= (values[1].x - values[0].x) * 0.002;
      this.phi = THREE.MathUtils.clamp(this.phi + (values[1].y - values[0].y) * 0.002, 0.35, 1.45);
      this.update();
      return;
    }

    const dx = event.clientX - this.previous.x;
    const dy = event.clientY - this.previous.y;
    this.theta -= dx * 0.008;
    this.phi = THREE.MathUtils.clamp(this.phi + dy * 0.008, 0.35, 1.45);
    this.previous = { x: event.clientX, y: event.clientY };
    this.update();
  };

  private readonly onPointerUp = (event: PointerEvent) => {
    this.pointers.delete(event.pointerId);
    if (this.pointers.size === 0) this.dragging = false;
  };

  private readonly onWheel = (event: WheelEvent) => {
    event.preventDefault();
    this.distance = THREE.MathUtils.clamp(this.distance + event.deltaY * 0.006, 3.5, 15);
    this.update();
  };

  private update() {
    this.camera.position
      .set(
        Math.sin(this.phi) * Math.sin(this.theta) * this.distance,
        Math.cos(this.phi) * this.distance + 0.3,
        Math.sin(this.phi) * Math.cos(this.theta) * this.distance,
      )
      .add(this.target);
    this.camera.lookAt(this.target);
  }
}
