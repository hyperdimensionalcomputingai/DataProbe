// Depth-aware Three.js renderer for the 3D PCA embedding viewer.
// Dark mode draws incandescent jewel orbs with soft radial bloom and focal-plane bokeh;
// light mode draws studio-lit translucent 3D spheres with specular highlights, aerial perspective,
// and subtle elevation shadows. Both modes share a dotted polar floor plane and gentle default orbit.
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { hexToRgb, pointScaleForCount } from "./embeddings";

export interface Plot3DNode {
  id: number;
  name: string;
  x: number;
  y: number;
  z: number;
  /** Base category hex colour, kept even when receded so dimmed points retain subtle hue. */
  color: string;
}

export interface EmbeddingPlot3DHandle {
  fit: () => void;
  /** Where a point is drawn, in pixels from the stage's top left; null when it isn't in view. */
  screenPosition: (nodeId: number) => { x: number; y: number } | null;
}

interface Props {
  spaceKey: string;
  nodes: Plot3DNode[];
  width: number;
  height: number;
  theme: "light" | "dark";
  accent: string;
  selected?: number;
  near: Set<number>;
  onSelect: (id: number | undefined) => void;
}

interface HoverTip {
  id: number;
  name: string;
  color: string;
  x: number;
  y: number;
}

interface CameraGoal {
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startTarget: THREE.Vector3;
  endTarget: THREE.Vector3;
  startTime: number;
  duration: number;
}

// Point state values passed to shaders via `aState`.
const STATE_RECEDED = -1;
const STATE_NORMAL = 0;
const STATE_NEAR = 1;
const STATE_SELECTED = 2;
const STATE_HOVERED = 3;

const SORT_BUCKETS = 256;

const FLOOR_VERTEX = /* glsl */ `
  attribute float aAlpha;
  uniform float uPixelRatio;
  uniform float uPointSize;
  varying float vAlpha;
  varying float vDist;

  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float dist = max(-mv.z, 1.0);
    vAlpha = aAlpha;
    vDist = dist;
    gl_Position = projectionMatrix * mv;
    gl_PointSize = clamp(uPointSize * uPixelRatio * (260.0 / dist), 1.1 * uPixelRatio, 4.5 * uPixelRatio);
  }
`;

const FLOOR_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  uniform float uFarFade;
  varying float vAlpha;
  varying float vDist;

  void main() {
    vec2 p = (gl_PointCoord - 0.5) * 2.0;
    float r = length(p);
    if (r > 1.0) discard;
    float dotMask = smoothstep(1.0, 0.25, r);
    float distFade = exp(-vDist * uFarFade);
    float alpha = dotMask * vAlpha * uOpacity * distFade;
    if (alpha < 0.004) discard;
    gl_FragColor = vec4(uColor, alpha);
  }
`;

const DARK_HALO_VERTEX = /* glsl */ `
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aState;

  uniform float uScale;
  uniform float uPixelRatio;
  uniform float uMaxPointSize;
  uniform float uFocalDist;
  uniform float uFocalRange;
  uniform float uFogDensity;

  varying vec3 vColor;
  varying float vState;
  varying float vCoc;
  varying float vDepthFade;

  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float dist = max(-mv.z, 1.0);
    float coc = clamp(abs(dist - uFocalDist) / max(uFocalRange, 1.0), 0.0, 1.0);
    // Keep hero & hovered points tack-sharp even while orbiting.
    if (aState >= 1.5) coc *= 0.2;
    else if (aState >= 0.5) coc *= 0.45;

    float depthFade = exp(-max(dist - uFocalDist * 0.55, 0.0) * uFogDensity);
    vColor = aColor;
    vState = aState;
    vCoc = coc;
    vDepthFade = clamp(depthFade, 0.22, 1.0);

    float bokehBoost = 1.0 + coc * 0.72;
    float haloMult = aState > 1.5 && aState < 2.5 ? 4.8 : (aState > 2.5 ? 3.8 : (aState > 0.5 ? 3.6 : 3.2));
    float px = (aSize * haloMult * bokehBoost * uScale * uPixelRatio) / dist;
    gl_PointSize = clamp(px, 3.5 * uPixelRatio, uMaxPointSize);
    gl_Position = projectionMatrix * mv;
  }
`;

const DARK_HALO_FRAGMENT = /* glsl */ `
  uniform vec3 uSelectedTint;

  varying vec3 vColor;
  varying float vState;
  varying float vCoc;
  varying float vDepthFade;

  void main() {
    vec2 p = (gl_PointCoord - 0.5) * 2.0;
    float d2 = dot(p, p);
    if (d2 > 1.0) discard;

    bool isSelected = vState > 1.5 && vState < 2.5;
    bool isHovered = vState > 2.5;
    bool isNear = vState > 0.5 && vState < 1.5;
    bool isReceded = vState < -0.5;

    float outerFalloff = mix(3.6, 1.9, vCoc);
    float innerFalloff = mix(14.5, 4.4, vCoc);
    float outerGlow = exp(-d2 * outerFalloff);
    float innerGlow = exp(-d2 * innerFalloff);
    float edgeMask = smoothstep(1.0, 0.58, sqrt(d2));

    vec3 baseCol = isSelected ? mix(vec3(1.0, 0.99, 0.97), uSelectedTint, 0.16) : vColor;
    // Keep outer bloom rich in true jewel hue; concentrate hot white strictly at the center.
    vec3 glowCol = mix(baseCol, vec3(1.0, 0.995, 0.98), pow(innerGlow, 1.4) * (isSelected ? 0.92 : 0.42));

    float stateGain = isSelected ? 1.25
      : isHovered ? 0.98
      : isNear ? 0.86
      : isReceded ? 0.17
      : 0.62;
    // Out-of-focus foreground bokeh gets softer so it floats cinematically instead of burning out.
    float dofDim = mix(1.0, 0.58, vCoc);
    float intensity = (outerGlow * 0.58 + innerGlow * 0.78) * edgeMask * stateGain * dofDim * vDepthFade;

    if (intensity < 0.004) discard;
    gl_FragColor = vec4(glowCol * intensity, intensity);
  }
`;

const ORB_VERTEX = /* glsl */ `
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aState;

  uniform float uScale;
  uniform float uPixelRatio;
  uniform float uMaxPointSize;
  uniform float uFocalDist;
  uniform float uFocalRange;
  uniform float uNearDist;
  uniform float uFarDist;
  uniform float uLightMode;

  varying vec3 vColor;
  varying float vState;
  varying float vCoc;
  varying float vDepthNorm;

  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float dist = max(-mv.z, 1.0);
    float coc = clamp(abs(dist - uFocalDist) / max(uFocalRange, 1.0), 0.0, 1.0);
    if (aState >= 1.5) coc *= 0.15;
    else if (aState >= 0.5) coc *= 0.4;

    vColor = aColor;
    vState = aState;
    vCoc = coc;
    vDepthNorm = clamp((dist - uNearDist) / max(uFarDist - uNearDist, 1.0), 0.0, 1.0);

    // Light mode pads the sprite slightly to hold soft elevation shadow and crisp selection rings.
    float pad = uLightMode > 0.5
      ? (aState > 1.5 ? 2.05 : 1.54)
      : (1.22 + coc * 0.36);
    float px = (aSize * pad * uScale * uPixelRatio) / dist;
    float minPx = uLightMode > 0.5 ? 4.2 * uPixelRatio : 2.6 * uPixelRatio;
    gl_PointSize = clamp(px, minPx, uMaxPointSize);
    gl_Position = projectionMatrix * mv;
  }
`;

const ORB_FRAGMENT = /* glsl */ `
  uniform float uLightMode;
  uniform vec3 uBgColor;
  uniform vec3 uAccentColor;

  varying vec3 vColor;
  varying float vState;
  varying float vCoc;
  varying float vDepthNorm;

  void main() {
    vec2 p = (gl_PointCoord - 0.5) * 2.0;
    float d = length(p);
    if (d > 1.0) discard;

    bool isSelected = vState > 1.5 && vState < 2.5;
    bool isHovered = vState > 2.5;
    bool isNear = vState > 0.5 && vState < 1.5;
    bool isReceded = vState < -0.5;

    if (uLightMode > 0.5) {
      // LIGHT MODE: studio-lit translucent glass/ceramic 3D spheres with aerial perspective.
      float coreR = (isSelected || isHovered) ? 0.48 : 0.62;
      float edgeSoft = mix(0.048, 0.13, vCoc);
      float sphereMask = smoothstep(coreR + edgeSoft, coreR - edgeSoft, d);

      // Subtle downward-offset soft elevation shadow behind the sphere.
      vec2 shadowOffset = p - vec2(0.04, 0.09);
      float sd = length(shadowOffset);
      float shadowAlpha = exp(-pow(max(sd - coreR * 0.72, 0.0), 2.0) * 14.0)
        * smoothstep(1.0, 0.78, sd)
        * (isReceded ? 0.04 : isSelected ? 0.22 : 0.14)
        * (1.0 - vDepthNorm * 0.45);
      vec3 shadowCol = mix(vec3(0.18, 0.16, 0.15), vColor * 0.38, 0.25);

      // Refined crisp selection / hover halo ring around the bead.
      float ringAlpha = 0.0;
      vec3 ringCol = uAccentColor;
      if (isSelected) {
        float ring = exp(-pow((d - 0.74) / 0.040, 2.0));
        float aura = exp(-pow(max(d - coreR, 0.0) / 0.32, 2.0)) * 0.24;
        ringAlpha = clamp(ring * 0.88 + aura, 0.0, 0.90) * smoothstep(1.0, 0.88, d);
        ringCol = uAccentColor;
      } else if (isHovered) {
        float ring = exp(-pow((d - 0.73) / 0.038, 2.0));
        ringAlpha = ring * 0.72 * smoothstep(1.0, 0.88, d);
        ringCol = mix(vColor, uAccentColor, 0.35);
      }

      // Analytic 3D sphere shading inside coreR.
      vec2 sp = p / max(coreR, 0.001);
      float r2 = min(dot(sp, sp), 1.0);
      float nz = sqrt(max(0.0, 1.0 - r2));
      vec3 N = normalize(vec3(sp.x, -sp.y, nz));

      vec3 L1 = normalize(vec3(-0.52, 0.66, 0.76));
      vec3 H1 = normalize(L1 + vec3(0.0, 0.0, 1.0));
      vec3 L2 = normalize(vec3(0.64, -0.52, 0.44));

      float diff = clamp(dot(N, L1) * 0.56 + 0.48, 0.0, 1.0);
      float spec = pow(max(dot(N, H1), 0.0), 40.0) * (1.0 - vDepthNorm * 0.35);
      float sheen = pow(max(dot(N, H1), 0.0), 8.0);
      float bounce = max(dot(N, L2), 0.0);
      float subsurface = pow(clamp(dot(-N, L1) * 0.5 + 0.5, 0.0, 1.0), 2.1);
      float fresnel = pow(1.0 - nz, 2.4);

      vec3 baseCol = isSelected ? uAccentColor : vColor;
      if (isReceded) {
        float luma = dot(baseCol, vec3(0.299, 0.587, 0.114));
        baseCol = mix(vec3(luma), baseCol, 0.34);
        baseCol = mix(baseCol, uBgColor, 0.40);
      }

      // Rich satin-glass shading: warm key, translucent lower-right glow, crisp specular & rim.
      vec3 lit = baseCol * (0.36 + 0.66 * diff + 0.18 * subsurface)
        + mix(baseCol, vec3(1.0), 0.75) * (0.20 * sheen + 0.16 * bounce)
        + vec3(1.0, 0.995, 0.98) * (isReceded ? 0.24 : 0.80) * spec;
      // Subtle grazing edge darkening separates overlapping beads cleanly.
      lit *= mix(1.0, 0.80, fresnel * (isReceded ? 0.35 : 0.72));
      lit += mix(baseCol, vec3(1.0), 0.6) * fresnel * 0.12;

      // Atmospheric aerial perspective: distant beads fade gently into the warm studio canvas.
      float aerial = vDepthNorm * (isSelected ? 0.08 : isNear ? 0.18 : 0.42);
      lit = mix(lit, uBgColor, aerial);

      float coreAlpha = sphereMask * (isReceded ? mix(0.32, 0.18, vDepthNorm) : mix(0.98, 0.84, vDepthNorm * 0.5));

      // Composite: shadow -> ring -> glossy sphere core.
      vec3 outCol = shadowCol;
      float outAlpha = shadowAlpha;
      outCol = mix(outCol, ringCol, ringAlpha);
      outAlpha = ringAlpha + outAlpha * (1.0 - ringAlpha);
      outCol = mix(outCol, lit, coreAlpha);
      outAlpha = coreAlpha + outAlpha * (1.0 - coreAlpha);

      if (outAlpha < 0.008) discard;
      gl_FragColor = vec4(outCol, outAlpha);
    } else {
      // DARK MODE: jewel-bright luminous orbs with tight incandescent center and silky bloom.
      float coreR = mix(0.52, 0.66, vCoc);
      float edgeSoft = mix(0.14, 0.34, vCoc);
      float mask = smoothstep(coreR + edgeSoft, coreR - edgeSoft, d);
      if (mask < 0.005) discard;

      vec2 sp = p / max(coreR, 0.001);
      float r2 = min(dot(sp, sp), 1.0);
      float nz = sqrt(max(0.0, 1.0 - r2));
      vec3 N = normalize(vec3(sp.x, -sp.y, nz));

      vec3 L1 = normalize(vec3(-0.45, 0.62, 0.82));
      vec3 H1 = normalize(L1 + vec3(0.0, 0.0, 1.0));
      float spec = pow(max(dot(N, H1), 0.0), 32.0) * (1.0 - vCoc * 0.6);
      float hotCenter = pow(nz, mix(2.8, 3.6, vCoc));
      float bodyGlow = pow(nz, 0.9);
      float rim = pow(1.0 - nz, 2.0);

      vec3 baseCol = isSelected ? vec3(1.0, 0.99, 0.97) : vColor;
      vec3 lit = baseCol * (0.48 + 0.68 * bodyGlow)
        + mix(baseCol, vec3(1.0, 0.995, 0.98), isSelected ? 0.95 : 0.78) * hotCenter * (isSelected ? 0.95 : 0.68)
        + vec3(1.0, 0.995, 0.98) * spec * 0.58
        + baseCol * rim * 0.36;

      float depthDim = mix(1.0, 0.52, vDepthNorm);
      float stateAlpha = isSelected ? 1.0
        : isHovered ? 0.98
        : isNear ? 0.95
        : isReceded ? 0.24
        : 0.90;
      float dofAlpha = mix(1.0, 0.58, vCoc);

      vec3 finalCol = mix(uBgColor, lit, depthDim);
      float finalAlpha = mask * stateAlpha * dofAlpha * mix(1.0, 0.72, vDepthNorm);
      if (finalAlpha < 0.008) discard;
      gl_FragColor = vec4(finalCol, finalAlpha);
    }
  }
`;

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function buildPolarFloorGeometry(
  centerX: number,
  floorY: number,
  centerZ: number,
  radius: number,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const alphas: number[] = [];

  const rings = 5;
  for (let r = 1; r <= rings; r++) {
    const frac = r / rings;
    const ringRadius = radius * frac;
    const count = Math.round(36 + r * 24);
    const ringAlpha = (1 - frac * 0.72) * 0.9;
    for (let k = 0; k < count; k++) {
      const angle = (k / count) * Math.PI * 2;
      positions.push(
        centerX + Math.cos(angle) * ringRadius,
        floorY,
        centerZ + Math.sin(angle) * ringRadius,
      );
      alphas.push(ringAlpha);
    }
  }

  // Subtle cross-axis reference dots along the floor plane for orientation while orbiting.
  const spokes = 4;
  const stepsPerSpoke = 16;
  for (let s = 0; s < spokes; s++) {
    const angle = (s / spokes) * Math.PI * 2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    for (let step = 1; step <= stepsPerSpoke; step++) {
      const frac = step / stepsPerSpoke;
      positions.push(
        centerX + cos * radius * frac,
        floorY,
        centerZ + sin * radius * frac,
      );
      alphas.push((1 - frac * 0.78) * 0.55);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(positions), 3),
  );
  geo.setAttribute(
    "aAlpha",
    new THREE.BufferAttribute(new Float32Array(alphas), 1),
  );
  return geo;
}

const EmbeddingPlot3D = forwardRef<EmbeddingPlot3DHandle, Props>(
  function EmbeddingPlot3D(
    { spaceKey, nodes, width, height, theme, accent, selected, near, onSelect },
    ref,
  ) {
    const hostRef = useRef<HTMLDivElement>(null);
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const [rotating, setRotating] = useState(!prefersReducedMotion);
    const [hoverTip, setHoverTip] = useState<HoverTip | null>(null);

    // Live refs read inside the rAF loop without tearing down the WebGL context.
    const nodesRef = useRef(nodes);
    nodesRef.current = nodes;
    const themeRef = useRef(theme);
    themeRef.current = theme;
    const accentRef = useRef(accent);
    accentRef.current = accent;
    const selectedRef = useRef(selected);
    selectedRef.current = selected;
    const nearRef = useRef(near);
    nearRef.current = near;
    const onSelectRef = useRef(onSelect);
    onSelectRef.current = onSelect;
    const rotatingRef = useRef(rotating);
    rotatingRef.current = rotating;

    const hoveredIdxRef = useRef<number>(-1);
    const sceneApiRef = useRef<{
      fit: (animate: boolean) => void;
      focusNode: (nodeId: number) => void;
      screenPosition: EmbeddingPlot3DHandle["screenPosition"];
      syncVisualState: () => void;
      syncGeometry: () => void;
      syncTheme: () => void;
      resize: (w: number, h: number) => void;
    } | null>(null);

    useImperativeHandle(
      ref,
      () => ({
        fit: () => sceneApiRef.current?.fit(true),
        screenPosition: (nodeId) =>
          sceneApiRef.current?.screenPosition(nodeId) ?? null,
      }),
      [],
    );

    // Mount the Three.js scene once; data, selection, theme, and size update in-place.
    useEffect(() => {
      const host = hostRef.current;
      if (!host) return;

      const renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: "high-performance",
      });
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.setClearColor(0x000000, 0);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      renderer.setPixelRatio(dpr);
      renderer.setSize(Math.max(width, 1), Math.max(height, 1), false);
      renderer.domElement.className = "embedding-3d-canvas";
      host.appendChild(renderer.domElement);

      const labelCanvas = document.createElement("canvas");
      labelCanvas.className = "embedding-3d-labels";
      labelCanvas.setAttribute("aria-hidden", "true");
      host.appendChild(labelCanvas);
      const labelCtx = labelCanvas.getContext("2d");

      const gl = renderer.getContext();
      const range = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as
        Float32Array | number[] | null;
      const hwMaxPoint = range?.[1] ? Number(range[1]) : 128;
      const maxPointSize = Math.min(hwMaxPoint, 150 * dpr);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(
        42,
        Math.max(width, 1) / Math.max(height, 1),
        0.5,
        4500,
      );

      const controls = new OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.065;
      controls.enablePan = true;
      controls.rotateSpeed = 0.72;
      controls.zoomSpeed = 0.92;
      controls.panSpeed = 0.75;
      controls.minDistance = 14;
      controls.maxDistance = 1600;
      controls.autoRotate = rotatingRef.current;
      controls.autoRotateSpeed = 0.55;

      let cameraGoal: CameraGoal | null = null;
      let userDragging = false;
      controls.addEventListener("start", () => {
        cameraGoal = null;
        userDragging = true;
        if (rotatingRef.current) {
          rotatingRef.current = false;
          controls.autoRotate = false;
          setRotating(false);
        }
      });
      controls.addEventListener("end", () => {
        userDragging = false;
      });

      // Cloud bounds tracked for camera fit, floor placement, and depth uniforms.
      let cloudCenter = new THREE.Vector3(0, 0, 0);
      let cloudRadius = 100;
      let cloudFitDist = 320;
      let floorPoints: THREE.Points | null = null;

      const floorMaterial = new THREE.ShaderMaterial({
        vertexShader: FLOOR_VERTEX,
        fragmentShader: FLOOR_FRAGMENT,
        uniforms: {
          uPixelRatio: { value: dpr },
          uPointSize: { value: 2.3 },
          uColor: { value: new THREE.Color("#9db8e0") },
          uOpacity: { value: 0.24 },
          uFarFade: { value: 0.0016 },
        },
        transparent: true,
        depthWrite: false,
        depthTest: true,
        blending: THREE.NormalBlending,
      });

      const geometry = new THREE.BufferGeometry();
      const haloMaterial = new THREE.ShaderMaterial({
        vertexShader: DARK_HALO_VERTEX,
        fragmentShader: DARK_HALO_FRAGMENT,
        uniforms: {
          uScale: { value: 360 },
          uPixelRatio: { value: dpr },
          uMaxPointSize: { value: maxPointSize },
          uFocalDist: { value: 300 },
          uFocalRange: { value: 160 },
          uFogDensity: { value: 0.0022 },
          uSelectedTint: { value: new THREE.Color(accentRef.current) },
        },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
      });

      const orbMaterial = new THREE.ShaderMaterial({
        vertexShader: ORB_VERTEX,
        fragmentShader: ORB_FRAGMENT,
        uniforms: {
          uScale: { value: 360 },
          uPixelRatio: { value: dpr },
          uMaxPointSize: { value: maxPointSize },
          uFocalDist: { value: 300 },
          uFocalRange: { value: 160 },
          uNearDist: { value: 160 },
          uFarDist: { value: 440 },
          uLightMode: { value: themeRef.current === "light" ? 1 : 0 },
          uBgColor: {
            value: new THREE.Color(
              themeRef.current === "light" ? "#f5f3ee" : "#07080d",
            ),
          },
          uAccentColor: { value: new THREE.Color(accentRef.current) },
        },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.NormalBlending,
      });

      const haloPoints = new THREE.Points(geometry, haloMaterial);
      haloPoints.renderOrder = 1;
      haloPoints.frustumCulled = false;

      const orbPoints = new THREE.Points(geometry, orbMaterial);
      orbPoints.renderOrder = 2;
      orbPoints.frustumCulled = false;

      scene.add(haloPoints);
      scene.add(orbPoints);

      // Reusable typed arrays for O(N) back-to-front depth sorting.
      let positions = new Float32Array(0);
      let colors = new Float32Array(0);
      let sizes = new Float32Array(0);
      let states = new Float32Array(0);
      let sortedIndices = new Uint32Array(0);
      let depthBuffer = new Float32Array(0);
      let bucketBuffer = new Uint16Array(0);
      const bucketCounts = new Int32Array(SORT_BUCKETS);
      const bucketOffsets = new Int32Array(SORT_BUCKETS);
      const lastSortDir = new THREE.Vector3(0, 0, 0);
      const camForward = new THREE.Vector3();
      let sortDirty = true;
      let baseSize = 6;
      let initialFramed = false;

      const computeFitPosition = (center: THREE.Vector3, dist: number) => {
        const azimuth = 0.62;
        const elevation = 0.34;
        const horiz = Math.cos(elevation) * dist;
        return new THREE.Vector3(
          center.x + Math.sin(azimuth) * horiz,
          center.y + Math.sin(elevation) * dist,
          center.z + Math.cos(azimuth) * horiz,
        );
      };

      const fit = (animate: boolean) => {
        const targetPos = computeFitPosition(cloudCenter, cloudFitDist);
        if (!animate || prefersReducedMotion) {
          cameraGoal = null;
          controls.target.copy(cloudCenter);
          camera.position.copy(targetPos);
          controls.update();
          sortDirty = true;
          return;
        }
        cameraGoal = {
          startPos: camera.position.clone(),
          endPos: targetPos,
          startTarget: controls.target.clone(),
          endTarget: cloudCenter.clone(),
          startTime: performance.now(),
          duration: 560,
        };
      };

      const focusNode = (nodeId: number) => {
        const list = nodesRef.current;
        const target = list.find((n) => n.id === nodeId);
        if (!target) return;
        const endTarget = new THREE.Vector3(target.x, target.y, target.z);
        const offset = new THREE.Vector3().subVectors(
          camera.position,
          controls.target,
        );
        const curDist = offset.length();
        const desiredDist = Math.min(
          Math.max(curDist * 0.72, cloudRadius * 1.15),
          cloudFitDist * 0.92,
        );
        if (offset.length() < 1e-3) {
          offset.set(0.6, 0.35, 0.8);
        }
        offset.normalize().multiplyScalar(desiredDist);
        const endPos = endTarget.clone().add(offset);

        if (prefersReducedMotion) {
          cameraGoal = null;
          controls.target.copy(endTarget);
          camera.position.copy(endPos);
          controls.update();
          sortDirty = true;
          return;
        }
        cameraGoal = {
          startPos: camera.position.clone(),
          endPos,
          startTarget: controls.target.clone(),
          endTarget,
          startTime: performance.now(),
          duration: 520,
        };
      };

      const syncTheme = () => {
        const isLight = themeRef.current === "light";
        orbMaterial.uniforms.uLightMode.value = isLight ? 1 : 0;
        (orbMaterial.uniforms.uBgColor.value as THREE.Color).set(
          isLight ? "#f4f2ec" : "#07080d",
        );
        (orbMaterial.uniforms.uAccentColor.value as THREE.Color).set(
          accentRef.current || (isLight ? "#b45324" : "#f2b088"),
        );
        (haloMaterial.uniforms.uSelectedTint.value as THREE.Color).set(
          accentRef.current || "#f2b088",
        );
        haloPoints.visible = !isLight;

        (floorMaterial.uniforms.uColor.value as THREE.Color).set(
          isLight ? "#7a7368" : "#9db8e0",
        );
        floorMaterial.uniforms.uOpacity.value = isLight ? 0.42 : 0.4;
      };

      const syncVisualState = () => {
        const list = nodesRef.current;
        const count = list.length;
        if (count === 0 || sizes.length !== count) return;
        const sel = selectedRef.current;
        const nearSet = nearRef.current;
        const hoverIdx = hoveredIdxRef.current;
        const hasSelection = sel !== undefined;

        for (let i = 0; i < count; i++) {
          const n = list[i];
          const [r, g, b] = hexToRgb(n.color);
          colors[i * 3] = r;
          colors[i * 3 + 1] = g;
          colors[i * 3 + 2] = b;

          let state = STATE_NORMAL;
          let sizeMult = 1.0;
          if (hasSelection && n.id === sel) {
            state = STATE_SELECTED;
            sizeMult = 1.88;
          } else if (i === hoverIdx) {
            state = STATE_HOVERED;
            sizeMult = 1.46;
          } else if (hasSelection && nearSet.has(n.id)) {
            state = STATE_NEAR;
            sizeMult = 1.28;
          } else if (hasSelection) {
            state = STATE_RECEDED;
            sizeMult = 0.72;
          }
          states[i] = state;
          sizes[i] = baseSize * sizeMult;
        }

        const cAttr = geometry.getAttribute("aColor");
        const sAttr = geometry.getAttribute("aSize");
        const stAttr = geometry.getAttribute("aState");
        if (cAttr) cAttr.needsUpdate = true;
        if (sAttr) sAttr.needsUpdate = true;
        if (stAttr) stAttr.needsUpdate = true;
        sortDirty = true;
      };

      const syncGeometry = () => {
        const list = nodesRef.current;
        const count = list.length;
        hoveredIdxRef.current = -1;
        setHoverTip(null);

        positions = new Float32Array(count * 3);
        colors = new Float32Array(count * 3);
        sizes = new Float32Array(count);
        states = new Float32Array(count);
        sortedIndices = new Uint32Array(count);
        depthBuffer = new Float32Array(count);
        bucketBuffer = new Uint16Array(count);

        let sumX = 0;
        let sumY = 0;
        let sumZ = 0;
        let minY = Infinity;
        for (let i = 0; i < count; i++) {
          const n = list[i];
          positions[i * 3] = n.x;
          positions[i * 3 + 1] = n.y;
          positions[i * 3 + 2] = n.z;
          sortedIndices[i] = i;
          sumX += n.x;
          sumY += n.y;
          sumZ += n.z;
          if (n.y < minY) minY = n.y;
        }

        const cx = count > 0 ? sumX / count : 0;
        const cy = count > 0 ? sumY / count : 0;
        const cz = count > 0 ? sumZ / count : 0;
        cloudCenter.set(cx, cy, cz);

        let maxR2 = 0;
        for (let i = 0; i < count; i++) {
          const dx = list[i].x - cx;
          const dy = list[i].y - cy;
          const dz = list[i].z - cz;
          const r2 = dx * dx + dy * dy + dz * dz;
          if (r2 > maxR2) maxR2 = r2;
        }
        cloudRadius = Math.max(Math.sqrt(maxR2), 28);
        const vHalfFov = (camera.fov * Math.PI) / 360;
        const hHalfFov = Math.atan(
          Math.tan(vHalfFov) * Math.max(camera.aspect, 0.55),
        );
        const limitingHalfFov = Math.min(vHalfFov, hHalfFov);
        cloudFitDist = Math.max(
          (cloudRadius / Math.sin(limitingHalfFov)) * 1.32,
          105,
        );
        baseSize = 4.6 * pointScaleForCount(count);

        geometry.setAttribute(
          "position",
          new THREE.BufferAttribute(positions, 3),
        );
        geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
        geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
        geometry.setAttribute("aState", new THREE.BufferAttribute(states, 1));
        geometry.setIndex(new THREE.BufferAttribute(sortedIndices, 1));
        geometry.computeBoundingSphere();

        // Rebuild the subtle concentric polar floor beneath the cloud.
        if (floorPoints) {
          scene.remove(floorPoints);
          floorPoints.geometry.dispose();
        }
        const floorY =
          (Number.isFinite(minY) ? minY : -cloudRadius) -
          Math.max(cloudRadius * 0.22, 16);
        const floorGeo = buildPolarFloorGeometry(
          cx,
          floorY,
          cz,
          Math.max(cloudRadius * 1.48, 105),
        );
        floorPoints = new THREE.Points(floorGeo, floorMaterial);
        floorPoints.renderOrder = 0;
        floorPoints.frustumCulled = false;
        scene.add(floorPoints);

        syncVisualState();
        if (!initialFramed && count > 0) {
          initialFramed = true;
          fit(false);
        }
      };

      const sortBackToFront = () => {
        const count = nodesRef.current.length;
        if (count <= 1) return;
        camera.getWorldDirection(camForward);
        if (!sortDirty && camForward.dot(lastSortDir) > 0.9985) return;
        lastSortDir.copy(camForward);
        sortDirty = false;

        const fx = camForward.x;
        const fy = camForward.y;
        const fz = camForward.z;
        let minD = Infinity;
        let maxD = -Infinity;

        for (let i = 0; i < count; i++) {
          const d =
            positions[i * 3] * fx +
            positions[i * 3 + 1] * fy +
            positions[i * 3 + 2] * fz;
          depthBuffer[i] = d;
          if (d < minD) minD = d;
          if (d > maxD) maxD = d;
        }

        const span = Math.max(maxD - minD, 1e-5);
        const maxBucket = SORT_BUCKETS - 2; // reserve top bucket for selected/hovered hero orbs
        bucketCounts.fill(0);

        for (let i = 0; i < count; i++) {
          const st = states[i];
          let b: number;
          if (st >= 1.5) {
            b = SORT_BUCKETS - 1;
          } else {
            // Larger projection along camForward = farther away -> draw first (lower bucket).
            const norm = (maxD - depthBuffer[i]) / span;
            b = Math.min(maxBucket, Math.max(0, Math.floor(norm * maxBucket)));
          }
          bucketBuffer[i] = b;
          bucketCounts[b]++;
        }

        let offset = 0;
        for (let b = 0; b < SORT_BUCKETS; b++) {
          bucketOffsets[b] = offset;
          offset += bucketCounts[b];
        }

        for (let i = 0; i < count; i++) {
          const b = bucketBuffer[i];
          sortedIndices[bucketOffsets[b]++] = i;
        }

        const idxAttr = geometry.getIndex();
        if (idxAttr) idxAttr.needsUpdate = true;
      };

      let viewWidth = Math.max(width, 1);
      let viewHeight = Math.max(height, 1);
      const resize = (w: number, h: number) => {
        const safeW = Math.max(w, 1);
        const safeH = Math.max(h, 1);
        viewWidth = safeW;
        viewHeight = safeH;
        camera.aspect = safeW / safeH;
        camera.updateProjectionMatrix();
        renderer.setSize(safeW, safeH, false);
        labelCanvas.width = Math.round(safeW * dpr);
        labelCanvas.height = Math.round(safeH * dpr);
        const vHalfFov = (camera.fov * Math.PI) / 360;
        const hHalfFov = Math.atan(
          Math.tan(vHalfFov) * Math.max(camera.aspect, 0.55),
        );
        cloudFitDist = Math.max(
          (cloudRadius / Math.sin(Math.min(vHalfFov, hHalfFov))) * 1.32,
          105,
        );
        const scale = safeH / (2 * Math.tan((camera.fov * Math.PI) / 360));
        haloMaterial.uniforms.uScale.value = scale;
        orbMaterial.uniforms.uScale.value = scale;
      };

      // Screen-space pixel-accurate picking so small distant orbs and large zoomed orbs both click cleanly.
      const projVec = new THREE.Vector3();
      const pickAt = (
        clientX: number,
        clientY: number,
      ): {
        index: number;
        screenX: number;
        screenY: number;
      } | null => {
        const list = nodesRef.current;
        if (!list.length) return null;
        const rect = renderer.domElement.getBoundingClientRect();
        const mx = clientX - rect.left;
        const my = clientY - rect.top;
        const w = rect.width;
        const h = rect.height;
        if (w <= 0 || h <= 0) return null;

        camera.updateMatrixWorld();
        const scale = h / (2 * Math.tan((camera.fov * Math.PI) / 360));
        let bestIdx = -1;
        let bestScore = Infinity;
        let bestX = 0;
        let bestY = 0;

        for (let i = 0; i < list.length; i++) {
          const n = list[i];
          projVec.set(n.x, n.y, n.z);
          const camDist = camera.position.distanceTo(projVec);
          projVec.project(camera);
          if (projVec.z < -1 || projVec.z > 1) continue;
          const sx = (projVec.x * 0.5 + 0.5) * w;
          const sy = (-projVec.y * 0.5 + 0.5) * h;
          const dx = sx - mx;
          const dy = sy - my;
          const distPx = Math.hypot(dx, dy);
          const orbPx = (sizes[i] * scale) / Math.max(camDist, 1);
          const hitRadius = Math.max(orbPx * 0.85 + 6, 11);
          if (distPx <= hitRadius) {
            // Prefer closer-to-camera spheres when two overlap; break ties by cursor closeness.
            const score = camDist * 0.015 + distPx;
            if (score < bestScore) {
              bestScore = score;
              bestIdx = i;
              bestX = sx;
              bestY = sy;
            }
          }
        }
        return bestIdx >= 0
          ? { index: bestIdx, screenX: bestX, screenY: bestY }
          : null;
      };

      let downX = 0;
      let downY = 0;
      let hoverFramePending = false;
      let lastPointer: { x: number; y: number } | null = null;

      const handlePointerDown = (e: PointerEvent) => {
        downX = e.clientX;
        downY = e.clientY;
      };

      const handlePointerUp = (e: PointerEvent) => {
        if (e.button !== 0) return;
        const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
        if (moved > 5) return;
        const hit = pickAt(e.clientX, e.clientY);
        if (hit) {
          onSelectRef.current(nodesRef.current[hit.index].id);
        } else {
          onSelectRef.current(undefined);
        }
      };

      const updateHover = () => {
        hoverFramePending = false;
        if (userDragging || !lastPointer) return;
        const hit = pickAt(lastPointer.x, lastPointer.y);
        const nextIdx = hit ? hit.index : -1;
        if (nextIdx !== hoveredIdxRef.current) {
          hoveredIdxRef.current = nextIdx;
          syncVisualState();
          renderer.domElement.style.cursor = nextIdx >= 0 ? "pointer" : "grab";
        }
        if (hit) {
          const n = nodesRef.current[hit.index];
          setHoverTip({
            id: n.id,
            name: n.name,
            color: n.color,
            x: hit.screenX,
            y: hit.screenY,
          });
        } else {
          setHoverTip(null);
        }
      };

      const handlePointerMove = (e: PointerEvent) => {
        if (userDragging) {
          if (hoveredIdxRef.current !== -1) {
            hoveredIdxRef.current = -1;
            syncVisualState();
            setHoverTip(null);
          }
          return;
        }
        lastPointer = { x: e.clientX, y: e.clientY };
        if (!hoverFramePending) {
          hoverFramePending = true;
          requestAnimationFrame(updateHover);
        }
      };

      const handlePointerLeave = () => {
        lastPointer = null;
        if (hoveredIdxRef.current !== -1) {
          hoveredIdxRef.current = -1;
          syncVisualState();
        }
        setHoverTip(null);
        renderer.domElement.style.cursor = "grab";
      };

      renderer.domElement.style.cursor = "grab";
      renderer.domElement.addEventListener("pointerdown", handlePointerDown);
      renderer.domElement.addEventListener("pointerup", handlePointerUp);
      renderer.domElement.addEventListener("pointermove", handlePointerMove);
      renderer.domElement.addEventListener("pointerleave", handlePointerLeave);

      const screenPosition = (nodeId: number) => {
        const n = nodesRef.current.find((m) => m.id === nodeId);
        if (!n) return null;
        camera.updateMatrixWorld();
        projVec.set(n.x, n.y, n.z).project(camera);
        if (projVec.z < -1 || projVec.z > 1) return null;
        const rect = renderer.domElement.getBoundingClientRect();
        return {
          x: (projVec.x * 0.5 + 0.5) * rect.width,
          y: (-projVec.y * 0.5 + 0.5) * rect.height,
        };
      };

      sceneApiRef.current = {
        fit,
        focusNode,
        screenPosition,
        syncVisualState,
        syncGeometry,
        syncTheme,
        resize,
      };

      syncTheme();
      syncGeometry();
      resize(width, height);

      let rafId = 0;
      let stationaryReveal = 0;
      let labelsDrawn = false;
      const labelProj = new THREE.Vector3();

      const drawStationaryLabels = (
        focalDist: number,
        nearDist: number,
        farDist: number,
      ) => {
        if (!labelCtx) return;
        const list = nodesRef.current;
        const allowLabels = !rotatingRef.current && !userDragging;
        const targetReveal = allowLabels ? 1 : 0;
        stationaryReveal +=
          (targetReveal - stationaryReveal) * (prefersReducedMotion ? 1 : 0.2);
        if (Math.abs(targetReveal - stationaryReveal) < 0.01)
          stationaryReveal = targetReveal;

        const zoomRatio = cloudFitDist / Math.max(focalDist, 1);
        const zoomReveal = Math.min(Math.max((zoomRatio - 1.45) / 0.4, 0), 1);
        const sel = selectedRef.current;
        const nearSet = nearRef.current;
        const hasSelection = sel !== undefined;

        if (
          list.length === 0 ||
          stationaryReveal < 0.01 ||
          (!hasSelection && zoomReveal < 0.01)
        ) {
          if (labelsDrawn) {
            labelCtx.setTransform(1, 0, 0, 1, 0, 0);
            labelCtx.clearRect(0, 0, labelCanvas.width, labelCanvas.height);
            labelsDrawn = false;
          }
          return;
        }

        const w = viewWidth;
        const h = viewHeight;
        const scale = h / (2 * Math.tan((camera.fov * Math.PI) / 360));
        const hoverIdx = hoveredIdxRef.current;
        const depthSpan = Math.max(farDist - nearDist, 1);

        const candidates: {
          name: string;
          sx: number;
          sy: number;
          orbPx: number;
          camDist: number;
          priority: number;
          alpha: number;
          isSel: boolean;
          isNear: boolean;
        }[] = [];

        camera.updateMatrixWorld();
        for (let i = 0; i < list.length; i++) {
          if (i === hoverIdx) continue;
          const n = list[i];
          const isSel = hasSelection && n.id === sel;
          const isNear = hasSelection && nearSet.has(n.id);
          if (!isSel && !isNear && zoomReveal < 0.01) continue;

          labelProj.set(n.x, n.y, n.z);
          const camDist = camera.position.distanceTo(labelProj);
          labelProj.project(camera);
          if (labelProj.z < -1 || labelProj.z > 1) continue;
          const sx = (labelProj.x * 0.5 + 0.5) * w;
          const sy = (-labelProj.y * 0.5 + 0.5) * h;
          if (sx < -60 || sx > w + 60 || sy < -20 || sy > h + 20) continue;

          const orbPx = Math.min((sizes[i] * scale) / Math.max(camDist, 1), 44);
          const depthNorm = Math.min(
            Math.max((camDist - nearDist) / depthSpan, 0),
            1,
          );
          const depthFade = 1 - depthNorm * 0.45;
          const baseAlpha = isSel
            ? 1
            : isNear
              ? 0.94 * depthFade
              : zoomReveal * (hasSelection ? 0.52 : 0.86) * depthFade;
          const alpha = baseAlpha * stationaryReveal;
          if (alpha < 0.04) continue;

          candidates.push({
            name: n.name,
            sx,
            sy,
            orbPx,
            camDist,
            priority: isSel ? 0 : isNear ? 1 : 2,
            alpha,
            isSel,
            isNear,
          });
        }

        labelCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        labelCtx.clearRect(0, 0, w, h);
        labelsDrawn = true;
        if (!candidates.length) return;

        candidates.sort(
          (a, b) => a.priority - b.priority || a.camDist - b.camDist,
        );

        const isLight = themeRef.current === "light";
        const strokeCol = isLight
          ? "rgba(250, 249, 246, 0.92)"
          : "rgba(7, 8, 13, 0.88)";
        const mainRgb = isLight ? "21, 20, 26" : "241, 240, 236";
        const mutedRgb = isLight ? "90, 88, 100" : "168, 168, 182";

        const placed: { x1: number; y1: number; x2: number; y2: number }[] = [];
        const MAX_LABELS = 48;

        labelCtx.textAlign = "center";
        labelCtx.textBaseline = "top";
        labelCtx.lineJoin = "round";

        for (
          let i = 0;
          i < candidates.length && placed.length < MAX_LABELS;
          i++
        ) {
          const c = candidates[i];
          const fontSize = c.isSel ? 12 : c.isNear ? 11 : 10.5;
          labelCtx.font = `${c.isSel ? "600 " : c.isNear ? "500 " : ""}${fontSize}px system-ui, -apple-system, sans-serif`;
          const textW = labelCtx.measureText(c.name).width;
          const ly = c.sy + c.orbPx * (c.isSel ? 0.92 : 0.78) + 6;
          const padX = 5;
          const padY = 2;
          const x1 = c.sx - textW / 2 - padX;
          const x2 = c.sx + textW / 2 + padX;
          const y1 = ly - padY;
          const y2 = ly + fontSize + padY;

          if (x1 < 4 || x2 > w - 4 || y1 < 4 || y2 > h - 4) continue;

          let overlaps = false;
          for (let j = 0; j < placed.length; j++) {
            const p = placed[j];
            if (x1 < p.x2 && x2 > p.x1 && y1 < p.y2 && y2 > p.y1) {
              overlaps = true;
              break;
            }
          }
          if (overlaps) continue;
          placed.push({ x1, y1, x2, y2 });

          labelCtx.globalAlpha = c.alpha;
          labelCtx.lineWidth = 3.2;
          labelCtx.strokeStyle = strokeCol;
          labelCtx.strokeText(c.name, c.sx, ly);
          labelCtx.fillStyle = `rgb(${c.isSel || c.isNear ? mainRgb : mutedRgb})`;
          labelCtx.fillText(c.name, c.sx, ly);
        }
        labelCtx.globalAlpha = 1;
      };

      const animate = (now: number) => {
        rafId = requestAnimationFrame(animate);

        if (cameraGoal) {
          const t = Math.min(
            (now - cameraGoal.startTime) / cameraGoal.duration,
            1,
          );
          const eased = easeOutCubic(t);
          camera.position
            .copy(cameraGoal.startPos)
            .lerp(cameraGoal.endPos, eased);
          controls.target
            .copy(cameraGoal.startTarget)
            .lerp(cameraGoal.endTarget, eased);
          if (t >= 1) cameraGoal = null;
        }

        controls.autoRotate = rotatingRef.current && !cameraGoal;
        controls.update();

        // Update depth-of-field focal plane & atmospheric depth range around current orbit target.
        const focalDist = Math.max(
          camera.position.distanceTo(controls.target),
          12,
        );
        const focalRange = Math.max(cloudRadius * 1.15, cloudFitDist * 0.44);
        const nearDist = Math.max(4, focalDist - cloudRadius * 1.25);
        const farDist = focalDist + cloudRadius * 1.35;

        haloMaterial.uniforms.uFocalDist.value = focalDist;
        haloMaterial.uniforms.uFocalRange.value = focalRange;
        haloMaterial.uniforms.uFogDensity.value =
          0.36 / Math.max(cloudFitDist, 60);

        orbMaterial.uniforms.uFocalDist.value = focalDist;
        orbMaterial.uniforms.uFocalRange.value = focalRange;
        orbMaterial.uniforms.uNearDist.value = nearDist;
        orbMaterial.uniforms.uFarDist.value = farDist;

        floorMaterial.uniforms.uFarFade.value =
          0.24 / Math.max(cloudFitDist, 60);

        sortBackToFront();
        renderer.render(scene, camera);
        drawStationaryLabels(focalDist, nearDist, farDist);
      };
      rafId = requestAnimationFrame(animate);

      return () => {
        cancelAnimationFrame(rafId);
        sceneApiRef.current = null;
        renderer.domElement.removeEventListener(
          "pointerdown",
          handlePointerDown,
        );
        renderer.domElement.removeEventListener("pointerup", handlePointerUp);
        renderer.domElement.removeEventListener(
          "pointermove",
          handlePointerMove,
        );
        renderer.domElement.removeEventListener(
          "pointerleave",
          handlePointerLeave,
        );
        controls.dispose();
        geometry.dispose();
        haloMaterial.dispose();
        orbMaterial.dispose();
        floorMaterial.dispose();
        if (floorPoints) floorPoints.geometry.dispose();
        renderer.dispose();
        renderer.domElement.remove();
        labelCanvas.remove();
      };
    }, []);

    // Resize WebGL viewport cleanly when container dimensions change.
    useEffect(() => {
      sceneApiRef.current?.resize(width, height);
    }, [width, height]);

    // Rebuild buffers when the projected point cloud changes; re-frame when switching columns.
    const prevSpaceKeyRef = useRef(spaceKey);
    useEffect(() => {
      sceneApiRef.current?.syncGeometry();
      if (prevSpaceKeyRef.current !== spaceKey) {
        prevSpaceKeyRef.current = spaceKey;
        sceneApiRef.current?.fit(false);
      }
    }, [nodes, spaceKey]);

    // Update theme shaders immediately without resetting camera orbit.
    useEffect(() => {
      sceneApiRef.current?.syncTheme();
    }, [theme, accent]);

    // Update highlight states & smoothly frame newly selected points (and pause auto-orbit on selection).
    const prevSelectedRef = useRef<number | undefined>(undefined);
    useEffect(() => {
      sceneApiRef.current?.syncVisualState();
      if (selected !== undefined && selected !== prevSelectedRef.current) {
        if (rotatingRef.current) {
          rotatingRef.current = false;
          setRotating(false);
        }
        sceneApiRef.current?.focusNode(selected);
      }
      prevSelectedRef.current = selected;
    }, [selected, near]);

    // Clamp hover tooltip inside viewport bounds.
    const tipStyle = hoverTip
      ? {
          left: `${Math.min(Math.max(hoverTip.x + 14, 12), Math.max(width - 210, 12))}px`,
          top: `${Math.min(Math.max(hoverTip.y - 16, 12), Math.max(height - 40, 12))}px`,
        }
      : undefined;

    return (
      <div
        ref={hostRef}
        className={`embedding-3d-stage embedding-3d-${theme}`}
        style={{ width, height }}
      >
        {hoverTip && (
          <div className="embedding-3d-tooltip" style={tipStyle} role="tooltip">
            <span
              className="embedding-3d-swatch"
              style={{ background: hoverTip.color }}
            />
            <span>{hoverTip.name}</span>
          </div>
        )}
        <div className="embedding-3d-hud">
          <button
            type="button"
            className="embedding-3d-toggle"
            aria-pressed={rotating}
            aria-label={rotating ? "Pause 3D rotation" : "Resume 3D rotation"}
            title={rotating ? "Pause rotation" : "Rotate view"}
            onClick={() => setRotating((r) => !r)}
          >
            {rotating ? (
              <svg
                width="12"
                height="12"
                viewBox="0 0 12 12"
                aria-hidden="true"
              >
                <rect
                  x="2"
                  y="1.5"
                  width="2.8"
                  height="9"
                  rx="0.8"
                  fill="currentColor"
                />
                <rect
                  x="7.2"
                  y="1.5"
                  width="2.8"
                  height="9"
                  rx="0.8"
                  fill="currentColor"
                />
              </svg>
            ) : (
              <svg
                width="12"
                height="12"
                viewBox="0 0 12 12"
                aria-hidden="true"
              >
                <path d="M2.6 1.6L10.4 6L2.6 10.4Z" fill="currentColor" />
              </svg>
            )}
          </button>
        </div>
      </div>
    );
  },
);

export default EmbeddingPlot3D;
