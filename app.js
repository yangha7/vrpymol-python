import * as THREE from "three";
import { GLTFLoader } from "./vendor/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "./vendor/jsm/controls/OrbitControls.js";
import { VRButton } from "./vendor/jsm/webxr/VRButton.js";
import { mergeVertices } from "./vendor/jsm/utils/BufferGeometryUtils.js";

const hud = document.getElementById("hud");

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x00004d);

// Where the molecule sits in world space. In an immersive session the
// viewer's own head starts at the origin (x=z=0, local-floor height), so the
// model has to sit out in front along -Z -- at z=0 it renders inside/under
// the viewer's head. The desktop camera looks at the same spot.
const MODEL_ANCHOR = new THREE.Vector3(0, 1.2, -0.5);
const DEFAULT_CAMERA_POSITION = new THREE.Vector3(0, 1.4, 1.5);
const DEFAULT_CONTROLS_TARGET = MODEL_ANCHOR.clone();

const camera = new THREE.PerspectiveCamera(
  60,
  window.innerWidth / window.innerHeight,
  0.01,
  1000,
);
camera.position.copy(DEFAULT_CAMERA_POSITION);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
document.body.appendChild(renderer.domElement);
document.body.appendChild(VRButton.createButton(renderer));

scene.add(new THREE.HemisphereLight(0xffffff, 0x444466, 1.2));
const directional = new THREE.DirectionalLight(0xffffff, 1.0);
directional.position.set(1, 2, 1);
scene.add(directional);

// rotate: left-drag, zoom: scroll, pan: right-drag -- all on by default.
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.copy(DEFAULT_CONTROLS_TARGET);
controls.update();

let currentModel = null;
let currentFit = null; // {scale, center, position} computed once per molecule, reapplied by "reset view"
const loader = new GLTFLoader();

// --- objects: one rigid body each ---
//
// Every loaded object (the first molecule and any added after it) hangs off
// `currentModel` in a group of its own, whose transform is the object's
// pose. Atom coordinates and layer geometry stay in the object's file frame;
// the pose places it in the model's frame. Moving an object is therefore a
// change of one matrix, and two objects cut from one PDB entry (whose files
// share that entry's frame) are in their crystal arrangement exactly when
// their poses are equal.
const objectRoots = new Map(); // object name -> THREE.Group, child of currentModel
const PLACEMENT_MARGIN = 5; // Angstroms between objects placed side by side

// An atom's position in the model's frame (currentModel's local space, in
// Angstroms): its file coordinates moved by its object's pose.
function modelPosition(atom, target = new THREE.Vector3()) {
  target.fromArray(atom.coord);
  const root = objectRoots.get(atom.object);
  if (root) target.applyMatrix4(root.matrix);
  return target;
}

// Bounding box of each object's atoms, in its file frame.
function objectBoxes(atoms) {
  const boxes = new Map();
  const point = new THREE.Vector3();
  for (const atom of atoms) {
    if (!boxes.has(atom.object)) boxes.set(atom.object, new THREE.Box3());
    boxes.get(atom.object).expandByPoint(point.fromArray(atom.coord));
  }
  return boxes;
}

function setPose(root, matrix) {
  matrix.decompose(root.position, root.quaternion, root.scale);
  root.scale.set(1, 1, 1); // rigid: an object never changes size against another
  root.updateMatrix();
}

// --- scene: one layer per representation ---
//
// Each representation (cartoon, sticks, ...) of the current molecule is
// loaded as its own glTF "layer" under one shared root, and the browser
// decides residue by residue which part of each layer is drawn. That is what
// lets part of a molecule be sticks and the rest cartoon without asking
// PyMOL to re-export, so it also works in the static build where there is
// no PyMOL to ask. Layers are fetched the first time something is shown in
// them.
//
// The root (`currentModel`) is what gets fitted, grabbed and zoomed. It is
// only replaced when the set of loaded objects changes, so changing
// representation or colour no longer resets the view.

function fitToBox(placed) {
  const box = placed.clone();
  if (box.isEmpty()) box.setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(2, 2, 2));
  box.expandByScalar(2); // Angstroms: about one atom radius, so spheres fit too
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const targetSize = 0.3; // metres: a comfortable hand-held size
  const scale = targetSize / Math.max(size.x, size.y, size.z);
  return {
    scale,
    // model-local, so it stays valid as the zoom pivot however the model is
    // later moved, rotated, scaled or reparented.
    center,
    position: new THREE.Vector3(
      MODEL_ANCHOR.x - center.x * scale,
      MODEL_ANCHOR.y - center.y * scale,
      MODEL_ANCHOR.z - center.z * scale,
    ),
  };
}

function applyFit(object, fit) {
  // The fit position assumes an unrotated model, so the rotation a grab
  // left behind has to go too, or "reset view" would put the molecule off
  // to one side of where it belongs.
  object.quaternion.identity();
  object.scale.setScalar(fit.scale);
  object.position.copy(fit.position);
}

// A new set of objects. Objects that were already loaded (same name, same
// molecule) keep their pose and their start pose; new ones are placed to the
// right of everything placed so far, level with the first object.
function startNewModel(atoms, objects) {
  const kept = new Map();
  for (const [name, root] of objectRoots) {
    if (objects[name] === sceneObjects[name]) {
      kept.set(name, { pose: root.matrix.clone(), start: root.userData.startPose });
    }
  }
  if (currentModel) currentModel.parent?.remove(currentModel);
  // Everything that hung off the old model goes with it.
  grabbers.length = 0;
  twoHand = null;
  objectGrabs.clear();
  measurementGroup = null;
  pendingPicks = [];
  measurements = [];
  measurementLabels = [];
  hoverMarker = null;
  hoverAtom = null;
  measureHud.textContent = " ";
  selectionMarkers = [];
  hbondDashes = [];
  shownHbonds.clear();
  dockVisuals = null;
  currentModel = new THREE.Group();
  currentModel.name = "molecule";
  objectRoots.clear();
  const boxes = objectBoxes(atoms);
  const placed = new THREE.Box3();
  let level = null; // centre of the first object, as placed: the others line up with it
  for (const name of Object.keys(objects)) {
    const root = new THREE.Group();
    root.name = `object-${name}`;
    root.userData.objectName = name;
    const box = boxes.get(name) || new THREE.Box3(new THREE.Vector3(), new THREE.Vector3());
    root.userData.center = box.getCenter(new THREE.Vector3()); // file frame: the pivot it turns about
    if (kept.has(name)) {
      setPose(root, kept.get(name).pose);
      root.userData.startPose = kept.get(name).start;
    } else {
      if (!placed.isEmpty()) {
        const center = root.userData.center;
        const size = box.getSize(new THREE.Vector3());
        root.position.set(
          placed.max.x + PLACEMENT_MARGIN + size.x / 2 - center.x,
          level.y - center.y,
          level.z - center.z,
        );
      }
      root.updateMatrix();
      root.userData.startPose = root.matrix.clone();
    }
    const box2 = box.clone().applyMatrix4(root.matrix);
    if (!level) level = box2.getCenter(new THREE.Vector3());
    placed.union(box2);
    currentModel.add(root);
    objectRoots.set(name, root);
  }
  currentFit = fitToBox(placed);
  applyFit(currentModel, currentFit);
  scene.add(currentModel);
}

let availableReps = []; // representations this build can draw, in menu order
const shownByRep = new Map(); // rep -> Set of residue keys drawn in that rep
// Colouring scheme per residue: `baseScheme` for the whole scene, with
// per-residue exceptions. A scheme's colours are PyMOL's, baked into the
// layer file, so residues in different schemes are drawn from different
// layers of the same representation -- hence a layer per (rep, scheme).
let baseScheme = "default";
const residueScheme = new Map(); // residue key -> scheme, where it differs from baseScheme
const layers = new Map(); // "rep|scheme" -> {rep, scheme, state: "loading"|"ready"|"missing", root, parts}

// Polar hydrogens (on N and O) are added by PyMOL, since crystal structures
// have none. They come as overlay layers -- "this representation, hydrogens
// only" -- drawn for the residues listed here, on top of the normal layer.
const HYDROGEN_REPS = new Set(["sticks", "ball_and_stick", "spheres", "lines"]);
const hydrogenKeys = new Set(); // residue keys whose hydrogens are shown
let sceneHydrogens = null; // the hydrogen atoms themselves; null until fetched
let hydrogensByParent = new Map(); // "object|index" of an N or O -> its hydrogens
let hydrogenById = new Map(); // "object|index" of a hydrogen -> the hydrogen

function schemeOfKey(key) {
  return residueScheme.get(key) ?? baseScheme;
}

// The layers drawing `rep`'s heavy atoms, or with `hydrogens` its hydrogen
// overlays.
function layersOfRep(rep, hydrogens = false) {
  return Array.from(layers.values()).filter(
    (layer) => layer.rep === rep && Boolean(layer.hydrogens) === hydrogens,
  );
}
let staleLayers = []; // previous scene's layers, kept on screen until the new ones arrive
let sceneRequestInFlight = false;
// True from the moment a scene change (molecule, colouring, a setting) is
// queued until its reload starts. Representation toggles made meanwhile are
// remembered but fetch nothing: the layer they would fetch belongs to the
// scene that is about to be replaced.
let sceneChangePending = false;

function disposeLayer(layer) {
  if (!layer.root) return;
  layer.root.parent?.remove(layer.root);
  layer.root.traverse((object) => {
    object.geometry?.dispose();
    object.material?.dispose?.();
  });
}

// Spatial hash over atoms, for "which residue is this triangle part of".
const GRID_CELL = 4; // Angstroms
function gridKey(ix, iy, iz) {
  return (ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791);
}

function buildAtomGrid(atoms) {
  const grid = { atoms, cells: new Map() };
  atoms.forEach((atom, i) => {
    const key = gridKey(
      Math.floor(atom.coord[0] / GRID_CELL),
      Math.floor(atom.coord[1] / GRID_CELL),
      Math.floor(atom.coord[2] / GRID_CELL),
    );
    if (!grid.cells.has(key)) grid.cells.set(key, []);
    grid.cells.get(key).push(i);
  });
  return grid;
}

// Calls visit(atom, squaredDistance) for every atom in the cells within
// `reach` cells of the point.
function visitNearbyAtoms(grid, x, y, z, reach, visit) {
  const cx = Math.floor(x / GRID_CELL);
  const cy = Math.floor(y / GRID_CELL);
  const cz = Math.floor(z / GRID_CELL);
  for (let ix = cx - reach; ix <= cx + reach; ix++) {
    for (let iy = cy - reach; iy <= cy + reach; iy++) {
      for (let iz = cz - reach; iz <= cz + reach; iz++) {
        const cell = grid.cells.get(gridKey(ix, iy, iz));
        if (!cell) continue;
        for (const i of cell) {
          const atom = grid.atoms[i];
          const dx = atom.coord[0] - x;
          const dy = atom.coord[1] - y;
          const dz = atom.coord[2] - z;
          visit(atom, dx * dx + dy * dy + dz * dz);
        }
      }
    }
  }
}

function nearestAtom(grid, x, y, z) {
  let best = null;
  let bestDist = Infinity;
  const visit = (atom, dist) => {
    if (dist < bestDist) {
      best = atom;
      bestDist = dist;
    }
  };
  // The nearest atom in the searched block of cells is the true nearest
  // only if it is closer than the block's margin; widen until that holds.
  for (const reach of [1, 2, 4]) {
    visitNearbyAtoms(grid, x, y, z, reach, visit);
    if (bestDist <= (reach * GRID_CELL) ** 2) return best;
  }
  for (const atom of grid.atoms) {
    visit(atom, (atom.coord[0] - x) ** 2 + (atom.coord[1] - y) ** 2 + (atom.coord[2] - z) ** 2);
  }
  return best;
}

// PyMOL's van der Waals radii in Angstroms, for telling whose sphere a
// triangle of the spheres layer belongs to.
const VDW_RADIUS = { H: 1.2, C: 1.7, N: 1.55, O: 1.52, S: 1.8, P: 1.8, F: 1.47 };
const VDW_DEFAULT = 1.8;

let atomGrids = new Map(); // object name -> grids over its atoms, built on demand

// Grids over one object's atoms, in its file frame. Per object, because two
// objects can overlap in their file frames (the two halves of a complex do)
// and a triangle must only ever be handed to an atom of its own object.
function getAtomGrids(object) {
  if (!atomGrids.has(object)) {
    const atoms = sceneAtoms.filter((atom) => atom.object === object);
    // Cartoon and ribbon run through the C-alphas, so their triangles are
    // matched against C-alphas only: cuts then fall midway between residues
    // instead of wherever a side chain happens to come close. Residues with
    // no C-alpha (nucleic acids, ligands) keep all their atoms.
    const hasAlphaCarbon = new Set(
      atoms.filter((atom) => atom.name === "CA").map((atom) => residueKey(atom)),
    );
    atomGrids.set(object, {
      all: buildAtomGrid(atoms),
      backbone: buildAtomGrid(
        atoms.filter((atom) => atom.name === "CA" || !hasAlphaCarbon.has(residueKey(atom))),
      ),
    });
  }
  return atomGrids.get(object);
}

// The atom nearest a point given in the model's frame, over every object,
// or null.
function nearestAtomInModel(point) {
  let best = null;
  let bestDist = Infinity;
  const local = new THREE.Vector3();
  const inverse = new THREE.Matrix4();
  for (const [name, root] of objectRoots) {
    const grid = getAtomGrids(name).all;
    if (grid.atoms.length === 0) continue;
    local.copy(point).applyMatrix4(inverse.copy(root.matrix).invert());
    const atom = nearestAtom(grid, local.x, local.y, local.z);
    const dist = local.distanceToSquared(new THREE.Vector3().fromArray(atom.coord));
    if (dist < bestDist) {
      best = atom;
      bestDist = dist;
    }
  }
  return best;
}

// Returns a function (x, y, z, nx, ny, nz) -> the atom (or null) a
// triangle of `object` with that centroid and unit normal belongs to, in
// its file frame. The triangle's residue is that atom's.
function atomAssigner(rep, object) {
  const grids = getAtomGrids(object);
  if (rep === "cartoon" || rep === "ribbon") {
    return (x, y, z) => nearestAtom(grids.backbone, x, y, z);
  }
  if (rep !== "spheres") {
    return (x, y, z) => nearestAtom(grids.all, x, y, z);
  }
  // Space-filling spheres overlap, so "nearest atom centre" would hand the
  // part of one atom's sphere that lies inside its neighbour to the
  // neighbour, leaving a hole when only one of the two is shown. The owner
  // is instead the atom whose sphere the triangle actually lies on: at its
  // radius from the centre, facing straight out from it.
  const sphereScale = Number(document.getElementById("sphere-scale").value) || 1;
  return (x, y, z, nx, ny, nz) => {
    let best = null;
    let bestCost = Infinity;
    visitNearbyAtoms(grids.all, x, y, z, 1, (atom, dist2) => {
      const dist = Math.sqrt(dist2) || 1e-6;
      const radius = (VDW_RADIUS[atom.element] || VDW_DEFAULT) * sphereScale;
      const outward =
        ((x - atom.coord[0]) * nx + (y - atom.coord[1]) * ny + (z - atom.coord[2]) * nz) / dist;
      const cost = Math.abs(dist - radius) + (1 - Math.abs(outward)); // Angstroms
      if (cost < bestCost) {
        best = atom;
        bestCost = cost;
      }
    });
    return best || nearestAtom(grids.all, x, y, z);
  };
}

// Round things -- atoms, bonds, molecular surfaces -- are exported as
// triangle meshes with no normals, which three.js then lights one flat
// facet at a time. Giving each vertex the average normal of the triangles
// around it shades them as the smooth shapes they stand for. Cartoon and
// ribbon are left faceted: their meshes have real sharp edges (the rims of
// strands and arrows) that averaging would smear.
const SMOOTH_REPS = new Set([
  "sticks",
  "ball_and_stick",
  "spheres",
  "lines",
  "nonbonded",
  "nb_spheres",
  "dots",
  "surface",
]);

function smoothLayer(root) {
  root.traverse((object) => {
    if (!object.isMesh) return;
    let geometry = object.geometry;
    // Averaging needs neighbouring triangles to share vertices. The static
    // build's files are already welded; the live server's sticks are
    // triangle soup (and carry an unused texture coordinate per vertex that
    // would stop identical vertices from merging).
    if (!geometry.index) {
      geometry.deleteAttribute("uv");
      geometry = mergeVertices(geometry);
      object.geometry.dispose();
      object.geometry = geometry;
    }
    geometry.computeVertexNormals();
    object.material.flatShading = false; // GLTFLoader turns it on when a mesh has no normals
    object.material.needsUpdate = true;
  });
}

// Work out which residue every triangle of a freshly loaded layer belongs
// to, and give each mesh an index buffer that can be rewritten to draw any
// subset of them.
function buildLayerParts(root, rep, hydrogens, object) {
  // A hydrogen sits within about 1 A of the atom it is bonded to, so
  // "nearest atom" finds its residue whatever the representation.
  const assign = atomAssigner(hydrogens ? "hydrogens" : rep, object);
  const ordinalOf = (atom) => (atom ? residueByKey.get(residueKey(atom)).ordinal : -1);
  const parts = [];
  const vertex = new THREE.Vector3();
  root.updateMatrixWorld(true); // not yet in the scene, so "world" is the atom frame
  root.traverse((object) => {
    if (!object.isMesh) return;
    const geometry = object.geometry;
    const position = geometry.attributes.position;
    const coords = new Float32Array(position.count * 3);
    for (let i = 0; i < position.count; i++) {
      vertex.fromBufferAttribute(position, i).applyMatrix4(object.matrixWorld);
      coords[3 * i] = vertex.x;
      coords[3 * i + 1] = vertex.y;
      coords[3 * i + 2] = vertex.z;
    }
    let source;
    if (geometry.index) {
      source = geometry.index.array;
    } else {
      source = new Uint32Array(position.count);
      for (let i = 0; i < source.length; i++) source[i] = i;
    }
    const triangleCount = Math.floor(source.length / 3);
    const owner = new Int32Array(triangleCount); // residue ordinal of each triangle
    const ownerAtom = new Int32Array(triangleCount); // and its atom (sceneIndex)
    for (let t = 0; t < triangleCount; t++) {
      const a = 3 * source[3 * t];
      const b = 3 * source[3 * t + 1];
      const c = 3 * source[3 * t + 2];
      const ux = coords[b] - coords[a];
      const uy = coords[b + 1] - coords[a + 1];
      const uz = coords[b + 2] - coords[a + 2];
      const vx = coords[c] - coords[a];
      const vy = coords[c + 1] - coords[a + 1];
      const vz = coords[c + 2] - coords[a + 2];
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const length = Math.hypot(nx, ny, nz) || 1;
      nx /= length;
      ny /= length;
      nz /= length;
      const atom = assign(
        (coords[a] + coords[b] + coords[c]) / 3,
        (coords[a + 1] + coords[b + 1] + coords[c + 1]) / 3,
        (coords[a + 2] + coords[b + 2] + coords[c + 2]) / 3,
        nx,
        ny,
        nz,
      );
      owner[t] = ordinalOf(atom);
      ownerAtom[t] = atom ? atom.sceneIndex : -1;
    }
    // One reusable index buffer per mesh, rewritten in place and trimmed
    // with drawRange, so toggling visibility never allocates GPU buffers.
    const index = new THREE.BufferAttribute(new source.constructor(source.length), 1);
    geometry.setIndex(index);
    // For painting: which residue each vertex belongs to (a vertex shared
    // across a residue boundary goes to whichever triangle claims it
    // first), and the colours PyMOL gave it, to paint over and restore.
    const vertexOwner = new Int32Array(position.count).fill(-1);
    const vertexAtom = new Int32Array(position.count).fill(-1); // the same, by atom
    for (let t = 0; t < triangleCount; t++) {
      for (let k = 0; k < 3; k++) {
        const v = source[3 * t + k];
        if (vertexOwner[v] < 0) {
          vertexOwner[v] = owner[t];
          vertexAtom[v] = ownerAtom[t];
        }
      }
    }
    const color = geometry.attributes.color;
    parts.push({
      object,
      source,
      owner,
      index,
      vertexOwner,
      vertexAtom,
      verticesByAtom: null, // sceneIndex -> vertex indices, built when first needed
      baseColors: color ? color.array.slice() : null,
      painted: false,
      ghosts: [], // see-through copies of the mesh, one per opacity level in use
      visibleTriangles: 0,
      transparentTriangles: 0,
    });
  });
  return parts;
}

// A see-through copy of a mesh: the same vertex buffers, its own index
// buffer and a transparent material. Triangles of see-through residues are
// drawn by this copy and left out of the opaque original.
function makeGhost(part, level) {
  const geometry = new THREE.BufferGeometry();
  for (const [name, attribute] of Object.entries(part.object.geometry.attributes)) {
    geometry.setAttribute(name, attribute);
  }
  const index = new THREE.BufferAttribute(new part.source.constructor(part.source.length), 1);
  geometry.setIndex(index);
  const material = part.object.material.clone();
  material.transparent = true;
  material.opacity = OPACITY_LEVELS[level];
  material.depthWrite = false; // or it would hide what is behind it after all
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = `${part.object.name}-seethrough-${level}`;
  mesh.position.copy(part.object.position);
  mesh.quaternion.copy(part.object.quaternion);
  mesh.scale.copy(part.object.scale);
  part.object.parent.add(mesh);
  return { mesh, index };
}

function paintPart(part, colorByOrdinal) {
  if (!part.baseColors) return;
  if (colorByOrdinal || part.painted) {
    const attribute = part.object.geometry.attributes.color;
    attribute.array.set(part.baseColors);
    if (colorByOrdinal) {
      for (let v = 0; v < part.vertexOwner.length; v++) {
        const color = colorByOrdinal[part.vertexOwner[v]];
        // glTF vertex colours are linear, as are THREE.Color's components
        if (color) attribute.setXYZ(v, color.r, color.g, color.b);
      }
    }
    attribute.needsUpdate = true;
    part.painted = Boolean(colorByOrdinal);
  }
  // clashing atoms stay red over any scheme or paint
  colorClashAtoms(part, clashAtomIds, true);
}

// --- clashing atoms drawn red ---
//
// The atoms in a clash between molecules 1 and 2 (see "docking") are
// coloured red in every representation they are drawn in, over their scheme
// and paint, and get their colour back as soon as they are clear. Only the
// vertices of atoms that changed are rewritten, so this can follow a
// molecule being moved, frame by frame.

const CLASH_ATOM_COLOR = new THREE.Color(0xff2a2a);
let clashAtomIds = new Set(); // sceneIndex of every atom in a clash

function verticesOfAtom(part, id) {
  if (!part.verticesByAtom) {
    part.verticesByAtom = new Map();
    part.vertexAtom.forEach((atomId, v) => {
      if (atomId < 0) return;
      if (!part.verticesByAtom.has(atomId)) part.verticesByAtom.set(atomId, []);
      part.verticesByAtom.get(atomId).push(v);
    });
  }
  return part.verticesByAtom.get(id) || [];
}

// Colour the vertices of atoms `ids` red, or (red false) give them back the
// colour they have without the clash: their residue's paint, or PyMOL's.
function colorClashAtoms(part, ids, red) {
  if (!part.baseColors || ids.size === 0) return;
  const attribute = part.object.geometry.attributes.color;
  for (const id of ids) {
    for (const v of verticesOfAtom(part, id)) {
      if (red) {
        attribute.setXYZ(v, CLASH_ATOM_COLOR.r, CLASH_ATOM_COLOR.g, CLASH_ATOM_COLOR.b);
        continue;
      }
      const paint = residueColor.get(allResidues[part.vertexOwner[v]]?.key);
      if (paint) {
        attribute.setXYZ(v, paint.r, paint.g, paint.b);
      } else {
        // PyMOL's colour, copied as stored (RGB or RGBA, float or normalised integers)
        const size = attribute.itemSize;
        for (let i = 0; i < size; i++) attribute.array[v * size + i] = part.baseColors[v * size + i];
      }
    }
  }
  attribute.needsUpdate = true;
}

function setClashAtoms(ids) {
  const cleared = new Set(Array.from(clashAtomIds).filter((id) => !ids.has(id)));
  const added = new Set(Array.from(ids).filter((id) => !clashAtomIds.has(id)));
  if (cleared.size === 0 && added.size === 0) return;
  clashAtomIds = ids;
  for (const layer of layers.values()) {
    if (layer.state !== "ready") continue;
    for (const part of layer.parts) {
      colorClashAtoms(part, cleared, false);
      colorClashAtoms(part, added, true);
    }
  }
}

// Redraw one layer from the current state: which residues it draws (shown
// in its representation and coloured by its scheme), which of them are
// see-through, and which are painted.
function applyLayerMask(layer) {
  const mask = new Uint8Array(allResidues.length);
  for (const key of shownByRep.get(layer.rep)) {
    const residue = residueByKey.get(key);
    if (!residue || residue.object !== layer.object || schemeOfKey(key) !== layer.scheme) continue;
    if (layer.hydrogens && !hydrogenKeys.has(key)) continue;
    mask[residue.ordinal] = 1;
  }
  const level = new Uint8Array(allResidues.length);
  for (const [key, value] of residueOpacity) {
    const residue = residueByKey.get(key);
    if (residue) level[residue.ordinal] = value;
  }
  let colorByOrdinal = null;
  if (residueColor.size > 0) {
    colorByOrdinal = new Array(allResidues.length);
    for (const [key, color] of residueColor) {
      const residue = residueByKey.get(key);
      if (residue) colorByOrdinal[residue.ordinal] = color;
    }
  }
  for (const part of layer.parts) {
    // one index buffer per opacity level: the mesh itself for 100%, a
    // see-through copy (made the first time it is needed) for each other
    const outputs = OPACITY_LEVELS.map((_, l) => (l === 0 ? part.index : part.ghosts[l]?.index));
    const counts = OPACITY_LEVELS.map(() => 0);
    for (let t = 0; t < part.owner.length; t++) {
      const ordinal = part.owner[t];
      if (ordinal < 0 || !mask[ordinal]) continue;
      const l = level[ordinal];
      if (!outputs[l]) {
        part.ghosts[l] = makeGhost(part, l);
        outputs[l] = part.ghosts[l].index;
      }
      const out = outputs[l].array;
      out[counts[l]++] = part.source[3 * t];
      out[counts[l]++] = part.source[3 * t + 1];
      out[counts[l]++] = part.source[3 * t + 2];
    }
    OPACITY_LEVELS.forEach((_, l) => {
      const mesh = l === 0 ? part.object : part.ghosts[l]?.mesh;
      if (!mesh) return;
      outputs[l].needsUpdate = true;
      mesh.geometry.setDrawRange(0, counts[l]);
      mesh.visible = counts[l] > 0;
    });
    const drawn = counts.reduce((sum, count) => sum + count, 0);
    part.visibleTriangles = drawn / 3;
    part.transparentTriangles = (drawn - counts[0]) / 3;
    paintPart(part, colorByOrdinal);
  }
}

function layerUrl(object, rep, scheme, hydrogens) {
  if (staticManifest) {
    const key = `${sceneObjects[object]}|${rep}|${scheme}${hydrogens ? "|H" : ""}`;
    return staticManifest.files[key] || null;
  }
  // cache-bust: the server re-exports on every request
  return (
    `/api/layer?object=${encodeURIComponent(object)}` +
    `&rep=${encodeURIComponent(rep)}&color=${encodeURIComponent(scheme)}` +
    `${hydrogens ? "&h=1" : ""}&t=${Date.now()}`
  );
}

// Object names never contain "|" (the server and the static build both
// reduce them to letters, digits and underscores).
function objectOfKey(key) {
  return key.slice(0, key.indexOf("|"));
}

function anyLayerLoading() {
  return Array.from(layers.values()).some((layer) => layer.state === "loading");
}

// The live server exports one thing at a time on a single thread, so while
// it is working the controls show as busy instead of quietly queueing more.
function refreshBusy() {
  setControlsBusy(!staticManifest && (sceneRequestInFlight || anyLayerLoading()));
}

function layerSettled() {
  if (!anyLayerLoading()) {
    staleLayers.forEach(disposeLayer);
    staleLayers = [];
  }
  refreshBusy();
  requestSequenceRedraw();
}

// A representation with nothing to draw for this molecule (cartoon of a
// small molecule, nonbonded of a protein with no waters): switch it back
// off, and if that leaves the scene empty fall back to sticks.
function layerMissing(layer) {
  layer.state = "missing";
  const ofObject = (key) => objectOfKey(key) === layer.object;
  const deleteWhere = (keys) => {
    for (const key of Array.from(keys)) if (ofObject(key)) keys.delete(key);
  };
  if (layer.hydrogens) {
    // No N-H or O-H in this molecule (or a build without hydrogen layers):
    // nothing to overlay, and the representation itself is unaffected.
    deleteWhere(hydrogenKeys);
    hud.textContent = `no polar hydrogens to show for ${sceneObjects[layer.object] ?? layer.object}`;
    layerSettled();
    historyAmend = true;
    representationChanged();
    return;
  }
  deleteWhere(shownByRep.get(layer.rep));
  hud.textContent = `${layer.rep}: nothing to draw for ${sceneObjects[layer.object] ?? layer.object}`;
  // A small molecule has no cartoon: show it as sticks instead of not at all.
  const nothingShown = availableReps.every((rep) => !Array.from(shownByRep.get(rep)).some(ofObject));
  const sticksMissing = layersOfRep("sticks").some(
    (other) => other.object === layer.object && other.state === "missing",
  );
  if (nothingShown && availableReps.includes("sticks") && !sticksMissing) {
    allResidues
      .filter((residue) => residue.object === layer.object)
      .forEach((residue) => shownByRep.get("sticks").add(residue.key));
  }
  layerSettled();
  // Not something the user did: undo should not step back into asking for
  // a representation that has nothing to draw.
  historyAmend = true;
  representationChanged();
}

function loadLayer(object, rep, scheme, hydrogens) {
  const key = `${object}|${rep}|${scheme}${hydrogens ? "|H" : ""}`;
  const layer = { object, rep, scheme, hydrogens, state: "loading", root: null, parts: [] };
  layers.set(key, layer);
  const url = layerUrl(object, rep, scheme, hydrogens);
  if (!url) {
    layerMissing(layer);
    return;
  }
  hud.textContent = `loading ${url} ...`;
  loader.load(
    url,
    (gltf) => {
      // The scene moved on while this downloaded (baked files can be
      // several MB) -- don't let a stale layer into the new scene.
      if (layers.get(key) !== layer || !objectRoots.has(object)) return;
      layer.root = gltf.scene;
      layer.root.name = `layer-${object}-${rep}-${scheme}${hydrogens ? "-H" : ""}`;
      if (SMOOTH_REPS.has(rep)) smoothLayer(layer.root);
      layer.parts = buildLayerParts(layer.root, rep, hydrogens, object);
      objectRoots.get(object).add(layer.root);
      layer.state = "ready";
      applyLayerMask(layer);
      hud.textContent = `loaded ${url}`;
      layerSettled();
    },
    undefined,
    (error) => {
      if (layers.get(key) !== layer) return;
      console.warn(`no ${rep} layer:`, error);
      layerMissing(layer);
    },
  );
}

// Bring what is drawn in line with the state: fetch layers that are now
// needed, re-mask the ones already loaded, retire the ones no residue uses.
function ensureLayers() {
  const needed = new Map(); // layer key -> [object, rep, scheme, hydrogens]
  for (const rep of availableReps) {
    for (const key of shownByRep.get(rep)) {
      const object = objectOfKey(key);
      const scheme = schemeOfKey(key);
      needed.set(`${object}|${rep}|${scheme}`, [object, rep, scheme, false]);
      if (HYDROGEN_REPS.has(rep) && hydrogenKeys.has(key)) {
        needed.set(`${object}|${rep}|${scheme}|H`, [object, rep, scheme, true]);
      }
    }
  }
  for (const [key, layer] of layers) {
    if (needed.has(key)) continue;
    // kept on screen (with nothing left to draw, or its last look) until
    // whatever replaces it has arrived, see layerSettled
    if (layer.state === "ready") applyLayerMask(layer);
    staleLayers.push(layer);
    layers.delete(key);
  }
  for (const [key, [object, rep, scheme, hydrogens]] of needed) {
    const layer = layers.get(key);
    if (!layer) {
      if (!sceneChangePending) loadLayer(object, rep, scheme, hydrogens);
    } else if (layer.state === "ready") {
      applyLayerMask(layer);
    }
  }
  layerSettled();
}

async function loadHydrogens() {
  if (sceneHydrogens) return sceneHydrogens;
  const epoch = sceneEpoch;
  let hydrogens;
  if (staticManifest) {
    // baked per molecule, with object "mol": one file per loaded object
    hydrogens = await loadStaticPerObject((molecule) => staticManifest.hydrogens?.[molecule]);
  } else {
    hydrogens = (await (await fetch("/api/hydrogens")).json()).hydrogens;
  }
  if (epoch !== sceneEpoch) return []; // the scene changed while this was in flight
  sceneHydrogens = hydrogens;
  hydrogensByParent = new Map();
  hydrogenById = new Map(sceneHydrogens.map((h) => [`${h.object}|${h.index}`, h]));
  for (const hydrogen of sceneHydrogens) {
    const parent = `${hydrogen.object}|${hydrogen.parent}`;
    if (!hydrogensByParent.has(parent)) hydrogensByParent.set(parent, []);
    hydrogensByParent.get(parent).push(hydrogen);
  }
  return sceneHydrogens;
}

// Show or hide the hydrogens of some residues. They appear on whichever
// atom-drawing representation the residue is shown in; a cartoon has no
// atoms to hang them on.
function setHydrogensShown(residues, shown) {
  for (const residue of residues) {
    if (shown) hydrogenKeys.add(residue.key);
    else hydrogenKeys.delete(residue.key);
  }
  const drawable = residues.some((residue) =>
    Array.from(HYDROGEN_REPS).some((rep) => shownByRep.get(rep)?.has(residue.key)),
  );
  if (shown && !drawable) {
    hud.textContent = "hydrogens appear on sticks, ball+stick, lines or spheres -- show one of those too";
  }
  representationChanged();
  // H-bond dashes start from the hydrogen once it is there to start from
  loadHydrogens().then(() => {
    pickableAtoms = null;
    rebuildHbondDashes();
  });
  hydrogenCheckbox.checked = hydrogenKeys.size > 0;
  hydrogenCheckbox.indeterminate = hydrogenKeys.size > 0 && hydrogenKeys.size < allResidues.length;
}

// Colour by a scheme: the selection, or the whole scene when nothing is
// selected (which also forgets every per-residue exception).
function setScheme(scheme) {
  if (selectedKeys.size === 0) {
    baseScheme = scheme;
    residueScheme.clear();
  } else {
    for (const key of selectedKeys) {
      if (scheme === baseScheme) residueScheme.delete(key);
      else residueScheme.set(key, scheme);
    }
  }
  colorSelect.value = baseScheme;
  representationChanged();
}

function representationChanged() {
  scheduleHistoryCommit();
  pickableAtoms = null; // what a ray can pick follows what is drawn
  ensureLayers();
  syncRepControls();
  requestSequenceRedraw();
}

// Show and hide act on the selection, or on everything when nothing is
// selected -- the same rule as PyMOL's "show sticks" with and without `sele`.
function targetResidues() {
  return selectedKeys.size > 0 ? selectedResidues() : allResidues;
}

function setRepShown(rep, residues, shown) {
  const keys = shownByRep.get(rep);
  for (const residue of residues) {
    if (shown) keys.add(residue.key);
    else keys.delete(residue.key);
  }
  representationChanged();
}

function hideEverything(residues) {
  for (const keys of shownByRep.values()) {
    for (const residue of residues) keys.delete(residue.key);
  }
  representationChanged();
  // bonds can only be showing if their list is loaded, so this is
  // immediate and part of the same undo step
  if (shownHbonds.size > 0 && hbondPairs) applyHbondsShown(hbondPairs, residues, false);
}

// Reload the scene after the molecule, objects, frame, colouring or an
// export setting changed: new atom table, new layers. The view and what is
// shown where are kept when the objects are the same ones as before.
let sceneEpoch = 0;
async function syncScene() {
  const epoch = ++sceneEpoch;
  sceneChangePending = false;
  staleLayers.push(...layers.values());
  layers.clear();
  let atoms;
  let objects;
  if (staticManifest) {
    objects = { ...staticObjects };
    atoms = await loadStaticPerObject((molecule) => staticManifest.atoms[molecule], objects);
    if (epoch !== sceneEpoch) return;
  } else {
    const data = await (await fetch("/api/atoms")).json();
    if (epoch !== sceneEpoch || !data.ok) return; // a newer sync has taken over
    atoms = data.atoms;
    objects = Object.fromEntries(data.objects.map((o) => [o.name, o.molecule]));
  }
  const newMolecule = !currentModel || JSON.stringify(objects) !== JSON.stringify(sceneObjects);
  if (newMolecule) startNewModel(atoms, objects);
  sceneHydrogens = null; // fetched again for the new scene if hydrogens are shown
  hydrogensByParent = new Map();
  hydrogenById = new Map();
  setSceneAtoms(atoms, objects);
  if (newMolecule) dockingObjectsChanged();
  representationChanged();
  posesChanged();
  if (hydrogenKeys.size > 0) await loadHydrogens();
  refreshHbonds();
  if (newMolecule) resetHistory(); // undo never reaches back into another molecule
}

// Back to the starting view: the one a shared link set up (see "saving"),
// or else the molecule fitted in front of the viewer.
function resetView() {
  if (currentModel && currentFit) {
    // model may currently be parented to a controller (mid-grab) -- always
    // reattach to the scene first so the fit position below is world-space.
    scene.attach(currentModel);
    if (homeView) {
      currentModel.position.fromArray(homeView.model.position);
      currentModel.quaternion.fromArray(homeView.model.quaternion);
      currentModel.scale.setScalar(homeView.model.scale);
    } else {
      applyFit(currentModel, currentFit);
    }
    // so a ray cast before the next rendered frame sees the model where
    // it now is, not where it was
    currentModel.updateMatrixWorld(true);
  }
  grabbers.length = 0;
  twoHand = null;
  objectGrabs.clear(); // a held molecule's motion is measured against the old view
  camera.position.copy(homeView ? new THREE.Vector3(...homeView.camera.position) : DEFAULT_CAMERA_POSITION);
  controls.target.copy(homeView ? new THREE.Vector3(...homeView.camera.target) : DEFAULT_CONTROLS_TARGET);
  controls.update();
  if (phoneView) phoneView.recenter = true;
}

// --- M7: controller grab / rotate / two-handed scale ---
//
// Grabbing is on the grip ("squeeze") button; the trigger is for selecting
// (see "trigger: select" below).
//
// Single-hand grab: `controller.attach(currentModel)` reparents the model
// under the controller *preserving its current world transform* (three.js
// computes the new local transform from controller.matrixWorld), so from
// then on the model simply inherits the controller's own tracked pose each
// frame for free -- no per-frame math needed for one-handed move/rotate.
//
// Two-handed grab: three.js has no built-in helper for this, so when a
// second controller grabs, the model is detached back to the scene (world
// space) and each frame its scale/rotation/position are driven explicitly
// from the vector between the two controllers -- distance ratio for scale,
// twist of that vector for a rotation delta, midpoint delta for translation.
// This mirrors the Unity project's two-handed XRGrabInteractable scaling.

function buildControllerRay() {
  const geometry = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, 0, -1),
  ]);
  const line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: 0x66ccff }));
  line.name = "controller-ray";
  line.scale.z = 5;
  return line;
}

// Hand tracking is switched off. With the controllers put down, the headset
// offers each hand as a pointer whose pinch arrives as a trigger press, so
// without this the trigger actions would half-work with bare hands while
// grab, zoom, undo and the menu button -- which need a grip, a thumbstick
// and A/B -- would not. A hand is ignored entirely and its ray is hidden,
// and the menu says to pick up the controllers.
function isHandSource(source) {
  return Boolean(source?.hand) || Array.from(source?.profiles || []).some((p) => p.includes("hand"));
}

function anyHandConnected() {
  return controllers.some((controller) => controller.userData.isHand);
}

const controllers = [renderer.xr.getController(0), renderer.xr.getController(1)];
controllers.forEach((controller) => {
  controller.add(buildControllerRay());
  controller.addEventListener("squeezestart", onGrabStart);
  controller.addEventListener("squeezeend", onGrabEnd);
  // three.js reports what is driving each slot: a controller or a hand
  controller.addEventListener("connected", (event) => {
    controller.userData.isHand = isHandSource(event.data);
    controller.userData.handedness = event.data?.handedness || "none";
    controller.getObjectByName("controller-ray").visible = !controller.userData.isHand;
    if (controller.userData.isHand) releaseController(controller);
    requestSequenceRedraw();
  });
  controller.addEventListener("disconnected", () => {
    controller.userData.isHand = false;
    controller.getObjectByName("controller-ray").visible = true;
    requestSequenceRedraw();
  });
  scene.add(controller);
});

// Let go of anything a slot was doing when its controller is swapped for a hand.
function releaseController(controller) {
  onGrabEnd({ target: controller });
  sequencePointerUp(controller);
}

const raycaster = new THREE.Raycaster();
const grabbers = []; // controllers currently grabbing currentModel, in grab order
let twoHand = null; // {startDistance, startScale, startMidpoint, startPosition, startAngle, startQuaternion}

function controllerModelHit(controller) {
  if (!currentModel || controller.userData.isHand) return null;
  raycaster.ray.origin.setFromMatrixPosition(controller.matrixWorld);
  raycaster.ray.direction.set(0, 0, -1).transformDirection(controller.matrixWorld);
  return raycaster.intersectObject(currentModel, true)[0] || null;
}

function midpoint(a, b) {
  return new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);
}

// WebXR writes each controller's new pose into `controller.matrix` before
// the animation loop runs, but three.js only recomputes `matrixWorld` while
// rendering, after it. Read without this, a held molecule would follow the
// hand one frame late -- 11 to 14 ms on a Quest, which reads as lag.
function freshControllerMatrix(controller) {
  controller.updateMatrixWorld(true);
  return controller.matrixWorld;
}

function controllerPositions() {
  return grabbers.map((c) => new THREE.Vector3().setFromMatrixPosition(freshControllerMatrix(c)));
}

function onGrabStart(event) {
  const controller = event.target;
  if (controller.userData.isHand || grabbers.includes(controller) || objectGrabs.has(controller)) return;
  // One molecule per hand: the grip moves this hand's molecule, wherever
  // the ray points.
  // (a view-only link can turn the whole scene but not take it apart)
  const own = handMode === "each" && !viewOnly ? moleculeOfController(controller) : null;
  if (own) {
    startObjectGrab(controller, own);
    return;
  }
  if (!controllerModelHit(controller)) return;
  grabbers.push(controller);

  if (grabbers.length === 1) {
    controller.attach(currentModel);
  } else if (grabbers.length === 2) {
    // switch from one-hand-attached to two-hand explicit tracking: detach
    // back to world space first so the model isn't fighting the controller
    // parent transform while we drive it manually below.
    scene.attach(currentModel);
    const [posA, posB] = controllerPositions();
    twoHand = {
      startDistance: posA.distanceTo(posB) || 1,
      startScale: currentModel.scale.x,
      startMidpoint: midpoint(posA, posB),
      startPosition: currentModel.position.clone(),
      startAngle: Math.atan2(posB.z - posA.z, posB.x - posA.x),
      startQuaternion: currentModel.quaternion.clone(),
    };
  }
}

function onGrabEnd(event) {
  const controller = event.target;
  if (objectGrabs.has(controller)) {
    objectGrabs.delete(controller);
    scheduleHistoryCommit(); // the move, as one undo step
    requestSequenceRedraw();
    return;
  }
  const index = grabbers.indexOf(controller);
  if (index === -1) return;
  grabbers.splice(index, 1);
  twoHand = null;

  if (grabbers.length === 1) {
    // one controller still grabbing: resume one-hand attach from wherever
    // the model currently sits (no snap -- attach preserves world transform).
    grabbers[0].attach(currentModel);
  } else if (currentModel && currentModel.parent !== scene) {
    scene.attach(currentModel);
  }
}

function updateTwoHandGrab() {
  if (!twoHand || grabbers.length !== 2) return;
  const [posA, posB] = controllerPositions();
  const distance = posA.distanceTo(posB) || 1;
  const scale = twoHand.startScale * (distance / twoHand.startDistance);
  currentModel.scale.setScalar(scale);

  const angle = Math.atan2(posB.z - posA.z, posB.x - posA.x);
  const deltaRotation = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    angle - twoHand.startAngle,
  );
  currentModel.quaternion.multiplyQuaternions(deltaRotation, twoHand.startQuaternion);

  const currentMidpoint = midpoint(posA, posB);
  const midpointDelta = new THREE.Vector3().subVectors(currentMidpoint, twoHand.startMidpoint);
  currentModel.position.addVectors(twoHand.startPosition, midpointDelta);
}

// --- one molecule per hand ---
//
// With two or more objects loaded, the menu names molecule 1 (right hand)
// and molecule 2 (left hand), and in "one per hand" mode each grip moves
// its own molecule as a rigid body. The molecule follows the hand's
// movement and turns as the hand turns, but about the molecule's own
// centre: turned about the controller, a molecule held at arm's length
// would swing through the room at the slightest twist of the wrist.
//
// Poses are kept in the model's frame, so the scene can still be zoomed
// with the thumbstick, and switching back to "together" grabs everything at
// once as before.

let handMode = "together"; // "together": grips move the whole scene; "each": one molecule per hand
let dockPair = [null, null]; // object names: molecule 1 (right hand), molecule 2 (left hand)
const objectGrabs = new Map(); // controller -> {name, handStart, handTurn, startPosition, startQuaternion}

// Which molecule a controller moves: by the hand it is in, or, where the
// browser does not say, the first controller is the left hand.
function handOfController(controller) {
  const handedness = controller.userData.handedness;
  if (handedness === "left" || handedness === "right") return handedness;
  return controllers.indexOf(controller) === 0 ? "left" : "right";
}

function moleculeOfController(controller) {
  const name = dockPair[handOfController(controller) === "right" ? 0 : 1];
  return name && objectRoots.has(name) ? name : null;
}

function startObjectGrab(controller, name) {
  // one hand per molecule: a second grip on a held molecule does nothing
  if (Array.from(objectGrabs.values()).some((grab) => grab.name === name)) return;
  const root = objectRoots.get(name);
  const handStart = new THREE.Vector3();
  const handTurn = new THREE.Quaternion();
  freshControllerMatrix(controller).decompose(handStart, handTurn, new THREE.Vector3());
  objectGrabs.set(controller, {
    name,
    handStart,
    handTurn,
    startPosition: root.position.clone(),
    startQuaternion: root.quaternion.clone(),
  });
  requestSequenceRedraw();
}

// Move `root` so that, compared with its start pose, its centre has moved
// by `shift` and it has turned by `turn` about that centre (both in the
// model's frame).
function moveObject(root, startPosition, startQuaternion, shift, turn) {
  const center = root.userData.center;
  const startCenter = center.clone().applyQuaternion(startQuaternion).add(startPosition);
  root.quaternion.multiplyQuaternions(turn, startQuaternion).normalize();
  root.position.copy(startCenter).add(shift).sub(center.clone().applyQuaternion(root.quaternion));
  root.updateMatrix();
}

// A world-space shift and turn, as seen in the model's frame.
function worldToModelMotion(worldShift, worldTurn) {
  const modelPosition = new THREE.Vector3();
  const modelQuaternion = new THREE.Quaternion();
  const modelScale = new THREE.Vector3();
  currentModel.updateMatrixWorld(true);
  currentModel.matrixWorld.decompose(modelPosition, modelQuaternion, modelScale);
  const inverse = modelQuaternion.clone().invert();
  const shift = worldShift.clone().applyQuaternion(inverse).divideScalar(modelScale.x);
  const turn = inverse.clone().multiply(worldTurn).multiply(modelQuaternion);
  return { shift, turn };
}

function updateObjectGrabs() {
  if (objectGrabs.size === 0 || !currentModel) return;
  const handNow = new THREE.Vector3();
  const turnNow = new THREE.Quaternion();
  for (const [controller, grab] of objectGrabs) {
    const root = objectRoots.get(grab.name);
    if (!root) continue;
    freshControllerMatrix(controller).decompose(handNow, turnNow, new THREE.Vector3());
    const worldTurn = turnNow.clone().multiply(grab.handTurn.clone().invert());
    const { shift, turn } = worldToModelMotion(handNow.clone().sub(grab.handStart), worldTurn);
    moveObject(root, grab.startPosition, grab.startQuaternion, shift, turn);
  }
  posesChanged();
}

// --- thumbstick zoom ---
//
// Pushing either controller's thumbstick forward/back grows/shrinks the
// model about its own centre, so it stays where it is instead of sliding
// away from the viewer. It works with the model free or held in one hand
// (the pivot math is done in the model's parent space, and uniform scaling
// about a point is the same in any frame); during a two-handed grab the
// hands own the scale, so the stick is ignored.

const ZOOM_DEADZONE = 0.15; // ignore stick drift around centre
const ZOOM_RATE = 1.0; // e-folds per second at full deflection (2x in ~0.7 s)
const ZOOM_MIN_RATIO = 0.05; // limits relative to the fitted size
const ZOOM_MAX_RATIO = 50;

function zoomModel(factor) {
  if (!currentModel || !currentFit || twoHand || factor === 1) return;
  const current = currentModel.scale.x;
  // Limits only stop further stick zoom; a size already outside them (from a
  // two-handed stretch) is left alone rather than snapped back.
  const target =
    factor > 1
      ? Math.min(current * factor, Math.max(current, currentFit.scale * ZOOM_MAX_RATIO))
      : Math.max(current * factor, Math.min(current, currentFit.scale * ZOOM_MIN_RATIO));
  const k = target / current;
  if (k === 1) return;
  currentModel.updateMatrix();
  const pivot = currentFit.center.clone().applyMatrix4(currentModel.matrix);
  currentModel.position.sub(pivot).multiplyScalar(k).add(pivot);
  currentModel.scale.multiplyScalar(k);
}

function stickZoomFactor(stickY, dt) {
  const magnitude = Math.abs(stickY);
  if (magnitude < ZOOM_DEADZONE) return 1;
  const amount = (magnitude - ZOOM_DEADZONE) / (1 - ZOOM_DEADZONE);
  // WebXR gamepads report forward as negative Y: forward zooms in.
  return Math.exp(-Math.sign(stickY) * amount * ZOOM_RATE * dt);
}

function thumbstickY(session) {
  let y = 0;
  for (const source of session.inputSources) {
    const axes = source.gamepad?.axes;
    if (!axes || axes.length < 2 || isHandSource(source)) continue;
    // "xr-standard" layout: axes 0/1 are the touchpad, 2/3 the thumbstick.
    const value = axes.length >= 4 ? axes[3] : axes[1];
    if (Math.abs(value) > Math.abs(y)) y = value;
  }
  return y;
}

// --- pointer tools: select, and measure distance / angle / dihedral ---
//
// One tool is active at a time and decides what the trigger (or a desktop
// click) does on the molecule: "select" toggles a residue (further down),
// the three measuring tools collect atoms -- 2, 3 or 4 -- and then draw the
// measurement with its value. Everything is computed from the atom table in
// the browser, so it works the same with the live server and the static
// build; the numbers are the ones PyMOL's get_distance / get_angle /
// get_dihedral give for the same atoms.

const TOOL_ATOM_COUNT = { distance: 2, angle: 3, dihedral: 4 };
const toolSelect = document.getElementById("tool-mode");
const measureHud = document.getElementById("measure-hud");
const clearMeasurementsButton = document.getElementById("clear-measurements");
const MARKER_RADIUS = 0.3; // Angstroms -- small relative to a ~1.5A atom radius
const MEASURE_LINE_RADIUS = 0.06; // Angstroms
const PENDING_COLOR = 0xffee00;
const DONE_COLOR = 0x00e5ff;
const HOVER_COLOR = 0xffffff;
const LABEL_HEIGHT = 0.022; // metres, whatever the zoom: labels stay readable

let toolMode = "select";
let pendingPicks = []; // [{atom, marker}] collected so far for the active tool
let measurements = []; // [{kind, atoms, value, text}]
let measurementLabels = []; // sprites, rescaled every frame to LABEL_HEIGHT
let measurementGroup = null; // THREE.Group, child of currentModel
let hoverAtom = null; // atom under a controller's ray while a measuring tool is active
let hoverMarker = null;
let pickableAtoms = null; // [{atom, radius}] built on demand, see getPickableAtoms

function ensureMeasurementGroup() {
  if (!currentModel) return null;
  if (!measurementGroup || measurementGroup.parent !== currentModel) {
    measurementGroup = new THREE.Group();
    measurementGroup.name = "measurements";
    currentModel.add(measurementGroup);
  }
  return measurementGroup;
}

// depthTest off + high renderOrder throughout: a marker at an atom's exact
// centre is otherwise hidden inside that atom's own sphere, and a line
// between two atoms runs straight through the molecule. Real PyMOL draws
// its own selection indicators and measurement dashes the same way.
function overlayMaterial(color) {
  return new THREE.MeshBasicMaterial({ color, depthTest: false });
}

// `position` is in the model's frame (see modelPosition).
function addMarker(position, color) {
  const marker = new THREE.Mesh(new THREE.SphereGeometry(MARKER_RADIUS, 12, 12), overlayMaterial(color));
  marker.position.copy(position);
  marker.renderOrder = 999;
  marker.raycast = () => {}; // never the thing a pointing ray hits
  ensureMeasurementGroup().add(marker);
  return marker;
}

// A cylinder of height 1 along +Y, stretched and turned onto a -> b.
function placeRod(rod, a, b) {
  rod.position.addVectors(a, b).multiplyScalar(0.5);
  rod.scale.set(1, a.distanceTo(b) || 1e-6, 1);
  rod.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
}

const ROD_GEOMETRY = new THREE.CylinderGeometry(MEASURE_LINE_RADIUS, MEASURE_LINE_RADIUS, 1, 6, 1, true);

function addRod(a, b) {
  const rod = new THREE.Mesh(ROD_GEOMETRY, overlayMaterial(DONE_COLOR));
  placeRod(rod, a, b);
  rod.renderOrder = 999;
  rod.raycast = () => {};
  ensureMeasurementGroup().add(rod);
  return rod;
}

function makeLabel(width = 256) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = 64;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const label = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, depthTest: false, transparent: true }),
  );
  label.userData = { canvas, texture, text: null, aspect: width / 64 };
  label.renderOrder = 1000;
  label.raycast = () => {};
  return label;
}

// Redrawn only when the text changes: a measurement across two molecules
// changes value while one of them is being moved.
function setLabelText(label, text) {
  if (label.userData.text === text) return;
  label.userData.text = text;
  const { canvas, texture } = label.userData;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = "bold 40px monospace";
  const width = Math.min(canvas.width - 6, ctx.measureText(text).width + 24);
  ctx.fillStyle = "rgba(0, 0, 0, 0.7)";
  ctx.fillRect((canvas.width - width) / 2, 4, width, 56);
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, canvas.width / 2, 34, canvas.width - 16);
  texture.needsUpdate = true;
}

function addLabel(text, position) {
  const label = makeLabel();
  setLabelText(label, text);
  label.position.copy(position);
  ensureMeasurementGroup().add(label);
  measurementLabels.push(label);
  return label;
}

// Labels live in the model's frame (Angstroms) so they ride along with it,
// but are held at a fixed real-world size so zooming out doesn't shrink
// them to nothing.
function updateLabelScales() {
  if (!currentModel) return;
  const labels = dockVisuals ? [...measurementLabels, dockVisuals.label] : measurementLabels;
  if (labels.length === 0) return;
  const height = LABEL_HEIGHT / currentModel.getWorldScale(new THREE.Vector3()).x;
  for (const label of labels) label.scale.set(height * label.userData.aspect, height, 1);
}

function describeAtom(atom) {
  return `${atom.name} (${atom.resn}${atom.resi}${atom.chain ? "/" + atom.chain : ""})`;
}

// Distance in Angstroms, angle (at the middle atom) and dihedral in degrees.
// The dihedral follows the IUPAC sign convention, as PyMOL's get_dihedral.
function measureValue(kind, atoms) {
  const [a, b, c, d] = atoms.map((atom) => modelPosition(atom));
  if (kind === "distance") return a.distanceTo(b);
  if (kind === "angle") return THREE.MathUtils.radToDeg(a.sub(b).angleTo(c.sub(b)));
  const b1 = b.clone().sub(a);
  const b2 = c.clone().sub(b);
  const b3 = d.clone().sub(c);
  const n1 = b1.clone().cross(b2);
  const n2 = b2.clone().cross(b3);
  return THREE.MathUtils.radToDeg(Math.atan2(b2.length() * b1.dot(n2), n1.dot(n2)));
}

function measurementText(kind, value) {
  return kind === "distance" ? `${value.toFixed(2)} Å` : `${value.toFixed(1)}°`;
}

// Where the label of a measurement sits: where the quantity lives -- mid-bond
// for a distance, on the middle atom for an angle, on the central bond for
// a dihedral.
function measurementAnchor(kind, positions) {
  if (kind === "angle") return positions[1].clone();
  const [p, q] = kind === "distance" ? positions : [positions[1], positions[2]];
  return p.clone().add(q).multiplyScalar(0.5);
}

function completeMeasurement(kind, picks) {
  const atoms = picks.map((pick) => pick.atom);
  const value = measureValue(kind, atoms);
  const text = measurementText(kind, value);
  picks.forEach((pick) => pick.marker.material.color.setHex(DONE_COLOR));
  const positions = atoms.map((atom) => modelPosition(atom));
  const rods = [];
  for (let i = 0; i + 1 < atoms.length; i++) rods.push(addRod(positions[i], positions[i + 1]));
  const label = addLabel(text, measurementAnchor(kind, positions));
  measurements.push({ kind, atoms, value, text, markers: picks.map((pick) => pick.marker), rods, label });
  measureHud.textContent = `${atoms.map(describeAtom).join(" – ")}: ${text}`;
  requestSequenceRedraw();
  scheduleHistoryCommit();
}

// After a molecule moved: everything measured follows its atoms, and a
// measurement between two molecules takes its new value.
function updateMeasurementPositions() {
  for (const pick of pendingPicks) modelPosition(pick.atom, pick.marker.position);
  for (const m of measurements) {
    const positions = m.atoms.map((atom) => modelPosition(atom));
    m.markers.forEach((marker, i) => marker.position.copy(positions[i]));
    m.rods.forEach((rod, i) => placeRod(rod, positions[i], positions[i + 1]));
    m.value = measureValue(m.kind, m.atoms);
    m.text = measurementText(m.kind, m.value);
    setLabelText(m.label, m.text);
    m.label.position.copy(measurementAnchor(m.kind, positions));
  }
  if (hoverAtom && hoverMarker) modelPosition(hoverAtom, hoverMarker.position);
}

// Feed one atom to the active measuring tool.
function addPick(atom) {
  const kind = TOOL_ATOM_COUNT[toolMode] ? toolMode : "distance";
  if (pendingPicks.some((pick) => pick.atom === atom)) {
    measureHud.textContent = `${describeAtom(atom)} is already picked -- pick a different atom`;
    return;
  }
  pendingPicks.push({ atom, marker: addMarker(modelPosition(atom), PENDING_COLOR) });
  const needed = TOOL_ATOM_COUNT[kind];
  if (pendingPicks.length === needed) {
    const picks = pendingPicks;
    pendingPicks = [];
    completeMeasurement(kind, picks);
  } else {
    measureHud.textContent =
      `${kind}: ${pendingPicks.map((pick) => describeAtom(pick.atom)).join(" – ")}` +
      ` -- pick atom ${pendingPicks.length + 1} of ${needed}`;
    requestSequenceRedraw();
  }
}

function dropPendingPicks() {
  for (const pick of pendingPicks) pick.marker.parent?.remove(pick.marker);
  pendingPicks = [];
}

function clearMeasurements() {
  if (measurementGroup) {
    measurementGroup.parent?.remove(measurementGroup);
    measurementGroup = null;
  }
  pendingPicks = [];
  measurements = [];
  measurementLabels = [];
  hoverMarker = null;
  measureHud.textContent = " ";
  requestSequenceRedraw();
  scheduleHistoryCommit();
}

function setTool(mode) {
  if (mode === toolMode) return;
  toolMode = mode;
  toolSelect.value = mode;
  dropPendingPicks(); // half a distance can't be finished as an angle
  setHoverAtom(null);
  measureHud.textContent = TOOL_ATOM_COUNT[mode] ? `${mode}: pick ${TOOL_ATOM_COUNT[mode]} atoms` : " ";
  requestSequenceRedraw();
}

// Atoms a ray can pick, each with the radius it presents: its sphere when
// drawn as spheres, a slim target on sticks and lines, and for residues
// drawn only as cartoon just the C-alpha -- so the ray picks what can be
// seen, never an atom of a hidden residue.
function getPickableAtoms() {
  if (pickableAtoms) return pickableAtoms;
  const sphereScale = Number(document.getElementById("sphere-scale").value) || 1;
  const shown = (rep, residue) => shownByRep.get(rep)?.has(residue.key);
  pickableAtoms = [];
  for (const residue of allResidues) {
    const reps = availableReps.filter((rep) => shown(rep, residue));
    if (reps.length === 0) continue;
    const backboneOnly = reps.every((rep) => rep === "cartoon" || rep === "ribbon");
    const hasAlphaCarbon = residue.atoms.some((atom) => atom.name === "CA");
    for (const atom of residue.atoms) {
      if (backboneOnly && hasAlphaCarbon && atom.name !== "CA") continue;
      let radius = backboneOnly ? 1.5 : 0.7;
      if (reps.includes("spheres") || reps.includes("surface")) {
        radius = (VDW_RADIUS[atom.element] || VDW_DEFAULT) * sphereScale;
      }
      pickableAtoms.push({ atom, radius });
    }
    // its hydrogens too, where they are drawn
    if (!hydrogenKeys.has(residue.key) || !reps.some((rep) => HYDROGEN_REPS.has(rep))) continue;
    for (const atom of residue.atoms) {
      for (const hydrogen of hydrogensByParent.get(`${atom.object}|${atom.index}`) || []) {
        pickableAtoms.push({
          atom: hydrogen,
          radius: reps.includes("spheres") ? VDW_RADIUS.H * sphereScale : 0.5,
        });
      }
    }
  }
  return pickableAtoms;
}

// The first pickable atom a world-space ray runs into, or null.
function atomOnRay(origin, direction) {
  if (!currentModel) return null;
  currentModel.updateMatrixWorld(true);
  const toModel = currentModel.matrixWorld.clone().invert();
  const modelStart = origin.clone().applyMatrix4(toModel);
  const modelAlong = origin.clone().add(direction).applyMatrix4(toModel).sub(modelStart).normalize();
  // the ray in each object's own frame, where its atom coordinates are
  const rays = new Map();
  for (const [name, root] of objectRoots) {
    const toObject = root.matrix.clone().invert();
    rays.set(name, {
      start: modelStart.clone().applyMatrix4(toObject),
      along: modelAlong.clone().transformDirection(toObject),
    });
  }
  let best = null;
  let bestEntry = Infinity;
  for (const { atom, radius } of getPickableAtoms()) {
    const ray = rays.get(atom.object);
    if (!ray) continue;
    const { start, along } = ray;
    const dx = atom.coord[0] - start.x;
    const dy = atom.coord[1] - start.y;
    const dz = atom.coord[2] - start.z;
    const t = dx * along.x + dy * along.y + dz * along.z; // closest approach along the ray
    if (t <= 0) continue;
    const miss2 = dx * dx + dy * dy + dz * dz - t * t;
    if (miss2 > radius * radius) continue;
    const entry = t - Math.sqrt(radius * radius - miss2); // where the ray enters its sphere
    if (entry < bestEntry) {
      best = atom;
      bestEntry = entry;
    }
  }
  return best;
}

function atomUnderController(controller) {
  if (controller.userData.isHand) return null;
  const origin = new THREE.Vector3().setFromMatrixPosition(controller.matrixWorld);
  const direction = new THREE.Vector3(0, 0, -1).transformDirection(controller.matrixWorld);
  return atomOnRay(origin, direction);
}

function setHoverAtom(atom) {
  if (atom === hoverAtom) return;
  hoverAtom = atom;
  if (atom) {
    if (!hoverMarker || hoverMarker.parent !== ensureMeasurementGroup()) {
      hoverMarker = addMarker(modelPosition(atom), HOVER_COLOR);
    }
    modelPosition(atom, hoverMarker.position);
    hoverMarker.visible = true;
  } else if (hoverMarker) {
    hoverMarker.visible = false;
  }
  requestSequenceRedraw();
}

// While a measuring tool is active, show which atom the trigger would pick.
function updateToolHover() {
  if (!TOOL_ATOM_COUNT[toolMode]) return;
  let atom = null;
  for (const controller of controllers) {
    if (panelItemAt(controller) !== undefined) continue; // pointing at the menu
    atom = atom || atomUnderController(controller);
  }
  setHoverAtom(atom);
}

toolSelect.addEventListener("change", () => setTool(toolSelect.value));
clearMeasurementsButton.addEventListener("click", clearMeasurements);

// --- H-bonds (polar contacts) ---
//
// Which atom pairs are hydrogen bonded is PyMOL's call, not the browser's:
// the pairs come from PyMOL's own "find polar contacts" (`/api/hbonds`, or a file baked
// per molecule for the static build). The browser only decides which of
// them to draw: "show" adds every bond with an end in the target residues,
// "hide" removes them, following the same selection-or-everything rule as
// the representations.

const hbondCheckbox = document.getElementById("show-hbonds");
const hydrogenCheckbox = document.getElementById("show-hydrogen-atoms");
const HBOND_COLOR = 0xffe14d;
const HBOND_RADIUS = 0.07; // Angstroms
const HBOND_DASH = 0.35; // dash and gap length, Angstroms
const HBOND_GEOMETRY = new THREE.CylinderGeometry(HBOND_RADIUS, HBOND_RADIUS, 1, 6, 1, false);
const HBOND_MATERIAL = new THREE.MeshBasicMaterial({ color: HBOND_COLOR });

let hbondPairs = null; // [{key, a, b}] for the current scene; null until fetched
const shownHbonds = new Set(); // keys of the pairs currently drawn
let hbondDashes = []; // THREE.InstancedMesh per object, child of its object's group
let hbondLengths = []; // length of each drawn bond, Angstroms

// PyMOL's bonds within each object. Bonds between two objects are left out:
// PyMOL found them where the objects were in their files, and the page
// moves objects. Between the two molecules being docked they are worked
// out live instead (see "docking").
async function loadHbondPairs() {
  if (hbondPairs) return hbondPairs;
  const epoch = sceneEpoch;
  let rows;
  if (staticManifest) {
    if (!staticManifest.hbonds) {
      hud.textContent = "H-bonds are not available in this build";
      return [];
    }
    rows = await loadStaticPerObject((molecule) => staticManifest.hbonds[molecule]);
  } else {
    rows = (await (await fetch("/api/hbonds")).json()).pairs;
  }
  if (epoch !== sceneEpoch) return []; // the scene changed while this was in flight
  const atomByIndex = new Map(sceneAtoms.map((atom) => [`${atom.object}|${atom.index}`, atom]));
  hbondPairs = rows
    .filter(([objectA, , objectB]) => objectA === objectB)
    .map(([objectA, indexA, objectB, indexB, hydrogen]) => ({
      key: `${objectA}|${indexA}|${objectB}|${indexB}`,
      a: atomByIndex.get(`${objectA}|${indexA}`), // the donor, when a hydrogen is given
      b: atomByIndex.get(`${objectB}|${indexB}`),
      hydrogenId: hydrogen == null ? null : `${objectA}|${hydrogen}`,
    }))
    .filter((pair) => pair.a && pair.b);
  return hbondPairs;
}

// Where a bond's dash runs: between the two heavy atoms, or -- when the
// donor's hydrogens are shown -- from the hydrogen PyMOL reported the bond
// through, which is the hydrogen bond proper. Returns two [x, y, z].
function hbondEnds(pair) {
  if (pair.hydrogenId && hydrogenKeys.has(residueKey(pair.a))) {
    const hydrogen = hydrogenById.get(pair.hydrogenId);
    if (hydrogen) return [hydrogen.coord, pair.b.coord];
  }
  return [pair.a.coord, pair.b.coord];
}

// The transforms of the dashes of a dashed line from a to b (Vector3s),
// appended to `matrices`. Dashes are centred on the line, so both ends look
// the same.
function dashMatrices(a, b, matrices) {
  const length = a.distanceTo(b);
  const direction = new THREE.Vector3().subVectors(b, a).normalize();
  const turn = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction);
  const size = new THREE.Vector3(1, HBOND_DASH, 1);
  const count = Math.max(1, Math.round(length / (2 * HBOND_DASH)));
  const first = (length - (2 * count - 1) * HBOND_DASH) / 2 + HBOND_DASH / 2;
  for (let i = 0; i < count; i++) {
    const centre = a.clone().addScaledVector(direction, first + 2 * i * HBOND_DASH);
    matrices.push(new THREE.Matrix4().compose(centre, turn, size));
  }
  return length;
}

// Each object's bonds are drawn in its own frame, as a child of its group,
// so they move with it at no cost.
function rebuildHbondDashes() {
  for (const dashes of hbondDashes) {
    dashes.parent?.remove(dashes);
    dashes.dispose();
  }
  hbondDashes = [];
  hbondLengths = [];
  const pairs = (hbondPairs || []).filter((pair) => shownHbonds.has(pair.key));
  if (!currentModel || pairs.length === 0) return;
  const byObject = new Map();
  for (const pair of pairs) {
    if (!byObject.has(pair.a.object)) byObject.set(pair.a.object, []);
    byObject.get(pair.a.object).push(pair);
  }
  for (const [object, objectPairs] of byObject) {
    const root = objectRoots.get(object);
    if (!root) continue;
    const matrices = [];
    for (const pair of objectPairs) {
      const [from, to] = hbondEnds(pair);
      hbondLengths.push(dashMatrices(new THREE.Vector3().fromArray(from), new THREE.Vector3().fromArray(to), matrices));
    }
    const dashes = new THREE.InstancedMesh(HBOND_GEOMETRY, HBOND_MATERIAL, matrices.length);
    matrices.forEach((matrix, i) => dashes.setMatrixAt(i, matrix));
    dashes.name = `hbonds-${object}`;
    dashes.frustumCulled = false;
    dashes.raycast = () => {};
    root.add(dashes);
    hbondDashes.push(dashes);
  }
}

function syncHbondControl() {
  const total = hbondPairs ? hbondPairs.length : 0;
  hbondCheckbox.checked = shownHbonds.size > 0;
  hbondCheckbox.indeterminate = shownHbonds.size > 0 && shownHbonds.size < total;
}

async function setHbondsShown(residues, shown) {
  applyHbondsShown(await loadHbondPairs(), residues, shown);
}

function applyHbondsShown(pairs, residues, shown) {
  const keys = new Set(residues.map((residue) => residue.key));
  for (const pair of pairs) {
    if (!keys.has(residueKey(pair.a)) && !keys.has(residueKey(pair.b))) continue;
    if (shown) shownHbonds.add(pair.key);
    else shownHbonds.delete(pair.key);
  }
  rebuildHbondDashes();
  syncHbondControl();
  requestSequenceRedraw();
  scheduleHistoryCommit();
}

// After the scene reloaded: the pair list is refetched (objects and frames
// move atoms) and bonds that no longer exist are dropped.
async function refreshHbonds() {
  hbondPairs = null;
  if (shownHbonds.size > 0) {
    const current = new Set((await loadHbondPairs()).map((pair) => pair.key));
    for (const key of Array.from(shownHbonds)) {
      if (!current.has(key)) shownHbonds.delete(key);
    }
  }
  rebuildHbondDashes();
  syncHbondControl();
}

hydrogenCheckbox.addEventListener("change", () => {
  setHydrogensShown(targetResidues(), hydrogenCheckbox.checked);
});
hbondCheckbox.addEventListener("change", () => {
  setHbondsShown(targetResidues(), hbondCheckbox.checked);
});

// --- docking: contacts between molecule 1 and molecule 2, live ---
//
// Whenever either molecule moves, every heavy atom of molecule 2 is checked
// against the atoms of molecule 1 near it, in the browser (so it works the
// same in the static build). Two kinds of pair are reported:
//
// - polar contacts: an N or O of one molecule within 3.5 Å of an N or O of
//   the other. These are candidate hydrogen bonds and salt bridges, by
//   distance only -- the same cutoff idea as PyMOL's polar contacts, without
//   its angle test, since most hydrogens are not modelled.
// - clashes: two atoms whose van der Waals spheres overlap by 0.6 Å or more,
//   the cutoff UCSF Chimera uses. An N/O pair is allowed 0.4 Å more, as a
//   hydrogen bond brings the two atoms closer than their radii.
//
// Waters, hydrogens and metal ions are left out. Where both molecules are
// halves of one PDB entry (fixtures named <entry>_<part>, sharing the
// entry's coordinate frame), the root-mean-square deviation (RMSD) of the
// smaller one from its place in the entry is reported too.

const DOCK_POLAR_MAX = 3.5; // Angstroms, N/O to N/O
const DOCK_CONTACT_MAX = 4.0; // Angstroms, heavy atom to heavy atom
const CLASH_OVERLAP = 0.6; // Angstroms of van der Waals overlap
const POLAR_CLASH_OVERLAP = 1.0; // the same, for an N/O pair
const POLAR_ELEMENTS = new Set(["N", "O"]);
const METAL_ELEMENTS = new Set([
  "LI", "NA", "K", "MG", "CA", "MN", "FE", "CO", "NI", "CU", "ZN", "CD", "HG", "SR", "BA",
]);
const DOCK_POLAR_COLOR = 0x4dff88;
const CLASH_COLOR = 0xff3344;
const CLASH_RADIUS = 0.06; // Angstroms: thin, the clashing atoms themselves turn red
const DOCK_CAPACITY = 4096; // instances of each kind drawn at most
const DOCK_LABEL_WIDTH = 640; // pixels: the readout is longer than a measurement

let dockContacts = true; // check and draw contacts between molecules 1 and 2
let dockAtomCache = new Map(); // object name -> {atoms, grid}: its atoms that take part
let dockVisuals = null; // {group, polar, clashes, label}, child of currentModel
let dockReport = null; // the latest result of analyzeDocking, or null
let posesDirty = true; // a pose changed since the measurements and contacts were updated
let knownObjects = new Set(); // object names as of the last change of objects
let dockMenuRedrawAt = 0;
let dockMenuText = ""; // the readout as last drawn on the menu board
const dockHud = document.getElementById("dock-hud");

function posesChanged() {
  posesDirty = true;
}

function atomRadius(atom) {
  return VDW_RADIUS[atom.element] || VDW_DEFAULT;
}

function dockAtoms(object) {
  if (!dockAtomCache.has(object)) {
    const atoms = sceneAtoms.filter(
      (atom) =>
        atom.object === object &&
        atom.element !== "H" &&
        !WATER_NAMES.has(atom.resn) &&
        !METAL_ELEMENTS.has(String(atom.element).toUpperCase()),
    );
    dockAtomCache.set(object, { atoms, grid: buildAtomGrid(atoms) });
  }
  return dockAtomCache.get(object);
}

// The name shown for an object: its molecule, or for a second copy of one
// molecule the object's own name ("1crn_2").
function objectLabel(name) {
  return name === "mol" ? sceneObjects.mol ?? name : name;
}

// Two halves of one PDB entry: their files share the entry's frame.
function sharedFrame(nameA, nameB) {
  const a = sceneObjects[nameA];
  const b = sceneObjects[nameB];
  if (!a || !b || a === b || !a.includes("_") || !b.includes("_")) return false;
  return a.slice(0, a.indexOf("_")) === b.slice(0, b.indexOf("_"));
}

function validPair() {
  const [a, b] = dockPair;
  return Boolean(a && b && a !== b && objectRoots.has(a) && objectRoots.has(b));
}

function analyzeDocking() {
  if (!validPair()) return null;
  const [nameA, nameB] = dockPair;
  const A = dockAtoms(nameA);
  const B = dockAtoms(nameB);
  // molecule 2's file frame -> molecule 1's file frame
  const bToA = objectRoots.get(nameA).matrix.clone().invert().multiply(objectRoots.get(nameB).matrix);
  const point = new THREE.Vector3();
  const polar = [];
  const clashes = [];
  let contacts = 0;
  for (const atomB of B.atoms) {
    point.fromArray(atomB.coord).applyMatrix4(bToA);
    const polarB = POLAR_ELEMENTS.has(atomB.element);
    // the grid's cells are 4 A, so the neighbouring cells hold every atom within 4 A
    visitNearbyAtoms(A.grid, point.x, point.y, point.z, 1, (atomA, dist2) => {
      if (dist2 > DOCK_CONTACT_MAX * DOCK_CONTACT_MAX) return;
      contacts += 1;
      const distance = Math.sqrt(dist2);
      const isPolar = polarB && POLAR_ELEMENTS.has(atomA.element);
      const overlap = atomRadius(atomA) + atomRadius(atomB) - distance;
      if (overlap >= (isPolar ? POLAR_CLASH_OVERLAP : CLASH_OVERLAP)) {
        clashes.push({ a: atomA, b: atomB, overlap });
      } else if (isPolar && distance <= DOCK_POLAR_MAX) {
        polar.push({ a: atomA, b: atomB, distance });
      }
    });
  }
  let rmsd = null;
  if (sharedFrame(nameA, nameB)) {
    // the smaller molecule, seen from the other, against its place in the entry
    const [moved, matrix] =
      B.atoms.length <= A.atoms.length ? [B.atoms, bToA] : [A.atoms, bToA.clone().invert()];
    const original = new THREE.Vector3();
    let sum = 0;
    for (const atom of moved) {
      sum += point.fromArray(atom.coord).applyMatrix4(matrix).distanceToSquared(original.fromArray(atom.coord));
    }
    rmsd = moved.length > 0 ? Math.sqrt(sum / moved.length) : null;
  }
  const worst = clashes.reduce((most, clash) => Math.max(most, clash.overlap), 0);
  return { pair: [nameA, nameB], polar, clashes, worst, contacts, rmsd };
}

function dockText(report) {
  if (!report) return "";
  const parts = [
    `${report.polar.length} polar contact${report.polar.length === 1 ? "" : "s"}`,
    report.clashes.length === 0
      ? "no clashes"
      : `${report.clashes.length} clash${report.clashes.length === 1 ? "" : "es"} (worst ${report.worst.toFixed(1)} Å)`,
  ];
  if (report.rmsd !== null) parts.push(`RMSD ${report.rmsd.toFixed(2)} Å`);
  return parts.join(" · ");
}

function ensureDockVisuals() {
  if (dockVisuals && dockVisuals.group.parent === currentModel) return dockVisuals;
  const group = new THREE.Group();
  group.name = "docking";
  const polar = new THREE.InstancedMesh(
    HBOND_GEOMETRY,
    new THREE.MeshBasicMaterial({ color: DOCK_POLAR_COLOR }),
    DOCK_CAPACITY,
  );
  polar.name = "docking-polar";
  // Clashes are usually buried inside the atoms that clash, so they are
  // drawn through everything, as the measurement markers are.
  const clashes = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(CLASH_RADIUS, CLASH_RADIUS, 1, 8, 1, false),
    new THREE.MeshBasicMaterial({ color: CLASH_COLOR, depthTest: false, transparent: true, opacity: 0.9 }),
    DOCK_CAPACITY,
  );
  clashes.name = "docking-clashes";
  clashes.renderOrder = 997;
  const label = makeLabel(DOCK_LABEL_WIDTH);
  label.name = "docking-label";
  for (const object of [polar, clashes]) {
    object.count = 0;
    object.frustumCulled = false;
    object.raycast = () => {};
    group.add(object);
  }
  group.add(label);
  currentModel.add(group);
  dockVisuals = { group, polar, clashes, label };
  return dockVisuals;
}

function drawDocking(report) {
  if (!currentModel) return;
  if (!report || !dockContacts) {
    if (dockVisuals) dockVisuals.group.visible = false;
    return;
  }
  const visuals = ensureDockVisuals();
  visuals.group.visible = true;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const matrices = [];
  for (const pair of report.polar) {
    dashMatrices(modelPosition(pair.a, a), modelPosition(pair.b, b), matrices);
  }
  visuals.polar.count = Math.min(matrices.length, DOCK_CAPACITY);
  for (let i = 0; i < visuals.polar.count; i++) visuals.polar.setMatrixAt(i, matrices[i]);
  visuals.polar.instanceMatrix.needsUpdate = true;
  const rod = new THREE.Object3D();
  visuals.clashes.count = Math.min(report.clashes.length, DOCK_CAPACITY);
  for (let i = 0; i < visuals.clashes.count; i++) {
    const clash = report.clashes[i];
    placeRod(rod, modelPosition(clash.a, a), modelPosition(clash.b, b));
    rod.updateMatrix();
    visuals.clashes.setMatrixAt(i, rod.matrix);
  }
  visuals.clashes.instanceMatrix.needsUpdate = true;
  // The readout floats above molecule 2, above as the viewer sees it.
  const rootB = objectRoots.get(report.pair[1]);
  const atomsB = dockAtoms(report.pair[1]).atoms;
  const center = rootB.userData.center.clone().applyMatrix4(rootB.matrix);
  let radius = 0;
  for (const atom of atomsB) radius = Math.max(radius, modelPosition(atom, a).distanceTo(center));
  currentModel.updateMatrixWorld(true);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(
    currentModel.getWorldQuaternion(new THREE.Quaternion()).invert(),
  );
  visuals.label.position.copy(center).addScaledVector(up, radius + 3);
  setLabelText(visuals.label, dockText(report));
}

// Once per frame at most: bring measurements and contacts in line with
// the poses.
function updateDocking(time) {
  if (posesDirty) {
    posesDirty = false;
    updateMeasurementPositions();
    dockReport = dockContacts ? analyzeDocking() : null;
    drawDocking(dockReport);
    setClashAtoms(new Set((dockReport?.clashes ?? []).flatMap((clash) => [clash.a.sceneIndex, clash.b.sceneIndex])));
    dockHud.textContent = validPair() ? dockText(dockReport) || "contacts off" : "";
  }
  // The menu board is a large texture, slow to redraw and upload on a
  // headset. While a molecule is held, the label above molecule 2 shows the
  // readout live and the board waits for the release; otherwise the board is
  // redrawn for it ten times a second at most, and always once more after
  // the last change.
  const text = dockText(dockReport);
  if (objectGrabs.size === 0 && text !== dockMenuText && time - dockMenuRedrawAt > 100) {
    dockMenuText = text;
    dockMenuRedrawAt = time;
    requestSequenceRedraw();
  }
}

// After objects were added or removed: keep molecules 1 and 2 where they
// still exist, and make a newly added object molecule 2. The first time a
// second molecule appears, the hands take one each.
function dockingObjectsChanged() {
  const names = Object.keys(sceneObjects);
  const added = names.filter((name) => !knownObjects.has(name));
  const hadPair = knownObjects.size >= 2;
  knownObjects = new Set(names);
  if (names.length < 2) {
    dockPair = [names[0] ?? null, null];
    handMode = "together";
  } else {
    let [first, second] = dockPair.map((name) => (names.includes(name) ? name : null));
    if (added.length > 0 && added[added.length - 1] !== first) second = added[added.length - 1];
    if (!first || first === second) first = names.find((name) => name !== second);
    if (!second || first === second) second = names.find((name) => name !== first);
    dockPair = [first, second];
    if (!hadPair) handMode = "each";
  }
  dockReport = null;
  syncDockControls();
}

function setHandMode(mode) {
  if (mode === handMode) return;
  // let go of whatever the hands were holding under the old mode
  controllers.forEach((controller) => onGrabEnd({ target: controller }));
  handMode = mode;
  syncDockControls();
}

function setDockMolecule(slot, name) {
  if (!objectRoots.has(name)) return;
  const pair = [...dockPair];
  if (pair[1 - slot] === name) pair[1 - slot] = pair[slot]; // taking the other's molecule swaps them
  pair[slot] = name;
  dockPair = pair;
  objectGrabs.clear();
  posesChanged();
  syncDockControls();
}

function swapDockPair() {
  dockPair = [dockPair[1], dockPair[0]];
  objectGrabs.clear();
  posesChanged();
  syncDockControls();
}

function setDockContacts(on) {
  dockContacts = on;
  posesChanged();
  syncDockControls();
}

// Molecules 1 and 2 back where they were first placed.
function resetDockPoses() {
  for (const name of dockPair) {
    const root = objectRoots.get(name);
    if (root?.userData.startPose) setPose(root, root.userData.startPose);
  }
  objectGrabs.clear();
  posesChanged();
  scheduleHistoryCommit();
}

// Molecule 2 where the PDB entry has it, relative to molecule 1: the answer
// to check a docking against.
function crystalPose() {
  if (!validPair() || !sharedFrame(...dockPair)) {
    hud.textContent = "the crystal pose is known only for two parts of one PDB entry";
    return;
  }
  setPose(objectRoots.get(dockPair[1]), objectRoots.get(dockPair[0]).matrix);
  objectGrabs.clear();
  posesChanged();
  scheduleHistoryCommit();
}

// --- residue selection: by pointing, and by sequence ---
//
// The whole feature runs on an atom table held in the browser (the same
// per-atom records /api/pick returns, fetched once per scene from /api/atoms
// or, in the static build, from the baked atom file), so a pick is a local
// nearest-atom search with no server round trip per trigger pull, and the
// serverless build gets selection for free. Residues are the unit of
// selection, like real PyMOL's default mouse selection mode.

const ONE_LETTER = {
  ALA: "A", ARG: "R", ASN: "N", ASP: "D", CYS: "C", GLN: "Q", GLU: "E", GLY: "G",
  HIS: "H", ILE: "I", LEU: "L", LYS: "K", MET: "M", PHE: "F", PRO: "P", SER: "S",
  THR: "T", TRP: "W", TYR: "Y", VAL: "V", MSE: "M", SEC: "U", PYL: "O",
  DA: "A", DC: "C", DG: "G", DT: "T", DU: "U", A: "A", C: "C", G: "G", U: "U", T: "T",
};
const WATER_NAMES = new Set(["HOH", "WAT", "H2O", "DOD"]);

const selectionHud = document.getElementById("selection-hud");
const clearSelectionButton = document.getElementById("clear-selection");
const toggleSequenceButton = document.getElementById("toggle-sequence");
const sequencePopout = document.getElementById("sequence-popout");

let sceneAtoms = [];
let sceneObjects = {}; // object name -> molecule id, to tell when a selection is stale
let residueByKey = new Map(); // every residue, waters included
let allResidues = []; // the same, as a list; residue.ordinal is its position here
let sequenceResidues = []; // the ones shown in the sequence, in display order
let sequenceChains = []; // [{key, object, chain, residues}]
let expandedChains = new Set(); // keys of the chains whose sequence is unfolded in the menu
const selectedKeys = new Set();
let selectionMarkers = []; // THREE.InstancedMesh per object, child of its object's group

function residueKey(atom) {
  return `${atom.object}|${atom.chain}|${atom.resi}`;
}

function describeResidue(residue) {
  return `${residue.resn} ${residue.resi}${residue.chain ? " /" + residue.chain : ""}`;
}

function buildResidues() {
  residueByKey = new Map();
  const chains = new Map();
  for (const atom of sceneAtoms) {
    const key = residueKey(atom);
    let residue = residueByKey.get(key);
    if (!residue) {
      residue = {
        key,
        object: atom.object,
        chain: atom.chain,
        resi: atom.resi,
        resn: atom.resn,
        letter: ONE_LETTER[atom.resn] || "X",
        atoms: [],
        index: -1,
      };
      residueByKey.set(key, residue);
      // Waters stay selectable by pointing but would swamp the sequence.
      if (!WATER_NAMES.has(atom.resn)) {
        const chainKey = `${atom.object}|${atom.chain}`;
        if (!chains.has(chainKey)) {
          chains.set(chainKey, { key: chainKey, object: atom.object, chain: atom.chain, residues: [] });
        }
        chains.get(chainKey).residues.push(residue);
      }
    }
    residue.atoms.push(atom);
  }
  sequenceChains = Array.from(chains.values());
  sequenceResidues = sequenceChains.flatMap((chain) => chain.residues);
  sequenceResidues.forEach((residue, index) => {
    residue.index = index;
  });
  allResidues = Array.from(residueByKey.values());
  allResidues.forEach((residue, ordinal) => {
    residue.ordinal = ordinal;
  });
}

// Install a new atom table. The selection, and what is shown in which
// representation, carry over for residues of objects that are still the
// same molecule. A representation that covered the whole scene keeps
// covering it, so "everything as spheres" survives switching molecule.
function setSceneAtoms(atoms, objects) {
  const previousCount = allResidues.length;
  const coveredEverything = new Set(
    availableReps.filter((rep) => previousCount > 0 && shownByRep.get(rep).size === previousCount),
  );
  const objectsChanged = JSON.stringify(objects) !== JSON.stringify(sceneObjects);
  sceneAtoms = atoms;
  sceneAtoms.forEach((atom, i) => {
    atom.sceneIndex = i;
  });
  clashAtomIds = new Set(); // the layers that showed them are being replaced
  atomGrids = new Map();
  dockAtomCache = new Map();
  buildResidues();
  const isStale = (key) => {
    const objectName = key.split("|")[0];
    return objects[objectName] !== sceneObjects[objectName] || !residueByKey.has(key);
  };
  const keySets = [selectedKeys, ...groups.map((group) => group.keys)];
  for (const keys of [...keySets, residueColor, residueOpacity, residueScheme, hydrogenKeys]) {
    for (const key of Array.from(keys.keys())) {
      if (isStale(key)) keys.delete(key);
    }
  }
  groups = groups.filter((group) => group.keys.size > 0);
  if (!groups.includes(activeGroup)) activeGroup = null;
  // Long chains would bury the menu, so only the first starts expanded.
  if (objectsChanged) expandedChains = new Set(sequenceChains.slice(0, 1).map((chain) => chain.key));
  for (const rep of availableReps) {
    const keys = shownByRep.get(rep);
    for (const key of Array.from(keys)) {
      if (isStale(key)) keys.delete(key);
    }
    if (coveredEverything.has(rep)) allResidues.forEach((residue) => keys.add(residue.key));
  }
  if (objectsChanged && availableReps.every((rep) => shownByRep.get(rep).size === 0)) {
    const initial = availableReps.includes("cartoon") ? "cartoon" : availableReps[0];
    allResidues.forEach((residue) => shownByRep.get(initial).add(residue.key));
  }
  sceneObjects = objects;
  groupsChanged(); // also lays the menu out again
  selectionChanged();
}

function selectedResidues() {
  return Array.from(selectedKeys, (key) => residueByKey.get(key)).filter(Boolean);
}

// The selection written the way real PyMOL would take it, so it can be read
// at a glance and pasted into a PyMOL session.
function selectionExpression() {
  const multipleObjects = Object.keys(sceneObjects).length > 1;
  const groups = new Map();
  const add = (residue) => {
    const groupKey = `${residue.object}|${residue.chain}`;
    if (!groups.has(groupKey)) groups.set(groupKey, { residue, runs: [] });
    const runs = groups.get(groupKey).runs;
    const number = /^\d+$/.test(residue.resi) ? Number(residue.resi) : null;
    const last = runs[runs.length - 1];
    if (last && number !== null && last.end === number - 1) {
      last.end = number;
    } else {
      runs.push({ start: residue.resi, end: number });
    }
  };
  // sequence order first, so runs of neighbours collapse into ranges
  sequenceResidues.filter((r) => selectedKeys.has(r.key)).forEach(add);
  selectedResidues().filter((r) => r.index === -1).forEach(add);
  if (groups.size === 0) return "nothing selected";
  const parts = Array.from(groups.values(), ({ residue, runs }) => {
    const resi = runs
      .map((run) => {
        // PyMOL reads a bare "-" as a range, so negative numbers are escaped
        const start = String(run.start).replace(/^-/, "\\-");
        return run.end !== null && String(run.end) !== String(run.start)
          ? `${start}-${run.end}`
          : start;
      })
      .join("+");
    return (
      (multipleObjects ? `${residue.object} and ` : "") +
      (residue.chain ? `chain ${residue.chain} and ` : "") +
      `resi ${resi}`
    );
  });
  return parts.length === 1 ? parts[0] : parts.map((part) => `(${part})`).join(" or ");
}

const SELECTION_MARKER_GEOMETRY = new THREE.SphereGeometry(0.4, 8, 6); // radius in Angstroms
// depthTest off for the same reason as the measurement markers: a marker at
// an atom's centre is otherwise hidden inside that atom's own sphere.
const SELECTION_MARKER_MATERIAL = new THREE.MeshBasicMaterial({
  color: 0xff66cc,
  transparent: true,
  opacity: 0.85,
  depthTest: false,
});

function rebuildSelectionMarkers() {
  for (const markers of selectionMarkers) {
    markers.parent?.remove(markers);
    markers.dispose();
  }
  selectionMarkers = [];
  if (!currentModel) return;
  const byObject = new Map();
  for (const residue of selectedResidues()) {
    if (!byObject.has(residue.object)) byObject.set(residue.object, []);
    byObject.get(residue.object).push(...residue.atoms);
  }
  // Atom coordinates are the object's own frame, so as a child of its group
  // the markers follow every grab, zoom, reset and move of the molecule.
  for (const [object, atoms] of byObject) {
    const root = objectRoots.get(object);
    if (!root) continue;
    const markers = new THREE.InstancedMesh(SELECTION_MARKER_GEOMETRY, SELECTION_MARKER_MATERIAL, atoms.length);
    const matrix = new THREE.Matrix4();
    atoms.forEach((atom, i) => {
      markers.setMatrixAt(i, matrix.makeTranslation(atom.coord[0], atom.coord[1], atom.coord[2]));
    });
    markers.name = `selection-${object}`;
    markers.renderOrder = 998;
    markers.frustumCulled = false;
    // Markers must not catch the pointing ray, or picks would land on them
    // instead of on the molecule behind.
    markers.raycast = () => {};
    root.add(markers);
    selectionMarkers.push(markers);
  }
}

function selectionChanged() {
  rebuildSelectionMarkers();
  selectionHud.textContent = selectionExpression();
  requestSequenceRedraw();
  scheduleHistoryCommit();
}

function setResiduesSelected(list, selected) {
  let changed = false;
  for (const residue of list) {
    if (selectedKeys.has(residue.key) === selected) continue;
    if (selected) selectedKeys.add(residue.key);
    else selectedKeys.delete(residue.key);
    changed = true;
  }
  if (changed) selectionChanged();
}

function clearSelection() {
  if (selectedKeys.size === 0) return;
  selectedKeys.clear();
  selectionChanged();
}

function invertSelection() {
  for (const residue of allResidues) {
    if (selectedKeys.has(residue.key)) selectedKeys.delete(residue.key);
    else selectedKeys.add(residue.key);
  }
  selectionChanged();
}

// Point is in the model's local frame (Angstroms). Toggles the residue that
// owns the nearest atom and returns it.
function selectLocalPoint(x, y, z) {
  const best = nearestAtomInModel(new THREE.Vector3(x, y, z));
  if (!best) return null;
  const residue = residueByKey.get(residueKey(best));
  setResiduesSelected([residue], !selectedKeys.has(residue.key));
  return { key: residue.key, resn: residue.resn, resi: residue.resi, chain: residue.chain };
}

function selectWorldPoint(point) {
  const local = currentModel.worldToLocal(point.clone());
  return selectLocalPoint(local.x, local.y, local.z);
}

// Desktop: a click uses the active tool, a drag still orbits -- told apart
// by how far the pointer travelled, so no tool has to switch orbiting off.
let pointerDownAt = null;
renderer.domElement.addEventListener("pointerdown", (event) => {
  pointerDownAt = [event.clientX, event.clientY];
});
renderer.domElement.addEventListener("click", (event) => {
  if (!currentModel || !pointerDownAt || viewOnly) return;
  if (Math.hypot(event.clientX - pointerDownAt[0], event.clientY - pointerDownAt[1]) > 5) return;
  const rect = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((event.clientX - rect.left) / rect.width) * 2 - 1,
    -((event.clientY - rect.top) / rect.height) * 2 + 1,
  );
  raycaster.setFromCamera(ndc, camera);
  if (TOOL_ATOM_COUNT[toolMode]) {
    const atom = atomOnRay(raycaster.ray.origin, raycaster.ray.direction);
    if (atom) addPick(atom);
    return;
  }
  const hits = raycaster.intersectObject(currentModel, true);
  if (hits.length > 0) selectWorldPoint(hits[0].point);
});
clearSelectionButton.addEventListener("click", clearSelection);
document.getElementById("select-all").addEventListener("click", () => {
  setResiduesSelected(allResidues, true);
});
document.getElementById("invert-selection").addEventListener("click", invertSelection);

// --- per-residue colour and transparency ---
//
// Both are done in the browser on the loaded layers, like show/hide: a
// colour is written over the vertex colours of the triangles a residue
// owns, and see-through residues are drawn by a second, transparent copy
// of the mesh that shares its vertices. The colouring scheme (by chain,
// rainbow, ...) underneath is still PyMOL's, baked into the layer.

const PAINT_COLORS = [
  ["red", "#ff3030"],
  ["orange", "#ff8c1a"],
  ["yellow", "#ffe14d"],
  ["green", "#33cc55"],
  ["cyan", "#33cccc"],
  ["blue", "#3366ff"],
  ["magenta", "#cc44cc"],
  ["white", "#f2f2f2"],
  ["grey", "#808080"],
];
const COLOR_SCHEMES = [
  ["default", "element"],
  ["chain", "chain"],
  ["rainbow", "rainbow"],
  ["secondary-structure", "2nd struct"],
  ["b-factor", "b-factor"],
];
// How solid a residue is drawn: 100% is fully solid, 25% barely there.
// Index 0 is the opaque default; the others are drawn see-through.
const OPACITY_LEVELS = [1, 0.75, 0.5, 0.25];
const OPACITY_LABELS = ["100%", "75%", "50%", "25%"];

const residueColor = new Map(); // residue key -> THREE.Color painted over the scheme
const residueOpacity = new Map(); // residue key -> index into OPACITY_LEVELS, where not 0

function restyleLayers() {
  for (const layer of layers.values()) {
    if (layer.state === "ready") applyLayerMask(layer);
  }
  requestSequenceRedraw();
  scheduleHistoryCommit();
}

// `hex` null removes the paint, giving the residues back their scheme colour.
function paintResidues(residues, hex) {
  for (const residue of residues) {
    if (hex) residueColor.set(residue.key, new THREE.Color(hex));
    else residueColor.delete(residue.key);
  }
  restyleLayers();
}

function setResidueOpacity(residues, level) {
  for (const residue of residues) {
    if (level > 0) residueOpacity.set(residue.key, level);
    else residueOpacity.delete(residue.key);
  }
  restyleLayers();
}

// --- named groups of residues ---
//
// PyMOL's named selections: the current selection can be saved under a
// name, recalled later (it becomes the selection again, so every button
// acts on it), renamed and deleted. Names are restricted to what PyMOL
// accepts for a selection name.

const MAX_GROUPS = 8;
const groupNameInput = document.getElementById("group-name");
const groupList = document.getElementById("group-list");
let groups = []; // [{name, keys: Set of residue keys}]
let activeGroup = null; // the one rename and delete act on

function groupsChanged() {
  groupList.innerHTML = "";
  for (const group of groups) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${group.name} (${group.keys.size})`;
    button.className = group === activeGroup ? "active" : "";
    button.addEventListener("click", () => recallGroup(group));
    groupList.appendChild(button);
  }
  groupNameInput.value = activeGroup ? activeGroup.name : "";
  groupNameInput.disabled = !activeGroup;
  layoutSequence(); // the menu has one button per group
  scheduleHistoryCommit();
}

function saveGroup() {
  if (selectedKeys.size === 0) {
    hud.textContent = "nothing selected to save as a group";
    return null;
  }
  if (groups.length >= MAX_GROUPS) {
    hud.textContent = `at most ${MAX_GROUPS} groups -- delete one first`;
    return null;
  }
  let n = 1;
  while (groups.some((group) => group.name === `sele${n}`)) n += 1;
  activeGroup = { name: `sele${n}`, keys: new Set(selectedKeys) };
  groups.push(activeGroup);
  groupsChanged();
  return activeGroup;
}

function recallGroup(group) {
  activeGroup = group;
  selectedKeys.clear();
  group.keys.forEach((key) => selectedKeys.add(key));
  selectionChanged();
  groupsChanged();
}

// Returns the name actually given, or null if it was refused.
function renameGroup(group, requested) {
  const name = requested.trim().replace(/[^A-Za-z0-9_]/g, "_").slice(0, 16);
  if (!name || groups.some((other) => other !== group && other.name === name)) return null;
  group.name = name;
  groupsChanged();
  return name;
}

function deleteGroup(group) {
  groups = groups.filter((other) => other !== group);
  if (activeGroup === group) activeGroup = null;
  groupsChanged();
}

// Typing a name. On desktop the name box in the side panel is simply
// edited. In the headset there is no keyboard of our own: focusing a text
// input during an immersive session makes the Meta Quest Browser bring up
// its system keyboard, and the typed text arrives in the input when the
// keyboard is dismissed.
function startRename() {
  if (!activeGroup) {
    hud.textContent = "save or pick a group first";
    return;
  }
  const session = renderer.xr.getSession();
  if (session && session.isSystemKeyboardSupported === false) {
    hud.textContent = "this browser has no system keyboard in VR -- rename on the web page instead";
  }
  groupNameInput.value = activeGroup.name;
  groupNameInput.focus();
  groupNameInput.select();
}

function commitRename() {
  if (!activeGroup || groupNameInput.value === activeGroup.name) return;
  if (!renameGroup(activeGroup, groupNameInput.value)) {
    hud.textContent = "that name is empty or already used";
    groupNameInput.value = activeGroup.name;
  }
}

groupNameInput.addEventListener("change", commitRename);
groupNameInput.addEventListener("blur", commitRename);
document.getElementById("save-group").addEventListener("click", saveGroup);
document.getElementById("delete-group").addEventListener("click", () => {
  if (activeGroup) deleteGroup(activeGroup);
});

// Side-panel versions of the colour and see-through buttons.
const paintSwatches = document.getElementById("paint-swatches");
for (const [name, hex] of PAINT_COLORS) {
  const swatch = document.createElement("button");
  swatch.type = "button";
  swatch.title = name;
  swatch.dataset.color = hex;
  swatch.style.background = hex;
  swatch.addEventListener("click", () => paintResidues(targetResidues(), hex));
  paintSwatches.appendChild(swatch);
}
document.getElementById("paint-reset").addEventListener("click", () => {
  paintResidues(targetResidues(), null);
});
document.querySelectorAll("#opacity-buttons button").forEach((button) => {
  button.addEventListener("click", () => {
    setResidueOpacity(targetResidues(), Number(button.dataset.level));
  });
});

// --- undo / redo ---
//
// Everything a button or the trigger can change about how the molecule is
// presented -- the selection, what is shown in which representation,
// colouring, opacity, H-bonds, groups, measurements -- is captured as one
// snapshot after each change, and undo steps back through the snapshots.
// The view itself (grab, zoom) and the choice of molecule are not part of
// it; loading a different molecule starts a fresh history.

const HISTORY_LIMIT = 100;
let history = []; // snapshots as JSON strings, oldest first
let historyIndex = -1; // the snapshot matching what is on screen
let historyCommitQueued = false;
let historyAmend = false; // fold the next change into the current step
let restoringHistory = false;

function captureState() {
  return {
    selected: Array.from(selectedKeys),
    shown: Object.fromEntries(availableReps.map((rep) => [rep, Array.from(shownByRep.get(rep))])),
    baseScheme,
    schemes: Array.from(residueScheme),
    colors: Array.from(residueColor, ([key, color]) => [key, `#${color.getHexString()}`]),
    opacity: Array.from(residueOpacity),
    hbonds: Array.from(shownHbonds),
    hydrogens: Array.from(hydrogenKeys),
    groups: groups.map((group) => ({ name: group.name, keys: Array.from(group.keys) })),
    activeGroup: activeGroup ? activeGroup.name : null,
    measurements: measurements.map((m) => ({
      kind: m.kind,
      atoms: m.atoms.map((atom) => `${atom.object}|${atom.index}`),
    })),
    // where each molecule has been moved to (rounded: float noise is not a change)
    poses: Object.fromEntries(
      Array.from(objectRoots, ([name, root]) => [name, root.matrix.toArray().map((v) => Number(v.toFixed(5)))]),
    ),
  };
}

function restoreState(state) {
  restoringHistory = true;
  const refill = (target, values) => {
    target.clear();
    for (const value of values) target.add(value);
  };
  refill(selectedKeys, state.selected);
  for (const rep of availableReps) refill(shownByRep.get(rep), state.shown[rep] || []);
  baseScheme = state.baseScheme;
  colorSelect.value = baseScheme;
  residueScheme.clear();
  for (const [key, scheme] of state.schemes) residueScheme.set(key, scheme);
  residueColor.clear();
  for (const [key, hex] of state.colors) residueColor.set(key, new THREE.Color(hex));
  residueOpacity.clear();
  for (const [key, level] of state.opacity) residueOpacity.set(key, level);
  groups = state.groups.map((group) => ({ name: group.name, keys: new Set(group.keys) }));
  activeGroup = groups.find((group) => group.name === state.activeGroup) || null;
  refill(shownHbonds, state.hbonds);
  refill(hydrogenKeys, state.hydrogens || []);
  for (const [name, pose] of Object.entries(state.poses || {})) {
    const root = objectRoots.get(name);
    if (root) setPose(root, new THREE.Matrix4().fromArray(pose));
  }
  objectGrabs.clear(); // a hand still holding a molecule would drag it straight back
  posesChanged();
  hydrogenCheckbox.checked = hydrogenKeys.size > 0;
  hydrogenCheckbox.indeterminate = hydrogenKeys.size > 0 && hydrogenKeys.size < allResidues.length;

  const atomByIndex = new Map(
    [...sceneAtoms, ...(sceneHydrogens || [])].map((atom) => [`${atom.object}|${atom.index}`, atom]),
  );
  clearMeasurements();
  for (const saved of state.measurements) {
    // (the poses are restored above, so the markers land on the atoms)
    const atoms = saved.atoms.map((id) => atomByIndex.get(id));
    if (atoms.some((atom) => !atom)) continue;
    completeMeasurement(
      saved.kind,
      atoms.map((atom) => ({ atom, marker: addMarker(modelPosition(atom), DONE_COLOR) })),
    );
  }

  groupsChanged();
  selectionChanged();
  representationChanged(); // re-masks, repaints and re-fades every layer
  // the bond list may not be loaded yet if the scene was reloaded since
  Promise.all([
    shownHbonds.size > 0 ? loadHbondPairs() : null,
    hydrogenKeys.size > 0 ? loadHydrogens() : null,
  ]).then(() => {
    pickableAtoms = null;
    rebuildHbondDashes();
    syncHbondControl();
  });
  restoringHistory = false;
}

function commitHistory() {
  historyCommitQueued = false;
  // a sweep across the sequence is one step, taken when the trigger lets go
  if (restoringHistory || seqDrag) return;
  const snapshot = JSON.stringify(captureState());
  if (historyIndex >= 0 && snapshot === history[historyIndex]) return;
  if (historyAmend && historyIndex >= 0) {
    history[historyIndex] = snapshot;
  } else {
    history.length = historyIndex + 1; // a new change discards what could be redone
    history.push(snapshot);
    if (history.length > HISTORY_LIMIT) history.shift();
    historyIndex = history.length - 1;
  }
  historyAmend = false;
  syncHistoryControls();
}

// Called from every place state changes. The snapshot is taken in a
// microtask, i.e. once the current button press or trigger pull has
// finished running: everything one action changed lands in one step, and
// two actions can never share one however quickly they follow each other.
function scheduleHistoryCommit() {
  if (restoringHistory || historyCommitQueued) return;
  historyCommitQueued = true;
  queueMicrotask(commitHistory);
}

function resetHistory() {
  history = [];
  historyIndex = -1;
  commitHistory();
}

function canUndo() {
  return historyIndex > 0;
}

function canRedo() {
  return historyIndex < history.length - 1;
}

function stepHistory(direction) {
  commitHistory(); // anything still pending is a step of its own
  const target = historyIndex + direction;
  if (target < 0 || target >= history.length) {
    hud.textContent = direction < 0 ? "nothing to undo" : "nothing to redo";
    return false;
  }
  historyIndex = target;
  restoreState(JSON.parse(history[historyIndex]));
  syncHistoryControls();
  return true;
}

const undo = () => stepHistory(-1);
const redo = () => stepHistory(1);

const undoButton = document.getElementById("undo");
const redoButton = document.getElementById("redo");

function syncHistoryControls() {
  undoButton.disabled = !canUndo();
  redoButton.disabled = !canRedo();
  requestSequenceRedraw();
}

undoButton.addEventListener("click", undo);
redoButton.addEventListener("click", redo);
window.addEventListener("keydown", (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "z" || viewOnly) return;
  if (["INPUT", "SELECT", "TEXTAREA"].includes(event.target.tagName)) return; // let text fields undo typing
  event.preventDefault();
  if (event.shiftKey) redo();
  else undo();
});

// --- menu window: show/hide buttons and the sequence ---
//
// One canvas, used twice: as an ordinary element in the desktop pop-out, and
// as the texture of a board in the 3D scene -- an immersive session shows
// only what WebGL draws, so an HTML pop-up would be invisible in the
// headset. Layout, drawing and hit-testing are shared; only the pointer
// differs (mouse position vs. where a controller ray meets the board).

const SEQ_WIDTH = 1024; // layout units; the canvas has SEQ_PIXEL_RATIO pixels per unit
const SEQ_PIXEL_RATIO = 2;
const SEQ_MAX_HEIGHT = 1024;
const SEQ_PAD = 14;
const SEQ_ROW_SHOW = 76; // top of each button row
const SEQ_ROW_HIDE = 112;
const SEQ_ROW_SELECT = 148; // shared with the pointer tool
const SEQ_ROW_COLOR = 184;
const SEQ_ROW_OPACITY = 220;
const SEQ_ROW_GROUPS = 256;
const SEQ_ROW_OBJECTS = 292;
// these three only with two or more objects loaded
const SEQ_ROW_HANDS = 328;
const SEQ_ROW_PAIR = 364;
const SEQ_ROW_DOCK = 400; // the contacts readout
const SEQ_ROW_HEIGHT = 30;
const SEQ_ROW_LABEL = 70; // width of the row labels
const SEQ_BUTTON_GAP = 6;
// where the sequence starts, with one object and with several
const SEQ_HEADER_SINGLE = 334;
const SEQ_HEADER_DOCKING = 434;
const SEQ_CHAIN_HEADER = 26; // height of a chain's fold/unfold bar
// No scrolling in VR, so long sequences get more (smaller) letters per row
// until the whole thing fits on one board.
const SEQ_COLUMN_CHOICES = [40, 50, 60, 80, 100, 150];
const SEQ_SELECTED_COLOR = "#ff66cc";

const PANEL_WIDTH = 0.7; // metres
const PANEL_DISTANCE = 0.45; // in front of the viewer
const PANEL_DROP = 0.7; // below eye level, clear of the molecule
const PANEL_TILT = (55 * Math.PI) / 180; // leaned back to face the eyes

const seqCanvas = document.getElementById("sequence-canvas");
const seqContext = seqCanvas.getContext("2d");
const seqTexture = new THREE.CanvasTexture(seqCanvas);
seqTexture.colorSpace = THREE.SRGBColorSpace;
seqTexture.anisotropy = renderer.capabilities.getMaxAnisotropy(); // read at a slant
const seqPanel = new THREE.Mesh(
  new THREE.PlaneGeometry(1, 1),
  new THREE.MeshBasicMaterial({ map: seqTexture, side: THREE.DoubleSide, toneMapped: false }),
);
seqPanel.name = "sequence-panel";
seqPanel.visible = false;
scene.add(seqPanel);

let seqLayout = { height: SEQ_HEADER_SINGLE + SEQ_PAD, cellW: 0, cellH: 0, rowLabels: [], ticks: [] };
let seqItems = []; // hit targets: {x, y, w, h, residue} or {x, y, w, h, action: {kind, rep, label}}
let seqHover = null;
let seqDrag = null; // {source, add, lastIndex} while a sweep is in progress
let seqDirty = true;

function requestSequenceRedraw() {
  seqDirty = true;
}

function layoutSequenceWith(columns) {
  const cellW = (SEQ_WIDTH - 2 * SEQ_PAD) / columns;
  const cellH = Math.min(34, Math.max(14, cellW * 1.5));
  const tickSize = Math.min(13, Math.max(9, cellW * 0.6));
  const multipleObjects = Object.keys(sceneObjects).length > 1;
  const menu = menuButtons();
  const items = menu.items;
  const ticks = [];
  let y = menu.header;
  for (const chain of sequenceChains) {
    // Each chain has a bar that folds its sequence away or unfolds it, and
    // a button that selects the whole chain.
    const expanded = expandedChains.has(chain.key);
    const name = chain.chain || "-";
    const title = multipleObjects ? `${objectLabel(chain.object)}, chain ${name}` : `chain ${name}`;
    const count = chain.residues.length;
    items.push({
      x: SEQ_PAD,
      y,
      w: SEQ_WIDTH - 2 * SEQ_PAD - 96 - SEQ_BUTTON_GAP,
      h: SEQ_CHAIN_HEADER,
      action: {
        kind: "toggleChain",
        chain,
        label: `${expanded ? "-" : "+"} ${title}   ${count} residue${count === 1 ? "" : "s"}`,
        align: "left",
      },
    });
    items.push({
      x: SEQ_WIDTH - SEQ_PAD - 96,
      y,
      w: 96,
      h: SEQ_CHAIN_HEADER,
      action: { kind: "selectChain", chain, label: "select" },
    });
    y += SEQ_CHAIN_HEADER + 4;
    if (!expanded) continue;
    let tickFreeFrom = 0;
    chain.residues.forEach((residue, i) => {
      const column = i % columns;
      if (i > 0 && column === 0) {
        y += tickSize + cellH + 4;
        tickFreeFrom = 0;
      }
      const x = SEQ_PAD + column * cellW;
      const numbered = i === 0 || (/^-?\d+$/.test(residue.resi) && Number(residue.resi) % 10 === 0);
      if (numbered && x >= tickFreeFrom) {
        ticks.push({ text: residue.resi, x, y: y + tickSize - 2 });
        tickFreeFrom = x + residue.resi.length * tickSize * 0.62 + 3;
      }
      items.push({ x, y: y + tickSize, w: cellW, h: cellH, residue });
    });
    y += tickSize + cellH + 10;
  }
  return {
    layout: { height: y + SEQ_PAD, cellW, cellH, tickSize, rowLabels: menu.labels, ticks, docking: menu.docking },
    items,
  };
}

function repLabel(rep) {
  return rep === "ball_and_stick" ? "ball+stick" : rep;
}

// The button rows, PyMOL's S/H/C menus flattened onto a board: show and
// hide per representation and for H-bonds; selection helpers and the
// pointer tool; colouring; see-through; named groups.
function menuButtons() {
  const items = [];
  const labels = [];
  const left = SEQ_PAD + SEQ_ROW_LABEL;
  const right = SEQ_WIDTH - SEQ_PAD;
  const rowLabel = (text, y, x = SEQ_PAD) => labels.push({ text, x, y: y + SEQ_ROW_HEIGHT / 2 + 1 });
  // lay buttons out left to right from `x`, returning where the row got to
  const place = (x, y, width, actions) => {
    for (const action of actions) {
      items.push({ x, y, w: width, h: SEQ_ROW_HEIGHT, action });
      x += width + SEQ_BUTTON_GAP;
    }
    return x;
  };

  place(right - 2 * 76 - SEQ_BUTTON_GAP, 12, 76, [
    { kind: "undo", label: "undo" },
    { kind: "redo", label: "redo" },
  ]);

  const slots = availableReps.length + 3; // plus "H atoms", "h-bonds", and "everything" on the hide row
  const repWidth = (right - left + SEQ_BUTTON_GAP) / slots - SEQ_BUTTON_GAP;
  rowLabel("show", SEQ_ROW_SHOW);
  place(left, SEQ_ROW_SHOW, repWidth, [
    ...availableReps.map((rep) => ({ kind: "show", rep, label: repLabel(rep) })),
    { kind: "showHydrogens", label: "H atoms" },
    { kind: "showHbonds", label: "h-bonds" },
  ]);
  rowLabel("hide", SEQ_ROW_HIDE);
  place(left, SEQ_ROW_HIDE, repWidth, [
    ...availableReps.map((rep) => ({ kind: "hide", rep, label: repLabel(rep) })),
    { kind: "hideHydrogens", label: "H atoms" },
    { kind: "hideHbonds", label: "h-bonds" },
    { kind: "hideAll", label: "everything" },
  ]);

  rowLabel("select", SEQ_ROW_SELECT);
  let x = place(left, SEQ_ROW_SELECT, 76, [
    { kind: "selectAll", label: "all" },
    { kind: "invert", label: "invert" },
    { kind: "clear", label: "none" },
  ]);
  rowLabel("tool", SEQ_ROW_SELECT, x + 14);
  x = place(x + 60, SEQ_ROW_SELECT, 92, ["select", "distance", "angle", "dihedral"].map(
    (tool) => ({ kind: "tool", tool, label: tool }),
  ));
  place(x + 8, SEQ_ROW_SELECT, right - x - 8, [{ kind: "clearMeasurements", label: "clear measurements" }]);

  rowLabel("colour", SEQ_ROW_COLOR);
  x = place(left, SEQ_ROW_COLOR, 92, COLOR_SCHEMES.map(
    ([scheme, label]) => ({ kind: "scheme", scheme, label }),
  ));
  x = place(x + 14, SEQ_ROW_COLOR, 32, PAINT_COLORS.map(
    ([name, hex]) => ({ kind: "paint", name, hex, label: "" }),
  ));
  place(x + 8, SEQ_ROW_COLOR, right - x - 8, [{ kind: "unpaint", label: "reset" }]);

  rowLabel("opacity", SEQ_ROW_OPACITY);
  place(left, SEQ_ROW_OPACITY, 76, OPACITY_LABELS.map(
    (label, level) => ({ kind: "opacity", level, label }),
  ));

  rowLabel("groups", SEQ_ROW_GROUPS);
  x = place(left, SEQ_ROW_GROUPS, 76, [
    { kind: "saveGroup", label: "save" },
    { kind: "renameGroup", label: "rename" },
    { kind: "deleteGroup", label: "delete" },
  ]);
  if (groups.length > 0) {
    const width = Math.min(130, (right - x - 14 + SEQ_BUTTON_GAP) / groups.length - SEQ_BUTTON_GAP);
    place(x + 14, SEQ_ROW_GROUPS, width, groups.map(
      (group) => ({ kind: "recallGroup", group, label: group.name }),
    ));
  }

  // Loading another molecule from inside the headset: step through the
  // list with < and >, then add it.
  rowLabel("objects", SEQ_ROW_OBJECTS);
  const candidate = addObjectSelect.value;
  x = place(left, SEQ_ROW_OBJECTS, 32, [{ kind: "candidate", step: -1, label: "<" }]);
  x = place(x, SEQ_ROW_OBJECTS, 250, [{ kind: "addObject", label: `add ${candidate}` }]);
  x = place(x, SEQ_ROW_OBJECTS, 32, [{ kind: "candidate", step: 1, label: ">" }]);
  const names = Object.keys(sceneObjects);
  const docking = names.length >= 2;
  const removable = names.filter((name) => name !== "mol");
  place(right - 120, SEQ_ROW_OBJECTS, 120, [{ kind: "saveView", label: "save view" }]);
  if (removable.length > 0) {
    const width = Math.min(200, (right - 120 - 14 - x - 14) / removable.length - SEQ_BUTTON_GAP);
    place(x + 14, SEQ_ROW_OBJECTS, width, removable.map(
      (name) => ({ kind: "removeObject", name, label: `remove ${objectLabel(name)}` }),
    ));
  }
  if (!docking) return { items, labels, header: SEQ_HEADER_SINGLE, docking: false };

  rowLabel("hands", SEQ_ROW_HANDS);
  x = place(left, SEQ_ROW_HANDS, 110, [
    { kind: "handMode", mode: "together", label: "together" },
    { kind: "handMode", mode: "each", label: "1 + 2" },
    { kind: "swapPair", label: "swap 1/2" },
    { kind: "dockContacts", label: "contacts" },
    { kind: "startPose", label: "start pose" },
  ]);
  if (validPair() && sharedFrame(...dockPair)) {
    place(x, SEQ_ROW_HANDS, right - x, [{ kind: "crystalPose", label: "crystal pose" }]);
  }

  // which molecule each hand moves
  const pairWidth = Math.min(
    170,
    (right - left - 2 * 70 - 14 + SEQ_BUTTON_GAP) / (2 * names.length) - SEQ_BUTTON_GAP,
  );
  rowLabel("1 right", SEQ_ROW_PAIR);
  x = place(left, SEQ_ROW_PAIR, pairWidth, names.map(
    (name) => ({ kind: "pairSet", slot: 0, name, label: objectLabel(name) }),
  ));
  rowLabel("2 left", SEQ_ROW_PAIR, x + 14);
  place(x + 14 + 70, SEQ_ROW_PAIR, pairWidth, names.map(
    (name) => ({ kind: "pairSet", slot: 1, name, label: objectLabel(name) }),
  ));
  return { items, labels, header: SEQ_HEADER_DOCKING, docking: true };
}

function stepCandidate(step) {
  const count = addObjectSelect.options.length;
  if (count === 0) return;
  addObjectSelect.selectedIndex = (addObjectSelect.selectedIndex + step + count) % count;
  layoutSequence(); // the "add" button names the molecule
}

function describeTarget() {
  const count = selectedKeys.size;
  return count > 0 ? `the selection (${count} residue${count === 1 ? "" : "s"})` : "the whole molecule";
}

function describeAction(action) {
  switch (action.kind) {
    case "show":
      return `show ${describeTarget()} as ${repLabel(action.rep)}`;
    case "hide":
      return `hide ${repLabel(action.rep)} of ${describeTarget()}`;
    case "hideAll":
      return `hide ${describeTarget()} completely`;
    case "showHydrogens":
      return `show the polar hydrogens (on N and O) of ${describeTarget()}`;
    case "hideHydrogens":
      return `hide the hydrogens of ${describeTarget()}`;
    case "showHbonds":
      return `show H-bonds of ${describeTarget()}`;
    case "hideHbonds":
      return `hide H-bonds of ${describeTarget()}`;
    case "tool":
      return action.tool === "select"
        ? "trigger on the molecule selects a residue"
        : `trigger on the molecule picks ${TOOL_ATOM_COUNT[action.tool]} atoms to measure a ${action.tool}`;
    case "clearMeasurements":
      return "remove every measurement";
    case "undo":
      return canUndo() ? "undo the last change (also the B or Y button)" : "nothing to undo";
    case "redo":
      return canRedo() ? "redo the change just undone" : "nothing to redo";
    case "scheme":
      return `colour ${describeTarget()} by ${action.label}`;
    case "paint":
      return `colour ${describeTarget()} ${action.name}`;
    case "unpaint":
      return `give ${describeTarget()} back its scheme colour`;
    case "opacity":
      return action.level === 0
        ? `draw ${describeTarget()} fully solid`
        : `draw ${describeTarget()} at ${action.label} opacity (see-through)`;
    case "saveGroup":
      return "save the selection as a named group";
    case "renameGroup":
      return activeGroup ? `rename ${activeGroup.name}` : "rename a group (save or pick one first)";
    case "deleteGroup":
      return activeGroup ? `delete group ${activeGroup.name}` : "delete a group (pick one first)";
    case "recallGroup":
      return `select group ${action.group.name} (${action.group.keys.size} residues)`;
    case "toggleChain":
      return expandedChains.has(action.chain.key) ? "fold this chain's sequence away" : "unfold this chain's sequence";
    case "selectChain":
      return "select this whole chain (again to deselect)";
    case "selectAll":
      return "select every residue";
    case "invert":
      return "swap selected and unselected";
    case "saveView":
      return "put a link to this view in the address bar, to copy or share after leaving VR";
    case "candidate":
      return "choose the molecule to add";
    case "addObject":
      return `load ${addObjectSelect.value} next to what is loaded`;
    case "removeObject":
      return `remove ${objectLabel(action.name)}`;
    case "handMode":
      return action.mode === "together"
        ? "grip: grab and move everything together, two hands to scale"
        : "grip: the right hand moves molecule 1, the left hand molecule 2";
    case "swapPair":
      return "swap molecules 1 and 2 between the hands";
    case "dockContacts":
      return `${dockContacts ? "hide" : "show"} polar contacts (green) and clashes (red) between 1 and 2`;
    case "startPose":
      return "put molecules 1 and 2 back where they were placed";
    case "crystalPose":
      return "put molecule 2 where the PDB entry has it, relative to 1";
    case "pairSet":
      return `make ${objectLabel(action.name)} molecule ${action.slot + 1} (${action.slot ? "left" : "right"} hand)`;
    default:
      return "clear the selection";
  }
}

function runMenuAction(action) {
  switch (action.kind) {
    case "show":
      setRepShown(action.rep, targetResidues(), true);
      break;
    case "hide":
      setRepShown(action.rep, targetResidues(), false);
      break;
    case "hideAll":
      hideEverything(targetResidues());
      break;
    case "showHydrogens":
      setHydrogensShown(targetResidues(), true);
      break;
    case "hideHydrogens":
      setHydrogensShown(targetResidues(), false);
      break;
    case "showHbonds":
      setHbondsShown(targetResidues(), true);
      break;
    case "hideHbonds":
      setHbondsShown(targetResidues(), false);
      break;
    case "tool":
      setTool(action.tool);
      break;
    case "clearMeasurements":
      clearMeasurements();
      break;
    case "undo":
      undo();
      break;
    case "redo":
      redo();
      break;
    case "scheme":
      setScheme(action.scheme);
      break;
    case "paint":
      paintResidues(targetResidues(), action.hex);
      break;
    case "unpaint":
      paintResidues(targetResidues(), null);
      break;
    case "opacity":
      setResidueOpacity(targetResidues(), action.level);
      break;
    case "saveGroup":
      saveGroup();
      break;
    case "renameGroup":
      startRename();
      break;
    case "deleteGroup":
      if (activeGroup) deleteGroup(activeGroup);
      break;
    case "recallGroup":
      recallGroup(action.group);
      break;
    case "toggleChain":
      if (!expandedChains.delete(action.chain.key)) expandedChains.add(action.chain.key);
      layoutSequence();
      break;
    case "selectChain": {
      const residues = action.chain.residues;
      setResiduesSelected(residues, !residues.every((residue) => selectedKeys.has(residue.key)));
      break;
    }
    case "selectAll":
      setResiduesSelected(allResidues, true);
      break;
    case "invert":
      invertSelection();
      break;
    case "saveView":
      shareView(false).then((link) => {
        hud.textContent = `view saved in the address bar (${link.length} characters)`;
      });
      break;
    case "candidate":
      stepCandidate(action.step);
      break;
    case "addObject":
      addObject();
      break;
    case "removeObject":
      removeObject(action.name);
      break;
    case "handMode":
      setHandMode(action.mode);
      break;
    case "swapPair":
      swapDockPair();
      break;
    case "dockContacts":
      setDockContacts(!dockContacts);
      break;
    case "startPose":
      resetDockPoses();
      break;
    case "crystalPose":
      crystalPose();
      break;
    case "pairSet":
      setDockMolecule(action.slot, action.name);
      break;
    default:
      clearSelection();
  }
}

function layoutSequence() {
  let result;
  for (const columns of SEQ_COLUMN_CHOICES) {
    result = layoutSequenceWith(columns);
    if (result.layout.height <= SEQ_MAX_HEIGHT) break;
  }
  seqLayout = result.layout;
  seqItems = result.items;
  seqHover = null;
  seqDrag = null;
  requestSequenceRedraw();
}

function drawSequence() {
  seqDirty = false;
  const pixelWidth = SEQ_WIDTH * SEQ_PIXEL_RATIO;
  const pixelHeight = Math.round(seqLayout.height * SEQ_PIXEL_RATIO);
  if (seqCanvas.width !== pixelWidth || seqCanvas.height !== pixelHeight) {
    seqCanvas.width = pixelWidth;
    seqCanvas.height = pixelHeight;
    seqTexture.dispose(); // a GPU texture can't change size in place
    seqPanel.scale.set(PANEL_WIDTH, (PANEL_WIDTH * seqLayout.height) / SEQ_WIDTH, 1);
  }
  const ctx = seqContext;
  ctx.setTransform(SEQ_PIXEL_RATIO, 0, 0, SEQ_PIXEL_RATIO, 0, 0);
  ctx.fillStyle = "#0b1020";
  ctx.fillRect(0, 0, SEQ_WIDTH, seqLayout.height);
  ctx.strokeStyle = "#5a6a9a";
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, SEQ_WIDTH - 2, seqLayout.height - 2);

  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 24px monospace";
  ctx.fillText("Menu", SEQ_PAD, 28);
  ctx.font = "18px monospace";
  ctx.fillStyle = SEQ_SELECTED_COLOR;
  const count = selectedResidues().length;
  let status;
  if (seqHover?.residue) status = describeResidue(seqHover.residue);
  else if (seqHover?.action) status = describeAction(seqHover.action);
  else if (anyLayerLoading()) status = "loading ...";
  else if (TOOL_ATOM_COUNT[toolMode]) {
    // while measuring: the atom the trigger would pick, else progress so far
    status = hoverAtom
      ? `${describeAtom(hoverAtom)} -- atom ${pendingPicks.length + 1} of ${TOOL_ATOM_COUNT[toolMode]}`
      : measureHud.textContent.trim() || `${toolMode}: pick ${TOOL_ATOM_COUNT[toolMode]} atoms`;
  }
  else if (sequenceResidues.length === 0) status = "no sequence loaded";
  else if (count === 0) status = "nothing selected -- buttons act on the whole molecule";
  else status = `${count} residue${count === 1 ? "" : "s"} selected -- buttons act on the selection`;
  ctx.fillText(status, SEQ_PAD + 90, 28, SEQ_WIDTH - 2 * SEQ_PAD - 90 - 170); // clear of undo/redo
  ctx.font = "14px monospace";
  ctx.fillStyle = "#9aa6cc";
  if (anyHandConnected()) {
    ctx.fillStyle = "#ffcc66";
    ctx.fillText("Hand tracking is not supported -- pick up the controllers to point, select and grab.", SEQ_PAD, 56);
  } else {
    const grip = handMode === "each" ? "grip: right moves 1, left moves 2" : "grip: grab";
    ctx.fillText(
      `trigger: use the tool on the molecule, press a button or residue here | ${grip} | stick: zoom | A: menu | B: undo`,
      SEQ_PAD,
      56,
      SEQ_WIDTH - 2 * SEQ_PAD,
    );
  }

  ctx.font = "16px monospace";
  ctx.fillStyle = "#c8d0ee";
  for (const label of seqLayout.rowLabels) ctx.fillText(label.text, label.x, label.y);
  if (seqLayout.docking) {
    const held = Array.from(objectGrabs.values(), (grab) => objectLabel(grab.name));
    const readout = !validPair()
      ? "choose two different molecules as 1 and 2"
      : dockContacts
        ? dockText(dockReport) || "checking contacts ..."
        : "contacts off";
    ctx.fillStyle = dockReport?.clashes.length ? "#ff8899" : "#9dffb8";
    ctx.fillText(
      `${readout}${held.length ? `   (holding ${held.join(", ")})` : ""}`,
      SEQ_PAD,
      SEQ_ROW_DOCK + SEQ_ROW_HEIGHT / 2 + 1,
      SEQ_WIDTH - 2 * SEQ_PAD,
    );
    ctx.fillStyle = "#c8d0ee";
  }
  const target = targetResidues();

  ctx.font = `${seqLayout.tickSize}px monospace`;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#8090b8";
  for (const tick of seqLayout.ticks) ctx.fillText(tick.text, tick.x, tick.y);

  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  const letterSize = Math.min(seqLayout.cellH * 0.75, seqLayout.cellW * 1.3);
  for (const item of seqItems) {
    if (item.action) {
      const action = item.action;
      if (action.kind === "paint") {
        ctx.fillStyle = action.hex;
        ctx.fillRect(item.x, item.y, item.w, item.h);
        if (item === seqHover) {
          ctx.strokeStyle = "#ffffff";
          ctx.lineWidth = 3;
          ctx.strokeRect(item.x, item.y, item.w, item.h);
        }
        continue;
      }
      // lit: this is the current state of (some of) what the buttons act on
      const lit =
        (action.kind === "show" && target.some((r) => shownByRep.get(action.rep).has(r.key))) ||
        (action.kind === "showHbonds" && shownHbonds.size > 0) ||
        (action.kind === "showHydrogens" && target.some((r) => hydrogenKeys.has(r.key))) ||
        (action.kind === "tool" && action.tool === toolMode) ||
        (action.kind === "scheme" && target.some((r) => schemeOfKey(r.key) === action.scheme)) ||
        (action.kind === "opacity" &&
          target.some((r) => (residueOpacity.get(r.key) ?? 0) === action.level)) ||
        (action.kind === "recallGroup" && action.group === activeGroup) ||
        (action.kind === "handMode" && action.mode === handMode) ||
        (action.kind === "dockContacts" && dockContacts) ||
        (action.kind === "pairSet" && dockPair[action.slot] === action.name);
      const chainBar = action.kind === "toggleChain";
      const unavailable = (action.kind === "undo" && !canUndo()) || (action.kind === "redo" && !canRedo());
      ctx.fillStyle = item === seqHover ? "#5a6a9a" : lit ? "#2f7d5b" : chainBar ? "#1b2444" : "#2a3558";
      ctx.fillRect(item.x, item.y, item.w, item.h);
      ctx.fillStyle = unavailable ? "#66708f" : "#ffffff";
      ctx.font = "15px monospace";
      if (action.align === "left") {
        ctx.textAlign = "left";
        ctx.fillText(action.label, item.x + 8, item.y + item.h / 2 + 1, item.w - 16);
        ctx.textAlign = "center";
      } else {
        ctx.fillText(action.label, item.x + item.w / 2, item.y + item.h / 2 + 1, item.w - 6);
      }
      continue;
    }
    const selected = selectedKeys.has(item.residue.key);
    if (selected) {
      ctx.fillStyle = SEQ_SELECTED_COLOR;
      ctx.fillRect(item.x, item.y, item.w, item.h);
    }
    ctx.fillStyle = selected ? "#000000" : "#e8ecff";
    ctx.font = `bold ${letterSize}px monospace`;
    ctx.fillText(item.residue.letter, item.x + item.w / 2, item.y + item.h / 2 + 1);
  }
  if (seqHover?.residue) {
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2;
    ctx.strokeRect(seqHover.x, seqHover.y, seqHover.w, seqHover.h);
  }
  seqTexture.needsUpdate = true;
}

function sequenceItemAt(x, y) {
  for (const item of seqItems) {
    if (x >= item.x && x < item.x + item.w && y >= item.y && y < item.y + item.h) return item;
  }
  return null;
}

function setSequenceHover(item) {
  if (item === seqHover) return;
  seqHover = item;
  requestSequenceRedraw();
}

// `source` identifies who is pressing (a controller, or "mouse"), so one
// hand hovering can't interfere with a sweep the other hand started.
function sequencePointerDown(item, source) {
  if (!item) return;
  if (item.action) {
    runMenuAction(item.action);
    return;
  }
  // The first residue decides the whole sweep: starting on an unselected
  // residue selects everything swept over, starting on a selected one
  // deselects -- the same rule real PyMOL's sequence viewer uses.
  const add = !selectedKeys.has(item.residue.key);
  seqDrag = { source, add, lastIndex: item.residue.index };
  setResiduesSelected([item.residue], add);
}

function sequencePointerMove(item, source) {
  if (!seqDrag || seqDrag.source !== source || !item?.residue) return;
  const index = item.residue.index;
  if (index === seqDrag.lastIndex) return;
  // fill the gap too: a fast sweep skips over cells between two frames
  const from = Math.min(index, seqDrag.lastIndex);
  const to = Math.max(index, seqDrag.lastIndex);
  setResiduesSelected(sequenceResidues.slice(from, to + 1), seqDrag.add);
  seqDrag.lastIndex = index;
}

function sequencePointerUp(source) {
  if (!seqDrag || seqDrag.source !== source) return;
  seqDrag = null;
  scheduleHistoryCommit(); // the whole sweep, as one undo step
}

function sequenceItemFromMouse(event) {
  const rect = seqCanvas.getBoundingClientRect();
  return sequenceItemAt(
    ((event.clientX - rect.left) / rect.width) * SEQ_WIDTH,
    ((event.clientY - rect.top) / rect.height) * seqLayout.height,
  );
}

seqCanvas.addEventListener("pointerdown", (event) => {
  sequencePointerDown(sequenceItemFromMouse(event), "mouse");
});
seqCanvas.addEventListener("pointermove", (event) => {
  const item = sequenceItemFromMouse(event);
  setSequenceHover(item);
  sequencePointerMove(item, "mouse");
});
seqCanvas.addEventListener("pointerleave", () => setSequenceHover(null));
window.addEventListener("pointerup", () => sequencePointerUp("mouse"));
toggleSequenceButton.addEventListener("click", () => {
  sequencePopout.hidden = !sequencePopout.hidden;
  toggleSequenceButton.textContent = sequencePopout.hidden
    ? "show menu and sequence"
    : "hide menu and sequence";
});

// What a controller's ray is on: `undefined` when it misses the board (or
// the board is hidden), `null` on the board but between targets, else the
// residue cell or button under it.
function panelItemAt(controller) {
  if (!seqPanel.visible || controller.userData.isHand) return undefined;
  raycaster.ray.origin.setFromMatrixPosition(controller.matrixWorld);
  raycaster.ray.direction.set(0, 0, -1).transformDirection(controller.matrixWorld);
  const hit = raycaster.intersectObject(seqPanel, false)[0];
  if (!hit) return undefined;
  return sequenceItemAt(hit.uv.x * SEQ_WIDTH, (1 - hit.uv.y) * seqLayout.height);
}

function updatePanelPointers() {
  if (!seqPanel.visible) return;
  let hover = null;
  for (const controller of controllers) {
    const item = panelItemAt(controller);
    if (!item) continue;
    hover = hover || item;
    sequencePointerMove(item, controller);
  }
  setSequenceHover(hover);
}

// Put the board below the viewer's line of sight, leaned back to face them,
// squared up to whichever way they are currently looking.
function showSequencePanel() {
  if (viewOnly) return; // students get no menu
  const viewer = renderer.xr.isPresenting ? renderer.xr.getCamera() : camera;
  const head = viewer.getWorldPosition(new THREE.Vector3());
  const forward = viewer.getWorldDirection(new THREE.Vector3());
  forward.y = 0;
  if (forward.lengthSq() < 1e-6) forward.set(0, 0, -1); // looking straight up or down
  forward.normalize();
  seqPanel.position.copy(head).addScaledVector(forward, PANEL_DISTANCE);
  seqPanel.position.y = Math.max(head.y - PANEL_DROP, 0.4);
  seqPanel.rotation.set(-PANEL_TILT, Math.atan2(-forward.x, -forward.z), 0, "YXZ");
  seqPanel.visible = true;
  requestSequenceRedraw();
}

function toggleSequencePanel() {
  if (seqPanel.visible) {
    seqPanel.visible = false;
    seqDrag = null;
  } else {
    showSequencePanel();
  }
}

// A (right hand) or X (left) calls the menu, B or Y undoes the last
// change: buttons 4 and 5 of the "xr-standard" gamepad layout.
const menuButtonWasDown = new WeakMap();
function pollMenuButtons(session) {
  for (const source of session.inputSources) {
    const buttons = source.gamepad?.buttons;
    if (!buttons || isHandSource(source)) continue;
    const down = { menu: Boolean(buttons[4]?.pressed), undo: Boolean(buttons[5]?.pressed) };
    const before = menuButtonWasDown.get(source) || {};
    if (down.menu && !before.menu) toggleSequencePanel();
    if (down.undo && !before.undo && !viewOnly) undo();
    menuButtonWasDown.set(source, down);
  }
}

// The board opens by itself on entering VR, since nothing else in the
// headset says it exists. The head pose isn't known until the session has
// delivered a frame, so placement waits for the first tracked one.
let panelPlacementFramesLeft = 0;
renderer.xr.addEventListener("sessionstart", () => {
  panelPlacementFramesLeft = 30;
});
renderer.xr.addEventListener("sessionend", () => {
  panelPlacementFramesLeft = 0;
  seqPanel.visible = false;
});
function placePanelOnEnteringVr() {
  if (panelPlacementFramesLeft === 0) return;
  panelPlacementFramesLeft -= 1;
  const head = renderer.xr.getCamera().getWorldPosition(new THREE.Vector3());
  if (head.lengthSq() > 0.01 || panelPlacementFramesLeft === 0) {
    panelPlacementFramesLeft = 0;
    showSequencePanel();
  }
}

// --- trigger: select ---
//
// On the menu board the trigger presses whatever the ray is on; on the
// molecule it uses the active tool: select the residue the ray hits, or
// pick the atom under the ray for a measurement.
function onTriggerStart(event) {
  if (viewOnly) return;
  const controller = event.target;
  const item = panelItemAt(controller);
  if (item !== undefined) {
    sequencePointerDown(item, controller);
    return;
  }
  if (TOOL_ATOM_COUNT[toolMode]) {
    const atom = atomUnderController(controller);
    if (atom) addPick(atom);
    return;
  }
  const hit = controllerModelHit(controller);
  if (hit) selectWorldPoint(hit.point);
}

function onTriggerEnd(event) {
  sequencePointerUp(event.target);
}

controllers.forEach((controller) => {
  controller.addEventListener("selectstart", onTriggerStart);
  controller.addEventListener("selectend", onTriggerEnd);
});

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

let lastFrameTime = null;

renderer.setAnimationLoop((time) => {
  // capped so a stalled frame (scene reload, tab switch) can't cause a jump
  const dt = lastFrameTime === null ? 0 : Math.min((time - lastFrameTime) / 1000, 0.1);
  lastFrameTime = time;
  if (!phoneView) controls.update(); // in the phone view the motion sensors turn the camera
  updateTwoHandGrab();
  updateObjectGrabs();
  const session = renderer.xr.getSession();
  if (session) {
    zoomModel(stickZoomFactor(thumbstickY(session), dt));
    pollMenuButtons(session);
    placePanelOnEnteringVr();
  }
  updateDocking(time);
  updatePanelPointers();
  updateToolHover();
  updateLabelScales();
  if (seqDirty) drawSequence();
  if (phoneView && !renderer.xr.isPresenting) {
    updatePhoneView(time);
    renderStereo();
  } else {
    renderer.render(scene, camera);
  }
});

window.vrPymolResetView = resetView;
// for Playwright tests to introspect/drive view + grab state without a real
// WebXR session (no XR device is available in headless Chromium): tests
// position controllers manually and call the grab/trigger handlers directly.
window.vrPymolDebug = {
  renderer,
  camera,
  controls,
  scene,
  controllers,
  onGrabStart: (i) => onGrabStart({ target: controllers[i] }),
  onGrabEnd: (i) => onGrabEnd({ target: controllers[i] }),
  onTriggerStart: (i) => onTriggerStart({ target: controllers[i] }),
  onTriggerEnd: (i) => onTriggerEnd({ target: controllers[i] }),
  selectLocalPoint,
  clearSelection,
  // show/hide a representation for the selection (or everything), exactly
  // as the menu buttons and side-panel checkboxes do
  showRep: (rep) => setRepShown(rep, targetResidues(), true),
  hideRep: (rep) => setRepShown(rep, targetResidues(), false),
  shownCount: (rep) => shownByRep.get(rep).size,
  // state of a representation across the schemes it is drawn in; with
  // `hydrogens`, of its hydrogen overlays
  layerState(rep, hydrogens = false) {
    const states = layersOfRep(rep, hydrogens).map((layer) => layer.state);
    if (states.length === 0) return "unloaded";
    return ["loading", "missing"].find((state) => states.includes(state)) ?? "ready";
  },
  setScheme,
  schemeOf: (key) => schemeOfKey(key),
  // {total, visible, transparent} triangle counts of a loaded layer
  // (`visible` includes the see-through ones)
  layerTriangles(rep, hydrogens = false) {
    const parts = layersOfRep(rep, hydrogens).flatMap((layer) => layer.parts);
    return {
      total: parts.reduce((sum, part) => sum + part.owner.length, 0),
      visible: parts.reduce((sum, part) => sum + part.visibleTriangles, 0),
      transparent: parts.reduce((sum, part) => sum + part.transparentTriangles, 0),
    };
  },
  // paint / see-through / groups, on the selection (or everything), as the
  // menu buttons do
  paint: (hex) => paintResidues(targetResidues(), hex),
  setOpacity: (level) => setResidueOpacity(targetResidues(), level),
  // distinct colours ("#rrggbb", as displayed) of a residue's vertices in a layer
  residueColors(rep, key) {
    const ordinal = residueByKey.get(key).ordinal;
    const found = new Set();
    const color = new THREE.Color();
    for (const part of layers.get(`${objectOfKey(key)}|${rep}|${schemeOfKey(key)}`)?.parts ?? []) {
      const attribute = part.object.geometry.attributes.color;
      for (let v = 0; v < part.vertexOwner.length; v++) {
        if (part.vertexOwner[v] !== ordinal) continue;
        color.setRGB(attribute.getX(v), attribute.getY(v), attribute.getZ(v));
        found.add(`#${color.getHexString()}`);
      }
    }
    return Array.from(found);
  },
  undo,
  redo,
  get history() {
    commitHistory();
    return { steps: history.length, at: historyIndex, canUndo: canUndo(), canRedo: canRedo() };
  },
  pollMenuButtons,
  saveGroup: () => saveGroup()?.name ?? null,
  recallGroup: (name) => recallGroup(groups.find((group) => group.name === name)),
  renameGroup: (name, to) => renameGroup(groups.find((group) => group.name === name), to),
  deleteGroup: (name) => deleteGroup(groups.find((group) => group.name === name)),
  startRename,
  get groups() {
    return groups.map((group) => ({
      name: group.name,
      size: group.keys.size,
      active: group === activeGroup,
    }));
  },
  get expandedChains() {
    return Array.from(expandedChains);
  },
  get menuHeight() {
    return seqLayout.height;
  },
  // where a menu button is drawn, in the same form as sequenceCell
  menuButton(kind, rep) {
    const item = seqItems.find(
      (it) =>
        it.action &&
        it.action.kind === kind &&
        (it.action.rep ??
          it.action.tool ??
          it.action.chain?.key ??
          it.action.group?.name ??
          it.action.mode ??
          (it.action.slot !== undefined ? `${it.action.slot}|${it.action.name}` : it.action.name)) === rep,
    );
    const u = (item.x + item.w / 2) / SEQ_WIDTH;
    const v = (item.y + item.h / 2) / seqLayout.height;
    seqPanel.updateMatrixWorld(true);
    const world = seqPanel.localToWorld(new THREE.Vector3(u - 0.5, 0.5 - v, 0));
    const normal = new THREE.Vector3(0, 0, 1).transformDirection(seqPanel.matrixWorld);
    return { u, v, world: world.toArray(), normal: normal.toArray() };
  },
  selectionExpression,
  toggleSequencePanel,
  get selectedKeys() {
    return Array.from(selectedKeys);
  },
  get selectionMarkerCount() {
    return selectionMarkers.reduce((sum, markers) => sum + markers.count, 0);
  },
  // one string of one-letter codes per chain, as the sequence window shows it
  get sequence() {
    return sequenceChains.map((c) => c.residues.map((r) => r.letter).join(""));
  },
  get sequencePanel() {
    return seqPanel;
  },
  // where residue `index` (sequence order) is drawn: as a fraction of the
  // canvas (for mouse tests) and as a world point on the 3D board
  sequenceCell(index) {
    const item = seqItems.find((it) => it.residue && it.residue.index === index);
    const u = (item.x + item.w / 2) / SEQ_WIDTH;
    const v = (item.y + item.h / 2) / seqLayout.height;
    seqPanel.updateMatrixWorld(true);
    const world = seqPanel.localToWorld(new THREE.Vector3(u - 0.5, 0.5 - v, 0));
    const normal = new THREE.Vector3(0, 0, 1).transformDirection(seqPanel.matrixWorld);
    return { u, v, world: world.toArray(), normal: normal.toArray() };
  },
  get grabbers() {
    return grabbers.map((c) => controllers.indexOf(c));
  },
  // what one frame of holding the thumbstick at `stickY` for `dt` seconds does
  stickZoom: (stickY, dt) => zoomModel(stickZoomFactor(stickY, dt)),
  get model() {
    return currentModel;
  },
  // world position of the point zoom scales about (the molecule's centre)
  get zoomPivot() {
    return currentModel.localToWorld(currentFit.center.clone()).toArray();
  },
  // Deterministic measurement testing without raycasts: feed the active
  // measuring tool the atom nearest a point given in real atom coordinates.
  pickLocalPoint(x, y, z) {
    const atom = nearestAtomInModel(new THREE.Vector3(x, y, z));
    if (!atom) return { ok: false, error: "no atoms loaded" };
    addPick(atom);
    return { ok: true, ...atom };
  },
  // what a controller's ray would pick right now, as "NAME (RESN123/A)"
  atomUnderController(i) {
    const atom = atomUnderController(controllers[i]);
    return atom ? describeAtom(atom) : null;
  },
  setTool,
  clearMeasurements,
  get tool() {
    return toolMode;
  },
  get measureHud() {
    return measureHud.textContent;
  },
  get pendingAtom() {
    return pendingPicks.length > 0 ? pendingPicks[0].atom : null;
  },
  get measurements() {
    return measurements.map((m) => ({
      kind: m.kind,
      value: m.value,
      text: m.text,
      label: m.label.userData.text, // what the label in the scene says
      atoms: m.atoms.map(describeAtom),
    }));
  },
  get measurementGroup() {
    return measurementGroup;
  },
  // H-bonds of the selection (or everything); both return a promise
  showHydrogens: () => setHydrogensShown(targetResidues(), true),
  hideHydrogens: () => setHydrogensShown(targetResidues(), false),
  get hydrogens() {
    return { shownFor: hydrogenKeys.size, loaded: sceneHydrogens ? sceneHydrogens.length : null };
  },
  showHbonds: () => setHbondsShown(targetResidues(), true),
  hideHbonds: () => setHbondsShown(targetResidues(), false),
  get hbonds() {
    return {
      pairs: hbondPairs ? hbondPairs.length : null,
      shown: shownHbonds.size,
      dashes: hbondDashes.reduce((sum, dashes) => sum + dashes.count, 0),
      lengths: hbondLengths.map((length) => Number(length.toFixed(2))),
      shownPairs: (hbondPairs || [])
        .filter((pair) => shownHbonds.has(pair.key))
        .map((pair) => [describeAtom(pair.a), describeAtom(pair.b)]),
    };
  },
  addObject,
  removeObject,
  refreshObjects,
  // --- docking ---
  get objects() {
    return { ...sceneObjects };
  },
  get loading() {
    return sceneChangePending || sceneRequestInFlight || anyLayerLoading();
  },
  // the point an object turns about (its bounding-box centre), in the model's frame
  objectCenter(name) {
    const root = objectRoots.get(name);
    return root.userData.center.clone().applyMatrix4(root.matrix).toArray();
  },
  // an object's pose: its 4x4 matrix in the model's frame, column-major
  pose: (name) => objectRoots.get(name)?.matrix.toArray() ?? null,
  // where an atom is in the model's frame
  atomPosition(object, index) {
    const atom = sceneAtoms.find((a) => a.object === object && a.index === index);
    return atom ? modelPosition(atom).toArray() : null;
  },
  // Move an object as a hand would: its centre shifted by `shift` and the
  // object turned by `angle` degrees about `axis` through its centre, both
  // in the model's frame (Angstroms).
  moveObject(name, shift, axis = [0, 1, 0], angle = 0) {
    const root = objectRoots.get(name);
    const turn = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(...axis).normalize(),
      THREE.MathUtils.degToRad(angle),
    );
    moveObject(root, root.position.clone(), root.quaternion.clone(), new THREE.Vector3(...shift), turn);
    posesChanged();
    scheduleHistoryCommit();
  },
  setControllerHand(i, handedness) {
    controllers[i].userData.handedness = handedness;
  },
  // one frame of the animation loop's work, for tests that move controllers
  frame() {
    updateTwoHandGrab();
    updateObjectGrabs();
    updateDocking(performance.now());
  },
  setHandMode,
  get handMode() {
    return handMode;
  },
  setDockMolecule,
  swapDockPair,
  setDockContacts,
  resetDockPoses,
  crystalPose,
  get dockPair() {
    return [...dockPair];
  },
  get objectGrabs() {
    return Array.from(objectGrabs, ([controller, grab]) => [controllers.indexOf(controller), grab.name]);
  },
  // milliseconds one redraw of the menu board takes (drawing and GPU upload)
  timeMenuRedraw() {
    const start = performance.now();
    drawSequence();
    renderer.initTexture(seqTexture);
    renderer.getContext().finish();
    return performance.now() - start;
  },
  get clashAtoms() {
    return Array.from(clashAtomIds, (id) => describeAtom(sceneAtoms[id])).sort();
  },
  get dock() {
    updateDocking(performance.now());
    if (!dockReport) return null;
    return {
      polar: dockReport.polar.map((p) => [describeAtom(p.a), describeAtom(p.b), Number(p.distance.toFixed(2))]),
      clashes: dockReport.clashes.map((c) => [describeAtom(c.a), describeAtom(c.b), Number(c.overlap.toFixed(2))]),
      contacts: dockReport.contacts,
      rmsd: dockReport.rmsd === null ? null : Number(dockReport.rmsd.toFixed(3)),
      text: dockText(dockReport),
      drawn: dockVisuals?.group.visible
        ? { polarDashes: dockVisuals.polar.count, clashRods: dockVisuals.clashes.count }
        : null,
    };
  },
};

const moleculeSelect = document.getElementById("molecule-select");
const repCheckboxes = Array.from(
  document.querySelectorAll("#rep-checkboxes input[type=checkbox]"),
);
const showHydrogens = document.getElementById("show-hydrogens");
const showWaters = document.getElementById("show-waters");
const colorSelect = document.getElementById("color-select");
const stickRadius = document.getElementById("stick-radius");
const stickRadiusValue = document.getElementById("stick-radius-value");
const sphereScale = document.getElementById("sphere-scale");
const sphereScaleValue = document.getElementById("sphere-scale-value");
const cartoonFlatSheets = document.getElementById("cartoon-flat-sheets");
const cartoonSmoothLoops = document.getElementById("cartoon-smooth-loops");
const bgColor = document.getElementById("bg-color");
const resetViewButton = document.getElementById("reset-view");
const addObjectSelect = document.getElementById("add-object-select");
const addObjectButton = document.getElementById("add-object-button");
const objectList = document.getElementById("object-list");
const frameSection = document.getElementById("frame-section");
const frameSlider = document.getElementById("frame-slider");
const frameValue = document.getElementById("frame-value");

// Background is a pure display setting -- real PyMOL's bg_color never
// affects exported geometry either, so this is applied client-side only,
// instantly, with no server round trip.
bgColor.addEventListener("input", () => {
  scene.background = new THREE.Color(bgColor.value);
});

stickRadius.addEventListener("input", () => {
  stickRadiusValue.textContent = Number(stickRadius.value).toFixed(2);
});
sphereScale.addEventListener("input", () => {
  sphereScaleValue.textContent = Number(sphereScale.value).toFixed(2);
});

// The server (webxr/server.py) is single-threaded and serializes every
// /api/scene call behind one global lock -- and some representations
// (surface/mesh/dots) are genuinely slow to export. Firing a request on
// every single checkbox's own "change" event, with no cancellation, meant
// rapidly toggling several boxes (e.g. "select all") queued up a long
// backlog of expensive rebuilds: every response -- even stale ones from
// choices already superseded by later clicks -- unconditionally overwrote
// the view, so unchecking things (or switching molecule, which goes through
// this same function) just joined the back of the same queue and appeared
// to do nothing until the whole backlog finally drained. Fixed with three
// pieces together: (1) debounce coalesces a burst of rapid changes into one
// request for the *final* state instead of one request per intermediate
// state; (2) aborting the previous in-flight fetch when a new request
// starts stops the client waiting on/acting on a request that's already
// been superseded; (3) the sequence-number guard is the actual correctness
// backstop -- even if an old request's response arrives after a newer one
// (e.g. the old fetch was already too far along on the server to actually
// cancel), it gets discarded instead of clobbering the newer, correct state.
let sceneRequestSeq = 0;
let sceneRequestController = null;
let debounceTimer = null;
const APPLY_DEBOUNCE_MS = 300;

// The server can't actually be interrupted mid-render by a client-side abort
// (its single Python thread keeps executing the current /api/scene call to
// completion regardless of whether anyone's still listening for the
// response) -- so if several rebuilds are already genuinely queued (e.g. a
// user deliberately combining every representation, including the
// explicitly-slow surface/mesh/dots, really can take a long time to render:
// confirmed live, not assumed -- a fully-combined 1crn request left the
// server at 100% CPU for well over a minute, unresponsive to *any* other
// request meanwhile, not just scene ones), the honest thing to do is show
// that the app is genuinely busy and stop the user piling on more work,
// rather than pretending the controls are live when clicking them wouldn't
// visibly do anything until the backlog drains anyway.
const allControls = [
  moleculeSelect,
  ...repCheckboxes,
  showHydrogens,
  showWaters,
  colorSelect,
  stickRadius,
  sphereScale,
  cartoonFlatSheets,
  cartoonSmoothLoops,
  addObjectSelect,
  addObjectButton,
  frameSlider,
];

function setControlsBusy(busy) {
  allControls.forEach((el) => {
    el.disabled = busy;
  });
}

// --- multi-object support ---
//
// "molecule" (above) stays the single *primary* object ("mol" server-side,
// full-scene-reset semantics unchanged from before this feature existed --
// see webxr/server.py's api_scene). This section adds *additional* objects
// on top of it via `/api/objects`, so more than one molecule can be viewed
// (and grabbed/rotated together, since they're all children of the same
// glTF scene root) at once. Real PyMOL has no auto-layout for this; the
// server auto-arranges new objects along a simple world-space grid so they
// don't render on top of each other (real PDB coordinate frames are
// independent per structure and often overlap near the origin by chance).

function renderObjectList(objects) {
  objectList.innerHTML = "";
  for (const obj of objects) {
    if (obj.name === "mol") continue; // the primary object has its own dropdown, not a remove button
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `${obj.molecule} (${obj.name})`;
    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.textContent = "remove";
    removeButton.addEventListener("click", () => removeObject(obj.name));
    li.appendChild(label);
    li.appendChild(removeButton);
    objectList.appendChild(li);
  }
}

function applyObjectsAndFrame(data) {
  if (!data.objects) return;
  renderObjectList(data.objects);
  const maxStates = data.max_states || 1;
  frameSection.hidden = maxStates <= 1;
  frameSlider.max = maxStates;
  const frame = Math.min(Number(frameSlider.value) || 1, maxStates);
  frameSlider.value = frame;
  frameValue.textContent = `${frame} / ${maxStates}`;
}

async function refreshObjects() {
  if (staticManifest) return;
  const response = await fetch("/api/objects");
  const data = await response.json();
  if (data.ok) applyObjectsAndFrame(data);
}

// The static build has no server to keep the list of objects, so the page
// keeps it, naming objects the way the server does: the first is "mol",
// others are named after their molecule, with _2, _3 ... for repeats.
let staticObjects = {}; // object name -> molecule
const staticFileCache = new Map(); // url -> promise of its parsed JSON

function staticObjectList() {
  return Object.entries(staticObjects).map(([name, molecule]) => ({ name, molecule }));
}

// A baked per-molecule file (atoms, hydrogens, H-bonds; written with the
// molecule as object "mol"), loaded for every object and relabelled with
// that object's name.
async function loadStaticPerObject(urlOf, objects = sceneObjects) {
  const lists = await Promise.all(
    Object.entries(objects).map(async ([name, molecule]) => {
      const url = urlOf(molecule);
      if (!url) return [];
      if (!staticFileCache.has(url)) staticFileCache.set(url, fetch(url).then((r) => r.json()));
      const rows = await staticFileCache.get(url);
      return rows.map((row) =>
        Array.isArray(row) ? [name, row[1], name, row[3], row[4]] : { ...row, object: name },
      );
    }),
  );
  return lists.flat();
}

async function addObject() {
  if (staticManifest) {
    const molecule = addObjectSelect.value;
    const base = molecule.replace(/[^A-Za-z0-9_]/g, "_") || "obj";
    let name = base;
    for (let n = 2; name in staticObjects; n++) name = `${base}_${n}`;
    staticObjects[name] = molecule;
    renderObjectList(staticObjectList());
    await syncScene();
    return;
  }
  setControlsBusy(true);
  hud.textContent = `adding ${addObjectSelect.value} ...`;
  try {
    const response = await fetch("/api/objects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ molecule: addObjectSelect.value }),
    });
    const data = await response.json();
    if (!data.ok) {
      hud.textContent = `failed to add object: ${data.error}`;
      return;
    }
    applyObjectsAndFrame(data);
    await syncScene();
  } finally {
    refreshBusy();
  }
}

async function removeObject(name) {
  if (staticManifest) {
    if (name === "mol" || !(name in staticObjects)) return;
    delete staticObjects[name];
    renderObjectList(staticObjectList());
    await syncScene();
    return;
  }
  setControlsBusy(true);
  hud.textContent = `removing ${name} ...`;
  try {
    const response = await fetch(`/api/objects/${encodeURIComponent(name)}`, { method: "DELETE" });
    const data = await response.json();
    if (!data.ok) {
      hud.textContent = `failed to remove object: ${data.error}`;
      return;
    }
    applyObjectsAndFrame(data);
    await syncScene();
  } finally {
    refreshBusy();
  }
}

addObjectButton.addEventListener("click", addObject);
addObjectSelect.addEventListener("change", layoutSequence); // the menu's "add" button names it

// --- docking controls in the side panel ---

const dockSection = document.getElementById("dock-section");
const handModeSelect = document.getElementById("hand-mode");
const dockSelects = [document.getElementById("dock-first"), document.getElementById("dock-second")];
const dockContactsCheckbox = document.getElementById("dock-contacts");
const dockCrystalButton = document.getElementById("dock-crystal");

function syncDockControls() {
  const names = Object.keys(sceneObjects);
  dockSection.hidden = names.length < 2;
  handModeSelect.value = handMode;
  dockSelects.forEach((select, slot) => {
    select.innerHTML = "";
    for (const name of names) select.add(new Option(objectLabel(name), name));
    select.value = dockPair[slot] ?? "";
  });
  dockContactsCheckbox.checked = dockContacts;
  dockCrystalButton.disabled = !(validPair() && sharedFrame(...dockPair));
  layoutSequence(); // the menu's docking rows
}

handModeSelect.addEventListener("change", () => setHandMode(handModeSelect.value));
dockSelects.forEach((select, slot) => {
  select.addEventListener("change", () => setDockMolecule(slot, select.value));
});
dockContactsCheckbox.addEventListener("change", () => setDockContacts(dockContactsCheckbox.checked));
document.getElementById("dock-swap").addEventListener("click", swapDockPair);
document.getElementById("dock-start").addEventListener("click", resetDockPoses);
dockCrystalButton.addEventListener("click", crystalPose);

// Desktop: Shift+drag on a molecule moves it in the plane of the screen,
// Shift+Alt+drag turns it about its centre. Registered for the capture
// phase so that orbiting is switched off before OrbitControls sees the press.
let desktopDrag = null; // {name, x, y, startPosition, startQuaternion, turn, pixel}

function objectUnderPointer(event) {
  if (!currentModel) return null;
  const rect = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((event.clientX - rect.left) / rect.width) * 2 - 1,
    -((event.clientY - rect.top) / rect.height) * 2 + 1,
  );
  raycaster.setFromCamera(ndc, camera);
  for (const hit of raycaster.intersectObject(currentModel, true)) {
    for (let object = hit.object; object; object = object.parent) {
      if (object.userData.objectName) return object.userData.objectName;
    }
  }
  return null;
}

renderer.domElement.addEventListener(
  "pointerdown",
  (event) => {
    if (!event.shiftKey || viewOnly || Object.keys(sceneObjects).length < 2) return;
    const name = objectUnderPointer(event);
    if (!name) return;
    const root = objectRoots.get(name);
    // how far one pixel is, in metres, at the molecule's distance from the camera
    const center = currentModel.localToWorld(root.userData.center.clone().applyMatrix4(root.matrix));
    const distance = camera.position.distanceTo(center);
    const height = renderer.domElement.getBoundingClientRect().height;
    desktopDrag = {
      name,
      x: event.clientX,
      y: event.clientY,
      startPosition: root.position.clone(),
      startQuaternion: root.quaternion.clone(),
      turn: event.altKey,
      pixel: (2 * distance * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / height,
    };
    controls.enabled = false;
    renderer.domElement.setPointerCapture(event.pointerId);
  },
  { capture: true },
);

renderer.domElement.addEventListener("pointermove", (event) => {
  if (!desktopDrag) return;
  const root = objectRoots.get(desktopDrag.name);
  if (!root) return;
  const dx = event.clientX - desktopDrag.x;
  const dy = event.clientY - desktopDrag.y;
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
  let worldShift = new THREE.Vector3();
  let worldTurn = new THREE.Quaternion();
  if (desktopDrag.turn) {
    worldTurn = new THREE.Quaternion()
      .setFromAxisAngle(up, dx * 0.01)
      .multiply(new THREE.Quaternion().setFromAxisAngle(right, dy * 0.01));
  } else {
    worldShift = right.multiplyScalar(dx * desktopDrag.pixel).addScaledVector(up, -dy * desktopDrag.pixel);
  }
  const { shift, turn } = worldToModelMotion(worldShift, worldTurn);
  moveObject(root, desktopDrag.startPosition, desktopDrag.startQuaternion, shift, turn);
  posesChanged();
});

function endDesktopDrag() {
  if (!desktopDrag) return;
  desktopDrag = null;
  controls.enabled = true;
  scheduleHistoryCommit();
}
renderer.domElement.addEventListener("pointerup", endDesktopDrag);
renderer.domElement.addEventListener("pointercancel", endDesktopDrag);
frameSlider.addEventListener("input", () => {
  frameValue.textContent = `${frameSlider.value} / ${frameSlider.max}`;
});
frameSlider.addEventListener("change", scheduleApplySelection);

function scheduleApplySelection() {
  sceneChangePending = true;
  hud.textContent = "queued...";
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(applySelection, APPLY_DEBOUNCE_MS);
}

// --- static (serverless) mode ---
//
// When served without webxr/server.py -- e.g. from GitHub Pages -- there is
// no /api to export scenes on demand. webxr/bake_static.py pre-exports a
// fixed grid of molecule x representation x color through the same real
// PyMOL pipeline and writes baked/manifest.json, pointed to by a meta tag
// in its copy of index.html; that switches the page to loading those files. Only controls with a baked equivalent
// stay visible: the baked representations, color scheme, background,
// selection, measure, reset view, and adding further baked molecules.
let staticManifest = null;

// bake_static.py marks its copy of index.html with this meta tag, so the
// live-server page never makes a probing request that would 404.
async function detectStaticMode() {
  const meta = document.querySelector('meta[name="vrpymol-static-manifest"]');
  if (!meta) return null;
  const response = await fetch(meta.content);
  return await response.json();
}

function setUpStaticControls(manifest) {
  document.querySelectorAll("[data-server-only]").forEach((el) => {
    el.hidden = true;
  });
  for (const select of [moleculeSelect, addObjectSelect]) {
    for (const option of Array.from(select.options)) {
      if (!manifest.molecules.includes(option.value)) option.remove();
    }
  }
  staticObjects = { mol: moleculeSelect.value };
  for (const checkbox of repCheckboxes) {
    if (!manifest.reps.includes(checkbox.value)) checkbox.closest("label").remove();
  }
}

async function applySelection() {
  if (staticManifest) {
    // a new first molecule starts a new scene, as on the server
    if (moleculeSelect.value !== staticObjects.mol) staticObjects = { mol: moleculeSelect.value };
    renderObjectList(staticObjectList());
    await syncScene();
    return;
  }
  const molecule = moleculeSelect.value;
  const hydrogens = showHydrogens.checked ? 1 : 0;
  const waters = showWaters.checked ? 1 : 0;
  const color = baseScheme;
  const cartoonFlatSheetsVal = cartoonFlatSheets.checked ? 1 : 0;
  const cartoonSmoothLoopsVal = cartoonSmoothLoops.checked ? 1 : 0;
  const frame = frameSlider.value;

  const mySeq = ++sceneRequestSeq;
  if (sceneRequestController) {
    sceneRequestController.abort();
  }
  sceneRequestController = new AbortController();
  // Stays busy until *this* (the latest) request's real response arrives --
  // not cleared on an abort, since an abort only means the client gave up
  // waiting for an older request; the server is still working through its
  // backlog up to and including whatever request is current now, and only
  // that request's own response proves the server has actually caught up.
  sceneRequestInFlight = true;
  refreshBusy();

  hud.textContent = `switching to ${molecule} ...`;
  let response;
  try {
    response = await fetch(
      // export=0: only update the PyMOL session; each representation is
      // then exported on its own by /api/layer as the scene needs it
      `/api/scene?export=0&molecule=${encodeURIComponent(molecule)}` +
        `&hydrogens=${hydrogens}&waters=${waters}` +
        `&color=${encodeURIComponent(color)}` +
        `&stick_radius=${stickRadius.value}&sphere_scale=${sphereScale.value}` +
        `&cartoon_flat_sheets=${cartoonFlatSheetsVal}&cartoon_smooth_loops=${cartoonSmoothLoopsVal}` +
        `&frame=${frame}`,
      { signal: sceneRequestController.signal },
    );
  } catch (error) {
    if (error.name === "AbortError") return; // superseded by a newer request
    sceneRequestInFlight = false;
    sceneChangePending = false;
    ensureLayers(); // the scene stays as it was: fetch what was held back
    hud.textContent = `failed to switch: ${error}`;
    return;
  }
  // A newer request has since been issued (and its own response may already
  // have loaded) -- this one is stale, don't let it overwrite newer state.
  if (mySeq !== sceneRequestSeq) return;
  sceneRequestInFlight = false;
  refreshBusy();
  if (!response.ok) {
    sceneChangePending = false;
    ensureLayers();
    hud.textContent = `failed to switch: ${response.status}`;
    return;
  }
  const data = await response.json();
  applyObjectsAndFrame(data);
  await syncScene();
}

// A representation checkbox shows or hides that representation for the
// selection, or for everything when nothing is selected. Nothing is sent to
// the server for this beyond fetching a layer the first time it is needed.
function syncRepControls() {
  for (const checkbox of repCheckboxes) {
    const count = shownByRep.get(checkbox.value)?.size ?? 0;
    checkbox.checked = count > 0;
    checkbox.indeterminate = count > 0 && count < allResidues.length; // only part of the scene
  }
}

moleculeSelect.addEventListener("change", scheduleApplySelection);
repCheckboxes.forEach((cb) => {
  cb.addEventListener("change", () => setRepShown(cb.value, targetResidues(), cb.checked));
});
showHydrogens.addEventListener("change", scheduleApplySelection);
showWaters.addEventListener("change", scheduleApplySelection);
// The dropdown shows the scene's scheme. Picking from it colours the
// selection if there is one (and then snaps back, since the scene's own
// scheme hasn't changed), otherwise the whole scene.
colorSelect.addEventListener("change", () => setScheme(colorSelect.value));
// "change" (commits on release), not "input" (fires every drag pixel) --
// rebuilding the scene re-exports the whole molecule server-side, too
// expensive to do on every intermediate slider value.
stickRadius.addEventListener("change", scheduleApplySelection);
sphereScale.addEventListener("change", scheduleApplySelection);
cartoonFlatSheets.addEventListener("change", scheduleApplySelection);
cartoonSmoothLoops.addEventListener("change", scheduleApplySelection);
resetViewButton.addEventListener("click", resetView);
window.vrPymolApplySelection = applySelection;

// --- saving: coordinates as a PDB file, and views as links ---
//
// "save PDB" writes every loaded molecule where it now is, in the frame of
// molecule 1 (or of the first molecule) as its own file has it: after a
// docking, the receptor keeps its coordinates and the ligand is where it
// was put. Written in the browser, from the atom table, so the hosted build
// can do it too; the hydrogens PyMOL added are not written.
//
// A view -- molecules and their poses, what is shown how, colours,
// opacity, H-bonds, measurements, zoom and orientation, background -- is
// carried in the link itself, compressed, after "#view=". Nothing is
// stored anywhere, so a link works on the hosted build and keeps working.
// A link with "#lock&view=" is view only: students can walk around, turn
// and zoom the whole scene, and go back to the saved view, but change
// nothing.

let viewOnly = false;
let homeView = null; // {model, camera} the opening view of a link; "reset view" returns to it
const VIEW_VERSION = 1;

const shareSection = document.getElementById("share-section");
const shareLinkField = document.getElementById("share-link");
const shareQr = document.getElementById("share-qr");
const studentBar = document.getElementById("student-bar");

function pdbAtomName(atom) {
  const element = String(atom.element || "").trim();
  // a one-letter element's atom name starts in column 14 (" CA "), others in 13
  return atom.name.length < 4 && element.length === 1 ? ` ${atom.name}`.padEnd(4) : atom.name.padEnd(4).slice(0, 4);
}

function pdbNumber(value, width, digits) {
  return value.toFixed(digits).padStart(width).slice(-width);
}

function pdbText() {
  const names = Object.keys(sceneObjects);
  const reference = validPair() ? dockPair[0] : names[0];
  const toReference = objectRoots.get(reference).matrix.clone().invert();
  const segment = (i) => `M${i + 1}`;
  const lines = [
    `REMARK   1 WRITTEN BY VR PYMOL ON ${new Date().toISOString().slice(0, 10)}`,
    `REMARK   1 COORDINATES IN THE FRAME OF ${sceneObjects[reference].toUpperCase()}, AS IN ITS OWN FILE`,
  ];
  names.forEach((name, i) => {
    const role = name === reference ? "REFERENCE, NOT MOVED" : "AS PLACED IN THE VIEWER";
    lines.push(`REMARK   1 SEGMENT ${segment(i)}: ${sceneObjects[name].toUpperCase()} (${role})`);
  });
  let serial = 1;
  const p = new THREE.Vector3();
  names.forEach((name, i) => {
    const matrix = toReference.clone().multiply(objectRoots.get(name).matrix);
    let last = null;
    for (const atom of sceneAtoms) {
      if (atom.object !== name) continue;
      p.fromArray(atom.coord).applyMatrix4(matrix);
      const het = atom.het ?? (ONE_LETTER[atom.resn] ? 0 : 1);
      const [, resi = String(atom.resi), icode = " "] = /^(-?\d+)([A-Za-z]?)$/.exec(atom.resi) || [];
      lines.push(
        (het ? "HETATM" : "ATOM  ") +
          String(serial++ % 100000).padStart(5) +
          " " +
          pdbAtomName(atom) +
          (atom.alt || " ").slice(0, 1) +
          atom.resn.padStart(3).slice(-3) +
          " " +
          (atom.chain || " ").slice(0, 1) +
          resi.padStart(4).slice(-4) +
          (icode || " ") +
          "   " +
          pdbNumber(p.x, 8, 3) +
          pdbNumber(p.y, 8, 3) +
          pdbNumber(p.z, 8, 3) +
          pdbNumber(atom.q ?? 1, 6, 2) +
          pdbNumber(atom.b ?? 0, 6, 2) +
          "      " +
          segment(i).padEnd(4) +
          String(atom.element || "").toUpperCase().padStart(2),
      );
      last = atom;
    }
    if (last) {
      lines.push(`TER   ${String(serial++ % 100000).padStart(5)}      ${last.resn.padStart(3)} ${(last.chain || " ").slice(0, 1)}`);
    }
  });
  lines.push("END");
  return `${lines.join("\n")}\n`;
}

function savePdb() {
  const name = Object.values(sceneObjects).join("+");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([pdbText()], { type: "chemical/x-pdb" }));
  link.download = `${name}.pdb`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  hud.textContent = `saved ${name}.pdb`;
}

// Residue keys as ranges of residue ordinals ("0-45,50"): a view of a whole
// protein then takes a few characters instead of one key per residue.
function rangesOf(keys) {
  const ordinals = keys
    .map((key) => residueByKey.get(key)?.ordinal)
    .filter((ordinal) => ordinal !== undefined)
    .sort((a, b) => a - b);
  const runs = [];
  for (const ordinal of ordinals) {
    const last = runs[runs.length - 1];
    if (last && ordinal === last[1] + 1) last[1] = ordinal;
    else if (!last || ordinal !== last[1]) runs.push([ordinal, ordinal]);
  }
  return runs.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(",");
}

function keysOf(ranges) {
  const keys = [];
  for (const run of String(ranges || "").split(",").filter(Boolean)) {
    const [a, b = a] = run.split("-").map(Number);
    for (let ordinal = a; ordinal <= b; ordinal++) {
      if (allResidues[ordinal]) keys.push(allResidues[ordinal].key);
    }
  }
  return keys;
}

// [[key, value], ...] -> [[value, ranges], ...] and back
function groupByValue(pairs) {
  const byValue = new Map();
  for (const [key, value] of pairs) {
    if (!byValue.has(value)) byValue.set(value, []);
    byValue.get(value).push(key);
  }
  return Array.from(byValue, ([value, keys]) => [value, rangesOf(keys)]);
}

function ungroup(groups) {
  return groups.flatMap(([value, ranges]) => keysOf(ranges).map((key) => [key, value]));
}

const round4 = (values) => values.map((v) => Number(v.toFixed(4)));

function captureView() {
  const state = captureState();
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  currentModel.updateMatrixWorld(true);
  currentModel.matrixWorld.decompose(position, quaternion, scale);
  return {
    v: VIEW_VERSION,
    objects: Object.entries(sceneObjects),
    frame: Number(frameSlider.value) || 1,
    state: {
      ...state,
      selected: rangesOf(state.selected),
      shown: Object.fromEntries(Object.entries(state.shown).map(([rep, keys]) => [rep, rangesOf(keys)])),
      schemes: groupByValue(state.schemes),
      colors: groupByValue(state.colors),
      opacity: groupByValue(state.opacity),
      hydrogens: rangesOf(state.hydrogens),
      groups: state.groups.map((group) => ({ name: group.name, keys: rangesOf(group.keys) })),
    },
    model: { position: round4(position.toArray()), quaternion: round4(quaternion.toArray()), scale: Number(scale.x.toPrecision(5)) },
    camera: { position: round4(camera.position.toArray()), target: round4(controls.target.toArray()) },
    background: `#${scene.background.getHexString()}`,
    dock: { pair: dockPair, hands: handMode, contacts: dockContacts },
  };
}

function expandState(compact) {
  return {
    ...compact,
    selected: keysOf(compact.selected),
    shown: Object.fromEntries(Object.entries(compact.shown).map(([rep, ranges]) => [rep, keysOf(ranges)])),
    schemes: ungroup(compact.schemes),
    colors: ungroup(compact.colors),
    opacity: ungroup(compact.opacity),
    hydrogens: keysOf(compact.hydrogens),
    groups: compact.groups.map((group) => ({ name: group.name, keys: keysOf(group.keys) })),
  };
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function encodeView(view) {
  const stream = new Blob([JSON.stringify(view)]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return toBase64Url(new Uint8Array(await new Response(stream).arrayBuffer()));
}

async function decodeView(text) {
  const stream = new Blob([fromBase64Url(text)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return JSON.parse(await new Response(stream).text());
}

async function viewLink(locked) {
  const base = `${window.location.origin}${window.location.pathname}`;
  return `${base}#${locked ? "lock&" : ""}view=${await encodeView(captureView())}`;
}

// The teacher's buttons: a link for students (view only, with a QR code
// for phones) or one to keep working from. Either is also put in the
// address bar, so it can be bookmarked or copied from there.
async function shareView(locked) {
  const link = await viewLink(locked);
  window.history.replaceState(null, "", link); // (`history` here is the undo list)
  shareLinkField.value = link;
  shareLinkField.hidden = false;
  try {
    await navigator.clipboard.writeText(link);
    hud.textContent = `${locked ? "student" : "editable"} link copied (${link.length} characters)`;
  } catch {
    hud.textContent = `${locked ? "student" : "editable"} link ready below (${link.length} characters)`;
  }
  drawQr(locked ? link : null);
  return link;
}

function drawQr(link) {
  shareQr.innerHTML = "";
  if (!link || typeof window.qrcode !== "function") return;
  // type 0: the smallest QR version that holds the link; "L": most room for data
  const qr = window.qrcode(0, "L");
  qr.addData(link, "Byte");
  try {
    qr.make();
  } catch {
    shareQr.textContent = "too long for a QR code -- share the link instead";
    return;
  }
  shareQr.innerHTML = qr.createSvgTag({ cellSize: 3, margin: 2, scalable: true });
}

// Switch the page to what a view-only link allows.
function enterViewOnly() {
  viewOnly = true;
  document.body.classList.add("view-only");
  studentBar.hidden = false;
  seqPanel.visible = false;
  setTool("select");
  setHandMode("together");
}

// Install a view on the scene, once its molecules are loaded.
async function applyView(view) {
  const state = expandState(view.state);
  if (state.hydrogens.length > 0) await loadHydrogens();
  restoreState(state);
  const names = Object.keys(sceneObjects);
  if (view.dock?.pair?.every((name) => !name || names.includes(name))) dockPair = [...view.dock.pair];
  handMode = view.dock?.hands === "each" && !viewOnly ? "each" : "together";
  dockContacts = view.dock?.contacts ?? true;
  posesChanged();
  syncDockControls();
  if (view.background) {
    scene.background = new THREE.Color(view.background);
    bgColor.value = view.background;
  }
  homeView = { model: view.model, camera: view.camera };
  resetView();
  resetHistory(); // undo starts from the view as shared
}

// "#view=..." (and "#lock") from the address, or null.
async function viewFromAddress() {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const text = params.get("view");
  if (!text) return null;
  try {
    const view = await decodeView(text);
    if (view.v !== VIEW_VERSION) throw new Error(`view version ${view.v}`);
    return { view, locked: params.has("lock") };
  } catch (error) {
    hud.textContent = `this link's view could not be read (${error.message})`;
    return null;
  }
}

document.getElementById("share-student").addEventListener("click", () => shareView(true));
document.getElementById("share-edit").addEventListener("click", () => shareView(false));
document.getElementById("save-pdb").addEventListener("click", savePdb);
document.getElementById("viewer-home").addEventListener("click", resetView);
for (const id of ["phone-view", "phone-enter"]) {
  document.getElementById(id).addEventListener("click", () => enterPhoneView());
}

// --- which way into VR ---
//
// A headset (Quest, a PC headset, Vision Pro) enters WebXR through
// three.js's "Enter VR" button. A phone gets the side-by-side phone view
// instead, through a button of the same look in the same place: iPhones
// have no WebXR at all, and Chrome on Android's WebXR mode, though it
// works, gives a view-only student no way to turn or zoom. Headset
// browsers are named explicitly, as the Quest's has said "Android".
async function vrModeOfDevice() {
  const agent = navigator.userAgent;
  const headsetBrowser = /OculusBrowser|Quest|Pico|Wolvic/i.test(agent);
  let webxr = false;
  try {
    webxr = Boolean(await navigator.xr?.isSessionSupported("immersive-vr"));
  } catch {
    webxr = false;
  }
  if (webxr && (headsetBrowser || !/Android/i.test(agent))) return "webxr";
  if (navigator.maxTouchPoints > 0) return "phone";
  return webxr ? "webxr" : "none";
}

let vrMode = "none";

// --- phone viewer: side-by-side stereo for a cardboard box ---
//
// Phones are not WebXR headsets: iOS Safari has no WebXR, and Chrome on
// Android no longer reliably offers a VR session without a headset. So
// phones get a mode of their own: the scene drawn twice, side by side, one
// image per eye, turned by the phone's motion sensors. A phone tracks
// rotation only, not position, so the viewer looks around but does not
// walk around; a ring of large buttons under the molecule turns it and
// brings it closer. A button is pressed by looking at it (the dot in the
// middle of the view) and either tapping the screen -- the lever of most
// cardboard boxes does that -- or keeping the dot on it for 1.5 s.

const PHONE_HEAD = new THREE.Vector3(0, 1.2, 0.05); // where the viewer's eyes are: half a metre from the molecule
const PHONE_FOV = 80; // degrees, vertical, per eye
const DWELL_MS = 1500;
const PHONE_TURN = 15; // degrees per press
const PHONE_ZOOM = 1.25; // per press
const PHONE_BUTTONS = [
  ["left", "⟲ turn"],
  ["closer", "+ closer"],
  ["home", "⌂ teacher's view"],
  ["further", "− further"],
  ["right", "turn ⟳"],
  ["exit", "✕ exit"],
];

let phoneView = null; // {sensor, recenter, yaw, hover, hoverSince, group, cursor, fill, saved}
const stereoCamera = new THREE.StereoCamera();
stereoCamera.aspect = 0.5;

function phoneButtonMesh(label) {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 96;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgba(20, 30, 60, 0.9)";
  ctx.fillRect(0, 0, 256, 96);
  ctx.strokeStyle = "#9db4ff";
  ctx.lineWidth = 6;
  ctx.strokeRect(3, 3, 250, 90);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 34px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, 128, 50, 236);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return new THREE.Mesh(
    new THREE.PlaneGeometry(0.12, 0.045),
    new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false }),
  );
}

// The buttons, on an arc a little below eye level, facing the viewer.
function buildPhoneControls() {
  const group = new THREE.Group();
  group.name = "phone-controls";
  PHONE_BUTTONS.forEach(([action, label], i) => {
    const mesh = phoneButtonMesh(label);
    const angle = THREE.MathUtils.degToRad((i - (PHONE_BUTTONS.length - 1) / 2) * 14);
    mesh.position.set(Math.sin(angle) * 0.5, PHONE_HEAD.y - 0.22, PHONE_HEAD.z - Math.cos(angle) * 0.5);
    mesh.lookAt(PHONE_HEAD);
    mesh.renderOrder = 1001;
    mesh.userData.action = action;
    group.add(mesh);
  });
  scene.add(group);
  // the gaze dot, and a disc that fills while it rests on a button
  const cursor = new THREE.Mesh(
    new THREE.RingGeometry(0.004, 0.007, 24),
    new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true }),
  );
  const fill = new THREE.Mesh(
    new THREE.CircleGeometry(0.004, 24),
    new THREE.MeshBasicMaterial({ color: 0x66ccff, depthTest: false, transparent: true }),
  );
  for (const mesh of [cursor, fill]) {
    mesh.position.set(0, 0, -0.4);
    mesh.renderOrder = 1002;
    camera.add(mesh);
  }
  fill.scale.setScalar(0);
  if (!camera.parent) scene.add(camera); // so its children are drawn
  return { group, cursor, fill };
}

// The phone's orientation, as a camera quaternion (the W3C device
// orientation angles, for a screen turned by `screenAngle`).
function sensorQuaternion({ alpha, beta, gamma }, screenAngle, target) {
  const euler = new THREE.Euler(
    THREE.MathUtils.degToRad(beta),
    THREE.MathUtils.degToRad(alpha),
    -THREE.MathUtils.degToRad(gamma),
    "YXZ",
  );
  target.setFromEuler(euler);
  target.multiply(new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5))); // camera looks out of the back
  target.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -THREE.MathUtils.degToRad(screenAngle)));
  return target;
}

function onDeviceOrientation(event) {
  if (!phoneView || event.alpha === null) return;
  phoneView.sensor = { alpha: event.alpha, beta: event.beta, gamma: event.gamma };
}

async function enterPhoneView() {
  if (phoneView) return;
  // iOS asks the user first; the request must come straight from the tap
  const ask = window.DeviceOrientationEvent?.requestPermission;
  if (typeof ask === "function") {
    try {
      if ((await ask.call(window.DeviceOrientationEvent)) !== "granted") {
        hud.textContent = "the motion sensors are needed to look around -- allow them and try again";
        return;
      }
    } catch {
      // not from a tap (tests), or refused
    }
  }
  // Fullscreen and a landscape lock help but are not needed, and not
  // waited for: iPhones have no fullscreen for pages, and on a desktop the
  // lock can stay pending for ever.
  Promise.resolve(document.documentElement.requestFullscreen?.())
    .then(() => screen.orientation?.lock?.("landscape"))
    .catch(() => {});
  phoneView = {
    sensor: null,
    recenter: true,
    yaw: new THREE.Quaternion(),
    hover: null,
    hoverSince: 0,
    saved: { position: camera.position.clone(), quaternion: camera.quaternion.clone(), fov: camera.fov },
    ...buildPhoneControls(),
  };
  controls.enabled = false;
  seqPanel.visible = false;
  document.body.classList.add("phone-view");
  camera.position.copy(PHONE_HEAD);
  camera.fov = PHONE_FOV;
  camera.updateProjectionMatrix();
  window.addEventListener("deviceorientation", onDeviceOrientation);
  hud.textContent = "phone view: look at a button and tap the screen, or keep looking at it";
}

function exitPhoneView() {
  if (!phoneView) return;
  window.removeEventListener("deviceorientation", onDeviceOrientation);
  scene.remove(phoneView.group);
  camera.remove(phoneView.cursor, phoneView.fill);
  camera.position.copy(phoneView.saved.position);
  camera.quaternion.copy(phoneView.saved.quaternion);
  camera.fov = phoneView.saved.fov;
  camera.updateProjectionMatrix();
  phoneView = null;
  controls.enabled = true;
  controls.update();
  document.body.classList.remove("phone-view");
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}

// Turn the whole scene about the vertical through the molecule's centre.
function turnModel(degrees) {
  if (!currentModel || !currentFit) return;
  currentModel.updateMatrix();
  const pivot = currentFit.center.clone().applyMatrix4(currentModel.matrix);
  const turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(degrees));
  currentModel.position.sub(pivot).applyQuaternion(turn).add(pivot);
  currentModel.quaternion.premultiply(turn);
}

function pressPhoneButton(action) {
  if (action === "left") turnModel(-PHONE_TURN);
  else if (action === "right") turnModel(PHONE_TURN);
  else if (action === "closer") zoomModel(PHONE_ZOOM);
  else if (action === "further") zoomModel(1 / PHONE_ZOOM);
  else if (action === "home") resetView();
  else if (action === "exit") exitPhoneView();
}

function updatePhoneView(time) {
  if (phoneView.sensor) {
    const sensor = sensorQuaternion(phoneView.sensor, screen.orientation?.angle ?? window.orientation ?? 0, new THREE.Quaternion());
    if (phoneView.recenter) {
      // turn the world so that where the phone points now is straight at the molecule
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(sensor);
      phoneView.yaw.setFromAxisAngle(new THREE.Vector3(0, 1, 0), -Math.atan2(-forward.x, -forward.z));
      phoneView.recenter = false;
    }
    camera.quaternion.multiplyQuaternions(phoneView.yaw, sensor);
  }
  camera.updateMatrixWorld(true);
  raycaster.setFromCamera(new THREE.Vector2(0, 0), camera);
  const hit = raycaster.intersectObjects(phoneView.group.children, false)[0];
  const hover = hit ? hit.object : null;
  if (hover !== phoneView.hover) {
    phoneView.hover?.material.color.set(0xffffff);
    hover?.material.color.set(0x99ccff);
    phoneView.hover = hover;
    phoneView.hoverSince = time;
  }
  // resting on a button presses it, and keeps pressing it while it rests there
  const progress = hover ? Math.min((time - phoneView.hoverSince) / DWELL_MS, 1) : 0;
  phoneView.fill.scale.setScalar(progress * 1.75);
  if (hover && progress >= 1) {
    phoneView.hoverSince = time;
    pressPhoneButton(hover.userData.action);
  }
}

function renderStereo() {
  const size = renderer.getSize(new THREE.Vector2());
  camera.aspect = size.x / size.y;
  camera.updateProjectionMatrix();
  stereoCamera.update(camera);
  renderer.setScissorTest(true);
  renderer.setScissor(0, 0, size.x / 2, size.y);
  renderer.setViewport(0, 0, size.x / 2, size.y);
  renderer.render(scene, stereoCamera.cameraL);
  renderer.setScissor(size.x / 2, 0, size.x / 2, size.y);
  renderer.setViewport(size.x / 2, 0, size.x / 2, size.y);
  renderer.render(scene, stereoCamera.cameraR);
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, size.x, size.y);
}

// A tap anywhere presses the button looked at (the box's lever taps the screen).
window.addEventListener("pointerup", () => {
  if (phoneView?.hover) {
    pressPhoneButton(phoneView.hover.userData.action);
    phoneView.hoverSince = performance.now();
  }
});
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && phoneView) exitPhoneView();
});

// (getters copied as getters: Object.assign would call them now, before any model exists)
Object.defineProperties(window.vrPymolDebug, Object.getOwnPropertyDescriptors({
  get state() {
    return captureState();
  },
  get vrMode() {
    return vrMode;
  },
  pdbText,
  shareView,
  viewLink,
  captureView,
  get viewOnly() {
    return viewOnly;
  },
  enterPhoneView,
  exitPhoneView,
  get phoneView() {
    if (!phoneView) return null;
    return {
      hover: phoneView.hover?.userData.action ?? null,
      cameraForward: new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion).toArray(),
    };
  },
  // point the phone's gaze at a button, as turning the head would
  phoneLookAt(action) {
    const button = phoneView.group.children.find((mesh) => mesh.userData.action === action);
    phoneView.sensor = null;
    camera.lookAt(button.getWorldPosition(new THREE.Vector3()));
  },
  phoneFrame: (time) => updatePhoneView(time),
  get modelTransform() {
    return {
      position: currentModel.position.toArray(),
      quaternion: currentModel.quaternion.toArray(),
      scale: currentModel.scale.x,
    };
  },
}));

vrMode = await vrModeOfDevice();
document.body.classList.toggle("phone-device", vrMode === "phone");

staticManifest = await detectStaticMode();
if (staticManifest) setUpStaticControls(staticManifest);
availableReps = repCheckboxes
  .map((checkbox) => checkbox.value)
  .filter((rep) => !staticManifest || staticManifest.reps.includes(rep));
availableReps.forEach((rep) => shownByRep.set(rep, new Set()));

// A link can open a scene: ?molecule=3ptb_trypsin&add=3ptb_benzamidine loads
// trypsin and adds benzamidine beside it, ready to dock. Unknown names are
// ignored. `add` takes several molecules, separated by commas.
const linkParams = new URLSearchParams(window.location.search);
// a shared view (#view=...) names its own molecules, and wins over ?molecule=
const shared = await viewFromAddress();
const linkMolecule = shared ? shared.view.objects[0]?.[1] : linkParams.get("molecule");
const offered = (select, molecule) => Array.from(select.options).some((o) => o.value === molecule);
if (linkMolecule && offered(moleculeSelect, linkMolecule)) moleculeSelect.value = linkMolecule;
const linkAdds = (shared ? shared.view.objects.slice(1).map(([, molecule]) => molecule) : (linkParams.get("add") || "").split(","))
  .map((molecule) => molecule.trim())
  .filter((molecule) => offered(addObjectSelect, molecule));
if (shared && shared.view.frame > 1) frameSlider.value = shared.view.frame;

if (staticManifest) {
  staticObjects = { mol: moleculeSelect.value };
  for (const molecule of linkAdds) {
    let name = molecule;
    for (let n = 2; name in staticObjects; n++) name = `${molecule}_${n}`;
    staticObjects[name] = molecule;
  }
  renderObjectList(staticObjectList());
  await syncScene();
} else {
  await syncScene();
  refreshObjects();
  const extras = Object.keys(sceneObjects).length > 1; // left by an earlier visitor
  if (linkMolecule && (linkMolecule !== sceneObjects.mol || (shared && extras))) {
    if (linkMolecule === sceneObjects.mol) {
      // the server only starts afresh when the first molecule changes
      await fetch("/api/scene?export=0&molecule=1crn");
      if (linkMolecule === "1crn") await fetch("/api/scene?export=0&molecule=caffeine");
    }
    await applySelection();
  }
  for (const molecule of linkAdds) {
    addObjectSelect.value = molecule;
    await addObject();
  }
}
if (shared) {
  if (shared.locked) enterViewOnly();
  await applyView(shared.view);
}
