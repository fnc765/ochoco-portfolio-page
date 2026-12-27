import { DataTexture, LinearFilter, SRGBColorSpace } from 'three'

// All seven outfits share a mirrored eye patch on the 512px atlas.
// RGB travels with the iris and catchlight. Alpha stays under the lashes.
const left = 256,
  top = 129,
  width = 182,
  height = 102

export function eyeLayer(image) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  ctx.drawImage(image, left, top, width, height, 0, 0, width, height)
  const { data } = ctx.getImageData(0, 0, width, height)
  const pixel = (x, y) => (y * width + x) * 4
  for (let x = 0; x < width; x++) {
    // The darkest stroke is the upper lid. Continue the top of the iris
    // behind it so looking down never exposes a second lash.
    let lid = 31
    for (let y = 23; y < 54; y++) {
      if (data[pixel(x, y)] < 100) lid = y + 1
    }
    // Sample below the highlight rather than stretching it up to the lid.
    const edge = pixel(x, Math.max(lid + 1, 44))
    for (let y = 0; y < height; y++) {
      const i = pixel(x, y)
      const skin = data[i] === 255 && Math.abs(data[i + 1] - 231) <= 2 && Math.abs(data[i + 2] - 223) <= 3
      data[i + 3] = y >= lid && !skin ? 255 : 0
      if (y > lid && !skin) continue
      if (y <= lid && data[edge] < 240) {
        data.copyWithin(i, edge, edge + 3)
      } else {
        data[i] = 255
        data[i + 1] = 250
        data[i + 2] = 251
      }
    }
  }
  const map = new DataTexture(data, width, height)
  map.colorSpace = SRGBColorSpace
  map.minFilter = map.magFilter = LinearFilter
  map.needsUpdate = true
  return map
}

export function attachEyes(shader, layer, gaze) {
  shader.uniforms.irisMap = { value: layer }
  shader.uniforms.gaze = { value: gaze }
  const varying = 'varying float eyeSide;\n'
  shader.vertexShader =
    varying +
    shader.vertexShader.replace(
      '#include <uv_vertex>',
      `#include <uv_vertex>
    vec2 patchUV = uv * 512.0 - vec2(${left}., ${top}.);
    eyeSide = all(greaterThanEqual(patchUV, vec2(0.))) &&
              all(lessThan(patchUV, vec2(${width}., ${height}.))) ? sign(position.x) : 0.;`,
    )
  shader.fragmentShader =
    varying +
    'uniform sampler2D irisMap; uniform vec2 gaze;\n' +
    shader.fragmentShader.replace(
      '#include <map_fragment>',
      `#include <map_fragment>
      if (abs(eyeSide) > .5 && dot(gaze, gaze) > .00001) {
        vec2 span = vec2(${width}., ${height}.);
        vec2 eyeUV = (vMapUv * 512. - vec2(${left}., ${top}.)) / span;
        float travel = mix(3., 7., smoothstep(.38, .63, eyeUV.y));
        vec2 offset = vec2(eyeSide * gaze.x * 23., -gaze.y * travel) / span;
        float mask = texture2D(irisMap, eyeUV).a;
        vec3 iris = texture2D(irisMap, eyeUV - offset).rgb;
        diffuseColor.rgb = mix(diffuseColor.rgb, iris, mask * smoothstep(0., .1, length(gaze)));
      }`,
    )
}
