import {
  MeshBasicMaterial,
  Group,
  Vector3,
  CanvasTexture,
  Mesh,
  PlaneGeometry,
  PerspectiveCamera,
  MathUtils,
  OrthographicCamera,
  Scene,
  WebGLRenderer,
  SRGBColorSpace,
} from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { drawCircle, drawShadow } from './effects.js'
import { fingerOnCard } from './spatial.js'
import { choreography } from './motions.js'
import { Pose } from './pose.js'
import { attachEyes, eyeLayer } from './eyes.js'
import { jointBounds, renderArea } from './render-area.js'

export { outfits } from './outfits.js'

const loader = new GLTFLoader()

function dispose(root) {
  root?.traverse((node) => {
    if (!node.isMesh) return
    node.geometry.dispose()
    node.material.map?.source.data.close?.()
    node.material.map?.dispose()
    node.material.dispose()
    node.skeleton?.dispose()
  })
}

export class Stage {
  constructor(canvas) {
    this.renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true })
    this.renderer.outputColorSpace = SRGBColorSpace
    this.scene = new Scene()
    this.camera = new OrthographicCamera(-1, 1, 1, -1, 0.01, 6000)
    this.camera.position.z = 2500
    this.flatCamera = this.camera
    this.arCamera = new PerspectiveCamera(50, 1, 0.01, 500)
    // Paint the original artwork once. Rotating this physical plane keeps
    // the ring in perspective, with the exact same origin as the feet.
    const plane = (draw, width, resolution) => {
      const tile = document.createElement('canvas')
      tile.width = tile.height = resolution
      const ctx = tile.getContext('2d')
      ctx.translate(resolution / 2, resolution / 2)
      ctx.scale(resolution / width, resolution / width)
      draw(ctx, 0)
      const map = new CanvasTexture(tile)
      map.colorSpace = SRGBColorSpace
      const mesh = new Mesh(
        new PlaneGeometry(width / 200, width / 200),
        new MeshBasicMaterial({ map, transparent: true, depthWrite: false }),
      )
      mesh.rotation.x = -Math.PI / 2
      mesh.updateMatrix()
      const group = new Group()
      group.add(mesh)
      this.scene.add(group)
      return group
    }
    this.floor = plane(drawCircle, 220, 1024)
    this.shadow = plane(drawShadow, 100, 128)
    this.shadow.renderOrder = 1
    this.pivot = new Group()
    this.scene.add(this.pivot)
    this.serial = 0
    this.angle = 0
  }

  resize(width, height, pixelRatio, crop = false) {
    this.width = width
    this.height = height
    this.pixelRatio = pixelRatio
    this.crop = crop
    this.area = undefined
    this.full = { x: 0, y: 0, width: Math.round(width * pixelRatio), height: Math.round(height * pixelRatio) }
    Object.assign(this.flatCamera, {
      left: -width / 2,
      right: width / 2,
      top: height / 2,
      bottom: -height / 2,
    })
    this.flatCamera.updateProjectionMatrix()
  }

  // Offset the full viewport inside a smaller transparent canvas. Projection,
  // tracking and touch coordinates stay relative to the original camera image.
  viewport(area, full = this.full) {
    const { x, y, width, height } = area
    const canvas = this.renderer.domElement
    if (canvas.width !== width || canvas.height !== height) this.renderer.setSize(width, height, false)
    this.renderer.setViewport(-x, y + height - full.height, full.width, full.height)
  }

  render() {
    const { width, height } = this.full
    this.renderer.domElement.hidden = !this.pivot.visible
    if (!this.pivot.visible) return
    let area = this.full
    if (this.crop && this.actor) {
      this.scene.updateMatrixWorld()
      this.camera.updateMatrixWorld()
      area = renderArea(this.camera, this.parts, width, height, this.area)
    }
    const last = this.area
    if (
      !last ||
      last.width !== area.width ||
      last.height !== area.height ||
      last.x !== area.x ||
      last.y !== area.y
    ) {
      const style = this.renderer.domElement.style
      style.width = (area.width * this.width) / width + 'px'
      style.height = (area.height * this.height) / height + 'px'
      style.transform = `translate(${(area.x * this.width) / width}px, ${(area.y * this.height) / height}px)`
      this.viewport(area)
      this.area = area
    }
    this.renderer.render(this.scene, this.camera)
  }

  photo(ctx) {
    const { width, height } = ctx.canvas
    if (this.area && width === this.full.width && height === this.full.height) {
      // The live crop is already at photo density. Composite it in place.
      this.renderer.render(this.scene, this.camera)
      ctx.drawImage(this.renderer.domElement, this.area.x, this.area.y)
      return
    }
    const full = { x: 0, y: 0, width, height }
    try {
      this.viewport(full, full)
      this.renderer.render(this.scene, this.camera)
      ctx.drawImage(this.renderer.domElement, 0, 0)
    } finally {
      this.viewport(this.area ?? this.full)
      this.renderer.render(this.scene, this.camera)
    }
  }

  async load(id) {
    const token = ++this.serial
    const { scene } = await loader.loadAsync('./models/' + id + '.glb')
    if (token !== this.serial) {
      dispose(scene)
      return false
    }
    const actor = new Pose(scene)
    actor.mesh.frustumCulled = false
    // Match the original wardrobe viewer with a single, soft key light.
    // Compute normals from the final deformed mesh, including facial morphs.
    const original = actor.mesh.material
    const mat = new MeshBasicMaterial({ map: original.map })
    this.eyes ??= eyeLayer(original.map.image)
    mat.onBeforeCompile = (shader) => {
      attachEyes(shader, this.eyes, actor.gaze)
      const varying = 'varying vec3 viewPosition;\n'
      shader.vertexShader =
        varying +
        shader.vertexShader.replace(
          '#include <project_vertex>',
          '#include <project_vertex>\nviewPosition = mvPosition.xyz;',
        )
      shader.fragmentShader =
        varying +
        shader.fragmentShader.replace(
          '#include <opaque_fragment>',
          `
        vec3 n = normalize(cross(dFdx(viewPosition), dFdy(viewPosition)));
        outgoingLight *= clamp(.81 + .245 * dot(n, vec3(-.36, .53, .76)), .58, 1.055);
        #include <opaque_fragment>
      `,
        )
    }
    actor.mesh.material = mat
    original.dispose()
    mat.map.generateMipmaps = false
    mat.map.minFilter = mat.map.magFilter
    mat.map.needsUpdate = true
    if (this.model) {
      this.pivot.remove(this.model)
      dispose(this.model)
    }
    this.model = scene
    this.actor = actor
    this.parts = jointBounds(actor.mesh)
    for (const group of [this.floor, this.shadow]) {
      const plane = group.children[0]
      plane.geometry.computeBoundingBox()
      this.parts.push({ object: group, box: plane.geometry.boundingBox.clone().applyMatrix4(plane.matrix) })
    }
    this.pivot.add(scene)
    this.id = id
    this.angle = 0
    return true
  }

  draw(t, dt, position, tip, reduced, visit, base = position) {
    const { x, y, size, card } = position
    let cue
    this.camera = card ? this.arCamera : this.flatCamera
    this.shadow.visible = this.floor.visible = !!card && size > 0.5
    this.pivot.visible = size > 0.5
    if (this.actor && this.pivot.visible) {
      const move = choreography(this.actor.action, t - this.actor.start, reduced)
      cue = move?.summon
      const angle = this.angle + (move?.turn ?? 0) + (visit?.heading ?? 0)
      if (card) {
        const { origin, rotation, focal } = card
        this.camera.near = -origin.z * 0.1
        this.camera.fov = MathUtils.radToDeg(2 * Math.atan(this.height / (2 * focal)))
        this.camera.aspect = this.width / this.height
        this.camera.updateProjectionMatrix()
        this.floor.position.copy(base.card.origin)
        this.floor.quaternion.copy(rotation)
        this.floor.rotateY(reduced ? 0 : t * 0.18)
        this.floor.scale.setScalar((size * -origin.z) / focal)
        this.shadow.position.copy(origin)
        this.shadow.quaternion.copy(rotation)
        this.shadow.scale.copy(this.floor.scale)
        this.pivot.position.copy(origin)
        this.pivot.quaternion.copy(rotation)
        this.pivot.rotateY(angle)
        this.pivot.scale.copy(this.floor.scale)
        // The paper stays fixed while the figure rises above it.
        this.floor.scale.multiplyScalar(cue?.ring ?? 1)
        this.shadow.children[0].material.opacity = cue?.shadow ?? 1
      } else {
        this.pivot.position.set(x - this.width / 2, this.height / 2 - y, 0)
        this.pivot.rotation.set(0.035, angle, 0, 'ZXY')
        this.pivot.scale.setScalar(size)
      }
      if (cue) this.pivot.scale.multiplyScalar(cue.scale)
      // A small neck movement helps make eye contact from the front.
      // Keep the feet, torso and printed direction fixed on the marker.
      let lift = 0,
        glance = 0
      if (card) {
        const eye = new Vector3()
          .copy(card.origin)
          .negate()
          .applyQuaternion(this.pivot.quaternion.clone().invert())
        eye.y -= card.height * 0.71
        const elevation = Math.atan2(eye.y, Math.hypot(eye.x, eye.z))
        const facing = MathUtils.smoothstep(eye.normalize().z, 0, 0.45)
        lift = MathUtils.clamp(MathUtils.radToDeg(elevation) * 0.54, 0, 21) * facing
        glance = MathUtils.clamp(MathUtils.radToDeg(Math.atan2(eye.x, eye.z)) * 0.72, -32, 32) * facing
      }
      this.actor.update(t, dt, tip, reduced, lift, glance, move, visit, this.angle)
    }
    this.render()
    return cue
  }
}

export function avatarPoint(x, y, pose, yaw = 0) {
  if (pose.card) return fingerOnCard(x, y, pose, yaw)
  const dx = (x - pose.x) / pose.size,
    dy = (y - pose.y) / pose.size
  return { x: dx, y: -dy, sx: dx, sy: -dy }
}

export function follow(position, goal, dt) {
  if (goal.card) {
    const card = position.card
    if (!card) {
      Object.assign(position, goal)
      return
    }
    // Keep subpixel jitter quiet, but follow a moving card within a camera
    // frame. Scale the threshold by the projected size, not device pixels.
    const travel = Math.hypot(position.x - goal.x, position.y - goal.y) / goal.size
    const depth = Math.abs(goal.size - position.size) / goal.size
    const motion = MathUtils.smoothstep(Math.max(travel, depth), 0.008, 0.085)
    const turn = MathUtils.smoothstep(card.rotation.angleTo(goal.card.rotation), 0.045, 0.24)
    const alpha = 1 - Math.exp(-dt * (16 + 48 * motion))
    card.origin.lerp(goal.card.origin, alpha)
    card.rotation.slerp(goal.card.rotation, 1 - Math.exp(-dt * (16 + 34 * turn)))
    card.height = MathUtils.lerp(card.height, goal.card.height, alpha)
    card.focal = goal.card.focal
    const k = card.focal / -card.origin.z
    position.x = card.w / 2 + card.origin.x * k
    position.y = card.h / 2 - card.origin.y * k
    position.size = card.height * k
    return
  }
  const alpha = 1 - Math.exp(-dt * 16)
  position.card = null
  for (const k of ['x', 'y', 'size']) position[k] = MathUtils.lerp(position[k], goal[k], alpha)
}
