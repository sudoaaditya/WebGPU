// Global Vartiables
var canvas_vf = null;
var bFullScreen_vf = false;
var canvasOriginalWidth_vf;
var canvasOriginalHeight_vf;

//WebGPU related
let device_vf = null;
let context_vf = null;
let queue_vf = null;
let canvasFormat_vf = null;
let animationFrameId_vf = null;
let perspectiveProjectionMatrix_vf = null;
let depthTexture_vf = null;
let depthTextureView_vf = null;

// Fire + Post Processing modules (Fire.js, PostProcess.js)
let fireSystem_vf = null;
let postProcess_vf = null;

// Night sky / fog colour (HDR, linear)
const SKY_COLOR_vf = { r: 0.010, g: 0.012, b: 0.020, a: 1.0 };

// Ground: stand-in for the host scene (the 1917 town), lit by the fires
let buffer_groundPosition_vf = null;
let renderPipeline_ground_vf = null;
let buffer_groundUniform_vf = null;
let bindingGroup_groundUniform_vf = null;

// Ground uniform data (must match GroundUniforms struct in WGSL, 336 bytes)
// [0..15]   viewProjMatrix
// [16..19]  cameraPos   (xyz, w = light count)
// [20..51]  lightPos    (8 x vec4)
// [52..83]  lightColor  (8 x vec4)
const MAX_LIGHTS_vf = 8;
const GROUND_UNIFORM_FLOATS_vf = 20 + MAX_LIGHTS_vf * 8;
const groundUniformData_vf = new Float32Array(GROUND_UNIFORM_FLOATS_vf);
const GROUND_HALF_SIZE_vf = 200.0;                  // edge stays hidden in the fog at every zoom

// Orbit Camera (mouse drag to rotate, wheel to zoom)
const CAMERA_DEFAULTS_vf = { yaw: -25.0, pitch: 10.0, distance: 26.0, target: [0.0, 4.0, 0.0] };
const CAMERA_MIN_HEIGHT_vf = 0.5;
let cameraYaw_vf = CAMERA_DEFAULTS_vf.yaw;            // degrees
let cameraPitch_vf = CAMERA_DEFAULTS_vf.pitch;        // degrees, see clampCamera_vf()
let cameraDistance_vf = CAMERA_DEFAULTS_vf.distance;
let bMouseDragging_vf = false;
let lastMouseX_vf = 0;
let lastMouseY_vf = 0;

// Animation
let elapsedTime_vf = 0.0;                          // seconds since start
const startTime_vf = performance.now();

// Animation related
//requestAnimationFrame_vf for rendering!.
var requestAnimationFrame_vf = window.requestAnimationFrame || window.webkitRequestAnimationFrame ||
                            window.msRequestAnimationFrame || window.mozRequestAnimationFrame ||
                            window.oRequestAnimationFrame || null;

// TO Cancel rendering if needed in bacground processsing!
var cancelAnimationFrame_vf = window.cancelAnimationFrame || window.webkitCancelAnimationFrame ||
                            window.webkitCancelRequestAnimationFrame || window.mozCancelAnimationFrame ||
                            window.mozCancelRequestAnimationFrame || window.oCancelRequestAnimationFrame ||
                            window.oCancelAnimationFrame || window.CancelRequestAnimationFrame ||
                            window.msCancelAnimationFrame || null;

// Onload function
const main_vf = async () => {

    console.log("WebGPU Volumetric Fire!!..");
    //get canvas element
    canvas_vf = document.getElementById("AMC_vf");
    if(!canvas_vf){
        console.log("Failed to Obtain Canvas!");
    }
    else {
        console.log("Canvas Obtained Successfully!!..");
    }

    canvasOriginalWidth_vf = canvas_vf.width;
    canvasOriginalHeight_vf = canvas_vf.height;

    //Register Event Handler Callback to the window!.
    window.addEventListener("keydown", onKeyDown_vf, false);
    window.addEventListener("click", onMouseClick_vf, false);
    window.addEventListener("resize", resize_vf, false);

    // Orbit Camera
    canvas_vf.addEventListener("mousedown", onMouseDown_vf, false);
    window.addEventListener("mousemove", onMouseMove_vf, false);
    window.addEventListener("mouseup", onMouseUp_vf, false);
    canvas_vf.addEventListener("wheel", onMouseWheel_vf, { passive: false });

    // Best practice for WebGPU during fullscreen
    document.addEventListener("fullscreenchange", onFullScreenChange_vf, false);
    document.addEventListener("webkitfullscreenchange", onFullScreenChange_vf, false);

    // Initialize WebGPU
    // Get GPU Interface
    const gpu = navigator.gpu;
    if(!gpu){
        console.log("WebGPU is not supported in this browser!");
        throw Error("WebGPU is not supported in this browser!");
    }
    else {
        console.log("WebGPU is supported in this browser!");
    }

    // Get GPUAdapter object from GPU interface
    const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    if(!adapter){
        console.log("Failed to get GPU Adapter!");
        throw Error("Failed to get GPU Adapter!");
    }
    else {
        console.log("GPU Adapter Obtained Successfully!!..");
    }

    // Get GPUDevice object from GPUAdapter object
    device_vf = await adapter.requestDevice();
    if(!device_vf){
        console.log("Failed to get GPU Device!");
        throw Error("Failed to get GPU Device!");
    }
    else {
        console.log("GPU Device Obtained Successfully!!..");
    }

    // as browsers can be on mobile devices device may get lost maybe due to reset, switch, switchoff, disconnect, ect.
    // in such cases, we may not have capturable error, so register one generic handler for uncaptured error with device
    device_vf.addEventListener("uncapturederror", onUnCapturedError_vf);
    device_vf.lost.then(onDeviceLost_vf);

    // Call Stub Functions
    await initialize_vf();

    resize_vf();
    updateHud_vf();
    display_vf();
}

// Functions
const onUnCapturedError_vf = (event) => {
    // Code
    console.log("Uncaptured Error Occured:", event.error.message);
}

const onDeviceLost_vf = (info) => {
    // Code
    console.warn("Device Lost Reason:", info.reason, "Message:", info.message);
    device_vf = null;
    queue_vf = null;
    perspectiveProjectionMatrix_vf = null;
    depthTexture_vf = null;
    depthTextureView_vf = null;

    fireSystem_vf = null;
    postProcess_vf = null;

    buffer_groundPosition_vf = null;
    renderPipeline_ground_vf = null;
    buffer_groundUniform_vf = null;
    bindingGroup_groundUniform_vf = null;
}

const toggleFullScreen_vf = () => {
    //Code
    var fullScreenElement = document.fullscreenElement || document.webkitFullScreenElement ||
                            document.mozFullScreenElement || document.msFullscreenElement || null;

    // fullscreen the container, not the canvas, so the HUD stays visible
    const container = document.getElementById("container_vf");

    if(fullScreenElement == null) {
        if(container.requestFullscreen){
            container.requestFullscreen();
        }
        else if(container.mozRequestFullScreen) {
            container.mozRequestFullScreen();
        }
        else if(container.webkitRequestFullscreen) {
            container.webkitRequestFullscreen();
        }
        else if(container.msRequestFullscreen) {
            container.msRequestFullscreen();
        }

        //In webGL we initialized bFullScreen_vf here not thinking about async operations
        // but in WebGPU, considering async cross browser compatibility we will do this in onFullScreenChange_vf event handler
    }
    else {
        if(document.exitFullscreen) {
            document.exitFullscreen();
        }
        else if(document.mozCancelFullScreen) {
            document.mozCancelFullScreen();
        }
        else if(document.webkitExitFullscreen) {
            document.webkitExitFullscreen();
        }
        else if(document.msExitFullscreen) {
            document.msExitFullscreen();
        }

        //In webGL we initialized bFullScreen_vf here not thinking about async operations
        // but in WebGPU, considering async cross browser compatibility we will do this in onFullScreenChange_vf event handler
    }
}

// Event Handlers
const onFullScreenChange_vf = () => {
    // Code
    var fullScreenElement = document.fullscreenElement || document.webkitFullScreenElement ||
                            document.mozFullScreenElement || document.msFullscreenElement || null;

    if(fullScreenElement != null) {
        bFullScreen_vf = true;
        console.log("Window is in Fullscreen Mode!");
    }
    else {
        bFullScreen_vf = false;
        console.log("Window is in Normal Mode!");
    }

    // Resize the canvas to fit the window
    resize_vf();
}

// Initialize
const initialize_vf = async () => {
    // Code!

    // Get Queue from Device
    // Remember: getting queue from device is always synchronous
    queue_vf = device_vf.queue;

    console.log("WebGPU Queue Obtained Successfully!!..");

    // Get WebGPU context from canvas element
    context_vf = canvas_vf.getContext("webgpu");
    if(!context_vf){
        console.log("Failed to get WebGPU Context!");
        throw Error("Failed to get WebGPU Context!");
    }
    else {
        console.log("WebGPU Context Obtained Successfully!!..");
    }

    // Get preferred canvas format
    canvasFormat_vf = navigator.gpu.getPreferredCanvasFormat();

    //configure the canvas by using obtained format to become functionable and suit our needs
    const canvasConfiguration = {
        device: device_vf,
        format: canvasFormat_vf,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        alphaMode: "opaque"
    };
    context_vf.configure(canvasConfiguration);
    console.log("WebGPU Context Configured with Format:", canvasFormat_vf);

    // Post Processing: HDR target, bloom, tone mapping
    postProcess_vf = new HDRPostProcess_vf(device_vf, canvasFormat_vf);

    // Fire System: scene renders into HDR, depth32float so fire can read scene depth
    fireSystem_vf = new FireSystem_vf(device_vf, { colorFormat: HDR_FORMAT_vf, depthFormat: "depth32float" });
    fireSystem_vf.initialize();

    // A single large fire at the origin (call addFire again for more, up to 8)
    fireSystem_vf.addFire({ position: [ 0.0, 0.0,  0.0], radius: 2.2, height: 6.0, intensity: 1.0 });

    // Ground: opaque, drawn before the fire
    initializeGround_vf();

    // initialize perspective projection matrix to identity
    perspectiveProjectionMatrix_vf = mat4.create();
}

// Ground Plane: muddy rubble lit by the flickering fires, fading into night fog
const initializeGround_vf = () => {
    // Code!
    const groundUniformsStruct = `
        struct GroundUniforms {
            viewProjMatrix: mat4x4<f32>,
            cameraPos: vec4<f32>,                       // xyz, w = light count
            lightPos: array<vec4<f32>, ${MAX_LIGHTS_vf}>,
            lightColor: array<vec4<f32>, ${MAX_LIGHTS_vf}>,
        };

        struct VertexOutput {
            @builtin(position) position: vec4<f32>,
            @location(0) worldPos: vec3<f32>,
        };

        @group(0) @binding(0) var<uniform> groundUniforms: GroundUniforms;
    `;

    // Write vertex shader code in WGSL
    const vertexShaderSourceCode = groundUniformsStruct + `
        @vertex fn main(@location(0) pos: vec4<f32>) -> VertexOutput {
            var output: VertexOutput;
            output.position = groundUniforms.viewProjMatrix * pos;
            output.worldPos = pos.xyz; // ground model matrix is identity
            return output;
        }
    `;

    // Write fragment shader code in WGSL
    const fragmentShaderSourceCode = groundUniformsStruct + `
        fn hash12(p: vec2<f32>) -> f32 {
            var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
            p3 += dot(p3, p3.yzx + 33.33);
            return fract((p3.x + p3.y) * p3.z);
        }

        fn valueNoise(p: vec2<f32>) -> f32 {
            let i = floor(p);
            let f = fract(p);
            let u = f * f * (3.0 - 2.0 * f);
            return mix(mix(hash12(i), hash12(i + vec2<f32>(1.0, 0.0)), u.x),
                       mix(hash12(i + vec2<f32>(0.0, 1.0)), hash12(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
        }

        @fragment fn main(input: VertexOutput) -> @location(0) vec4<f32> {
            let p = input.worldPos;

            // dark mud and rubble
            let n = valueNoise(p.xz * 0.8) * 0.6 + valueNoise(p.xz * 3.1) * 0.4;
            let albedo = vec3<f32>(0.07, 0.06, 0.05) * mix(0.55, 1.2, n);

            // faint moonlit ambient + flickering fire lights
            var light = vec3<f32>(0.010, 0.013, 0.022);
            let lightCount = u32(groundUniforms.cameraPos.w);
            for(var i = 0u; i < lightCount; i++) {
                let toLight = groundUniforms.lightPos[i].xyz - p;
                let d2 = dot(toLight, toLight);
                let nDotL = max(toLight.y * inverseSqrt(d2), 0.0); // ground normal is +Y
                light += groundUniforms.lightColor[i].rgb * nDotL / (1.0 + d2);
            }

            var color = albedo * light;

            // night fog
            let fog = 1.0 - exp(-length(p - groundUniforms.cameraPos.xyz) * 0.025);
            color = mix(color, vec3<f32>(${SKY_COLOR_vf.r}, ${SKY_COLOR_vf.g}, ${SKY_COLOR_vf.b}), fog);

            return vec4<f32>(color, 1.0);
        }
    `;

    const vertexShaderModule = device_vf.createShaderModule({ code: vertexShaderSourceCode });
    const fragmentShaderModule = device_vf.createShaderModule({ code: fragmentShaderSourceCode });
    if(!vertexShaderModule || !fragmentShaderModule){
        console.log("Failed to create Ground Shader Modules!");
        throw Error("Failed to create Ground Shader Modules!");
    }
    else {
        console.log("Ground Shader Modules Created Successfully!!..");
    }

    // Ground quad at y = 0, CCW when seen from above
    const s = GROUND_HALF_SIZE_vf;
    const vertex_position = new Float32Array([
        -s, 0.0,  s, 1.0,
         s, 0.0,  s, 1.0,
         s, 0.0, -s, 1.0,

         s, 0.0, -s, 1.0,
        -s, 0.0, -s, 1.0,
        -s, 0.0,  s, 1.0,
    ]);

    // Create Position Buffer //! GPUBuffer
    buffer_groundPosition_vf = device_vf.createBuffer({
        size: vertex_position.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    if(!buffer_groundPosition_vf){
        console.log("Failed to create Ground Position Buffer!");
        throw Error("Failed to create Ground Position Buffer!");
    }
    queue_vf.writeBuffer(buffer_groundPosition_vf, 0, vertex_position, 0, vertex_position.length);

    // Uniform Plumbing!
    const bindGroupLayout = createBindGroupLayoutUniform_vf(0, GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, "uniform");

    const pipelineLayout = device_vf.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
    if(!pipelineLayout){
        console.log("Failed to create Ground Pipeline Layout!");
        throw Error("Failed to create Ground Pipeline Layout!");
    }

    const groundUniformSize = GROUND_UNIFORM_FLOATS_vf * 4; // 84 floats * 4 bytes = 336 bytes
    buffer_groundUniform_vf = createUniformBuffer_vf(groundUniformSize, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    bindingGroup_groundUniform_vf = createBindGroupForUniform_vf(buffer_groundUniform_vf, 0, groundUniformSize, 0, bindGroupLayout);

    // create render pipeline from descriptor //! GPURenderPipeline
    renderPipeline_ground_vf = device_vf.createRenderPipeline({
        layout: pipelineLayout,
        vertex: {
            module: vertexShaderModule,
            entryPoint: "main",
            buffers: [{
                attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }],
                arrayStride: 4 * 4,
                stepMode: "vertex",
            }],
        },
        fragment: {
            module: fragmentShaderModule,
            entryPoint: "main",
            targets: [{ format: HDR_FORMAT_vf }], // opaque, no blending
        },
        primitive: {
            frontFace: "ccw",
            cullMode: "none",
            topology: "triangle-list",
        },
        depthStencil: {
            format: "depth32float",
            depthWriteEnabled: true, // opaque: fire reads this depth to stop its rays
            depthCompare: "less",
        },
    });
    if(!renderPipeline_ground_vf){
        console.log("Failed to create Ground Render Pipeline!");
        throw Error("Failed to create Ground Render Pipeline!");
    }
    else {
        console.log("Ground Render Pipeline Created Successfully!!..");
    }
}

// UDF
const createBindGroupLayoutUniform_vf = (_bindingIndex, _shaderStageVisibility, _uniformType) => {
    // Uniform Plumbing!
    // create bind group layout entry for mvp uniform buffer //! GPUBindGroupLayoutEntry
    const bindGroupLayoutEntry = {
        binding: _bindingIndex, // this matches the @binding(0) in the shader code
        visibility: _shaderStageVisibility, // this uniform is used in the vertex shader
        buffer: {
            type: _uniformType, // this is a uniform buffer
        },
    };

    // create bind group layout descriptor //! GPUBindGroupLayoutDescriptor
    const bindGroupLayoutDescriptor = {
        entries: [bindGroupLayoutEntry],
    };

    // create bind group layout from descriptor //! GPUBindGroupLayout
    const bindGroupLayout = device_vf.createBindGroupLayout(bindGroupLayoutDescriptor);
    if(!bindGroupLayout){
        console.log("Failed to create Bind Group Layout!");
        throw Error("Failed to create Bind Group Layout!");
    }
    else {
        console.log("Bind Group Layout Created Successfully!!..");
    }

    return bindGroupLayout;
}

const createUniformBuffer_vf = (_uniformBufferSize, _uniformBufferUsage) => {
    // create uniform buffer descriptor //! GPUBufferDescriptor
    const bufferDescriptor = {
        size: _uniformBufferSize,
        usage: _uniformBufferUsage,
    };

    // create uniform buffer from descriptor //! GPUBuffer
    const uniformBuffer = device_vf.createBuffer(bufferDescriptor);
    if(!uniformBuffer){
        console.log("Failed to create Uniform Buffer!");
        throw Error("Failed to create Uniform Buffer!");
    }
    else {
        console.log("Uniform Buffer Created Successfully!!..");
    }

    return uniformBuffer;
}

const createBindGroupForUniform_vf = (_uniformBuffer, _uniformBufferOffset, _uniformBufferSize, _bindingIndex, _bindGroupLayout) => {
    // create buffer binding for mvp uniform buffer //! GPUBufferBinding
    const bufferBinding = {
        buffer: _uniformBuffer,
        offset: _uniformBufferOffset,
        size: _uniformBufferSize,
    };

    // create bind group entry for mvp uniform buffer //! GPUBindGroupEntry
    const bindGroupEntry = {
        binding: _bindingIndex, // this matches the @group(0) in the shader code
        resource: bufferBinding,
    };

    // create bind group descriptor //! GPUBindGroupDescriptor
    const bindGroupDescriptor = {
        layout: _bindGroupLayout,
        entries: [bindGroupEntry],
    };

    // create bind group from descriptor //! GPUBindGroup
    const bindGroup = device_vf.createBindGroup(bindGroupDescriptor);
    if(!bindGroup){
        console.log("Failed to create Bind Group!");
        throw Error("Failed to create Bind Group!");
    }
    else {
        console.log("Bind Group Created Successfully!!..");
    }

    return bindGroup;
}

// WebGPU clip space depth is [0, 1] (gl-matrix 2.3's mat4.perspective is OpenGL's [-1, 1])
const perspectiveZO_vf = (out, fovy, aspect, near, far) => {
    const f = 1.0 / Math.tan(fovy / 2.0);
    out.fill(0);
    out[0] = f / aspect;
    out[5] = f;
    out[10] = far / (near - far);
    out[11] = -1.0;
    out[14] = (far * near) / (near - far);
    return out;
}

const resize_vf = () => {
    // window may fire resize before initialize() has finished
    if(perspectiveProjectionMatrix_vf === null) {
        return;
    }

    if(bFullScreen_vf === true) {
        canvas_vf.width = window.innerWidth;
        canvas_vf.height = window.innerHeight;
    }
    else {
        canvas_vf.width = canvasOriginalWidth_vf;
        canvas_vf.height = canvasOriginalHeight_vf;
    }

    if(device_vf !== null) {
        if(depthTexture_vf !== null) {
            depthTexture_vf.destroy();
            depthTexture_vf = null;
        }

        // Depth Texture: also sampled by the fire to stop rays at opaque geometry
        const depthTextureDescriptor = {
            size: [canvas_vf.width, canvas_vf.height],
            dimension: "2d",
            format: "depth32float",
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        };

        depthTexture_vf = device_vf.createTexture(depthTextureDescriptor);
        if(!depthTexture_vf){
            console.log("Failed to create Depth Texture!");
            throw Error("Failed to create Depth Texture!");
        }
        depthTextureView_vf = depthTexture_vf.createView();

        fireSystem_vf.setDepthTexture(depthTexture_vf);
        postProcess_vf.resize(canvas_vf.width, canvas_vf.height);
    }

    // Update Perspective Projection Matrix
    const aspectRatio = parseFloat(canvas_vf.width) / parseFloat(canvas_vf.height);
    perspectiveZO_vf(perspectiveProjectionMatrix_vf, degToRad_vf(45.0), aspectRatio, 0.1, 300.0);
}

const display_vf = () => {
    //Code
    // Device maybe lost, initialize maybe not done
    if(device_vf === null){
        return;
    }

    // Transformations
    // Orbit camera view matrix, looking at the camera target
    const viewMatrix = mat4.create();
    mat4.translate(viewMatrix, viewMatrix, [0.0, 0.0, -cameraDistance_vf]);
    mat4.rotateX(viewMatrix, viewMatrix, degToRad_vf(cameraPitch_vf));
    mat4.rotateY(viewMatrix, viewMatrix, degToRad_vf(cameraYaw_vf));
    mat4.translate(viewMatrix, viewMatrix, CAMERA_DEFAULTS_vf.target.map(v => -v));

    const viewProjMatrix = mat4.create();
    mat4.multiply(viewProjMatrix, perspectiveProjectionMatrix_vf, viewMatrix);

    const inverseViewMatrix = mat4.create();
    mat4.invert(inverseViewMatrix, viewMatrix);
    const cameraPosition = [inverseViewMatrix[12], inverseViewMatrix[13], inverseViewMatrix[14]];

    // Fire: animation, uniforms
    fireSystem_vf.update(elapsedTime_vf, viewMatrix, perspectiveProjectionMatrix_vf);

    // Ground Uniforms: lit by the fire lights
    const lights = fireSystem_vf.getLights().slice(0, MAX_LIGHTS_vf);
    groundUniformData_vf.fill(0);
    groundUniformData_vf.set(viewProjMatrix, 0);
    groundUniformData_vf.set([...cameraPosition, lights.length], 16);
    lights.forEach((light, i) => {
        groundUniformData_vf.set(light.position, 20 + i * 4);
        groundUniformData_vf.set(light.color, 20 + MAX_LIGHTS_vf * 4 + i * 4);
    });
    queue_vf.writeBuffer(buffer_groundUniform_vf, 0, groundUniformData_vf, 0, groundUniformData_vf.length);

    // Get Command Encoder from Device, due to async nature of WebGPU,
    // we will get command encoder in display function, not in initialize function
    const commandEncoder = device_vf.createCommandEncoder();
    if(!commandEncoder){
        console.log("Failed to get Command Encoder!");
        throw Error("Failed to get Command Encoder!");
    }

    // 1. Opaque Pass: scene into HDR target, writes depth
    const opaquePassEncoder = commandEncoder.beginRenderPass({
        colorAttachments: [{
            view: postProcess_vf.sceneView,
            clearValue: SKY_COLOR_vf,
            loadOp: "clear",
            storeOp: "store",
        }],
        depthStencilAttachment: {
            view: depthTextureView_vf,
            depthClearValue: 1.0,
            depthLoadOp: "clear",
            depthStoreOp: "store",
        },
    });
    opaquePassEncoder.setViewport(0, 0, canvas_vf.width, canvas_vf.height, 0, 1);
    opaquePassEncoder.setScissorRect(0, 0, canvas_vf.width, canvas_vf.height);

    opaquePassEncoder.setPipeline(renderPipeline_ground_vf);
    opaquePassEncoder.setVertexBuffer(0, buffer_groundPosition_vf);
    opaquePassEncoder.setBindGroup(0, bindingGroup_groundUniform_vf);
    opaquePassEncoder.draw(6);
    opaquePassEncoder.end();

    // 2. Transparent Pass: ray march the fire over the scene; depth is read only so the fire can also sample it
    const transparentPassEncoder = commandEncoder.beginRenderPass({
        colorAttachments: [{
            view: postProcess_vf.sceneView,
            loadOp: "load",
            storeOp: "store",
        }],
        depthStencilAttachment: {
            view: depthTextureView_vf,
            depthReadOnly: true,
        },
    });
    transparentPassEncoder.setViewport(0, 0, canvas_vf.width, canvas_vf.height, 0, 1);
    transparentPassEncoder.setScissorRect(0, 0, canvas_vf.width, canvas_vf.height);
    fireSystem_vf.draw(transparentPassEncoder);
    transparentPassEncoder.end();

    // 3. Post Processing: bloom + tone mapping into the canvas
    postProcess_vf.render(commandEncoder, context_vf.getCurrentTexture().createView());

    // Finish Command Encoder and submit Command Buffer to Queue for execution
    queue_vf.submit([commandEncoder.finish()]);

    // Update Animation
    update_vf();

    // Animation Loop
    animationFrameId_vf = requestAnimationFrame_vf(display_vf);
}

const update_vf = () =>{
    // Code!
    elapsedTime_vf = (performance.now() - startTime_vf) / 1000.0;
}

const uninitialize_vf = () => {
    // Code!
    // Use Animation Frame Id to cancel rendering if needed in background processing!
    if(animationFrameId_vf){
        cancelAnimationFrame_vf(animationFrameId_vf);
        animationFrameId_vf = null;
    }

    // Cleanup Modules
    if(fireSystem_vf){
        fireSystem_vf.destroy();
        fireSystem_vf = null;
    }

    if(postProcess_vf){
        postProcess_vf.destroy();
        postProcess_vf = null;
    }

    if(depthTexture_vf){
        depthTexture_vf.destroy();
        depthTexture_vf = null;
        depthTextureView_vf = null;
    }

    // Cleanup Resources
    if(context_vf){
        context_vf.unconfigure();
        context_vf = null;
    }

    // Cleanup Device
    if(device_vf){
        device_vf.destroy();
        device_vf = null;
        queue_vf = null;
        buffer_groundPosition_vf = null;
        renderPipeline_ground_vf = null;
        buffer_groundUniform_vf = null;
        bindingGroup_groundUniform_vf = null;
    }

    perspectiveProjectionMatrix_vf = null;

    console.log("WebGPU Resources Uninitialized!");
}

const onKeyDown_vf = (event) => {
    // Code!
    if(!fireSystem_vf || !postProcess_vf) {
        return;
    }
    const fireParams = fireSystem_vf.params;
    const postParams = postProcess_vf.params;

    switch(event.key) {

        case "Escape":
            uninitialize_vf();
            window.close(); // this may not work in all browsers
            return;

        case "f":
        case "F":
            toggleFullScreen_vf();
            break;

        // Fire Controls
        case "ArrowUp":
            fireParams.magnitude = clamp_vf(fireParams.magnitude + 0.1, 0.0, 3.0);
            break;

        case "ArrowDown":
            fireParams.magnitude = clamp_vf(fireParams.magnitude - 0.1, 0.0, 3.0);
            break;

        case "ArrowRight":
            fireParams.windStrength = clamp_vf(fireParams.windStrength + 0.2, 0.0, 4.0);
            break;

        case "ArrowLeft":
            fireParams.windStrength = clamp_vf(fireParams.windStrength - 0.2, 0.0, 4.0);
            break;

        case "1":
            fireParams.steps = 32;
            break;

        case "2":
            fireParams.steps = 64;
            break;

        case "3":
            fireParams.steps = 96;
            break;

        case "+":
        case "=":
            fireParams.intensity = clamp_vf(fireParams.intensity + 0.1, 0.1, 3.0);
            break;

        case "-":
        case "_":
            fireParams.intensity = clamp_vf(fireParams.intensity - 0.1, 0.1, 3.0);
            break;

        case "b":
        case "B":
            postParams.bloom = !postParams.bloom;
            break;

        case "r":
        case "R":
            fireSystem_vf.params = { ...FireSystem_vf.DEFAULTS };
            postProcess_vf.params = { ...HDRPostProcess_vf.DEFAULTS };
            cameraYaw_vf = CAMERA_DEFAULTS_vf.yaw;
            cameraPitch_vf = CAMERA_DEFAULTS_vf.pitch;
            cameraDistance_vf = CAMERA_DEFAULTS_vf.distance;
            break;

        default:
            return; // nothing changed, no need to refresh HUD
    }

    // keep arrow keys from scrolling the page
    if(event.key.startsWith("Arrow")) {
        event.preventDefault();
    }

    updateHud_vf();
}

const onMouseClick_vf = (event) => {
    // Code!
}

// Orbit Camera
const onMouseDown_vf = (event) => {
    // Code!
    bMouseDragging_vf = true;
    lastMouseX_vf = event.clientX;
    lastMouseY_vf = event.clientY;
}

const onMouseMove_vf = (event) => {
    // Code!
    if(!bMouseDragging_vf) {
        return;
    }

    cameraYaw_vf += (event.clientX - lastMouseX_vf) * 0.4;
    cameraPitch_vf += (event.clientY - lastMouseY_vf) * 0.3;
    clampCamera_vf();
    lastMouseX_vf = event.clientX;
    lastMouseY_vf = event.clientY;
}

const onMouseUp_vf = (event) => {
    // Code!
    bMouseDragging_vf = false;
}

const onMouseWheel_vf = (event) => {
    // Code!
    event.preventDefault(); // don't scroll the page
    cameraDistance_vf = clamp_vf(cameraDistance_vf * (event.deltaY > 0 ? 1.1 : 0.9), 4.0, 80.0);
    clampCamera_vf(); // zooming out at a low angle would sink the camera into the ground
}

// Keep the camera above the ground at every zoom distance
const clampCamera_vf = () => {
    // Code!
    const sinLowest = (CAMERA_MIN_HEIGHT_vf - CAMERA_DEFAULTS_vf.target[1]) / cameraDistance_vf;
    const lowestPitch = Math.asin(Math.max(sinLowest, -1.0)) * 180.0 / Math.PI;
    cameraPitch_vf = clamp_vf(cameraPitch_vf, Math.max(lowestPitch, -30.0), 85.0);
}

// On-screen parameter display (HTML overlay)
const updateHud_vf = () => {
    // Code!
    const hud = document.getElementById("hud_vf");
    if(!hud || !fireSystem_vf || !postProcess_vf) {
        return;
    }
    const fireParams = fireSystem_vf.params;
    const postParams = postProcess_vf.params;

    hud.textContent =
        `Wildness  [Up/Dn]  : ${fireParams.magnitude.toFixed(1)}\n` +
        `Wind      [Lt/Rt]  : ${fireParams.windStrength.toFixed(1)}\n` +
        `Quality   [1/2/3]  : ${fireParams.steps} steps\n` +
        `Intensity [+/-]    : ${fireParams.intensity.toFixed(1)}\n` +
        `Bloom     [B]      : ${postParams.bloom ? "On" : "Off"}\n` +
        `Reset [R]  Fullscreen [F]  Orbit: drag / wheel`;
}

const clamp_vf = (value, minValue, maxValue) => {
    return Math.min(Math.max(value, minValue), maxValue);
}

const degToRad_vf = (degrees) => {
    return degrees * Math.PI / 180.0;
}
