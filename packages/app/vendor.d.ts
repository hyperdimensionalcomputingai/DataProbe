/** Vite resolves `?url` imports to the emitted asset's same-origin URL. */
declare module "*?url" {
  const url: string;
  export default url;
}
declare module "d3-force-3d" {
  /** Force already used by react-force-graph; radius follows the shared type style. */
  export function forceCollide<T>(radius: (node: T) => number): {
    (alpha: number): void;
    initialize(nodes: T[], random?: () => number, dimensions?: number): void;
  };
  type PositionForce<T> = {
    (alpha: number): void;
    initialize(nodes: T[], random?: () => number, dimensions?: number): void;
    strength(value: number | ((node: T) => number)): PositionForce<T>;
  };
  /** Pulls nodes toward a coordinate, fixed or per node; DataProbe uses it to keep components together. */
  export function forceX<T>(
    x?: number | ((node: T) => number),
  ): PositionForce<T>;
  export function forceY<T>(
    y?: number | ((node: T) => number),
  ): PositionForce<T>;
}
declare module "three" {
  export const SRGBColorSpace: string;
  export const AdditiveBlending: number;
  export const NormalBlending: number;
  export const DoubleSide: number;
  export class Vector3 {
    x: number;
    y: number;
    z: number;
    constructor(x?: number, y?: number, z?: number);
    set(x: number, y: number, z: number): this;
    copy(v: Vector3): this;
    clone(): Vector3;
    add(v: Vector3): this;
    sub(v: Vector3): this;
    subVectors(a: Vector3, b: Vector3): this;
    multiplyScalar(s: number): this;
    normalize(): this;
    length(): number;
    distanceTo(v: Vector3): number;
    dot(v: Vector3): number;
    lerp(v: Vector3, alpha: number): this;
    project(camera: PerspectiveCamera): this;
  }
  export class Color {
    r: number;
    g: number;
    b: number;
    constructor(color?: string | number);
    set(color: string | number): this;
  }
  export class BufferAttribute {
    array: ArrayLike<number> & { [index: number]: number };
    needsUpdate: boolean;
    constructor(array: ArrayLike<number>, itemSize: number);
  }
  export class BufferGeometry {
    setAttribute(name: string, attribute: BufferAttribute): this;
    getAttribute(name: string): BufferAttribute | undefined;
    setIndex(index: BufferAttribute | number[] | null): this;
    getIndex(): BufferAttribute | null;
    computeBoundingSphere(): void;
    dispose(): void;
  }
  export class ShaderMaterial {
    uniforms: Record<string, { value: unknown }>;
    transparent: boolean;
    depthTest: boolean;
    depthWrite: boolean;
    blending: number;
    side: number;
    constructor(params?: {
      vertexShader?: string;
      fragmentShader?: string;
      uniforms?: Record<string, { value: unknown }>;
      transparent?: boolean;
      depthTest?: boolean;
      depthWrite?: boolean;
      blending?: number;
      side?: number;
    });
    dispose(): void;
  }
  export class Mesh {
    geometry: BufferGeometry;
    material: ShaderMaterial;
    renderOrder: number;
    frustumCulled: boolean;
    visible: boolean;
    constructor(geometry?: BufferGeometry, material?: ShaderMaterial);
  }
  export class Points {
    geometry: BufferGeometry;
    material: ShaderMaterial;
    renderOrder: number;
    frustumCulled: boolean;
    visible: boolean;
    constructor(geometry?: BufferGeometry, material?: ShaderMaterial);
  }
  export class Scene {
    add(...objects: unknown[]): this;
    remove(...objects: unknown[]): this;
  }
  export class PerspectiveCamera {
    fov: number;
    aspect: number;
    near: number;
    far: number;
    position: Vector3;
    constructor(fov?: number, aspect?: number, near?: number, far?: number);
    updateProjectionMatrix(): void;
    updateMatrixWorld(force?: boolean): void;
    getWorldDirection(target: Vector3): Vector3;
  }
  export class WebGLRenderer {
    domElement: HTMLCanvasElement;
    outputColorSpace: string;
    constructor(params?: {
      antialias?: boolean;
      alpha?: boolean;
      powerPreference?: string;
    });
    setPixelRatio(value: number): void;
    setSize(width: number, height: number, updateStyle?: boolean): void;
    setClearColor(color: string | number, alpha?: number): void;
    getContext(): WebGLRenderingContext | WebGL2RenderingContext;
    render(scene: Scene, camera: PerspectiveCamera): void;
    dispose(): void;
  }
}
declare module "three/examples/jsm/controls/OrbitControls.js" {
  import type { PerspectiveCamera, Vector3 } from "three";
  export class OrbitControls {
    target: Vector3;
    enableDamping: boolean;
    dampingFactor: number;
    enablePan: boolean;
    rotateSpeed: number;
    zoomSpeed: number;
    panSpeed: number;
    minDistance: number;
    maxDistance: number;
    autoRotate: boolean;
    autoRotateSpeed: number;
    constructor(camera: PerspectiveCamera, domElement: HTMLElement);
    update(): boolean;
    dispose(): void;
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
  }
}
