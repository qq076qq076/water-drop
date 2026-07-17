import * as THREE from 'three';

export type GridOutlet = {
  volume: number;
  localX: number;
  localZ: number;
  localDirection: THREE.Vector3;
};

type GridOptions = {
  halfSize: number;
  resolution: number;
  levelingRate?: number;
  spreadRate?: number;
  wetDepth?: number;
};

const NEIGHBORS = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
] as const;

/**
 * 場景無關的淺水格網。格子只保存體積，場景負責提供坡度及邊界型態。
 */
export class SurfaceLiquidGrid {
  readonly cells: Float32Array;
  readonly resolution: number;
  readonly halfSize: number;
  readonly wetDepth: number;
  private readonly deltas: Float32Array;
  private readonly visitMarks: Uint32Array;
  private readonly queue: Int32Array;
  private readonly connectedCells: number[] = [];
  private readonly levelingRate: number;
  private readonly spreadRate: number;
  private visitGeneration = 0;
  private storedVolume = 0;

  constructor(options: GridOptions) {
    this.halfSize = options.halfSize;
    this.resolution = options.resolution;
    this.levelingRate = options.levelingRate ?? 5.5;
    this.spreadRate = options.spreadRate ?? 0.55;
    this.wetDepth = options.wetDepth ?? 0.00008;
    const cellCount = this.resolution ** 2;
    this.cells = new Float32Array(cellCount);
    this.deltas = new Float32Array(cellCount);
    this.visitMarks = new Uint32Array(cellCount);
    this.queue = new Int32Array(cellCount);
  }

  get volume() {
    return this.storedVolume;
  }

  get size() {
    return this.halfSize * 2;
  }

  get cellSize() {
    return this.size / this.resolution;
  }

  get cellArea() {
    return this.cellSize ** 2;
  }

  clear() {
    this.cells.fill(0);
    this.deltas.fill(0);
    this.storedVolume = 0;
  }

  contains(localX: number, localZ: number, margin = 0) {
    return Math.abs(localX) <= this.halfSize + margin && Math.abs(localZ) <= this.halfSize + margin;
  }

  addDeposit(localX: number, localZ: number, volume: number, radius: number, impactSpeed: number) {
    if (volume <= 0) return;
    const center = this.getCell(localX, localZ);
    const connected = this.getConnectedCells(center.x, center.z);
    this.storedVolume += volume;
    if (connected.length > 0) {
      const total = connected.reduce((sum, index) => sum + this.cells[index], volume);
      const shared = total / connected.length;
      for (const index of connected) this.cells[index] = shared;
      return;
    }

    const spreadCells = THREE.MathUtils.clamp(
      Math.ceil(radius / this.cellSize + impactSpeed * 0.08),
      1,
      12,
    );
    const targets: number[] = [];
    for (let zOffset = -spreadCells; zOffset <= spreadCells; zOffset += 1) {
      for (let xOffset = -spreadCells; xOffset <= spreadCells; xOffset += 1) {
        if (xOffset ** 2 + zOffset ** 2 > spreadCells ** 2) continue;
        const x = center.x + xOffset;
        const z = center.z + zOffset;
        if (!this.isCellInside(x, z)) continue;
        targets.push(this.index(x, z));
      }
    }
    const shared = volume / Math.max(1, targets.length);
    for (const index of targets) this.cells[index] += shared;
  }

  step(deltaTime: number, downhill: THREE.Vector2) {
    if (this.storedVolume <= 0) return;
    this.deltas.fill(0);
    for (let z = 0; z < this.resolution; z += 1) {
      for (let x = 0; x < this.resolution; x += 1) {
        const index = this.index(x, z);
        if (x + 1 < this.resolution) {
          this.transfer(index, this.index(x + 1, z), 1, 0, downhill, deltaTime);
        }
        if (z + 1 < this.resolution) {
          this.transfer(index, this.index(x, z + 1), 0, 1, downhill, deltaTime);
        }
      }
    }
    for (let index = 0; index < this.cells.length; index += 1) {
      this.cells[index] = Math.max(0, this.cells[index] + this.deltas[index]);
    }
  }

  getDepthAt(localX: number, localZ: number) {
    const cell = this.getCell(localX, localZ);
    let maximumDepth = 0;
    for (let zOffset = -1; zOffset <= 1; zOffset += 1) {
      for (let xOffset = -1; xOffset <= 1; xOffset += 1) {
        const x = cell.x + xOffset;
        const z = cell.z + zOffset;
        if (!this.isCellInside(x, z)) continue;
        maximumDepth = Math.max(maximumDepth, this.cells[this.index(x, z)] / this.cellArea);
      }
    }
    return maximumDepth;
  }

  getVertexDepth(vertexX: number, vertexZ: number) {
    let total = 0;
    let samples = 0;
    for (let zOffset = -1; zOffset <= 0; zOffset += 1) {
      for (let xOffset = -1; xOffset <= 0; xOffset += 1) {
        const x = vertexX + xOffset;
        const z = vertexZ + zOffset;
        if (!this.isCellInside(x, z)) continue;
        total += this.cells[this.index(x, z)] / this.cellArea;
        samples += 1;
      }
    }
    return samples > 0 ? total / samples : 0;
  }

  isWetCell(x: number, z: number) {
    return this.cells[this.index(x, z)] / this.cellArea >= this.wetDepth;
  }

  releaseClosedBoundary(maximumDepth: number, displacementDepth = 0) {
    const outlets: GridOutlet[] = [];
    for (let z = 0; z < this.resolution; z += 1) {
      for (let x = 0; x < this.resolution; x += 1) {
        if (!this.isBoundary(x, z)) continue;
        const index = this.index(x, z);
        const excessDepth = this.cells[index] / this.cellArea + displacementDepth - maximumDepth;
        if (excessDepth <= 0) continue;
        const volume = Math.min(this.cells[index], excessDepth * this.cellArea);
        if (volume <= 0) continue;
        this.cells[index] -= volume;
        this.storedVolume -= volume;
        outlets.push(this.createOutlet(x, z, volume));
      }
    }
    return outlets;
  }

  releaseOpenBoundary(deltaTime: number, downhill: THREE.Vector2) {
    const outlets: GridOutlet[] = [];
    for (let z = 0; z < this.resolution; z += 1) {
      for (let x = 0; x < this.resolution; x += 1) {
        if (!this.isBoundary(x, z)) continue;
        const index = this.index(x, z);
        const volume = this.cells[index];
        if (volume / this.cellArea < this.wetDepth) continue;
        const direction = this.getBoundaryDirection(x, z);
        const downhillOutflow = Math.max(0, downhill.x * direction.x + downhill.y * direction.z);
        const drainFraction = 1 - Math.exp(-(4.5 + downhillOutflow * 1.4) * deltaTime);
        const drained = Math.min(volume, volume * drainFraction);
        this.cells[index] -= drained;
        this.storedVolume -= drained;
        outlets.push(this.createOutlet(x, z, drained));
      }
    }
    return outlets;
  }

  removeProportionally(volume: number) {
    if (volume <= 0 || this.storedVolume <= 0) return 0;
    const removed = Math.min(volume, this.storedVolume);
    const ratio = (this.storedVolume - removed) / this.storedVolume;
    for (let index = 0; index < this.cells.length; index += 1) this.cells[index] *= ratio;
    this.storedVolume -= removed;
    return removed;
  }

  findDeepestBoundary() {
    let best: GridOutlet | undefined;
    let bestDepth = 0;
    for (let z = 0; z < this.resolution; z += 1) {
      for (let x = 0; x < this.resolution; x += 1) {
        if (!this.isBoundary(x, z)) continue;
        const depth = this.cells[this.index(x, z)] / this.cellArea;
        if (depth <= bestDepth) continue;
        bestDepth = depth;
        best = this.createOutlet(x, z, 0);
      }
    }
    return best ? { ...best, depth: bestDepth } : undefined;
  }

  private transfer(
    firstIndex: number,
    secondIndex: number,
    xDirection: number,
    zDirection: number,
    downhill: THREE.Vector2,
    deltaTime: number,
  ) {
    const firstDepth = this.cells[firstIndex] / this.cellArea;
    const secondDepth = this.cells[secondIndex] / this.cellArea;
    const slopeHead = (downhill.x * xDirection + downhill.y * zDirection) * this.cellSize * 0.055;
    const difference = firstDepth - secondDepth + slopeHead;
    if (Math.abs(difference) < 0.0005) return;
    const sourceIndex = difference > 0 ? firstIndex : secondIndex;
    const targetIndex = difference > 0 ? secondIndex : firstIndex;
    const bothWet = firstDepth >= this.wetDepth && secondDepth >= this.wetDepth;
    const rate = bothWet ? this.levelingRate : this.spreadRate;
    const requested = Math.abs(difference) * this.cellArea * rate * deltaTime;
    const available = Math.max(0, this.cells[sourceIndex] + this.deltas[sourceIndex]);
    const transfer = Math.min(requested, available * 0.22);
    this.deltas[sourceIndex] -= transfer;
    this.deltas[targetIndex] += transfer;
  }

  private getConnectedCells(startX: number, startZ: number) {
    this.connectedCells.length = 0;
    let seedX = startX;
    let seedZ = startZ;
    let startIndex = this.index(seedX, seedZ);
    if (this.cells[startIndex] / this.cellArea < this.wetDepth) {
      let deepest = 0;
      for (let zOffset = -1; zOffset <= 1; zOffset += 1) {
        for (let xOffset = -1; xOffset <= 1; xOffset += 1) {
          const x = startX + xOffset;
          const z = startZ + zOffset;
          if (!this.isCellInside(x, z)) continue;
          const depth = this.cells[this.index(x, z)] / this.cellArea;
          if (depth <= deepest) continue;
          deepest = depth;
          seedX = x;
          seedZ = z;
          startIndex = this.index(x, z);
        }
      }
      if (deepest < this.wetDepth) return this.connectedCells;
    }

    this.visitGeneration += 1;
    if (this.visitGeneration === 0xffffffff) {
      this.visitMarks.fill(0);
      this.visitGeneration = 1;
    }
    let read = 0;
    let write = 1;
    this.queue[0] = startIndex;
    this.visitMarks[startIndex] = this.visitGeneration;
    while (read < write) {
      const index = this.queue[read++];
      this.connectedCells.push(index);
      const x = index % this.resolution;
      const z = Math.floor(index / this.resolution);
      for (const [xOffset, zOffset] of NEIGHBORS) {
        const neighborX = x + xOffset;
        const neighborZ = z + zOffset;
        if (!this.isCellInside(neighborX, neighborZ)) continue;
        const neighbor = this.index(neighborX, neighborZ);
        if (
          this.visitMarks[neighbor] === this.visitGeneration ||
          this.cells[neighbor] / this.cellArea < this.wetDepth
        ) {
          continue;
        }
        this.visitMarks[neighbor] = this.visitGeneration;
        this.queue[write++] = neighbor;
      }
    }
    return this.connectedCells;
  }

  private getCell(localX: number, localZ: number) {
    return {
      x: THREE.MathUtils.clamp(
        Math.floor(((localX + this.halfSize) / this.size) * this.resolution),
        0,
        this.resolution - 1,
      ),
      z: THREE.MathUtils.clamp(
        Math.floor(((localZ + this.halfSize) / this.size) * this.resolution),
        0,
        this.resolution - 1,
      ),
    };
  }

  private createOutlet(x: number, z: number, volume: number): GridOutlet {
    return {
      volume,
      localX: -this.halfSize + (x + 0.5) * this.cellSize,
      localZ: -this.halfSize + (z + 0.5) * this.cellSize,
      localDirection: this.getBoundaryDirection(x, z),
    };
  }

  private getBoundaryDirection(x: number, z: number) {
    const distances = [x, this.resolution - 1 - x, z, this.resolution - 1 - z];
    const closest = distances.indexOf(Math.min(...distances));
    if (closest === 0) return new THREE.Vector3(-1, 0, 0);
    if (closest === 1) return new THREE.Vector3(1, 0, 0);
    if (closest === 2) return new THREE.Vector3(0, 0, -1);
    return new THREE.Vector3(0, 0, 1);
  }

  private isBoundary(x: number, z: number) {
    return x === 0 || z === 0 || x === this.resolution - 1 || z === this.resolution - 1;
  }

  private isCellInside(x: number, z: number) {
    return x >= 0 && z >= 0 && x < this.resolution && z < this.resolution;
  }

  private index(x: number, z: number) {
    return z * this.resolution + x;
  }
}
