/**
 * Per-layer effects for the preview, on the GPU. One fragment shader applies, in order, exactly the
 * steps the export's FFmpeg chain applies (see `model/look.ts`): chroma key (BT.601 U/V distance over a
 * 3×3 neighbourhood, like `chromakey`), spill removal (`despill`), LUT (trilinear, blended), white
 * balance and saturation (`colorchannelmixer`), the tone curve (`lutrgb`), vignette (multiply) and the
 * mask (alpha × the shared mask drawing). Values are quantised to 8 bits between steps, as FFmpeg's
 * 8-bit filters do. Flips are applied while sampling, because the export flips before the effects.
 */
import { keyYuv, saturationMatrix } from '../model/look';
import type { LayerEffects } from '../model/composition';

export interface LutTable {
  size: number;
  data: Float32Array;
}

export interface EffectsInput {
  source: TexImageSource;
  /** Crop in the source element's pixels, and the element's size. */
  crop: { x: number; y: number; w: number; h: number };
  srcW: number;
  srcH: number;
  flipH: boolean;
  flipV: boolean;
  /** Output size in canvas pixels. */
  outW: number;
  outH: number;
  /** Size the export processes the layer at (key neighbourhood, vignette shape). */
  layerW: number;
  layerH: number;
  effects: LayerEffects;
  lut: LutTable | null;
  lutKey: string | null;
  mask: TexImageSource | null;
  maskKey: string | null;
}

const VS = `#version 300 es
in vec2 p;
out vec2 v_uv;
void main() { v_uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5); gl_Position = vec4(p, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 v_uv;
out vec4 o;
uniform sampler2D u_src;
uniform vec4 u_crop;
uniform vec2 u_flip;
uniform vec2 u_texel;
uniform int u_key;
uniform vec2 u_keyUV;
uniform float u_sim;
uniform float u_blend;
uniform int u_spill;
uniform int u_lut;
uniform sampler3D u_lutTex;
uniform float u_lutSize;
uniform float u_lutMix;
uniform int u_gains;
uniform vec3 u_gain;
uniform int u_sat;
uniform mat3 u_satM;
uniform int u_curve;
uniform float u_cg, u_cc, u_ch, u_cs, u_cw, u_cbk, u_cbr, u_cf;
uniform float u_vig;
uniform float u_sharp;
uniform float u_clar;
uniform vec2 u_size;
uniform int u_mask;
uniform sampler2D u_maskTex;

vec3 q(vec3 c) { return floor(clamp(c, 0.0, 1.0) * 255.0 + 0.5) / 255.0; }
float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec2 uv601(vec3 c) {
  float y = lum(c);
  return vec2(128.0 + 224.0 * (c.b - y) / 1.772, 128.0 + 224.0 * (c.r - y) / 1.402);
}
float sstep(float e0, float e1, float x) {
  float t = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
float curve1(float v) {
  float x = v * u_cg;
  x = (x - 0.5) * u_cc + 0.5;
  x += u_ch * sstep(0.5, 1.0, x);
  x += u_cs * (1.0 - sstep(0.0, 0.5, x));
  x += u_cw * sstep(0.75, 1.0, x);
  x += u_cbk * (1.0 - sstep(0.0, 0.25, x));
  float y = clamp(x, 0.0, 1.0);
  x += u_cbr * 4.0 * y * (1.0 - y);
  x = x * (1.0 - 0.25 * u_cf) + 0.12 * u_cf;
  return clamp(x, 0.0, 1.0);
}
// Box-blurred luma around tc (FFmpeg unsharp's matrix): radius r layer pixels, sampled every 'step'.
float boxLum(vec2 tc, int r, int step) {
  float s = 0.0;
  float n = 0.0;
  for (int j = -6; j <= 6; j++) {
    if (j < -r || j > r || (j % step) != 0) continue;
    for (int i = -6; i <= 6; i++) {
      if (i < -r || i > r || (i % step) != 0) continue;
      s += lum(texture(u_src, tc + vec2(float(i), float(j)) * u_texel).rgb);
      n += 1.0;
    }
  }
  return s / n;
}
void main() {
  vec2 uv = mix(v_uv, 1.0 - v_uv, u_flip);
  vec2 tc = u_crop.xy + uv * u_crop.zw;
  vec3 c = texture(u_src, tc).rgb;
  vec3 raw = c;
  float a = 1.0;
  // Sharpen (5×5) and clarity (13×13): picture + amount × (luma − blurred luma), like FFmpeg's unsharp.
  if (u_sharp > 0.0 || u_clar > 0.0) {
    float y = lum(raw);
    float d = 0.0;
    if (u_sharp > 0.0) d += u_sharp * (y - boxLum(tc, 2, 1));
    if (u_clar > 0.0) d += u_clar * (y - boxLum(tc, 6, 2));
    c = q(c + d);
  }
  if (u_key == 1) {
    float kd = 0.0;
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      vec2 k = uv601(texture(u_src, tc + vec2(float(i), float(j)) * u_texel).rgb) - u_keyUV;
      kd += sqrt(dot(k, k) / (255.0 * 255.0 * 2.0));
    }
    kd /= 9.0;
    a = u_blend > 0.0001 ? clamp((kd - u_sim) / u_blend, 0.0, 1.0) : (kd > u_sim ? 1.0 : 0.0);
    a = floor(a * 255.0) / 255.0;
  }
  if (u_spill == 1) { c.g -= max(c.g - (c.r * 0.5 + c.b * 0.5), 0.0); c = q(c); }
  if (u_spill == 2) { c.b -= max(c.b - (c.r * 0.5 + c.g * 0.5), 0.0); c = q(c); }
  if (u_lut == 1) {
    vec3 l = texture(u_lutTex, (c * (u_lutSize - 1.0) + 0.5) / u_lutSize).rgb;
    c = q(mix(c, l, u_lutMix));
  }
  if (u_gains == 1) c = q(c * u_gain);
  if (u_sat == 1) c = q(u_satM * c);
  if (u_curve == 1) c = q(vec3(curve1(c.r), curve1(c.g), curve1(c.b)));
  if (u_vig != 0.0) {
    vec2 px = v_uv * u_size;
    float dd = length(px - u_size * 0.5) / length(u_size * 0.5);
    float f = floor(pow(max(cos(abs(u_vig) * dd), 0.0), 4.0) * 255.0 + 0.5) / 255.0;
    // + multiply (darker edges), − screen with the inverse (lighter edges): FFmpeg blend's 8-bit maths.
    c = u_vig > 0.0 ? floor(c * 255.0 * f) / 255.0 : 1.0 - floor((1.0 - c) * 255.0 * f) / 255.0;
  }
  if (u_mask == 1) a *= texture(u_maskTex, v_uv).a;
  o = vec4(c * a, a);
}`;

export class EffectsRenderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private loc = new Map<string, WebGLUniformLocation | null>();
  private srcTex: WebGLTexture;
  private lutTex: WebGLTexture;
  private maskTex: WebGLTexture;
  private lutLoaded: string | null = null;
  private maskLoaded: string | null = null;

  /** Throws when WebGL2 is unavailable. */
  constructor() {
    this.canvas = document.createElement('canvas');
    const gl = this.canvas.getContext('webgl2', { premultipliedAlpha: true, alpha: true, antialias: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 is not available.');
    this.gl = gl;
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`Effects shader: ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`Effects shader: ${gl.getProgramInfoLog(prog)}`);
    this.prog = prog;
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const p = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(p);
    gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
    const tex2d = () => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    this.srcTex = tex2d();
    this.maskTex = tex2d();
    this.lutTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    for (const [k, v] of [
      [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
      [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE],
    ])
      gl.texParameteri(gl.TEXTURE_3D, k, v);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.uniform1i(this.u('u_src'), 0);
    gl.uniform1i(this.u('u_lutTex'), 1);
    gl.uniform1i(this.u('u_maskTex'), 2);
  }

  private u(name: string): WebGLUniformLocation | null {
    if (!this.loc.has(name)) this.loc.set(name, this.gl.getUniformLocation(this.prog, name));
    return this.loc.get(name)!;
  }

  /** Render one layer's content with its effects; returns the canvas holding the result. */
  render(inp: EffectsInput): HTMLCanvasElement {
    const gl = this.gl;
    const e = inp.effects;
    const w = Math.max(2, Math.min(2048, Math.round(inp.outW)));
    const h = Math.max(2, Math.min(2048, Math.round(inp.outH)));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, inp.source);
    gl.uniform4f(this.u('u_crop'), inp.crop.x / inp.srcW, inp.crop.y / inp.srcH, inp.crop.w / inp.srcW, inp.crop.h / inp.srcH);
    gl.uniform2f(this.u('u_flip'), inp.flipH ? 1 : 0, inp.flipV ? 1 : 0);
    // One pixel of the layer as the export processes it, in texture coordinates.
    gl.uniform2f(this.u('u_texel'), inp.crop.w / inp.srcW / inp.layerW, inp.crop.h / inp.srcH / inp.layerH);
    const k = e.key;
    gl.uniform1i(this.u('u_key'), k ? 1 : 0);
    if (k) {
      const [, ku, kv] = keyYuv(k.color);
      gl.uniform2f(this.u('u_keyUV'), ku, kv);
      gl.uniform1f(this.u('u_sim'), k.similarity);
      gl.uniform1f(this.u('u_blend'), k.blend);
    }
    gl.uniform1i(this.u('u_spill'), k?.spill === 'green' ? 1 : k?.spill === 'blue' ? 2 : 0);
    const useLut = !!(e.lut && inp.lut);
    gl.uniform1i(this.u('u_lut'), useLut ? 1 : 0);
    if (useLut) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
      if (this.lutLoaded !== inp.lutKey) {
        const n = inp.lut!.size;
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, n, n, n, 0, gl.RGB, gl.FLOAT, inp.lut!.data);
        this.lutLoaded = inp.lutKey;
      }
      gl.uniform1f(this.u('u_lutSize'), inp.lut!.size);
      gl.uniform1f(this.u('u_lutMix'), e.lut!.intensity);
    }
    gl.uniform1i(this.u('u_gains'), e.gains ? 1 : 0);
    if (e.gains) gl.uniform3f(this.u('u_gain'), e.gains[0], e.gains[1], e.gains[2]);
    gl.uniform1i(this.u('u_sat'), e.saturation !== null ? 1 : 0);
    if (e.saturation !== null) gl.uniformMatrix3fv(this.u('u_satM'), true, saturationMatrix(e.saturation));
    gl.uniform1i(this.u('u_curve'), e.curve ? 1 : 0);
    if (e.curve) {
      gl.uniform1f(this.u('u_cg'), e.curve.gain);
      gl.uniform1f(this.u('u_cc'), e.curve.contrast);
      gl.uniform1f(this.u('u_ch'), e.curve.highlights);
      gl.uniform1f(this.u('u_cs'), e.curve.shadows);
      gl.uniform1f(this.u('u_cw'), e.curve.whites);
      gl.uniform1f(this.u('u_cbk'), e.curve.blacks);
      gl.uniform1f(this.u('u_cbr'), e.curve.brilliance);
      gl.uniform1f(this.u('u_cf'), e.curve.fade);
    }
    gl.uniform1f(this.u('u_vig'), e.vignette);
    gl.uniform1f(this.u('u_sharp'), e.sharpen);
    gl.uniform1f(this.u('u_clar'), e.clarity);
    gl.uniform2f(this.u('u_size'), inp.layerW, inp.layerH);
    const useMask = !!(e.mask && inp.mask);
    gl.uniform1i(this.u('u_mask'), useMask ? 1 : 0);
    if (useMask) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      if (this.maskLoaded !== inp.maskKey) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, inp.mask!);
        this.maskLoaded = inp.maskKey;
      }
    }
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return this.canvas;
  }
}
