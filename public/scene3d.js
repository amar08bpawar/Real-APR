import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const stageEl = document.getElementById('apr-3d-stage');
const canvas = document.getElementById('apr-3d-canvas');
const gapPillEl = document.getElementById('stage-gap-pill');

const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
let prefersReducedMotion = reducedMotionQuery.matches;

function updateGapPill(label, hasGap) {
  if (!gapPillEl) return;
  gapPillEl.textContent = label;
  gapPillEl.classList.toggle('has-gap', Boolean(hasGap));
}

function initBalanceScene() {
  if (!stageEl || !canvas) return;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
  } catch {
    // Graceful fallback if WebGL context is unavailable
    stageEl.hidden = true;
    return;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap; // Soft shadows in Three r187 without deprecation warnings

  const scene = new THREE.Scene();

  // Studio IBL from RoomEnvironment so brushed metals & clearcoat read accurately
  const pmrem = new THREE.PMREMGenerator(renderer);
  const roomEnv = new RoomEnvironment();
  const envRT = pmrem.fromScene(roomEnv, 0.04);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.72;
  roomEnv.dispose();
  pmrem.dispose();

  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 40);
  camera.position.set(0, 0.62, 7.15);
  camera.lookAt(0, -0.1, 0);

  // Physically based 3-point + hemisphere light rig
  const hemiLight = new THREE.HemisphereLight(0xe4f5f3, 0xf3e5cc, 0.95);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xfff7ea, 2.65);
  keyLight.name = 'KeySunLight';
  keyLight.position.set(4.2, 7.2, 5.4);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(1024, 1024);
  keyLight.shadow.bias = -0.0004;
  keyLight.shadow.normalBias = 0.018;
  const shadowCam = keyLight.shadow.camera;
  shadowCam.near = 1;
  shadowCam.far = 18;
  shadowCam.left = -3.4;
  shadowCam.right = 3.4;
  shadowCam.top = 2.6;
  shadowCam.bottom = -2.2;
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0x7fd4cf, 0.9);
  rimLight.position.set(-4.5, 3.2, -3.8);
  scene.add(rimLight);

  // Materials (brand-locked: Navy #0B2545, Teal #0F6B6B, Amber #E0921F, Warm Brass/Ivory)
  const navyMetalMat = new THREE.MeshStandardMaterial({
    name: 'NavyAnodized',
    color: 0x0b2545,
    metalness: 0.48,
    roughness: 0.34,
  });

  const brassAccentMat = new THREE.MeshStandardMaterial({
    name: 'WarmNickel',
    color: 0xd6cab4,
    metalness: 0.65,
    roughness: 0.26,
  });

  const tealWeightMat = new THREE.MeshPhysicalMaterial({
    name: 'TealAdvertised',
    color: 0x0f6b6b,
    metalness: 0.32,
    roughness: 0.26,
    clearcoat: 0.45,
    clearcoatRoughness: 0.2,
  });

  const amberFeeMat = new THREE.MeshPhysicalMaterial({
    name: 'AmberFeeStack',
    color: 0xe0921f,
    metalness: 0.42,
    roughness: 0.22,
    clearcoat: 0.65,
    clearcoatRoughness: 0.16,
  });

  const lensGlassMat = new THREE.MeshPhysicalMaterial({
    name: 'InspectionLensGlass',
    color: 0xeef9f8,
    transparent: true,
    opacity: 0.28,
    metalness: 0.05,
    roughness: 0.06,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    reflectivity: 0.95,
    depthWrite: false,
  });

  const shadowCatcherMat = new THREE.ShadowMaterial({
    color: 0x0b2545,
    opacity: 0.13,
  });

  // Ground shadow catcher
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(9, 5), shadowCatcherMat);
  ground.name = 'GroundShadowCatcher';
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -1.1;
  ground.receiveShadow = true;
  scene.add(ground);

  // Root instrument assembly
  const rootGroup = new THREE.Group();
  rootGroup.position.y = -0.06;
  scene.add(rootGroup);

  // Stepped pedestal base + central fulcrum pillar
  const basePlinth = new THREE.Mesh(new THREE.CylinderGeometry(0.92, 1.04, 0.16, 48), navyMetalMat);
  basePlinth.name = 'BasePlinth';
  basePlinth.position.y = -0.96;
  basePlinth.castShadow = true;
  basePlinth.receiveShadow = true;
  rootGroup.add(basePlinth);

  const baseTrim = new THREE.Mesh(new THREE.CylinderGeometry(0.74, 0.82, 0.07, 48), brassAccentMat);
  baseTrim.name = 'BaseTrim';
  baseTrim.position.y = -0.85;
  baseTrim.castShadow = true;
  baseTrim.receiveShadow = true;
  rootGroup.add(baseTrim);

  const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.17, 1.32, 32), navyMetalMat);
  pillar.name = 'FulcrumPillar';
  pillar.position.y = -0.18;
  pillar.castShadow = true;
  pillar.receiveShadow = true;
  rootGroup.add(pillar);

  // Calibration arc ticks behind pointer (InstancedMesh: 11 ticks, 1 draw call)
  const tickCount = 11;
  const tickGeo = new THREE.BoxGeometry(0.024, 0.09, 0.02);
  const tickInst = new THREE.InstancedMesh(tickGeo, brassAccentMat, tickCount);
  tickInst.name = 'CalibrationTicks';
  const dummy = new THREE.Object3D();
  for (let i = 0; i < tickCount; i++) {
    const frac = (i / (tickCount - 1)) * 2 - 1; // -1 .. +1
    const angle = frac * 0.42;
    const radius = 0.62;
    dummy.position.set(
      Math.sin(angle) * radius,
      0.46 + Math.cos(angle) * radius * 0.42,
      -0.12
    );
    dummy.rotation.set(0, 0, -angle);
    dummy.scale.setScalar(i === 5 ? 1.35 : 0.85);
    dummy.updateMatrix();
    tickInst.setMatrixAt(i, dummy.matrix);
  }
  tickInst.instanceMatrix.needsUpdate = true;
  rootGroup.add(tickInst);

  // Pivoting balance beam at y = 0.46
  const beamGroup = new THREE.Group();
  beamGroup.position.set(0, 0.46, 0);
  rootGroup.add(beamGroup);

  const crossbarGeo = new THREE.CylinderGeometry(0.042, 0.042, 3.36, 24);
  crossbarGeo.rotateZ(Math.PI / 2);
  const crossbar = new THREE.Mesh(crossbarGeo, brassAccentMat);
  crossbar.name = 'BalanceCrossbar';
  crossbar.castShadow = true;
  beamGroup.add(crossbar);

  const hubRing = new THREE.Mesh(new THREE.TorusGeometry(0.17, 0.042, 20, 40), navyMetalMat);
  hubRing.name = 'FulcrumHub';
  hubRing.castShadow = true;
  beamGroup.add(hubRing);

  const hubCap = new THREE.Mesh(
    new THREE.CylinderGeometry(0.08, 0.08, 0.12, 24).rotateX(Math.PI / 2),
    brassAccentMat
  );
  hubCap.name = 'FulcrumAxle';
  beamGroup.add(hubCap);

  const pointerNeedle = new THREE.Mesh(new THREE.ConeGeometry(0.042, 0.34, 16), amberFeeMat);
  pointerNeedle.name = 'CalibrationNeedle';
  pointerNeedle.position.set(0, 0.28, 0);
  beamGroup.add(pointerNeedle);

  // Helper to build each suspended pan
  const panGeo = new THREE.CylinderGeometry(0.58, 0.5, 0.07, 40);
  const stemGeo = new THREE.CylinderGeometry(0.022, 0.022, 0.68, 16);
  const collarGeo = new THREE.TorusGeometry(0.065, 0.02, 12, 24);

  function createPanAssembly(xPos, namePrefix) {
    const pivot = new THREE.Group();
    pivot.position.set(xPos, 0, 0);

    const collar = new THREE.Mesh(collarGeo, navyMetalMat);
    collar.name = `${namePrefix}Collar`;
    pivot.add(collar);

    const stem = new THREE.Mesh(stemGeo, brassAccentMat);
    stem.name = `${namePrefix}Stem`;
    stem.position.y = -0.35;
    stem.castShadow = true;
    pivot.add(stem);

    const tray = new THREE.Mesh(panGeo, brassAccentMat);
    tray.name = `${namePrefix}Tray`;
    tray.position.y = -0.7;
    tray.castShadow = true;
    tray.receiveShadow = true;
    pivot.add(tray);

    return pivot;
  }

  // Left pan: Advertised cost (Teal cylinder)
  const leftPanGroup = createPanAssembly(-1.62, 'Advertised');
  beamGroup.add(leftPanGroup);

  const advWeight = new THREE.Mesh(
    new THREE.CylinderGeometry(0.38, 0.38, 0.32, 36),
    tealWeightMat
  );
  advWeight.name = 'AdvertisedRateWeight';
  advWeight.position.y = -0.5;
  advWeight.castShadow = true;
  advWeight.receiveShadow = true;
  leftPanGroup.add(advWeight);

  // Right pan: Real cost (Teal principal weight + stacked Amber hidden-fee discs)
  const rightPanGroup = createPanAssembly(1.62, 'RealCost');
  beamGroup.add(rightPanGroup);

  const realBaseWeight = new THREE.Mesh(
    new THREE.CylinderGeometry(0.38, 0.38, 0.32, 36),
    tealWeightMat
  );
  realBaseWeight.name = 'RealBaseWeight';
  realBaseWeight.position.y = -0.5;
  realBaseWeight.castShadow = true;
  realBaseWeight.receiveShadow = true;
  rightPanGroup.add(realBaseWeight);

  const feeRingGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.095, 36);
  const feeRings = [];
  for (let i = 0; i < 3; i++) {
    const ring = new THREE.Mesh(feeRingGeo, amberFeeMat);
    ring.name = `HiddenFeeDisc${i + 1}`;
    ring.position.y = -0.28 + i * 0.11;
    ring.castShadow = true;
    ring.receiveShadow = true;
    rightPanGroup.add(ring);
    feeRings.push(ring);
  }

  // Optical inspection lens hovering slightly in front
  const lensGroup = new THREE.Group();
  lensGroup.position.set(0.75, 0.05, 0.62);
  rootGroup.add(lensGroup);

  const lensBezel = new THREE.Mesh(new THREE.TorusGeometry(0.36, 0.032, 20, 48), navyMetalMat);
  lensBezel.name = 'InspectionLensBezel';
  lensBezel.castShadow = true;
  lensGroup.add(lensBezel);

  const lensGlass = new THREE.Mesh(
    new THREE.CylinderGeometry(0.345, 0.345, 0.025, 40).rotateX(Math.PI / 2),
    lensGlassMat
  );
  lensGlass.name = 'InspectionLens';
  lensGroup.add(lensGlass);

  const lensHandle = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.032, 0.36, 16), brassAccentMat);
  lensHandle.name = 'InspectionLensHandle';
  lensHandle.position.set(0.28, -0.28, 0);
  lensHandle.rotation.z = Math.PI / 4;
  lensGroup.add(lensHandle);

  // Simulation state (hookean spring for beam + exponential camera damping)
  const sim = {
    step: 1,
    extracting: false,
    gapPoints: 1.8, // Subtle default visual hint showing fee disc concept
    hasConfirmedGap: false,
    beamAngle: -0.05,
    beamVelocity: 0,
    targetBeamAngle: -0.05,
    feeScale: 0.45,
    targetFeeScale: 0.45,
    pointerX: 0,
    pointerY: 0,
    dragYaw: 0,
    isDragging: false,
    lastDragX: 0,
    inViewport: true,
  };

  function resize() {
    const rect = stageEl.getBoundingClientRect();
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(1, Math.floor(rect.height));
    camera.aspect = width / height;
    // Widen FOV gently on narrow aspect ratios so neither pan crowds the card border
    camera.fov = camera.aspect < 1.65 ? 38 : 33;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
  }

  const resizeObserver = new ResizeObserver(() => resize());
  resizeObserver.observe(stageEl);
  resize();

  // Pointer parallax & drag-to-inspect
  stageEl.addEventListener('pointermove', (e) => {
    const rect = stageEl.getBoundingClientRect();
    const nx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    const ny = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
    sim.pointerX = Math.max(-1, Math.min(1, nx));
    sim.pointerY = Math.max(-1, Math.min(1, ny));

    if (sim.isDragging) {
      const dx = e.clientX - sim.lastDragX;
      sim.lastDragX = e.clientX;
      sim.dragYaw = Math.max(-0.55, Math.min(0.55, sim.dragYaw + dx * 0.008));
    }
  });

  stageEl.addEventListener('pointerdown', (e) => {
    sim.isDragging = true;
    sim.lastDragX = e.clientX;
    // Gentle tactile spring nudge when tapped/clicked
    if (!prefersReducedMotion) {
      sim.beamVelocity -= 0.38;
    }
  });

  window.addEventListener('pointerup', () => {
    sim.isDragging = false;
  });

  stageEl.addEventListener('pointerleave', () => {
    sim.isDragging = false;
    sim.pointerX = 0;
    sim.pointerY = 0;
  });

  // React to Real APR UI state transitions & calculations
  window.addEventListener('realapr:update', (event) => {
    const detail = event.detail || {};
    if (typeof detail.step === 'number') {
      sim.step = detail.step;
    }
    if (typeof detail.extracting === 'boolean') {
      sim.extracting = detail.extracting;
    }

    if (typeof detail.effectiveGapPct === 'number' && Number.isFinite(detail.effectiveGapPct)) {
      const gap = Math.max(0, detail.effectiveGapPct);
      sim.gapPoints = gap;
      sim.hasConfirmedGap = Boolean(detail.confirmed);
      sim.targetBeamAngle = -Math.min(0.3, gap * 0.024);
      sim.targetFeeScale = gap <= 0.01 ? 0.001 : Math.min(1.28, 0.35 + gap * 0.065);
      if (!prefersReducedMotion) {
        sim.beamVelocity -= 0.25;
      }

      if (detail.pillText) {
        updateGapPill(detail.pillText, gap > 0.01);
      }
    } else if (detail.reset) {
      sim.gapPoints = 1.8;
      sim.hasConfirmedGap = false;
      sim.targetBeamAngle = -0.05;
      sim.targetFeeScale = 0.45;
      updateGapPill('0.00 pp gap', false);
    }

    if (prefersReducedMotion) {
      renderAtTime(0, 0.016);
    }
  });

  function renderAtTime(elapsed, dt) {
    const clampedDt = Math.min(dt, 0.05);

    if (prefersReducedMotion) {
      sim.beamAngle = sim.targetBeamAngle;
      sim.feeScale = sim.targetFeeScale;
    } else {
      // Underdamped spring physics on balance beam
      const idleBreath = sim.hasConfirmedGap ? Math.sin(elapsed * 1.4) * 0.008 : Math.sin(elapsed * 1.3) * 0.022;
      const goalAngle = sim.targetBeamAngle + idleBreath;
      const stiffness = 42;
      const damping = 6.8;
      const accel = -stiffness * (sim.beamAngle - goalAngle) - damping * sim.beamVelocity;
      sim.beamVelocity += accel * clampedDt;
      sim.beamAngle += sim.beamVelocity * clampedDt;

      // Smooth exponential damping on fee ring height
      const alpha = 1 - Math.exp(-7.5 * clampedDt);
      sim.feeScale += (sim.targetFeeScale - sim.feeScale) * alpha;
    }

    beamGroup.rotation.z = sim.beamAngle;
    // Keep suspended pans hanging plumb under gravity
    leftPanGroup.rotation.z = -sim.beamAngle;
    rightPanGroup.rotation.z = -sim.beamAngle;

    // Scale & stack the 3 amber fee discs cleanly above the right-hand base weight
    const visibleScale = Math.max(0.001, sim.feeScale);
    for (let i = 0; i < feeRings.length; i++) {
      const ring = feeRings[i];
      ring.visible = visibleScale > 0.02;
      ring.scale.set(1, visibleScale, 1);
      const h = 0.095 * visibleScale;
      ring.position.y = -0.34 + h * 0.5 + i * (h + 0.012);
    }

    // Optical inspection lens glides smoothly toward the fee stack
    const scanSpeed = sim.extracting ? 3.4 : 1.1;
    const lensGoalX = sim.step === 1 && !sim.extracting
      ? Math.sin(elapsed * scanSpeed) * 0.85
      : 1.28;
    const lensGoalY = sim.extracting
      ? 0.05 + Math.cos(elapsed * 4.2) * 0.14
      : -0.02 + Math.sin(elapsed * 1.6) * 0.04;

    if (prefersReducedMotion) {
      lensGroup.position.set(1.18, -0.02, 0.62);
      lensGroup.rotation.set(0, -0.18, 0);
    } else {
      const lensAlpha = 1 - Math.exp(-4.5 * clampedDt);
      lensGroup.position.x += (lensGoalX - lensGroup.position.x) * lensAlpha;
      lensGroup.position.y += (lensGoalY - lensGroup.position.y) * lensAlpha;
      lensGroup.rotation.y = -lensGroup.position.x * 0.16;
    }

    // Smooth pointer-damped yaw & camera parallax
    const targetYaw = sim.dragYaw + sim.pointerX * 0.24;
    const targetPitch = sim.pointerY * -0.1;
    if (prefersReducedMotion) {
      rootGroup.rotation.y = sim.dragYaw;
      rootGroup.rotation.x = 0;
    } else {
      const rotAlpha = 1 - Math.exp(-6 * clampedDt);
      rootGroup.rotation.y += (targetYaw - rootGroup.rotation.y) * rotAlpha;
      rootGroup.rotation.x += (targetPitch - rootGroup.rotation.x) * rotAlpha;
    }

    renderer.render(scene, camera);
  }

  // Expose scene & renderer for inspection / lighting verification
  Object.assign(window, { scene, renderer });
  window.__realApr3D = { scene, renderer, camera };

  // Deterministic ?t=N freeze support for visual verification
  const fixedTimeParam = new URLSearchParams(window.location.search).get('t');
  if (fixedTimeParam !== null && !Number.isNaN(Number(fixedTimeParam))) {
    const fixedT = Number(fixedTimeParam);
    sim.beamAngle = sim.targetBeamAngle;
    sim.feeScale = sim.targetFeeScale;
    renderAtTime(fixedT, 0.016);
    window.__ready = true;
    return;
  }

  const timer = new THREE.Timer();
  timer.connect(document);

  // Pause GPU work when stage is scrolled out of view
  const io = new IntersectionObserver(
    (entries) => {
      sim.inViewport = Boolean(entries[0]?.isIntersecting);
    },
    { threshold: 0.01 }
  );
  io.observe(stageEl);

  function startLoop() {
    if (prefersReducedMotion) {
      renderer.setAnimationLoop(null);
      renderAtTime(0, 0.016);
      window.__ready = true;
      return;
    }

    renderer.setAnimationLoop((timestamp) => {
      timer.update(timestamp);
      if (!sim.inViewport) return;
      renderAtTime(timer.getElapsed(), timer.getDelta());
      window.__ready = true;
    });
  }

  reducedMotionQuery.addEventListener('change', (e) => {
    prefersReducedMotion = e.matches;
    startLoop();
  });

  startLoop();

  // Explicit GPU memory disposal on page unload
  window.addEventListener('pagehide', () => {
    renderer.setAnimationLoop(null);
    resizeObserver.disconnect();
    io.disconnect();
    timer.dispose();
    scene.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          for (const key in m) {
            const val = m[key];
            if (val && val.isTexture) val.dispose();
          }
          m.dispose();
        }
      }
    });
    envRT.dispose();
    renderer.dispose();
  });
}

initBalanceScene();
