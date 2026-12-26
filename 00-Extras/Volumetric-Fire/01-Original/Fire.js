// =====================================================================================
// FireSystem: realistic volumetric fire for WebGPU (reusable module)
//
//  - Flames : ray marched procedural volume ("Real-Time Procedural Volumetric Fire",
//             Alfred et al.) with blackbody colouring and HDR emission
//  - Smoke  : dark billowing column above every fire, lit from below by the flames,
//             marched in the SAME volume as the flames so smoke correctly hides fire
//  - Embers : GPU particles (compute shader) rising with buoyancy, wind and turbulence
//  - Wind   : leans the flames, bends the smoke column, carries the embers
//  - Scene  : reads the host's depth buffer so opaque geometry (buildings, rubble)
//             correctly cuts through flames and smoke
//
// Host usage (see Canvas.js):
//   fireSystem = new FireSystem(device, { colorFormat: "rgba16float", depthFormat: "depth32float" });
//   fireSystem.initialize();
//   fireSystem.addFire({ position: [x, y, z], radius, height, smokeHeight, intensity });
//   on resize   : fireSystem.setDepthTexture(depthTexture);    // needs TEXTURE_BINDING usage
//   every frame : fireSystem.update(time, dt, viewMatrix, projectionMatrix, width, height);
//                 fireSystem.compute(commandEncoder);           // ember simulation
//                 ...opaque pass (writes depth)...
//                 fireSystem.draw(renderPassEncoder);           // pass with depthReadOnly: true
//   lighting    : fireSystem.getLights() -> [{ position: [x,y,z], color: [r,g,b] }]
//
// Colour target must be HDR (e.g. rgba16float): emission goes well above 1.0 for bloom.
// =====================================================================================

const FIRE_MAX_FIRES = 8;
const FIRE_SCENE_FLOATS = 56 + FIRE_MAX_FIRES * 16;    // must match FireScene in WGSL (736 bytes)
const FIRE_NOISE_SIZE = 64;                             // 3D noise texture resolution
const FIRE_EMBER_FLOATS = 8;                            // must match Ember in WGSL (32 bytes)

// Shared WGSL: scene uniform, colour and hash helpers
const FIRE_COMMON_WGSL = `
    struct FireInstance {
        base: vec4<f32>,        // xyz = centre of the fire on the ground, w = flame radius
        dims: vec4<f32>,        // x = flame height, y = smoke height, z = intensity (incl. flicker), w = seed
        boxMin: vec4<f32>,      // world space bounds of flame + smoke volume
        boxMax: vec4<f32>,
    };

    struct FireScene {
        viewProj: mat4x4<f32>,
        invViewProj: mat4x4<f32>,
        cameraPos: vec4<f32>,   // xyz = camera position, w = time (s)
        wind: vec4<f32>,        // xyz = wind velocity, w = frame dt (s)
        params0: vec4<f32>,     // magnitude, riseSpeed, smokeDensity, steps
        params1: vec4<f32>,     // intensity, jitter, fireCount, emberCount
        camRight: vec4<f32>,    // xyz = camera right, w = screen width
        camUp: vec4<f32>,       // xyz = camera up, w = screen height
        fires: array<FireInstance, ${FIRE_MAX_FIRES}>,
    };

    @group(0) @binding(0) var<uniform> scene: FireScene;

    // temperature [0, 1] -> colour: deep red embers, orange body, yellow-white core
    fn blackbody(t: f32) -> vec3<f32> {
        let r = smoothstep(0.0, 0.35, t);
        let g = smoothstep(0.18, 0.8, t);
        let b = smoothstep(0.6, 1.0, t);
        return vec3<f32>(r, g * 0.62, b * 0.38);
    }

    // 2D -> 1D hash in [0, 1) (Dave Hoskins "hash without sine")
    fn hash12(p: vec2<f32>) -> f32 {
        var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z);
    }

    // PCG integer hash
    fn pcg(v: u32) -> u32 {
        let state = v * 747796405u + 2891336453u;
        let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
        return (word >> 22u) ^ word;
    }
`;

// Generates a tileable 3D noise texture: 4 octaves of periodic Perlin noise, one per channel
const FIRE_NOISE_WGSL = `
    @group(0) @binding(0) var noiseOut: texture_storage_3d<rgba8unorm, write>;

    const SIZE: u32 = ${FIRE_NOISE_SIZE}u;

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

// Flames + smoke: one ray marched volume per fire, drawn as an instanced box
const FIRE_VOLUME_WGSL = FIRE_COMMON_WGSL + `
    @group(0) @binding(1) var noiseTex: texture_3d<f32>;
    @group(0) @binding(2) var noiseSampler: sampler;
    @group(1) @binding(0) var sceneDepth: texture_depth_2d;

    struct VertexOutput {
        @builtin(position) position: vec4<f32>,
        @location(0) worldPos: vec3<f32>,
        @location(1) @interpolate(flat) fireIndex: u32,
    };

    @vertex fn vs_main(@location(0) pos: vec4<f32>, @builtin(instance_index) instanceIndex: u32) -> VertexOutput {
        let fire = scene.fires[instanceIndex];
        let world = mix(fire.boxMin.xyz, fire.boxMax.xyz, pos.xyz * 0.5 + 0.5); // unit cube -> fire bounds
        var output: VertexOutput;
        output.position = scene.viewProj * vec4<f32>(world, 1.0);
        output.worldPos = world;
        output.fireIndex = instanceIndex;
        return output;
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

    // smooth fractal noise: soft, billowing smoke
    fn fbm(p: vec3<f32>) -> f32 {
        return dot(noise4(p), vec4<f32>(0.5, 0.25, 0.125, 0.0625)) * 1.6;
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
    fn sampleFlame(fire: FireInstance, p: vec3<f32>) -> f32 {
        let R = fire.base.w;
        let H = fire.dims.x;
        var q = p - fire.base.xyz;
        let h = q.y / H;
        if(h <= 0.0 || h >= 1.0) {
            return 0.0;
        }

        let magnitude = scene.params0.x;
        let riseSpeed = scene.params0.y;
        let time = scene.cameraPos.w;
        let seed = fire.dims.w;

        // wind leans the flame, more towards the tip
        let lean = scene.wind.xz * 0.35 * h * h * H;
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
        return flameShape(st.x, max(st.y, 0.0));
    }

    // smoke density [0, 1] at world point p: widening column bent by the wind
    fn sampleSmoke(fire: FireInstance, p: vec3<f32>) -> f32 {
        let R = fire.base.w;
        let H = fire.dims.x;
        let S = fire.dims.y;
        let y = p.y - fire.base.y;
        let yStart = H * 0.45;      // smoke starts inside the upper flames
        let yEnd = H + S;
        if(y <= yStart || y >= yEnd) {
            return 0.0;
        }

        let hs = (y - yStart) / (yEnd - yStart);
        let centre = fire.base.xz + scene.wind.xz * 0.35 * pow(hs, 1.5) * S; // must match FireSystem.computeBounds
        let radius = R * (0.55 + 2.2 * hs);
        let rel = (p.xz - centre) / radius;
        let d = length(rel);
        if(d >= 1.0) {
            return 0.0;
        }

        let time = scene.cameraPos.w;
        let seed = fire.dims.w;

        // noise expands with the plume and rises slower than the flames
        var np = vec3<f32>(rel.x * 1.1, y / (R * 2.5), rel.y * 1.1);
        np.y -= time * scene.params0.y * 0.3;
        np += vec3<f32>(seed * 0.21, seed * 0.07, seed * 0.11);

        // domain warp => rolling, billowing shapes; second octave set for small curls
        let warp = noise4(np * 0.5 + vec3<f32>(0.0, time * 0.03, 0.0)).xyz;
        let n = fbm(np + warp * 0.35) + 0.35 * fbm(np * 2.3 + warp * 0.2);

        let radial = 1.0 - smoothstep(0.3, 1.0, d);
        let vertical = smoothstep(0.0, 0.08, hs) * (1.0 - smoothstep(0.6, 1.0, hs));
        let shape = radial * vertical;
        return clamp(n * 2.6 + 0.6 * shape - 0.05, 0.0, 1.0) * shape;
    }

    // light scattered by smoke: orange glow from the flames below (only near them),
    // otherwise thick black smoke barely touched by the night ambient
    fn smokeLight(fire: FireInstance, p: vec3<f32>) -> vec3<f32> {
        let H = fire.dims.x;
        let y = p.y - fire.base.y;
        let glowFalloff = exp(-max(y - H * 0.6, 0.0) / (H * 0.6));
        let glow = vec3<f32>(1.0, 0.34, 0.07) * 2.5 * glowFalloff * fire.dims.z * scene.params1.x;
        let ambient = vec3<f32>(0.004, 0.0045, 0.006); // darker than the sky => smoke reads as a silhouette
        return (glow + ambient) * 0.3; // dark soot albedo
    }

    @fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
        let fire = scene.fires[input.fireIndex];

        // world space ray from the camera through this pixel
        let rayOrigin = scene.cameraPos.xyz;
        let rayDir = normalize(input.worldPos - rayOrigin);

        // ray vs fire bounds (slab method)
        let safeDir = select(rayDir, vec3<f32>(1e-6), abs(rayDir) < vec3<f32>(1e-6));
        let invDir = 1.0 / safeDir;
        let t0 = (fire.boxMin.xyz - rayOrigin) * invDir;
        let t1 = (fire.boxMax.xyz - rayOrigin) * invDir;
        let tMin = min(t0, t1);
        let tMax = max(t0, t1);
        let tStart = max(max(max(tMin.x, tMin.y), tMin.z), 0.0); // camera may be inside
        var tEnd = min(min(tMax.x, tMax.y), tMax.z);

        // stop the ray at opaque scene geometry (ground, buildings)
        let depth = textureLoad(sceneDepth, vec2<i32>(input.position.xy), 0);
        if(depth < 1.0) {
            let ndc = vec4<f32>(input.position.x / scene.camRight.w * 2.0 - 1.0,
                                1.0 - input.position.y / scene.camUp.w * 2.0,
                                depth, 1.0);
            let wp = scene.invViewProj * ndc;
            tEnd = min(tEnd, dot(wp.xyz / wp.w - rayOrigin, rayDir));
        }

        if(tEnd <= tStart) {
            discard;
        }

        let steps = i32(scene.params0.w);
        let dt = (tEnd - tStart) / f32(steps);
        let smokeDensity = scene.params0.z;
        let emission = 4.5 * fire.dims.z * scene.params1.x;

        // jitter: random start offset per pixel and frame, turns banding into fine grain
        var offset = 0.5;
        if(scene.params1.y > 0.5) {
            offset = hash12(input.position.xy + fract(scene.cameraPos.w * 7.31) * 113.0);
        }

        // front-to-back emission + absorption
        var color = vec3<f32>(0.0);
        var transmittance = 1.0;
        for(var i = 0; i < steps; i++) {
            let p = rayOrigin + rayDir * (tStart + (f32(i) + offset) * dt);

            var sigma = 0.0;
            var emitted = vec3<f32>(0.0);

            let temperature = sampleFlame(fire, p);
            if(temperature > 0.0) {
                emitted += blackbody(temperature) * temperature * temperature * emission;
                sigma += temperature * 1.2;
            }

            let smoke = sampleSmoke(fire, p) * smokeDensity;
            if(smoke > 0.0) {
                emitted += smokeLight(fire, p) * smoke;
                sigma += smoke;
            }

            color += transmittance * emitted * dt;
            transmittance *= exp(-sigma * dt);
            if(transmittance < 0.01) {
                break;
            }
        }

        // premultiplied alpha
        return vec4<f32>(color, 1.0 - transmittance);
    }
`;

// Ember simulation (compute)
const FIRE_EMBER_SIM_WGSL = FIRE_COMMON_WGSL + `
    struct Ember {
        pos: vec4<f32>,         // xyz = position, w = remaining life (s)
        vel: vec4<f32>,         // xyz = velocity, w = total life (s)
    };

    @group(0) @binding(1) var<storage, read_write> embers: array<Ember>;
    @group(0) @binding(2) var noiseTex: texture_3d<f32>;
    @group(0) @binding(3) var noiseSampler: sampler;

    fn rand(state: ptr<function, u32>) -> f32 {
        *state = pcg(*state);
        return f32(*state) / 4294967295.0;
    }

    @compute @workgroup_size(64)
    fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
        let index = gid.x;
        if(index >= arrayLength(&embers)) {
            return;
        }
        let fireCount = u32(scene.params1.z);
        if(fireCount == 0u) {
            return;
        }

        let time = scene.cameraPos.w;
        let dt = scene.wind.w;
        var e = embers[index];
        e.pos.w -= dt;

        if(e.pos.w <= 0.0) {
            // respawn inside the lower flames of one of the fires
            var state = pcg(index * 1973u + u32(time * 1000.0) * 9277u);
            let fire = scene.fires[index % fireCount];
            let R = fire.base.w;
            let H = fire.dims.x;

            let angle = rand(&state) * 6.2831853;
            let radius = sqrt(rand(&state)) * R * 0.8;
            let height = mix(0.2, 0.8, rand(&state)) * H;
            let life = mix(1.0, 4.0, rand(&state));
            let up = mix(0.8, 2.5, rand(&state)) * sqrt(H / 3.0);

            e.pos = vec4<f32>(fire.base.xyz + vec3<f32>(cos(angle) * radius, height, sin(angle) * radius), life);
            e.vel = vec4<f32>((rand(&state) - 0.5) * 0.6, up, (rand(&state) - 0.5) * 0.6, life);
        }
        else {
            let lifeFrac = e.pos.w / e.vel.w;
            let n = textureSampleLevel(noiseTex, noiseSampler, e.pos.xyz * 0.07 + vec3<f32>(0.0, -time * 0.1, 0.0), 0.0).xyz * 2.0 - 1.0;

            let buoyancy = vec3<f32>(0.0, 0.4 + 1.6 * lifeFrac, 0.0); // carried up by the hot updraft
            let gravity = vec3<f32>(0.0, -0.5, 0.0);
            let drag = (scene.wind.xyz - e.vel.xyz) * 0.8;          // carried by the wind
            let turb = n * 4.0;                                      // swirling updraft

            let velocity = e.vel.xyz + (buoyancy + gravity + drag + turb) * dt;
            e.vel = vec4<f32>(velocity, e.vel.w);
            e.pos = vec4<f32>(e.pos.xyz + velocity * dt, e.pos.w);
        }

        embers[index] = e;
    }
`;

// Ember rendering: velocity stretched billboards, additive HDR glow
const FIRE_EMBER_RENDER_WGSL = FIRE_COMMON_WGSL + `
    struct Ember {
        pos: vec4<f32>,
        vel: vec4<f32>,
    };

    @group(0) @binding(1) var<storage, read> embers: array<Ember>;

    struct VertexOutput {
        @builtin(position) position: vec4<f32>,
        @location(0) uv: vec2<f32>,
        @location(1) heat: f32,
        @location(2) twinkle: f32,
    };

    @vertex fn vs_main(@builtin(vertex_index) vertexIndex: u32, @builtin(instance_index) instanceIndex: u32) -> VertexOutput {
        var corners = array<vec2<f32>, 6>(
            vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0),
            vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0)
        );
        let corner = corners[vertexIndex];
        let e = embers[instanceIndex];

        var output: VertexOutput;
        output.uv = corner;
        output.heat = 0.0;
        output.twinkle = 0.0;

        if(e.pos.w <= 0.0 || e.vel.w <= 0.0) {
            output.position = vec4<f32>(0.0, 0.0, -1.0, 1.0); // dead: clipped
            return output;
        }

        let lifeFrac = clamp(e.pos.w / e.vel.w, 0.0, 1.0);
        let rnd = f32(pcg(instanceIndex)) / 4294967295.0;
        let size = mix(0.01, 0.03, rnd) * (0.4 + 0.6 * lifeFrac);

        // stretch along velocity => motion streaks
        let speed = length(e.vel.xyz);
        let toCamera = normalize(scene.cameraPos.xyz - e.pos.xyz);
        var axis = scene.camUp.xyz;
        if(speed > 0.001) {
            axis = e.vel.xyz / speed;
        }
        var side = cross(axis, toCamera);
        if(length(side) < 1e-4) {
            side = scene.camRight.xyz;
        }
        else {
            side = normalize(side);
        }
        let len = size + speed * 0.03;

        let world = e.pos.xyz + side * corner.x * size + axis * corner.y * len;
        output.position = scene.viewProj * vec4<f32>(world, 1.0);
        output.heat = lifeFrac;
        output.twinkle = 0.45 + 0.55 * abs(sin(scene.cameraPos.w * mix(6.0, 20.0, rnd) + rnd * 50.0));
        return output;
    }

    @fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
        let falloff = 1.0 - smoothstep(0.0, 1.0, length(input.uv));
        let heat = input.heat;
        // orange when fresh, cooling to dull red; never white like sparklers
        let color = blackbody(0.25 + 0.5 * heat) * (0.6 + 5.0 * heat * heat) * input.twinkle * falloff * falloff * scene.params1.x;
        return vec4<f32>(color, 0.0);
    }
`;

class FireSystem {

    static DEFAULTS = {
        magnitude: 1.5,                 // turbulence strength: how wild the flames are
        riseSpeed: 0.5,                 // how fast flame / smoke noise rises
        smokeDensity: 1.0,              // smoke extinction per unit length
        steps: 64,                      // ray march samples per pixel
        intensity: 1.0,                 // overall emission brightness
        jitter: true,                   // per pixel ray offset (hides banding)
        windDirection: [1.0, 0.0, 0.35],
        windStrength: 1.2,
        embers: true,
    };

    constructor(_device, _options = {}) {
        this.device = _device;
        this.colorFormat = _options.colorFormat || "rgba16float";
        this.depthFormat = _options.depthFormat || "depth32float";
        this.emberCount = _options.emberCount || 2500;

        this.params = { ...FireSystem.DEFAULTS };
        this.fires = [];
        this.sceneData = new Float32Array(FIRE_SCENE_FLOATS);
    }

    // Add a fire: position = centre of its base on the ground
    addFire({ position, radius = 1.0, height = 3.0, smokeHeight = 10.0, intensity = 1.0 }) {
        if(this.fires.length >= FIRE_MAX_FIRES) {
            console.warn("FireSystem: maximum of", FIRE_MAX_FIRES, "fires reached");
            return null;
        }
        const fire = {
            position: [...position], radius, height, smokeHeight, intensity,
            seed: Math.random() * 37.0,
            flicker: 1.0,
            boxMin: [0, 0, 0], boxMax: [0, 0, 0],
        };
        this.fires.push(fire);
        return fire;
    }

    initialize() {
        this.createNoiseTexture();
        this.createSceneBuffer();
        this.createVolumePipeline();
        this.createEmberPipelines();
    }

    // ---------------------------------------------------------------------------------
    // Initialization
    // ---------------------------------------------------------------------------------
    createNoiseTexture() {
        const device = this.device;

        // 3D noise texture, filled once by a compute shader //! GPUTexture
        this.noiseTexture = device.createTexture({
            size: [FIRE_NOISE_SIZE, FIRE_NOISE_SIZE, FIRE_NOISE_SIZE],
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
            compute: { module: device.createShaderModule({ code: FIRE_NOISE_WGSL }), entryPoint: "main" },
        });

        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: this.noiseTexture.createView({ dimension: "3d" }) }],
        });

        const commandEncoder = device.createCommandEncoder();
        const computePass = commandEncoder.beginComputePass();
        computePass.setPipeline(pipeline);
        computePass.setBindGroup(0, bindGroup);
        const groups = Math.ceil(FIRE_NOISE_SIZE / 4);
        computePass.dispatchWorkgroups(groups, groups, groups);
        computePass.end();
        device.queue.submit([commandEncoder.finish()]);

        console.log("FireSystem: Noise Texture Generated Successfully!!..");
    }

    createSceneBuffer() {
        this.sceneBuffer = this.device.createBuffer({
            size: FIRE_SCENE_FLOATS * 4,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
    }

    createVolumePipeline() {
        const device = this.device;

        // unit cube [-1, 1], CCW outward faces; mapped to each fire's bounds in the vertex shader
        const cube = new Float32Array([
            // front
             1,  1,  1, 1,  -1,  1,  1, 1,  -1, -1,  1, 1,
            -1, -1,  1, 1,   1, -1,  1, 1,   1,  1,  1, 1,
            // right
             1,  1, -1, 1,   1,  1,  1, 1,   1, -1,  1, 1,
             1, -1,  1, 1,   1, -1, -1, 1,   1,  1, -1, 1,
            // back
            -1,  1, -1, 1,   1,  1, -1, 1,   1, -1, -1, 1,
             1, -1, -1, 1,  -1, -1, -1, 1,  -1,  1, -1, 1,
            // left
            -1,  1,  1, 1,  -1,  1, -1, 1,  -1, -1, -1, 1,
            -1, -1, -1, 1,  -1, -1,  1, 1,  -1,  1,  1, 1,
            // top
             1,  1, -1, 1,  -1,  1, -1, 1,  -1,  1,  1, 1,
            -1,  1,  1, 1,   1,  1,  1, 1,   1,  1, -1, 1,
            // bottom
             1, -1,  1, 1,  -1, -1,  1, 1,  -1, -1, -1, 1,
            -1, -1, -1, 1,   1, -1, -1, 1,   1, -1,  1, 1,
        ]);

        this.cubeBuffer = device.createBuffer({
            size: cube.byteLength,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(this.cubeBuffer, 0, cube);

        // group 0: scene uniform + noise; group 1: scene depth (recreated on resize)
        this.volumeLayout0 = device.createBindGroupLayout({
            entries: [
                { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
                { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float", viewDimension: "3d" } },
                { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
            ],
        });
        this.volumeLayout1 = device.createBindGroupLayout({
            entries: [
                { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
            ],
        });

        this.volumeBindGroup0 = device.createBindGroup({
            layout: this.volumeLayout0,
            entries: [
                { binding: 0, resource: { buffer: this.sceneBuffer } },
                { binding: 1, resource: this.noiseTexture.createView({ dimension: "3d" }) },
                { binding: 2, resource: this.noiseSampler },
            ],
        });

        const module = device.createShaderModule({ code: FIRE_VOLUME_WGSL });

        this.volumePipeline = device.createRenderPipeline({
            layout: device.createPipelineLayout({ bindGroupLayouts: [this.volumeLayout0, this.volumeLayout1] }),
            vertex: {
                module: module,
                entryPoint: "vs_main",
                buffers: [{
                    attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }],
                    arrayStride: 4 * 4,
                    stepMode: "vertex",
                }],
            },
            fragment: {
                module: module,
                entryPoint: "fs_main",
                targets: [{
                    format: this.colorFormat,
                    // premultiplied alpha: smoke darkens what's behind, flames add light
                    blend: {
                        color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                        alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                    },
                }],
            },
            primitive: {
                topology: "triangle-list",
                frontFace: "ccw",
                cullMode: "front",      // back faces only: works with the camera inside the volume
            },
            depthStencil: {
                format: this.depthFormat,
                depthWriteEnabled: false,
                depthCompare: "always", // occlusion is done per sample against sceneDepth in the shader
            },
        });

        console.log("FireSystem: Volume Pipeline Created Successfully!!..");
    }

    createEmberPipelines() {
        const device = this.device;

        // all embers start "dead" far below the ground with random remaining life,
        // so they spawn spread out over time instead of all at once
        const initial = new Float32Array(this.emberCount * FIRE_EMBER_FLOATS);
        for(let i = 0; i < this.emberCount; i++) {
            initial[i * FIRE_EMBER_FLOATS + 1] = -10000.0;
            initial[i * FIRE_EMBER_FLOATS + 3] = Math.random() * 5.0;
        }

        this.emberBuffer = device.createBuffer({
            size: initial.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(this.emberBuffer, 0, initial);

        // simulation
        this.emberSimPipeline = device.createComputePipeline({
            layout: "auto",
            compute: { module: device.createShaderModule({ code: FIRE_EMBER_SIM_WGSL }), entryPoint: "main" },
        });
        this.emberSimBindGroup = device.createBindGroup({
            layout: this.emberSimPipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: this.sceneBuffer } },
                { binding: 1, resource: { buffer: this.emberBuffer } },
                { binding: 2, resource: this.noiseTexture.createView({ dimension: "3d" }) },
                { binding: 3, resource: this.noiseSampler },
            ],
        });

        // rendering
        const module = device.createShaderModule({ code: FIRE_EMBER_RENDER_WGSL });
        this.emberRenderPipeline = device.createRenderPipeline({
            layout: "auto",
            vertex: { module: module, entryPoint: "vs_main" },
            fragment: {
                module: module,
                entryPoint: "fs_main",
                targets: [{
                    format: this.colorFormat,
                    blend: {    // additive glow
                        color: { srcFactor: "one", dstFactor: "one", operation: "add" },
                        alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
                    },
                }],
            },
            primitive: { topology: "triangle-list", cullMode: "none" },
            depthStencil: {
                format: this.depthFormat,
                depthWriteEnabled: false,
                depthCompare: "less",
            },
        });
        this.emberRenderBindGroup = device.createBindGroup({
            layout: this.emberRenderPipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: this.sceneBuffer } },
                { binding: 1, resource: { buffer: this.emberBuffer } },
            ],
        });

        console.log("FireSystem: Ember Pipelines Created Successfully!!..");
    }

    // host's depth texture (must have TEXTURE_BINDING usage); call after every resize
    setDepthTexture(_depthTexture) {
        this.volumeBindGroup1 = this.device.createBindGroup({
            layout: this.volumeLayout1,
            entries: [{ binding: 0, resource: _depthTexture.createView() }],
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

    // world space bounds of flames (leaning) + smoke (drifting, widening); must match the shader
    computeBounds(fire, wind) {
        const R = fire.radius, H = fire.height, S = fire.smokeHeight;
        const lean = [wind[0] * 0.35 * H, wind[2] * 0.35 * H];
        const drift = [wind[0] * 0.35 * S, wind[2] * 0.35 * S];
        const plumeRadius = R * 2.75 + 0.05;
        const p = fire.position;

        fire.boxMin = [
            p[0] + Math.min(0, lean[0], drift[0]) - plumeRadius,
            p[1] - 0.05,
            p[2] + Math.min(0, lean[1], drift[1]) - plumeRadius,
        ];
        fire.boxMax = [
            p[0] + Math.max(0, lean[0], drift[0]) + plumeRadius,
            p[1] + H + S + 0.05,
            p[2] + Math.max(0, lean[1], drift[1]) + plumeRadius,
        ];
    }

    update(time, dt, viewMatrix, projectionMatrix, width, height) {
        const params = this.params;
        const wind = this.getWind();

        // camera
        const viewProj = mat4.create();
        mat4.multiply(viewProj, projectionMatrix, viewMatrix);
        const invViewProj = mat4.create();
        mat4.invert(invViewProj, viewProj);
        const invView = mat4.create();
        mat4.invert(invView, viewMatrix);
        const cameraPos = [invView[12], invView[13], invView[14]];
        const camRight = [viewMatrix[0], viewMatrix[4], viewMatrix[8]];
        const camUp = [viewMatrix[1], viewMatrix[5], viewMatrix[9]];

        // flicker + bounds per fire
        for(const fire of this.fires) {
            const s = fire.seed;
            const f = 0.5 * Math.sin(time * 7.3 + s) + 0.3 * Math.sin(time * 13.1 + s * 2.1) + 0.2 * Math.sin(time * 23.7 + s * 3.7);
            fire.flicker = 0.82 + 0.18 * f;
            this.computeBounds(fire, wind);
        }

        // back to front so overlapping volumes blend correctly (instances draw in order)
        const centreDistance = (fire) => {
            const cx = (fire.boxMin[0] + fire.boxMax[0]) * 0.5 - cameraPos[0];
            const cy = (fire.boxMin[1] + fire.boxMax[1]) * 0.5 - cameraPos[1];
            const cz = (fire.boxMin[2] + fire.boxMax[2]) * 0.5 - cameraPos[2];
            return cx * cx + cy * cy + cz * cz;
        };
        const sorted = [...this.fires].sort((a, b) => centreDistance(b) - centreDistance(a));

        // pack FireScene
        const data = this.sceneData;
        data.fill(0);
        data.set(viewProj, 0);
        data.set(invViewProj, 16);
        data.set([...cameraPos, time], 32);
        data.set([...wind, dt], 36);
        data.set([params.magnitude, params.riseSpeed, params.smokeDensity, params.steps], 40);
        data.set([params.intensity, params.jitter ? 1 : 0, this.fires.length, this.emberCount], 44);
        data.set([...camRight, width], 48);
        data.set([...camUp, height], 52);

        sorted.forEach((fire, i) => {
            const o = 56 + i * 16;
            data.set([...fire.position, fire.radius], o);
            data.set([fire.height, fire.smokeHeight, fire.intensity * (0.92 + 0.08 * (fire.flicker - 0.82) / 0.18), fire.seed], o + 4);
            data.set([...fire.boxMin, 0], o + 8);
            data.set([...fire.boxMax, 0], o + 12);
        });

        this.device.queue.writeBuffer(this.sceneBuffer, 0, data);
    }

    // ember simulation; record before the render passes
    compute(commandEncoder) {
        if(!this.params.embers || this.fires.length === 0) {
            return;
        }
        const computePass = commandEncoder.beginComputePass();
        computePass.setPipeline(this.emberSimPipeline);
        computePass.setBindGroup(0, this.emberSimBindGroup);
        computePass.dispatchWorkgroups(Math.ceil(this.emberCount / 64));
        computePass.end();
    }

    // draw into a pass whose depth attachment is read-only (depthReadOnly: true)
    draw(renderPassEncoder) {
        if(this.fires.length === 0 || !this.volumeBindGroup1) {
            return;
        }

        renderPassEncoder.setPipeline(this.volumePipeline);
        renderPassEncoder.setVertexBuffer(0, this.cubeBuffer);
        renderPassEncoder.setBindGroup(0, this.volumeBindGroup0);
        renderPassEncoder.setBindGroup(1, this.volumeBindGroup1);
        renderPassEncoder.draw(36, this.fires.length);

        if(this.params.embers) {
            renderPassEncoder.setPipeline(this.emberRenderPipeline);
            renderPassEncoder.setBindGroup(0, this.emberRenderBindGroup);
            renderPassEncoder.draw(6, this.emberCount);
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
        this.cubeBuffer?.destroy();
        this.sceneBuffer?.destroy();
        this.emberBuffer?.destroy();
        this.fires = [];
    }
}
