import * as THREE from 'three';

export class RainController {
  private timer: number | undefined;
  private isActive = false;
  private rate: number;

  constructor(
    private readonly button: HTMLButtonElement,
    private readonly createPoint: () => THREE.Vector3,
    private readonly spawn: (point: THREE.Vector3) => void,
    rate = 7,
    private labels = { start: '開始下雨', stop: '停止下雨' },
  ) {
    this.rate = rate;
    button.addEventListener('click', this.toggle);
    this.updateButton();
  }

  setRate(rate: number) {
    this.rate = rate;
    if (this.isActive) {
      this.scheduleNextDrop();
    }
  }

  setLabels(labels: { start: string; stop: string }) {
    this.labels = labels;
    this.updateButton();
  }

  private readonly toggle = () => {
    if (this.isActive) {
      this.stop();
    } else {
      this.start();
    }
  };

  private start() {
    this.isActive = true;
    this.spawn(this.createPoint());
    this.scheduleNextDrop();
    this.updateButton();
  }

  private stop() {
    this.isActive = false;
    if (this.timer !== undefined) window.clearInterval(this.timer);
    this.timer = undefined;
    this.updateButton();
  }

  private scheduleNextDrop() {
    if (this.timer !== undefined) window.clearInterval(this.timer);
    this.timer = window.setInterval(() => this.spawn(this.createPoint()), 1000 / this.rate);
  }

  private updateButton() {
    this.button.textContent = this.isActive ? this.labels.stop : this.labels.start;
    this.button.setAttribute('aria-pressed', String(this.isActive));
  }
}
