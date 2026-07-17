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
  private readonly hydrostaticMarks: Uint8Array;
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
    this.hydrostaticMarks = new Uint8Array(cellCount);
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
      // 只平均加入的新水量，保留傾角重力已建立的深度梯度。
      // 若把整片水域重新設為等深，傾斜容器的自由液面會被錯誤拉回與底板平行。
      const sharedDeposit = volume / connected.length;
      for (const index of connected) this.cells[index] += sharedDeposit;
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

  step(deltaTime: number, downhillSlope: THREE.Vector2) {
    if (this.storedVolume <= 0) return;
    this.deltas.fill(0);
    for (let z = 0; z < this.resolution; z += 1) {
      for (let x = 0; x < this.resolution; x += 1) {
        const index = this.index(x, z);
        if (x + 1 < this.resolution) {
          this.transfer(index, this.index(x + 1, z), 1, 0, downhillSlope, deltaTime);
        }
        if (z + 1 < this.resolution) {
          this.transfer(index, this.index(x, z + 1), 0, 1, downhillSlope, deltaTime);
        }
      }
    }
    for (let index = 0; index < this.cells.length; index += 1) {
      this.cells[index] = Math.max(0, this.cells[index] + this.deltas[index]);
    }
  }

  relaxHydrostaticSurface(downhillSlope: THREE.Vector2, blend: number) {
    if (this.storedVolume <= 0 || blend <= 0) return;
    this.hydrostaticMarks.fill(0);
    const interpolation = THREE.MathUtils.clamp(blend, 0, 1);
    for (let seed = 0; seed < this.cells.length; seed += 1) {
      if (this.hydrostaticMarks[seed] === 1 || this.cells[seed] / this.cellArea < this.wetDepth) {
        continue;
      }

      this.connectedCells.length = 0;
      let read = 0;
      let write = 1;
      this.queue[0] = seed;
      this.hydrostaticMarks[seed] = 1;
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
            this.hydrostaticMarks[neighbor] === 1 ||
            this.cells[neighbor] / this.cellArea < this.wetDepth
          ) {
            continue;
          }
          this.hydrostaticMarks[neighbor] = 1;
          this.queue[write++] = neighbor;
        }
      }
      this.relaxConnectedComponent(downhillSlope, interpolation);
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

  getInterpolatedDepthAt(localX: number, localZ: number) {
    const cellX = (localX + this.halfSize) / this.cellSize - 0.5;
    const cellZ = (localZ + this.halfSize) / this.cellSize - 0.5;
    const firstX = THREE.MathUtils.clamp(Math.floor(cellX), 0, this.resolution - 1);
    const firstZ = THREE.MathUtils.clamp(Math.floor(cellZ), 0, this.resolution - 1);
    const secondX = Math.min(firstX + 1, this.resolution - 1);
    const secondZ = Math.min(firstZ + 1, this.resolution - 1);
    const xBlend = THREE.MathUtils.clamp(cellX - Math.floor(cellX), 0, 1);
    const zBlend = THREE.MathUtils.clamp(cellZ - Math.floor(cellZ), 0, 1);
    const top = THREE.MathUtils.lerp(
      this.cells[this.index(firstX, firstZ)] / this.cellArea,
      this.cells[this.index(secondX, firstZ)] / this.cellArea,
      xBlend,
    );
    const bottom = THREE.MathUtils.lerp(
      this.cells[this.index(firstX, secondZ)] / this.cellArea,
      this.cells[this.index(secondX, secondZ)] / this.cellArea,
      xBlend,
    );
    return THREE.MathUtils.lerp(top, bottom, zBlend);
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

  findBoundaryOutlets() {
    const last = this.resolution - 1;
    const sides = [
      { direction: new THREE.Vector3(-1, 0, 0), cells: (offset: number) => [0, offset] as const },
      { direction: new THREE.Vector3(1, 0, 0), cells: (offset: number) => [last, offset] as const },
      { direction: new THREE.Vector3(0, 0, -1), cells: (offset: number) => [offset, 0] as const },
      { direction: new THREE.Vector3(0, 0, 1), cells: (offset: number) => [offset, last] as const },
    ];
    const outlets: Array<GridOutlet & { depth: number }> = [];
    for (const side of sides) {
      let deepest = 0;
      let deepestX = 0;
      let deepestZ = 0;
      for (let offset = 0; offset < this.resolution; offset += 1) {
        const [x, z] = side.cells(offset);
        const depth = this.cells[this.index(x, z)] / this.cellArea;
        if (depth <= deepest) continue;
        deepest = depth;
        deepestX = x;
        deepestZ = z;
      }
      if (deepest < this.wetDepth) continue;
      outlets.push({
        ...this.createOutlet(deepestX, deepestZ, 0),
        localDirection: side.direction,
        depth: deepest,
      });
    }
    return outlets;
  }

  private transfer(
    firstIndex: number,
    secondIndex: number,
    xDirection: number,
    zDirection: number,
    downhillSlope: THREE.Vector2,
    deltaTime: number,
  ) {
    const firstDepth = this.cells[firstIndex] / this.cellArea;
    const secondDepth = this.cells[secondIndex] / this.cellArea;
    const slopeHead = (downhillSlope.x * xDirection + downhillSlope.y * zDirection) * this.cellSize;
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

  private relaxConnectedComponent(downhillSlope: THREE.Vector2, blend: number) {
    let componentVolume = 0;
    let maximumOffset = Number.NEGATIVE_INFINITY;
    let minimumOffset = Number.POSITIVE_INFINITY;
    for (const index of this.connectedCells) {
      componentVolume += this.cells[index];
      const offset = this.getSlopeOffset(index, downhillSlope);
      maximumOffset = Math.max(maximumOffset, offset);
      minimumOffset = Math.min(minimumOffset, offset);
    }

    const targetDepthSum = componentVolume / this.cellArea;
    let lowerLevel = -maximumOffset;
    let upperLevel =
      targetDepthSum + Math.max(Math.abs(minimumOffset), Math.abs(maximumOffset)) + 1;
    for (let iteration = 0; iteration < 20; iteration += 1) {
      const level = (lowerLevel + upperLevel) / 2;
      let depthSum = 0;
      for (const index of this.connectedCells) {
        depthSum += Math.max(0, level + this.getSlopeOffset(index, downhillSlope));
      }
      if (depthSum < targetDepthSum) lowerLevel = level;
      else upperLevel = level;
    }

    const waterLevel = (lowerLevel + upperLevel) / 2;
    let relaxedVolume = 0;
    let deepestIndex = this.connectedCells[0];
    let deepestTarget = 0;
    for (const index of this.connectedCells) {
      const targetDepth = Math.max(0, waterLevel + this.getSlopeOffset(index, downhillSlope));
      const targetVolume = targetDepth * this.cellArea;
      this.cells[index] = THREE.MathUtils.lerp(this.cells[index], targetVolume, blend);
      relaxedVolume += this.cells[index];
      if (targetDepth <= deepestTarget) continue;
      deepestTarget = targetDepth;
      deepestIndex = index;
    }
    // Float32 寫回與二分近似的誤差集中補到最深格，維持連通水域體積守恆。
    this.cells[deepestIndex] = Math.max(
      0,
      this.cells[deepestIndex] + componentVolume - relaxedVolume,
    );
  }

  private getSlopeOffset(index: number, downhillSlope: THREE.Vector2) {
    const x = index % this.resolution;
    const z = Math.floor(index / this.resolution);
    const localX = -this.halfSize + (x + 0.5) * this.cellSize;
    const localZ = -this.halfSize + (z + 0.5) * this.cellSize;
    return downhillSlope.x * localX + downhillSlope.y * localZ;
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
