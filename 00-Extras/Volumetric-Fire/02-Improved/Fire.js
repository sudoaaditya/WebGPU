// =====================================================================================
// FireSystem_vf: realistic volumetric fire for WebGPU (reusable module)
//
//  - Flames : ray marched procedural volume ("Real-Time Procedural Volumetric Fire",
//             Alfred et al.) with blackbody colouring and HDR emission
//  - Wind   : leans the flames
//  - Scene  : reads the host's depth buffer so opaque geometry (buildings, rubble)
//             correctly cuts through the flames
//
// All fires are marched together, in one full screen draw, so overlapping fires blend
// correctly from every angle. Each fire is bounded by a stack of tight boxes (slabs) that
// follow the leaning flame, so no samples are spent on the empty space around it.
//
// Host usage (see Canvas.js):
//   fireSystem_vf = new FireSystem_vf(device, { colorFormat: "rgba16float", depthFormat: "depth32float" });
//   fireSystem_vf.initialize();
//   fireSystem_vf.addFire({ position: [x, y, z], radius, height, intensity });
//   on resize   : fireSystem_vf.setDepthTexture(depthTexture);    // needs TEXTURE_BINDING usage
//   every frame : fireSystem_vf.update(time, viewMatrix, projectionMatrix);
//                 ...opaque pass (writes depth)...
//                 fireSystem_vf.draw(renderPassEncoder);           // pass with depthReadOnly: true
//   lighting    : fireSystem_vf.getLights() -> [{ position: [x,y,z], color: [r,g,b] }]
//
// Colour target must be HDR (e.g. rgba16float): emission goes well above 1.0 for bloom.
// =====================================================================================

const FIRE_MAX_FIRES_vf = 8;
const FIRE_SLABS_vf = 3;                                   // tight bounding boxes per fire
const FIRE_HEADER_FLOATS_vf = 36;
const FIRE_INSTANCE_FLOATS_vf = 8 + FIRE_SLABS_vf * 8;
const FIRE_SCENE_FLOATS_vf = FIRE_HEADER_FLOATS_vf + FIRE_MAX_FIRES_vf * FIRE_INSTANCE_FLOATS_vf; // must match FireScene in WGSL
const FIRE_NOISE_SIZE_vf = 64;                             // 3D noise texture resolution

// Shared WGSL: scene uniform and depth helpers
const FIRE_COMMON_WGSL_vf = `
    struct FireInstance {
        base: vec4<f32>,        // xyz = centre of the fire on the ground, w = flame radius
        dims: vec4<f32>,        // x = flame height, y = unused, z = intensity (incl. flicker), w = seed
        slabs: array<array<vec4<f32>, 2>, ${FIRE_SLABS_vf}>, // world space min / max of each slab
    };

    struct FireScene {
        invViewProj: mat4x4<f32>,
        cameraPos: vec4<f32>,   // xyz = camera position, w = time (s)
        wind: vec4<f32>,        // xyz = wind velocity
        params0: vec4<f32>,     // magnitude, riseSpeed, unused, steps
        params1: vec4<f32>,     // intensity, unused, fireCount, unused
        screen: vec4<f32>,      // xy = resolution in pixels
        fires: array<FireInstance, ${FIRE_MAX_FIRES_vf}>,
    };

    @group(0) @binding(0) var<uniform> scene: FireScene;

    // one triangle covering the whole screen
    @vertex fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> @builtin(position) vec4<f32> {
        var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
        return vec4<f32>(positions[vertexIndex], 0.0, 1.0);
    }

    // world position of a pixel at the given depth
    fn unproject(pixel: vec2<i32>, depth: f32) -> vec3<f32> {
        let uv = (vec2<f32>(pixel) + 0.5) / scene.screen.xy;
        let wp = scene.invViewProj * vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
        return wp.xyz / wp.w;
    }
`;

// Generates a tileable 3D noise texture: 4 octaves of periodic Perlin noise, one per channel
const FIRE_NOISE_WGSL_vf = `
    @group(0) @binding(0) var noiseOut: texture_storage_3d<rgba8unorm, write>;

    const SIZE: u32 = ${FIRE_NOISE_SIZE_vf}u;

    fn pcg3d(v0: vec3<u32>) -> vec3<u32> {
        var v = v0 * 1664525u + 1013904223u;
        v.x += v.y * v.z;
        v.y += v.z * v.x;
        v.z += v.x * v.y;
        v = v ^ (v >> vec3<u32>(16u));
        v.x += v.y * v.z;
        v.y += v.z * v.x;
        v.z += v.x * v.y;
        return v;
    }

    // random unit gradient for a lattice point, wrapped so the noise tiles
    fn gradient(cell: vec3<i32>, period: i32) -> vec3<f32> {
        let wrapped = ((cell % period) + period) % period;
        let h = pcg3d(vec3<u32>(wrapped));
        let g = vec3<f32>(h & vec3<u32>(0xFFFFu)) / 32767.5 - 1.0;
        return normalize(g + vec3<f32>(1e-4));
    }

    fn periodicPerlin(p: vec3<f32>, period: i32) -> f32 {
        let i = vec3<i32>(floor(p));
        let f = fract(p);
        let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0); // quintic fade

        let n000 = dot(gradient(i + vec3<i32>(0, 0, 0), period), f - vec3<f32>(0.0, 0.0, 0.0));
        let n100 = dot(gradient(i + vec3<i32>(1, 0, 0), period), f - vec3<f32>(1.0, 0.0, 0.0));
        let n010 = dot(gradient(i + vec3<i32>(0, 1, 0), period), f - vec3<f32>(0.0, 1.0, 0.0));
        let n110 = dot(gradient(i + vec3<i32>(1, 1, 0), period), f - vec3<f32>(1.0, 1.0, 0.0));
        let n001 = dot(gradient(i + vec3<i32>(0, 0, 1), period), f - vec3<f32>(0.0, 0.0, 1.0));
        let n101 = dot(gradient(i + vec3<i32>(1, 0, 1), period), f - vec3<f32>(1.0, 0.0, 1.0));
        let n011 = dot(gradient(i + vec3<i32>(0, 1, 1), period), f - vec3<f32>(0.0, 1.0, 1.0));
        let n111 = dot(gradient(i + vec3<i32>(1, 1, 1), period), f - vec3<f32>(1.0, 1.0, 1.0));

        let x00 = mix(n000, n100, u.x);
        let x10 = mix(n010, n110, u.x);
        let x01 = mix(n001, n101, u.x);
        let x11 = mix(n011, n111, u.x);
        return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
    }

    @compute @workgroup_size(4, 4, 4)
    fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
        if(any(gid >= vec3<u32>(SIZE))) {
            return;
        }
        let uvw = (vec3<f32>(gid) + 0.5) / f32(SIZE);
        let n = vec4<f32>(
            periodicPerlin(uvw * 3.0, 3),
            periodicPerlin(uvw * 6.0, 6),
            periodicPerlin(uvw * 12.0, 12),
            periodicPerlin(uvw * 24.0, 24)
        );
        textureStore(noiseOut, gid, clamp(n * 1.4, vec4<f32>(-1.0), vec4<f32>(1.0)) * 0.5 + 0.5);
    }
`;

// Flames: every fire marched together, front to back, in one full screen pass
const FIRE_VOLUME_WGSL_vf = FIRE_COMMON_WGSL_vf + `
    @group(0) @binding(1) var noiseTex: texture_3d<f32>;
    @group(0) @binding(2) var noiseSampler: sampler;
    @group(0) @binding(3) var sceneDepth: texture_depth_2d;

    // temperature [0, 1] -> colour: deep red edges, orange body, yellow-white core
    fn blackbody(t: f32) -> vec3<f32> {
        let r = smoothstep(0.0, 0.35, t);
        let g = smoothstep(0.18, 0.8, t);
        let b = smoothstep(0.6, 1.0, t);
        return vec3<f32>(r, g * 0.62, b * 0.38);
    }

    // 4 octaves per fetch, each channel in [-1, 1]
    fn noise4(p: vec3<f32>) -> vec4<f32> {
        return textureSampleLevel(noiseTex, noiseSampler, p, 0.0) * 2.0 - 1.0;
    }

    // sum of |noise| over ~8 octaves (2 fetches): sharp, licking flame tongues
    fn turbulence(p: vec3<f32>) -> f32 {
        let weights = vec4<f32>(1.0, 0.5, 0.25, 0.125);
        let n1 = abs(noise4(p));
        let n2 = abs(noise4(p * 2.07 + vec3<f32>(0.31, 0.17, 0.53)));
        return dot(n1, weights) + 0.35 * dot(n2, weights);
    }

    // flame temperature profile: r = distance from axis [0, 1], h = height [0, 1]
    // wide, hot base narrowing into a cooler tip
    fn flameShape(r: f32, h: f32) -> f32 {
        let width = pow(1.0 - h, 0.55) * (0.6 + 0.4 * smoothstep(0.0, 0.1, h));
        if(width <= 0.001) {
            return 0.0;
        }
        let inside = 1.0 - smoothstep(0.45 * width, width, r);
        let core = 1.0 - 0.55 * clamp(r / width, 0.0, 1.0);
        return inside * core * (1.0 - 0.7 * h);
    }

    // flame temperature [0, 1] at world point p
    fn sampleFlame(index: u32, p: vec3<f32>) -> f32 {
        let base = scene.fires[index].base;
        let dims = scene.fires[index].dims;
        let R = base.w;
        let H = dims.x;
        var q = p - base.xyz;
        let h = q.y / H;
        if(h <= 0.0 || h >= 1.0) {
            return 0.0;
        }

        let magnitude = scene.params0.x;
        let riseSpeed = scene.params0.y;
        let time = scene.cameraPos.w;
        let seed = dims.w;

        // wind leans the flame, more towards the tip (must match FireSystem.computeSlabs)
        let lean = scene.wind.xz * 0.35 * h * h * H;
        // outside even the widest sway: skip the noise fetches
        if(length(q.xz - lean) >= R * (1.0 + 0.5 * h)) {
            return 0.0;
        }
        // slow, large scale sway: the whole flame body wanders like a real fire
        let sway = noise4(vec3<f32>(seed * 0.37, h * 0.6 - time * 0.25, seed * 0.11)).xy * 0.35 * h * R;
        q.x -= lean.x + sway.x;
        q.z -= lean.y + sway.y;

        let r = length(q.xz) / R;
        if(r >= 1.0) {
            return 0.0;
        }

        // noise space scrolls downward => flames rise; seed decorrelates fires
        var n = vec3<f32>(q.x / R, h * 2.0, q.z / R) * 0.4;
        n.y -= time * riseSpeed;
        n += vec3<f32>(seed * 0.13, seed * 0.05, seed * 0.29);

        // Alfred et al: shift the profile lookup by turbulence, more at the top.
        // Centred around the mean so low turbulence stretches tall tongues and
        // high turbulence tears gaps, instead of cutting the whole flame short
        var st = vec2<f32>(r, h);
        st.y += sqrt(h) * magnitude * 0.55 * (turbulence(n) - 0.35);
        if(st.y >= 1.0) {
            return 0.0;
        }
        // tongues stretched to the full height fade out instead of being cut flat
        return flameShape(st.x, max(st.y, 0.0)) * (1.0 - smoothstep(0.75, 1.0, h));
    }

    // distance range [x, y] where the ray is inside a fire's slabs; empty when x >= y
    fn intersectFire(index: u32, rayOrigin: vec3<f32>, invDir: vec3<f32>) -> vec2<f32> {
        var range = vec2<f32>(1e9, -1e9);
        for(var s = 0u; s < ${FIRE_SLABS_vf}u; s++) {
            let t0 = (scene.fires[index].slabs[s][0].xyz - rayOrigin) * invDir;
            let t1 = (scene.fires[index].slabs[s][1].xyz - rayOrigin) * invDir;
            let tMin = min(t0, t1);
            let tMax = max(t0, t1);
            let enter = max(max(max(tMin.x, tMin.y), tMin.z), 0.0); // camera may be inside
            let leave = min(min(tMax.x, tMax.y), tMax.z);
            if(leave > enter) {
                range = vec2<f32>(min(range.x, enter), max(range.y, leave));
            }
        }
        return range;
    }

    @fragment fn fs_main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
        // world space ray from the camera through this pixel
        let pixel = vec2<i32>(position.xy);
        let rayOrigin = scene.cameraPos.xyz;
        let rayDir = normalize(unproject(pixel, 1.0) - rayOrigin);
        let safeDir = select(rayDir, vec3<f32>(1e-6), abs(rayDir) < vec3<f32>(1e-6));
        let invDir = 1.0 / safeDir;

        // stop the ray at opaque scene geometry (ground, buildings)
        var tScene = 1e9;
        let depth = textureLoad(sceneDepth, pixel, 0);
        if(depth < 1.0) {
            tScene = dot(unproject(pixel, depth) - rayOrigin, rayDir);
        }

        let fireCount = u32(scene.params1.z);
        var ranges: array<vec2<f32>, ${FIRE_MAX_FIRES_vf}>;
        var minRadius = 1e9;
        for(var i = 0u; i < fireCount; i++) {
            var range = intersectFire(i, rayOrigin, invDir);
            range.y = min(range.y, tScene);
            ranges[i] = range;
            if(range.y > range.x) {
                minRadius = min(minRadius, scene.fires[i].base.w);
            }
        }
        if(minRadius > 1e8) {
            return vec4<f32>(0.0); // no fire on this ray
        }

        // length of ray covered by at least one fire
        var covered = 0.0;
        var t = 0.0;
        for(var k = 0u; k < fireCount; k++) {
            var start = 1e9;
            var end = 0.0;
            for(var i = 0u; i < fireCount; i++) {
                if(ranges[i].y > max(t, ranges[i].x) && max(t, ranges[i].x) < start) {
                    start = max(t, ranges[i].x);
                    end = ranges[i].y;
                }
            }
            if(start > 1e8) {
                break;
            }
            covered += end - start;
            t = end;
        }

        // spread the samples over the covered length only; short rays need fewer of them
        let maxSteps = scene.params0.w;
        let dt = max(covered, 2.2 * minRadius) / maxSteps;

        // front-to-back emission + absorption
        var color = vec3<f32>(0.0);
        var transmittance = 1.0;
        t = -1.0;
        let iterations = i32(maxSteps) + ${FIRE_MAX_FIRES_vf};
        for(var step = 0; step < iterations; step++) {
            // inside any fire? otherwise jump to the next one
            var inside = false;
            var next = 1e9;
            for(var i = 0u; i < fireCount; i++) {
                if(ranges[i].y <= ranges[i].x) {
                    continue;
                }
                if(t >= ranges[i].x && t < ranges[i].y) {
                    inside = true;
                }
                else if(ranges[i].x > t) {
                    next = min(next, ranges[i].x);
                }
            }
            if(!inside) {
                if(next > 1e8) {
                    break;
                }
                t = next + 0.5 * dt; // sample the middle of each step
            }

            // all fires at this point add up, so the order they are stored in doesn't matter
            let p = rayOrigin + rayDir * t;
            var sigma = 0.0;
            var emitted = vec3<f32>(0.0);
            for(var i = 0u; i < fireCount; i++) {
                if(t < ranges[i].x || t >= ranges[i].y) {
                    continue;
                }
                let temperature = sampleFlame(i, p);
                if(temperature > 0.0) {
                    let emission = 4.5 * scene.fires[i].dims.z * scene.params1.x;
                    emitted += blackbody(temperature) * temperature * temperature * emission;
                    sigma += temperature * 1.2;
                }
            }

            // exact integral over the step (constant medium): brightness doesn't depend on step count
            if(sigma > 0.0) {
                let absorbed = 1.0 - exp(-sigma * dt);
                color += transmittance * emitted * absorbed / sigma;
                transmittance *= 1.0 - absorbed;
                if(transmittance < 0.01) {
                    break;
                }
            }
            t += dt;
        }

        // premultiplied alpha
        return vec4<f32>(color, 1.0 - transmittance);
    }
`;

class FireSystem_vf {

    static DEFAULTS = {
        magnitude: 1.5,                 // turbulence strength: how wild the flames are
        riseSpeed: 0.5,                 // how fast the flame noise rises
        steps: 64,                      // most ray march samples per pixel
        intensity: 1.0,                 // overall emission brightness
        windDirection: [1.0, 0.0, 0.35],
        windStrength: 1.2,
    };

    constructor(_device, _options = {}) {
        this.device = _device;
        this.colorFormat = _options.colorFormat || "rgba16float";
        this.depthFormat = _options.depthFormat || "depth32float";

        this.params = { ...FireSystem_vf.DEFAULTS };
        this.fires = [];
        this.sceneData = new Float32Array(FIRE_SCENE_FLOATS_vf);
        this.depthTexture = null;
    }

    // Add a fire: position = centre of its base on the ground
    addFire({ position, radius = 1.0, height = 3.0, intensity = 1.0 }) {
        if(this.fires.length >= FIRE_MAX_FIRES_vf) {
            console.warn("FireSystem: maximum of", FIRE_MAX_FIRES_vf, "fires reached");
            return null;
        }
        const fire = {
            position: [...position], radius, height, intensity,
            seed: Math.random() * 37.0,
            flicker: 1.0,
        };
        this.fires.push(fire);
        return fire;
    }

    initialize() {
        this.createNoiseTexture();
        this.createSceneBuffer();
        this.createPipelines();
    }

    // ---------------------------------------------------------------------------------
    // Initialization
    // ---------------------------------------------------------------------------------
    createNoiseTexture() {
        const device = this.device;

        // 3D noise texture, filled once by a compute shader //! GPUTexture
        this.noiseTexture = device.createTexture({
            size: [FIRE_NOISE_SIZE_vf, FIRE_NOISE_SIZE_vf, FIRE_NOISE_SIZE_vf],
            dimension: "3d",
            format: "rgba8unorm",
            usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
        });

        // repeat on all axes: noise is tileable
        this.noiseSampler = device.createSampler({
            magFilter: "linear",
            minFilter: "linear",
            addressModeU: "repeat",
            addressModeV: "repeat",
            addressModeW: "repeat",
        });

        const pipeline = device.createComputePipeline({
            layout: "auto",
            compute: { module: device.createShaderModule({ code: FIRE_NOISE_WGSL_vf }), entryPoint: "main" },
        });

        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: this.noiseTexture.createView({ dimension: "3d" }) }],
        });

        const commandEncoder = device.createCommandEncoder();
        const computePass = commandEncoder.beginComputePass();
        computePass.setPipeline(pipeline);
        computePass.setBindGroup(0, bindGroup);
        const groups = Math.ceil(FIRE_NOISE_SIZE_vf / 4);
        computePass.dispatchWorkgroups(groups, groups, groups);
        computePass.end();
        device.queue.submit([commandEncoder.finish()]);

        console.log("FireSystem: Noise Texture Generated Successfully!!..");
    }

    createSceneBuffer() {
        this.sceneBuffer = this.device.createBuffer({
            size: FIRE_SCENE_FLOATS_vf * 4,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
    }

    createPipelines() {
        const device = this.device;

        const volumeModule = device.createShaderModule({ code: FIRE_VOLUME_WGSL_vf });
        this.volumePipeline = device.createRenderPipeline({
            layout: "auto",
            vertex: { module: volumeModule, entryPoint: "vs_main" },
            fragment: {
                module: volumeModule,
                entryPoint: "fs_main",
                targets: [{
                    format: this.colorFormat,
                    // premultiplied alpha: flames add light and partly hide what's behind
                    blend: {
                        color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                        alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                    },
                }],
            },
            primitive: { topology: "triangle-list" },
            depthStencil: {
                format: this.depthFormat,
                depthWriteEnabled: false,
                depthCompare: "always", // occlusion is done per ray against sceneDepth in the shader
            },
        });

        console.log("FireSystem: Pipelines Created Successfully!!..");
    }

    // host's depth texture (must have TEXTURE_BINDING usage); call after every resize
    setDepthTexture(_depthTexture) {
        this.depthTexture = _depthTexture;
        this.volumeBindGroup = this.device.createBindGroup({
            layout: this.volumePipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: this.sceneBuffer } },
                { binding: 1, resource: this.noiseTexture.createView({ dimension: "3d" }) },
                { binding: 2, resource: this.noiseSampler },
                { binding: 3, resource: _depthTexture.createView() },
            ],
        });
    }

    // ---------------------------------------------------------------------------------
    // Per frame
    // ---------------------------------------------------------------------------------
    getWind() {
        const d = this.params.windDirection;
        const len = Math.hypot(d[0], d[1], d[2]) || 1.0;
        const s = this.params.windStrength / len;
        return [d[0] * s, d[1] * s, d[2] * s];
    }

    update(time, viewMatrix, projectionMatrix) {
        const params = this.params;
        const wind = this.getWind();

        // camera
        const invViewProj = mat4.create();
        mat4.multiply(invViewProj, projectionMatrix, viewMatrix);
        mat4.invert(invViewProj, invViewProj);
        const invView = mat4.create();
        mat4.invert(invView, viewMatrix);

        // pack FireScene
        const data = this.sceneData;
        data.fill(0);
        data.set(invViewProj, 0);
        data.set([invView[12], invView[13], invView[14], time], 16);
        data.set([...wind, 0], 20);
        data.set([params.magnitude, params.riseSpeed, 0, params.steps], 24);
        data.set([params.intensity, 0, this.fires.length, 0], 28);
        data.set([this.depthTexture.width, this.depthTexture.height, 0, 0], 32);

        this.fires.forEach((fire, i) => {
            const s = fire.seed;
            const f = 0.5 * Math.sin(time * 7.3 + s) + 0.3 * Math.sin(time * 13.1 + s * 2.1) + 0.2 * Math.sin(time * 23.7 + s * 3.7);
            fire.flicker = 0.82 + 0.18 * f;

            const o = FIRE_HEADER_FLOATS_vf + i * FIRE_INSTANCE_FLOATS_vf;
            data.set([...fire.position, fire.radius], o);
            data.set([fire.height, 0, fire.intensity * (0.92 + 0.08 * f), fire.seed], o + 4);
            this.computeSlabs(fire, wind, data, o + 8);
        });

        this.device.queue.writeBuffer(this.sceneBuffer, 0, data);
    }

    // ray march the fires over the scene, in a pass whose depth is read-only (depthReadOnly: true)
    draw(renderPassEncoder) {
        if(this.fires.length === 0) {
            return;
        }
        renderPassEncoder.setPipeline(this.volumePipeline);
        renderPassEncoder.setBindGroup(0, this.volumeBindGroup);
        renderPassEncoder.draw(3);
    }

    // write a fire's slabs: a stack of world space boxes following the leaning flame.
    // The shape must match sampleFlame in the shader
    computeSlabs(fire, wind, data, offset) {
        const R = fire.radius, H = fire.height;
        const p = fire.position;

        // centre shift and radius of the flame at height h [0, 1]; both only grow with height,
        // so the slab's two ends bound everything in between
        const lean = (w, h) => w * 0.35 * h * h * H;
        const reach = (h) => R * (1.0 + 0.35 * h); // 0.35 = widest sway

        for(let s = 0; s < FIRE_SLABS_vf; s++) {
            const h0 = s / FIRE_SLABS_vf;
            const h1 = (s + 1) / FIRE_SLABS_vf;
            const lo = (axis) => p[axis] + Math.min(lean(wind[axis], h0) - reach(h0), lean(wind[axis], h1) - reach(h1));
            const hi = (axis) => p[axis] + Math.max(lean(wind[axis], h0) + reach(h0), lean(wind[axis], h1) + reach(h1));

            data.set([lo(0), p[1] + h0 * H, lo(2), 0], offset + s * 8);
            data.set([hi(0), p[1] + h1 * H, hi(2), 0], offset + s * 8 + 4);
        }
    }

    // flickering point lights for the host scene (one per fire, inside the lower flames)
    getLights() {
        const wind = this.getWind();
        return this.fires.map(fire => {
            const H = fire.height;
            const strength = fire.intensity * fire.flicker * this.params.intensity * fire.radius * H * 6.0;
            return {
                position: [
                    fire.position[0] + wind[0] * 0.35 * 0.09 * H,
                    fire.position[1] + H * 0.3,
                    fire.position[2] + wind[2] * 0.35 * 0.09 * H,
                ],
                color: [1.0 * strength, 0.42 * strength, 0.13 * strength],
            };
        });
    }

    destroy() {
        this.noiseTexture?.destroy();
        this.sceneBuffer?.destroy();
        this.fires = [];
    }
}
