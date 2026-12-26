// =====================================================================================
// HDRPostProcess_vf: HDR scene target + bloom + filmic tone mapping (reusable module)
//
//  scene (rgba16float) -> bright pass (half res) -> downsample chain -> upsample chain,
//                         adding every level: tight glow + wide haze
//                      -> composite: bloom, exposure, ACES, night grade, vignette, dither
//
// Host usage (see Canvas.js):
//   postProcess_vf = new HDRPostProcess_vf(device, canvasFormat_vf);
//   on resize   : postProcess_vf.resize(width, height);
//   every frame : render the scene into postProcess_vf.sceneView (format HDR_FORMAT_vf)
//                 postProcess_vf.render(commandEncoder, context.getCurrentTexture().createView());
// =====================================================================================

const HDR_FORMAT_vf = "rgba16float";
const BLOOM_LEVELS_vf = 6;                                 // half res down to 1/64: more levels = wider haze

const POST_FULLSCREEN_WGSL_vf = `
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
        params0: vec4<f32>,     // exposure, bloomStrength, bloomThreshold, unused
        params1: vec4<f32>,     // bloomEnabled, unused, vignette, unused
    };
`;

// keep only the bright parts (flames), downsampled to half resolution
const POST_BRIGHT_WGSL_vf = POST_FULLSCREEN_WGSL_vf + `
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

// halve the resolution: 4 bilinear taps = 16 texel average
const POST_DOWN_WGSL_vf = POST_FULLSCREEN_WGSL_vf + `
    @group(0) @binding(0) var sourceTexture: texture_2d<f32>;
    @group(0) @binding(1) var linearSampler: sampler;

    @fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
        let texel = 1.0 / vec2<f32>(textureDimensions(sourceTexture));
        var c = textureSample(sourceTexture, linearSampler, input.uv + texel * vec2<f32>(-1.0, -1.0)).rgb;
        c += textureSample(sourceTexture, linearSampler, input.uv + texel * vec2<f32>( 1.0, -1.0)).rgb;
        c += textureSample(sourceTexture, linearSampler, input.uv + texel * vec2<f32>(-1.0,  1.0)).rgb;
        c += textureSample(sourceTexture, linearSampler, input.uv + texel * vec2<f32>( 1.0,  1.0)).rgb;
        return vec4<f32>(c * 0.25, 1.0);
    }
`;

// double the resolution with a 3x3 tent filter, added onto the next larger level
const POST_UP_WGSL_vf = POST_FULLSCREEN_WGSL_vf + `
    @group(0) @binding(0) var sourceTexture: texture_2d<f32>;
    @group(0) @binding(1) var linearSampler: sampler;

    @fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
        let texel = 1.0 / vec2<f32>(textureDimensions(sourceTexture));
        var c = vec3<f32>(0.0);
        for(var y = -1; y <= 1; y++) {
            for(var x = -1; x <= 1; x++) {
                let weight = f32((2 - abs(x)) * (2 - abs(y))) / 16.0;
                c += textureSampleLevel(sourceTexture, linearSampler, input.uv + texel * vec2<f32>(f32(x), f32(y)), 0.0).rgb * weight;
            }
        }
        return vec4<f32>(c, 1.0);
    }
`;

const POST_COMPOSITE_WGSL_vf = POST_FULLSCREEN_WGSL_vf + `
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
            c += bloom * post.params0.y / ${BLOOM_LEVELS_vf}.0; // bloom is the sum of all levels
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

        // dither: +-half an 8 bit colour step, too small to see, but without it the
        // dark sky gradient breaks up into visible bands
        c += (hash12(input.position.xy) - 0.5) / 255.0;

        return vec4<f32>(c, 1.0);
    }
`;

class HDRPostProcess_vf {

    static DEFAULTS = {
        exposure: 1.0,
        bloomStrength: 0.7,
        bloomThreshold: 1.0,
        bloom: true,
        vignette: 1.1,
    };

    constructor(_device, _canvasFormat) {
        this.device = _device;
        this.params = { ...HDRPostProcess_vf.DEFAULTS };
        this.postData = new Float32Array(8);

        const device = _device;

        this.sampler = device.createSampler({
            magFilter: "linear",
            minFilter: "linear",
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge",
        });

        this.postBuffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

        const createPipeline = (code, format, blend) => {
            const module = device.createShaderModule({ code: code });
            return device.createRenderPipeline({
                layout: "auto",
                vertex: { module: module, entryPoint: "vs_main" },
                fragment: { module: module, entryPoint: "fs_main", targets: [{ format: format, blend: blend }] },
                primitive: { topology: "triangle-list" },
            });
        };

        this.brightPipeline = createPipeline(POST_BRIGHT_WGSL_vf, HDR_FORMAT_vf);
        this.downPipeline = createPipeline(POST_DOWN_WGSL_vf, HDR_FORMAT_vf);
        this.upPipeline = createPipeline(POST_UP_WGSL_vf, HDR_FORMAT_vf, {
            color: { srcFactor: "one", dstFactor: "one", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
        });
        this.compositePipeline = createPipeline(POST_COMPOSITE_WGSL_vf, _canvasFormat);

        console.log("HDRPostProcess: Pipelines Created Successfully!!..");
    }

    resize(width, height) {
        const device = this.device;

        this.sceneTexture?.destroy();
        this.bloomTextures?.forEach(texture => texture.destroy());

        const createTarget = (w, h) => device.createTexture({
            size: [Math.max(1, w), Math.max(1, h)],
            format: HDR_FORMAT_vf,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });

        this.sceneTexture = createTarget(width, height);
        this.bloomTextures = Array.from({ length: BLOOM_LEVELS_vf }, (_, i) =>
            createTarget(Math.floor(width / 2 ** (i + 1)), Math.floor(height / 2 ** (i + 1))));

        this.sceneView = this.sceneTexture.createView();
        this.bloomViews = this.bloomTextures.map(texture => texture.createView());

        const bindGroup = (pipeline, entries) => device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: entries.map((resource, binding) => ({ binding, resource })),
        });

        this.brightBindGroup = bindGroup(this.brightPipeline, [this.sceneView, this.sampler, { buffer: this.postBuffer }]);
        // each level as the source of a down / up pass
        this.downBindGroups = this.bloomViews.map(view => bindGroup(this.downPipeline, [view, this.sampler]));
        this.upBindGroups = this.bloomViews.map(view => bindGroup(this.upPipeline, [view, this.sampler]));
        this.compositeBindGroup = bindGroup(this.compositePipeline,
            [this.sceneView, this.sampler, this.bloomViews[0], { buffer: this.postBuffer }]);
    }

    render(commandEncoder, outputView) {
        const p = this.params;
        this.postData.set([p.exposure, p.bloomStrength, p.bloomThreshold, 0, p.bloom ? 1 : 0, 0, p.vignette, 0]);
        this.device.queue.writeBuffer(this.postBuffer, 0, this.postData);

        const fullscreenPass = (view, pipeline, bindGroup, loadOp = "clear") => {
            const pass = commandEncoder.beginRenderPass({
                colorAttachments: [{ view: view, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: loadOp, storeOp: "store" }],
            });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.draw(3);
            pass.end();
        };

        if(p.bloom) {
            fullscreenPass(this.bloomViews[0], this.brightPipeline, this.brightBindGroup);
            for(let i = 1; i < BLOOM_LEVELS_vf; i++) {
                fullscreenPass(this.bloomViews[i], this.downPipeline, this.downBindGroups[i - 1]);
            }
            for(let i = BLOOM_LEVELS_vf - 1; i > 0; i--) {
                fullscreenPass(this.bloomViews[i - 1], this.upPipeline, this.upBindGroups[i], "load");
            }
        }

        fullscreenPass(outputView, this.compositePipeline, this.compositeBindGroup);
    }

    destroy() {
        this.sceneTexture?.destroy();
        this.bloomTextures?.forEach(texture => texture.destroy());
        this.postBuffer?.destroy();
    }
}
