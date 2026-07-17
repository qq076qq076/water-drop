import * as THREE from 'three';

export const LIGHT_BLUE_WATER = 0x9bdfff;

export function applyWaterDisplayColor(
  target: THREE.Color,
  source: THREE.Color,
  colorful: boolean,
) {
  return colorful ? target.copy(source) : target.setHex(LIGHT_BLUE_WATER);
}
