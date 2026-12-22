// =====================================================================================
// HDRPostProcess: HDR scene target + bloom + filmic tone mapping (reusable module)
//
//  scene (rgba16float) -> bright pass (half res) -> separable Gaussian blur x2
//                      -> composite: bloom, exposure, ACES, night grade, vignette, grain
//
// Host usage (see Canvas.js):
//   postProcess = new HDRPostProcess(device, canvasFormat);
//   on resize   : postProcess.resize(width, height);
//   every frame : render the scene into postProcess.sceneView (format HDR_FORMAT)
//                 postProcess.render(commandEncoder, context.getCurrentTexture().createView(), time);
// =====================================================================================

const HDR_FORMAT = "rgba16float";

const POST_FULLSCREEN_WGSL = `
    struct VertexOutput {
        @builtin(position) position: vec4<f32>,
        @location(0) uv: vec2<f32>,
    };

    // one triangle covering the whole screen
    @vertex fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
        var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
        let p = positions[vertexIndex];
        var output: VertexOutput;
        output.position = vec4<f32>(p, 0.0, 1.0);
        output.uv = vec2<f32>(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
        return output;
    }

    struct PostUniforms {
        params0: vec4<f32>,     // exposure, bloomStrength, bloomThreshold, time
        params1: vec4<f32>,     // bloomEnabled, grain, vignette, unused
    };
`;

// keep only the bright parts (flames, embers), downsampled to half resolution
const POST_BRIGHT_WGSL = POST_FULLSCREEN_WGSL + `
    @group(0) @binding(0) var sourceTexture: texture_2d<f32>;
    @group(0) @binding(1) var linearSampler: sampler;
    @group(0) @binding(2) var<uniform> post: PostUniforms;

    @fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
        let texel = 1.0 / vec2<f32>(textureDimensions(sourceTexture));
        var c = textureSample(sourceTexture, linearSampler, input.uv + texel * vec2<f32>(-1.0, -1.0)).rgb;
        c += textureSample(sourceTexture, linearSampler, input.uv + texel * vec2<f32>( 1.0, -1.0)).rgb;
        c += textureSample(sourceTexture, linearSampler, input.uv + texel * vec2<f32>(-1.0,  1.0)).rgb;
        c += textureSample(sourceTexture, linearSampler, input.uv + texel * vec2<f32>( 1.0,  1.0)).rgb;
        c *= 0.25;

        let threshold = post.params0.z;
        let brightness = max(c.r, max(c.g, c.b));
        return vec4<f32>(c * smoothstep(threshold * 0.6, threshold * 1.6, brightness), 1.0);
    }
`;

// 9 tap Gaussian using 5 linear samples, direction from uniform
const POST_BLUR_WGSL = POST_FULLSCREEN_WGSL + `
    struct BlurUniforms {
        direction: vec4<f32>,   // xy = blur direction in texels
    };

    @group(0) @binding(0) var sourceTexture: texture_2d<f32>;
    @group(0) @binding(1) var linearSampler: sampler;
    @group(0) @binding(2) var<uniform> blur: BlurUniforms;

    @fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
        let texel = 1.0 / vec2<f32>(textureDimensions(sourceTexture));
        let dir = blur.direction.xy * texel;
        var c = textureSample(sourceTexture, linearSampler, input.uv).rgb * 0.2270270270;
        c += textureSample(sourceTexture, linearSampler, input.uv + dir * 1.3846153846).rgb * 0.3162162162;
        c += textureSample(sourceTexture, linearSampler, input.uv - dir * 1.3846153846).rgb * 0.3162162162;
        c += textureSample(sourceTexture, linearSampler, input.uv + dir * 3.2307692308).rgb * 0.0702702703;
        c += textureSample(sourceTexture, linearSampler, input.uv - dir * 3.2307692308).rgb * 0.0702702703;
        return vec4<f32>(c, 1.0);
    }
`;

const POST_COMPOSITE_WGSL = POST_FULLSCREEN_WGSL + `
    @group(0) @binding(0) var sceneTexture: texture_2d<f32>;
    @group(0) @binding(1) var linearSampler: sampler;
    @group(0) @binding(2) var bloomTexture: texture_2d<f32>;
    @group(0) @binding(3) var<uniform> post: PostUniforms;

    // ACES filmic curve (Narkowicz fit)
    fn aces(x: vec3<f32>) -> vec3<f32> {
        return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3<f32>(0.0), vec3<f32>(1.0));
    }

    fn hash12(p: vec2<f32>) -> f32 {
        var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z);
    }

    @fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
        var c = textureSample(sceneTexture, linearSampler, input.uv).rgb;
        let bloom = textureSample(bloomTexture, linearSampler, input.uv).rgb;
        if(post.params1.x > 0.5) {
            c += bloom * post.params0.y;
        }

        c = aces(c * post.params0.x);

        // night grade: cold blue shadows, warm fire-lit highlights
        let luminance = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
        let shadowTint = mix(vec3<f32>(0.80, 0.92, 1.15), vec3<f32>(1.0), smoothstep(0.0, 0.3, luminance));
        c *= shadowTint;

        // vignette
        let v = input.uv - 0.5;
        c *= clamp(1.0 - dot(v, v) * post.params1.z, 0.0, 1.0);

        // linear -> sRGB (canvas format is not *-srgb)
        c = pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2));

        // film grain (changes every frame), added after gamma so it stays subtle in the darks
        let grain = hash12(input.position.xy + fract(post.params0.w * 13.7) * 431.0) - 0.5;
        c += grain * post.params1.y;

        return vec4<f32>(c, 1.0);
    }
`;

class HDRPostProcess {

    static DEFAULTS = {
        exposure: 1.0,
        bloomStrength: 0.7,
        bloomThreshold: 1.0,
        bloom: true,
        grain: 0.025,
        vignette: 1.1,
    };

    constructor(_device, _canvasFormat) {
        this.device = _device;
        this.params = { ...HDRPostProcess.DEFAULTS };
        this.postData = new Float32Array(8);

        const device = _device;

        this.sampler = device.createSampler({
            magFilter: "linear",
            minFilter: "linear",
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge",
        });

        this.postBuffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

        // blur directions: 2 iterations (H, V), second one twice as wide
        this.blurBuffers = [[1, 0], [0, 1], [2, 0], [0, 2]].map(dir => {
            const buffer = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            device.queue.writeBuffer(buffer, 0, new Float32Array([dir[0], dir[1], 0, 0]));
            return buffer;
        });

        const createPipeline = (code, format) => {
            const module = device.createShaderModule({ code: code });
            return device.createRenderPipeline({
                layout: "auto",
                vertex: { module: module, entryPoint: "vs_main" },
                fragment: { module: module, entryPoint: "fs_main", targets: [{ format: format }] },
                primitive: { topology: "triangle-list" },
            });
        };

        this.brightPipeline = createPipeline(POST_BRIGHT_WGSL, HDR_FORMAT);
        this.blurPipeline = createPipeline(POST_BLUR_WGSL, HDR_FORMAT);
        this.compositePipeline = createPipeline(POST_COMPOSITE_WGSL, _canvasFormat);

        console.log("HDRPostProcess: Pipelines Created Successfully!!..");
    }

    resize(width, height) {
        const device = this.device;

        this.sceneTexture?.destroy();
        this.bloomTextureA?.destroy();
        this.bloomTextureB?.destroy();

        const createTarget = (w, h) => device.createTexture({
            size: [Math.max(1, w), Math.max(1, h)],
            format: HDR_FORMAT,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });

        this.sceneTexture = createTarget(width, height);
        this.bloomTextureA = createTarget(Math.floor(width / 2), Math.floor(height / 2));
        this.bloomTextureB = createTarget(Math.floor(width / 2), Math.floor(height / 2));

        this.sceneView = this.sceneTexture.createView();
        this.bloomViewA = this.bloomTextureA.createView();
        this.bloomViewB = this.bloomTextureB.createView();

        const bindGroup = (pipeline, entries) => device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: entries.map((resource, binding) => ({ binding, resource })),
        });

        this.brightBindGroup = bindGroup(this.brightPipeline, [this.sceneView, this.sampler, { buffer: this.postBuffer }]);
        // A -> B (horizontal), B -> A (vertical), twice
        this.blurBindGroups = this.blurBuffers.map((buffer, i) =>
            bindGroup(this.blurPipeline, [i % 2 === 0 ? this.bloomViewA : this.bloomViewB, this.sampler, { buffer }]));
        this.compositeBindGroup = bindGroup(this.compositePipeline,
            [this.sceneView, this.sampler, this.bloomViewA, { buffer: this.postBuffer }]);
    }

    render(commandEncoder, outputView, time) {
        const p = this.params;
        this.postData.set([p.exposure, p.bloomStrength, p.bloomThreshold, time, p.bloom ? 1 : 0, p.grain, p.vignette, 0]);
        this.device.queue.writeBuffer(this.postBuffer, 0, this.postData);

        const fullscreenPass = (view, pipeline, bindGroup) => {
            const pass = commandEncoder.beginRenderPass({
                colorAttachments: [{ view: view, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: "clear", storeOp: "store" }],
            });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.draw(3);
            pass.end();
        };

        if(p.bloom) {
            fullscreenPass(this.bloomViewA, this.brightPipeline, this.brightBindGroup);
            this.blurBindGroups.forEach((bindGroup, i) =>
                fullscreenPass(i % 2 === 0 ? this.bloomViewB : this.bloomViewA, this.blurPipeline, bindGroup));
        }

        fullscreenPass(outputView, this.compositePipeline, this.compositeBindGroup);
    }

    destroy() {
        this.sceneTexture?.destroy();
        this.bloomTextureA?.destroy();
        this.bloomTextureB?.destroy();
        this.postBuffer?.destroy();
        this.blurBuffers?.forEach(buffer => buffer.destroy());
    }
}
