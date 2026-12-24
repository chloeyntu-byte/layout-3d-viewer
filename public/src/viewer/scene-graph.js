// Scene, camera, root groups, lights and shared scratch objects.
import * as THREE from '../../vendor/three.module.min.js';

export const scene = new THREE.Scene();
export const camera = new THREE.PerspectiveCamera(50, 1, 0.05, 10000);
export const layoutRoot = new THREE.Group();
export const routingRoot = new THREE.Group();
export const connectorRoot = new THREE.Group();
export const instanceRoot = new THREE.Group();
export const pinRoot = new THREE.Group();
export const gridRoot = new THREE.Group();
export const axisRoot = new THREE.Group();
layoutRoot.add(routingRoot, connectorRoot, instanceRoot, pinRoot);
scene.add(layoutRoot, gridRoot, axisRoot);

export const headLight = new THREE.DirectionalLight(0xffffff, 0.66);
camera.add(headLight);
scene.add(camera);
export const hemiLight = new THREE.HemisphereLight(0xf8f4e8, 0x303640, 1.4);
scene.add(hemiLight);
export const ambientLight = new THREE.AmbientLight(0xffffff, 0.14);
scene.add(ambientLight);
export const keyLight = new THREE.DirectionalLight(0xffffff, 2.0);
keyLight.position.set(30, 60, 26);
scene.add(keyLight);
export const rimLight = new THREE.DirectionalLight(0xf2a65a, 0.7);
rimLight.position.set(-45, 28, -36);
scene.add(rimLight);
const temporaryMatrix = new THREE.Matrix4();
export const temporaryColor = new THREE.Color();
export const surfaceTintColor = new THREE.Color(0x474d4b);
export const selectionNetColor = new THREE.Color(0xffd166);
export const selectionPathColor = new THREE.Color(0x5eead4);
export const exactSelectionColor = new THREE.Color(0xffffff);
export const defaultSelectionNetColor = selectionNetColor.clone();
export const defaultSelectionPathColor = selectionPathColor.clone();
export const focusBackgroundColor = new THREE.Color();
