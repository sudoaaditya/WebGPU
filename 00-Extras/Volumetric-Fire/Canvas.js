// Global Vartiables
var canvas = null;
var bFullScreen = false;
var canvasOriginalWidth;
var canvasOriginalHeight;

//WebGPU related
let device = null;
let context = null;
let queue = null;
let canvasFormat = null;
let animationFrameId = null;
let perspectiveProjectionMatrix = null;
let depthTexture = null;
let depthTextureView = null;

// Fire + Post Processing modules (Fire.js, PostProcess.js)
let fireSystem = null;
let postProcess = null;

// Night sky / fog colour (HDR, linear)
const SKY_COLOR = { r: 0.010, g: 0.012, b: 0.020, a: 1.0 };

// Ground: stand-in for the host scene (the 1917 town), lit by the fires
let buffer_groundPosition = null;
let renderPipeline_ground = null;
let buffer_groundUniform = null;
let bindingGroup_groundUniform = null;

// Ground uniform data (must match GroundUniforms struct in WGSL, 336 bytes)
// [0..15]   viewProjMatrix
// [16..19]  cameraPos   (xyz, w = light count)
// [20..51]  lightPos    (8 x vec4)
// [52..83]  lightColor  (8 x vec4)
const MAX_LIGHTS = 8;
const GROUND_UNIFORM_FLOATS = 20 + MAX_LIGHTS * 8;
const groundUniformData = new Float32Array(GROUND_UNIFORM_FLOATS);
const GROUND_HALF_SIZE = 60.0;

// Orbit Camera (mouse drag to rotate, wheel to zoom)
const CAMERA_DEFAULTS = { yaw: -25.0, pitch: 10.0, distance: 26.0, target: [0.0, 4.0, 0.0] };
let cameraYaw = CAMERA_DEFAULTS.yaw;            // degrees
let cameraPitch = CAMERA_DEFAULTS.pitch;        // degrees, clamped so camera stays above ground
let cameraDistance = CAMERA_DEFAULTS.distance;
let bMouseDragging = false;
let lastMouseX = 0;
let lastMouseY = 0;

// Animation
let elapsedTime = 0.0;                          // seconds since start
let deltaTime = 0.0;
let lastFrameTime = performance.now();
const startTime = performance.now();

// Animation related
//requestAnimationFrame for rendering!.
var requestAnimationFrame = window.requestAnimationFrame || window.webkitRequestAnimationFrame ||
                            window.msRequestAnimationFrame || window.mozRequestAnimationFrame ||
                            window.oRequestAnimationFrame || null;

// TO Cancel rendering if needed in bacground processsing!
var cancelAnimationFrame = window.cancelAnimationFrame || window.webkitCancelAnimationFrame ||
                            window.webkitCancelRequestAnimationFrame || window.mozCancelAnimationFrame ||
                            window.mozCancelRequestAnimationFrame || window.oCancelRequestAnimationFrame ||
                            window.oCancelAnimationFrame || window.CancelRequestAnimationFrame ||
                            window.msCancelAnimationFrame || null;

// Onload function
const main = async () => {

    console.log("WebGPU Volumetric Fire!!..");
    //get canvas element
    canvas = document.getElementById("AMC");
    if(!canvas){
        console.log("Failed to Obtain Canvas!");
    }
    else {
        console.log("Canvas Obtained Successfully!!..");
    }

    canvasOriginalWidth = canvas.width;
    canvasOriginalHeight = canvas.height;

    //Register Event Handler Callback to the window!.
    window.addEventListener("keydown", onKeyDown, false);
    window.addEventListener("click", onMouseClick, false);
    window.addEventListener("resize", resize, false);

    // Orbit Camera
    canvas.addEventListener("mousedown", onMouseDown, false);
    window.addEventListener("mousemove", onMouseMove, false);
    window.addEventListener("mouseup", onMouseUp, false);
    canvas.addEventListener("wheel", onMouseWheel, { passive: false });

    // Best practice for WebGPU during fullscreen
    document.addEventListener("fullscreenchange", onFullScreenChange, false);
    document.addEventListener("webkitfullscreenchange", onFullScreenChange, false);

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
    device = await adapter.requestDevice();
    if(!device){
        console.log("Failed to get GPU Device!");
        throw Error("Failed to get GPU Device!");
    }
    else {
        console.log("GPU Device Obtained Successfully!!..");
    }

    // as browsers can be on mobile devices device may get lost maybe due to reset, switch, switchoff, disconnect, ect.
    // in such cases, we may not have capturable error, so register one generic handler for uncaptured error with device
    device.addEventListener("uncapturederror", onUnCapturedError);
    device.lost.then(onDeviceLost);

    // Call Stub Functions
    await initialize();

    resize();
    updateHud();
    display();
}

// Functions
const onUnCapturedError = (event) => {
    // Code
    console.log("Uncaptured Error Occured:", event.error.message);
}

const onDeviceLost = (info) => {
    // Code
    console.warn("Device Lost Reason:", info.reason, "Message:", info.message);
    device = null;
    queue = null;
    perspectiveProjectionMatrix = null;
    depthTexture = null;
    depthTextureView = null;

    fireSystem = null;
    postProcess = null;

    buffer_groundPosition = null;
    renderPipeline_ground = null;
    buffer_groundUniform = null;
    bindingGroup_groundUniform = null;
}

const toggleFullScreen = () => {
    //Code
    var fullScreenElement = document.fullscreenElement || document.webkitFullScreenElement ||
                            document.mozFullScreenElement || document.msFullscreenElement || null;

    if(fullScreenElement == null) {
        if(canvas.requestFullscreen){
            canvas.requestFullscreen();
        }
        else if(canvas.mozRequestFullScreen) {
            canvas.mozRequestFullScreen();
        }
        else if(canvas.webkitRequestFullscreen) {
            canvas.webkitRequestFullscreen();
        }
        else if(canvas.msRequestFullscreen) {
            canvas.msRequestFullscreen();
        }

        //In webGL we initialized bFullScreen here not thinking about async operations
        // but in WebGPU, considering async cross browser compatibility we will do this in onFullScreenChange event handler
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

        //In webGL we initialized bFullScreen here not thinking about async operations
        // but in WebGPU, considering async cross browser compatibility we will do this in onFullScreenChange event handler
    }
}

// Event Handlers
const onFullScreenChange = () => {
    // Code
    var fullScreenElement = document.fullscreenElement || document.webkitFullScreenElement ||
                            document.mozFullScreenElement || document.msFullscreenElement || null;

    if(fullScreenElement != null) {
        bFullScreen = true;
        console.log("Window is in Fullscreen Mode!");
    }
    else {
        bFullScreen = false;
        console.log("Window is in Normal Mode!");
    }

    // Resize the canvas to fit the window
    resize();
}

// Initialize
const initialize = async () => {
    // Code!

    // Get Queue from Device
    // Remember: getting queue from device is always synchronous
    queue = device.queue;

    console.log("WebGPU Queue Obtained Successfully!!..");

    // Get WebGPU context from canvas element
    context = canvas.getContext("webgpu");
    if(!context){
        console.log("Failed to get WebGPU Context!");
        throw Error("Failed to get WebGPU Context!");
    }
    else {
        console.log("WebGPU Context Obtained Successfully!!..");
    }

    // Get preferred canvas format
    canvasFormat = navigator.gpu.getPreferredCanvasFormat();

    //configure the canvas by using obtained format to become functionable and suit our needs
    const canvasConfiguration = {
        device: device,
        format: canvasFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        alphaMode: "opaque"
    };
    context.configure(canvasConfiguration);
    console.log("WebGPU Context Configured with Format:", canvasFormat);

    // Post Processing: HDR target, bloom, tone mapping
    postProcess = new HDRPostProcess(device, canvasFormat);

    // Fire System: scene renders into HDR, depth32float so fire can read scene depth
    fireSystem = new FireSystem(device, { colorFormat: HDR_FORMAT, depthFormat: "depth32float", emberCount: 2500 });
    fireSystem.initialize();

    // A large burning building and two smaller fires in the rubble
    fireSystem.addFire({ position: [ 0.0, 0.0,  0.0], radius: 2.2, height: 6.0, smokeHeight: 20.0, intensity: 1.0 });
    fireSystem.addFire({ position: [-7.0, 0.0, -5.0], radius: 1.1, height: 2.8, smokeHeight: 10.0, intensity: 0.8 });
    fireSystem.addFire({ position: [ 6.0, 0.0, -9.0], radius: 1.4, height: 3.6, smokeHeight: 13.0, intensity: 0.9 });

    // Ground: opaque, drawn before the fire
    initializeGround();

    // initialize perspective projection matrix to identity
    perspectiveProjectionMatrix = mat4.create();
}

// Ground Plane: muddy rubble lit by the flickering fires, fading into night fog
const initializeGround = () => {
    // Code!
    const groundUniformsStruct = `
        struct GroundUniforms {
            viewProjMatrix: mat4x4<f32>,
            cameraPos: vec4<f32>,                       // xyz, w = light count
            lightPos: array<vec4<f32>, ${MAX_LIGHTS}>,
            lightColor: array<vec4<f32>, ${MAX_LIGHTS}>,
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
            color = mix(color, vec3<f32>(${SKY_COLOR.r}, ${SKY_COLOR.g}, ${SKY_COLOR.b}), fog);

            return vec4<f32>(color, 1.0);
        }
    `;

    const vertexShaderModule = device.createShaderModule({ code: vertexShaderSourceCode });
    const fragmentShaderModule = device.createShaderModule({ code: fragmentShaderSourceCode });
    if(!vertexShaderModule || !fragmentShaderModule){
        console.log("Failed to create Ground Shader Modules!");
        throw Error("Failed to create Ground Shader Modules!");
    }
    else {
        console.log("Ground Shader Modules Created Successfully!!..");
    }

    // Ground quad at y = 0, CCW when seen from above
    const s = GROUND_HALF_SIZE;
    const vertex_position = new Float32Array([
        -s, 0.0,  s, 1.0,
         s, 0.0,  s, 1.0,
         s, 0.0, -s, 1.0,

         s, 0.0, -s, 1.0,
        -s, 0.0, -s, 1.0,
        -s, 0.0,  s, 1.0,
    ]);

    // Create Position Buffer //! GPUBuffer
    buffer_groundPosition = device.createBuffer({
        size: vertex_position.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    if(!buffer_groundPosition){
        console.log("Failed to create Ground Position Buffer!");
        throw Error("Failed to create Ground Position Buffer!");
    }
    queue.writeBuffer(buffer_groundPosition, 0, vertex_position, 0, vertex_position.length);

    // Uniform Plumbing!
    const bindGroupLayout = createBindGroupLayoutUniform(0, GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, "uniform");

    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
    if(!pipelineLayout){
        console.log("Failed to create Ground Pipeline Layout!");
        throw Error("Failed to create Ground Pipeline Layout!");
    }

    const groundUniformSize = GROUND_UNIFORM_FLOATS * 4; // 84 floats * 4 bytes = 336 bytes
    buffer_groundUniform = createUniformBuffer(groundUniformSize, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    bindingGroup_groundUniform = createBindGroupForUniform(buffer_groundUniform, 0, groundUniformSize, 0, bindGroupLayout);

    // create render pipeline from descriptor //! GPURenderPipeline
    renderPipeline_ground = device.createRenderPipeline({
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
            targets: [{ format: HDR_FORMAT }], // opaque, no blending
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
    if(!renderPipeline_ground){
        console.log("Failed to create Ground Render Pipeline!");
        throw Error("Failed to create Ground Render Pipeline!");
    }
    else {
        console.log("Ground Render Pipeline Created Successfully!!..");
    }
}

// UDF
const createBindGroupLayoutUniform = (_bindingIndex, _shaderStageVisibility, _uniformType) => {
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
    const bindGroupLayout = device.createBindGroupLayout(bindGroupLayoutDescriptor);
    if(!bindGroupLayout){
        console.log("Failed to create Bind Group Layout!");
        throw Error("Failed to create Bind Group Layout!");
    }
    else {
        console.log("Bind Group Layout Created Successfully!!..");
    }

    return bindGroupLayout;
}

const createUniformBuffer = (_uniformBufferSize, _uniformBufferUsage) => {
    // create uniform buffer descriptor //! GPUBufferDescriptor
    const bufferDescriptor = {
        size: _uniformBufferSize,
        usage: _uniformBufferUsage,
    };

    // create uniform buffer from descriptor //! GPUBuffer
    const uniformBuffer = device.createBuffer(bufferDescriptor);
    if(!uniformBuffer){
        console.log("Failed to create Uniform Buffer!");
        throw Error("Failed to create Uniform Buffer!");
    }
    else {
        console.log("Uniform Buffer Created Successfully!!..");
    }

    return uniformBuffer;
}

const createBindGroupForUniform = (_uniformBuffer, _uniformBufferOffset, _uniformBufferSize, _bindingIndex, _bindGroupLayout) => {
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
    const bindGroup = device.createBindGroup(bindGroupDescriptor);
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
const perspectiveZO = (out, fovy, aspect, near, far) => {
    const f = 1.0 / Math.tan(fovy / 2.0);
    out.fill(0);
    out[0] = f / aspect;
    out[5] = f;
    out[10] = far / (near - far);
    out[11] = -1.0;
    out[14] = (far * near) / (near - far);
    return out;
}

const resize = () => {
    // window may fire resize before initialize() has finished
    if(perspectiveProjectionMatrix === null) {
        return;
    }

    if(bFullScreen === true) {
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
    }
    else {
        canvas.width = canvasOriginalWidth;
        canvas.height = canvasOriginalHeight;
    }

    if(device !== null) {
        if(depthTexture !== null) {
            depthTexture.destroy();
            depthTexture = null;
        }

        // Depth Texture: also sampled by the fire to stop rays at opaque geometry
        const depthTextureDescriptor = {
            size: [canvas.width, canvas.height],
            dimension: "2d",
            format: "depth32float",
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        };

        depthTexture = device.createTexture(depthTextureDescriptor);
        if(!depthTexture){
            console.log("Failed to create Depth Texture!");
            throw Error("Failed to create Depth Texture!");
        }
        depthTextureView = depthTexture.createView();

        fireSystem.setDepthTexture(depthTexture);
        postProcess.resize(canvas.width, canvas.height);
    }

    // Update Perspective Projection Matrix
    const aspectRatio = parseFloat(canvas.width) / parseFloat(canvas.height);
    perspectiveZO(perspectiveProjectionMatrix, degToRad(45.0), aspectRatio, 0.1, 300.0);
}

const display = () => {
    //Code
    // Device maybe lost, initialize maybe not done
    if(device === null){
        return;
    }

    // Transformations
    // Orbit camera view matrix, looking at the camera target
    const viewMatrix = mat4.create();
    mat4.translate(viewMatrix, viewMatrix, [0.0, 0.0, -cameraDistance]);
    mat4.rotateX(viewMatrix, viewMatrix, degToRad(cameraPitch));
    mat4.rotateY(viewMatrix, viewMatrix, degToRad(cameraYaw));
    mat4.translate(viewMatrix, viewMatrix, CAMERA_DEFAULTS.target.map(v => -v));

    const viewProjMatrix = mat4.create();
    mat4.multiply(viewProjMatrix, perspectiveProjectionMatrix, viewMatrix);

    const inverseViewMatrix = mat4.create();
    mat4.invert(inverseViewMatrix, viewMatrix);
    const cameraPosition = [inverseViewMatrix[12], inverseViewMatrix[13], inverseViewMatrix[14]];

    // Fire: animation, sorting, uniforms
    fireSystem.update(elapsedTime, deltaTime, viewMatrix, perspectiveProjectionMatrix, canvas.width, canvas.height);

    // Ground Uniforms: lit by the fire lights
    const lights = fireSystem.getLights().slice(0, MAX_LIGHTS);
    groundUniformData.fill(0);
    groundUniformData.set(viewProjMatrix, 0);
    groundUniformData.set([...cameraPosition, lights.length], 16);
    lights.forEach((light, i) => {
        groundUniformData.set(light.position, 20 + i * 4);
        groundUniformData.set(light.color, 20 + MAX_LIGHTS * 4 + i * 4);
    });
    queue.writeBuffer(buffer_groundUniform, 0, groundUniformData, 0, groundUniformData.length);

    // Get Command Encoder from Device, due to async nature of WebGPU,
    // we will get command encoder in display function, not in initialize function
    const commandEncoder = device.createCommandEncoder();
    if(!commandEncoder){
        console.log("Failed to get Command Encoder!");
        throw Error("Failed to get Command Encoder!");
    }

    // 0. Ember simulation (compute)
    fireSystem.compute(commandEncoder);

    // 1. Opaque Pass: scene into HDR target, writes depth
    const opaquePassEncoder = commandEncoder.beginRenderPass({
        colorAttachments: [{
            view: postProcess.sceneView,
            clearValue: SKY_COLOR,
            loadOp: "clear",
            storeOp: "store",
        }],
        depthStencilAttachment: {
            view: depthTextureView,
            depthClearValue: 1.0,
            depthLoadOp: "clear",
            depthStoreOp: "store",
        },
    });
    opaquePassEncoder.setViewport(0, 0, canvas.width, canvas.height, 0, 1);
    opaquePassEncoder.setScissorRect(0, 0, canvas.width, canvas.height);

    opaquePassEncoder.setPipeline(renderPipeline_ground);
    opaquePassEncoder.setVertexBuffer(0, buffer_groundPosition);
    opaquePassEncoder.setBindGroup(0, bindingGroup_groundUniform);
    opaquePassEncoder.draw(6);
    opaquePassEncoder.end();

    // 2. Transparent Pass: fire + smoke + embers; depth is read only so the fire can also sample it
    const transparentPassEncoder = commandEncoder.beginRenderPass({
        colorAttachments: [{
            view: postProcess.sceneView,
            loadOp: "load",
            storeOp: "store",
        }],
        depthStencilAttachment: {
            view: depthTextureView,
            depthReadOnly: true,
        },
    });
    transparentPassEncoder.setViewport(0, 0, canvas.width, canvas.height, 0, 1);
    transparentPassEncoder.setScissorRect(0, 0, canvas.width, canvas.height);
    fireSystem.draw(transparentPassEncoder);
    transparentPassEncoder.end();

    // 3. Post Processing: bloom + tone mapping into the canvas
    postProcess.render(commandEncoder, context.getCurrentTexture().createView(), elapsedTime);

    // Finish Command Encoder and submit Command Buffer to Queue for execution
    queue.submit([commandEncoder.finish()]);

    // Update Animation
    update();

    // Animation Loop
    animationFrameId = requestAnimationFrame(display);
}

const update = () =>{
    // Code!
    const now = performance.now();
    deltaTime = Math.min((now - lastFrameTime) / 1000.0, 0.05); // clamp: tab switches, hitches
    lastFrameTime = now;
    elapsedTime = (now - startTime) / 1000.0;
}

const uninitialize = () => {
    // Code!
    // Use Animation Frame Id to cancel rendering if needed in background processing!
    if(animationFrameId){
        cancelAnimationFrame(animationFrameId);
        animationFrameId = null;
    }

    // Cleanup Modules
    if(fireSystem){
        fireSystem.destroy();
        fireSystem = null;
    }

    if(postProcess){
        postProcess.destroy();
        postProcess = null;
    }

    if(depthTexture){
        depthTexture.destroy();
        depthTexture = null;
        depthTextureView = null;
    }

    // Cleanup Resources
    if(context){
        context.unconfigure();
        context = null;
    }

    // Cleanup Device
    if(device){
        device.destroy();
        device = null;
        queue = null;
        buffer_groundPosition = null;
        renderPipeline_ground = null;
        buffer_groundUniform = null;
        bindingGroup_groundUniform = null;
    }

    perspectiveProjectionMatrix = null;

    console.log("WebGPU Resources Uninitialized!");
}

const onKeyDown = (event) => {
    // Code!
    if(!fireSystem || !postProcess) {
        return;
    }
    const fireParams = fireSystem.params;
    const postParams = postProcess.params;

    switch(event.key) {

        case "Escape":
            uninitialize();
            window.close(); // this may not work in all browsers
            return;

        case "f":
        case "F":
            toggleFullScreen();
            break;

        // Fire Controls
        case "ArrowUp":
            fireParams.magnitude = clamp(fireParams.magnitude + 0.1, 0.0, 3.0);
            break;

        case "ArrowDown":
            fireParams.magnitude = clamp(fireParams.magnitude - 0.1, 0.0, 3.0);
            break;

        case "ArrowRight":
            fireParams.windStrength = clamp(fireParams.windStrength + 0.2, 0.0, 4.0);
            break;

        case "ArrowLeft":
            fireParams.windStrength = clamp(fireParams.windStrength - 0.2, 0.0, 4.0);
            break;

        case "]":
            fireParams.smokeDensity = clamp(fireParams.smokeDensity + 0.1, 0.0, 2.0);
            break;

        case "[":
            fireParams.smokeDensity = clamp(fireParams.smokeDensity - 0.1, 0.0, 2.0);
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
            fireParams.intensity = clamp(fireParams.intensity + 0.1, 0.1, 3.0);
            break;

        case "-":
        case "_":
            fireParams.intensity = clamp(fireParams.intensity - 0.1, 0.1, 3.0);
            break;

        case "e":
        case "E":
            fireParams.embers = !fireParams.embers;
            break;

        case "j":
        case "J":
            fireParams.jitter = !fireParams.jitter;
            break;

        case "b":
        case "B":
            postParams.bloom = !postParams.bloom;
            break;

        case "r":
        case "R":
            fireSystem.params = { ...FireSystem.DEFAULTS };
            postProcess.params = { ...HDRPostProcess.DEFAULTS };
            cameraYaw = CAMERA_DEFAULTS.yaw;
            cameraPitch = CAMERA_DEFAULTS.pitch;
            cameraDistance = CAMERA_DEFAULTS.distance;
            break;

        default:
            return; // nothing changed, no need to refresh HUD
    }

    // keep arrow keys from scrolling the page
    if(event.key.startsWith("Arrow")) {
        event.preventDefault();
    }

    updateHud();
}

const onMouseClick = (event) => {
    // Code!
}

// Orbit Camera
const onMouseDown = (event) => {
    // Code!
    bMouseDragging = true;
    lastMouseX = event.clientX;
    lastMouseY = event.clientY;
}

const onMouseMove = (event) => {
    // Code!
    if(!bMouseDragging) {
        return;
    }

    cameraYaw += (event.clientX - lastMouseX) * 0.4;
    cameraPitch = clamp(cameraPitch + (event.clientY - lastMouseY) * 0.3, -5.0, 85.0); // stay above ground
    lastMouseX = event.clientX;
    lastMouseY = event.clientY;
}

const onMouseUp = (event) => {
    // Code!
    bMouseDragging = false;
}

const onMouseWheel = (event) => {
    // Code!
    event.preventDefault(); // don't scroll the page
    cameraDistance = clamp(cameraDistance * (event.deltaY > 0 ? 1.1 : 0.9), 4.0, 80.0);
}

// On-screen parameter display (HTML overlay)
const updateHud = () => {
    // Code!
    const hud = document.getElementById("hud");
    if(!hud || !fireSystem || !postProcess) {
        return;
    }
    const fireParams = fireSystem.params;
    const postParams = postProcess.params;

    hud.textContent =
        `Wildness  [Up/Dn]  : ${fireParams.magnitude.toFixed(1)}\n` +
        `Wind      [Lt/Rt]  : ${fireParams.windStrength.toFixed(1)}\n` +
        `Smoke     [ [ / ] ]: ${fireParams.smokeDensity.toFixed(1)}\n` +
        `Quality   [1/2/3]  : ${fireParams.steps} steps\n` +
        `Intensity [+/-]    : ${fireParams.intensity.toFixed(1)}\n` +
        `Embers [E] ${fireParams.embers ? "On " : "Off"}  Bloom [B] ${postParams.bloom ? "On " : "Off"}  Jitter [J] ${fireParams.jitter ? "On" : "Off"}\n` +
        `Reset [R]  Fullscreen [F]  Orbit: drag / wheel`;
}

const clamp = (value, minValue, maxValue) => {
    return Math.min(Math.max(value, minValue), maxValue);
}

const degToRad = (degrees) => {
    return degrees * Math.PI / 180.0;
}
