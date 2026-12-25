// Blender MCP — public streamable-HTTP MCP server, zero npm dependencies.
// POST /api/mcp (JSON-RPC), GET /health. Auth: x-api-key / Authorization: Bearer / ?key=
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = process.env.OUTPUT_DIR || path.join(ROOT, 'output');
const PORT = process.env.PORT || 7860;
const BLENDER_URL = 'https://ftp.halifax.rwth-aachen.de/blender/release/Blender5.3/blender-5.3.0-linux-x64.tar.xz';
let blenderBin = process.env.BLENDER_BIN || '';
let blenderState = 'unknown';
let queue = Promise.resolve();

function findBlender() {
  const cands = [blenderBin,
    path.join(process.env.HOME || '', 'workspace/blender-ai/blender-5.3.0-linux-x64/blender'),
    path.join(ROOT, 'blender/blender-5.3.0-linux-x64/blender'), '/usr/bin/blender', '/opt/blender/blender'];
  for (const c of cands) if (c && fs.existsSync(c)) { blenderBin = c; return c; }
  return '';
}
async function ensureBlender() {
  if (findBlender()) { blenderState = 'ready'; return; }
  blenderState = 'downloading';
  try {
    const dir = path.join(ROOT, 'blender'); fs.mkdirSync(dir, { recursive: true });
    await run('sh', ['-c', `curl -L -o ${dir}/b.tar.xz ${BLENDER_URL} && tar -xf ${dir}/b.tar.xz -C ${dir} && rm ${dir}/b.tar.xz`], 900000);
    blenderState = findBlender() ? 'ready' : 'missing';
  } catch (e) { blenderState = 'error: ' + e.message; }
}
function run(cmd, args, timeoutMs, cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: cwd || ROOT, env: { PATH: process.env.PATH, HOME: '/tmp', TMPDIR: '/tmp' } });
    let out = '', err = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('timeout')); }, timeoutMs);
    p.stdout.on('data', d => { if (out.length < 200000) out += d; });
    p.stderr.on('data', d => { if (err.length < 200000) err += d; });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => { clearTimeout(t); resolve({ code, out, err }); });
  });
}
function queued(fn) { const r = queue.then(fn, fn); queue = r.catch(() => {}); return r; }

const SCENE_PY = `
import bpy, json, math, sys
spec = json.load(open(sys.argv[sys.argv.index('--')+1]))
bpy.ops.wm.read_factory_settings(use_empty=True)
def mat(name, c, metallic=0.0, rough=0.5):
    m = bpy.data.materials.new(name); m.use_nodes = True
    bsdf = m.node_tree.nodes['Principled BSDF']
    bsdf.inputs['Base Color'].default_value = (*c, 1)
    bsdf.inputs['Metallic'].default_value = metallic
    bsdf.inputs['Roughness'].default_value = rough
    return m
for o in spec.get('objects', []):
    t = o.get('type','cube'); loc = o.get('location',[0,0,0]); sc = o.get('scale',[1,1,1]); rot = o.get('rotation',[0,0,0])
    if t=='cube': bpy.ops.mesh.primitive_cube_add(location=loc)
    elif t=='sphere': bpy.ops.mesh.primitive_uv_sphere_add(location=loc, segments=48, ring_count=24)
    elif t=='cylinder': bpy.ops.mesh.primitive_cylinder_add(location=loc, vertices=48)
    elif t=='cone': bpy.ops.mesh.primitive_cone_add(location=loc, vertices=48)
    elif t=='torus': bpy.ops.mesh.primitive_torus_add(location=loc, major_segments=64, minor_segments=24)
    elif t=='plane': bpy.ops.mesh.primitive_plane_add(location=loc)
    elif t=='monkey': bpy.ops.mesh.primitive_monkey_add(location=loc)
    elif t=='text':
        bpy.ops.object.text_add(location=loc); bpy.context.object.data.body = str(o.get('text','Sam'))[:60]
        bpy.context.object.data.extrude = 0.08; bpy.context.object.data.bevel_depth = 0.01
    else: continue
    ob = bpy.context.object; ob.name = str(o.get('name', t))[:40]
    ob.scale = sc; ob.rotation_euler = [math.radians(r) for r in rot]
    if o.get('smooth') and ob.type=='MESH':
        for p in ob.data.polygons: p.use_smooth = True
    col = o.get('color')
    if col and ob.type in ('MESH','FONT'):
        ob.data.materials.append(mat(ob.name+'Mat', col, o.get('metallic',0), o.get('roughness',0.5)))
for L in spec.get('lights', [{'type':'sun','location':[5,-5,8],'energy':3}]):
    bpy.ops.object.light_add(type=L.get('type','sun').upper(), location=L.get('location',[5,-5,8]))
    bpy.context.object.data.energy = L.get('energy', 3)
    if L.get('color'): bpy.context.object.data.color = L['color']
cam = spec.get('camera', {})
bpy.ops.object.camera_add(location=cam.get('location',[6,-6,4]))
c = bpy.context.object; bpy.context.scene.camera = c
import mathutils
target = mathutils.Vector(cam.get('look_at',[0,0,0.5]))
c.rotation_euler = (target - c.location).to_track_quat('-Z','Y').to_euler()
w = bpy.data.worlds.new('W'); bpy.context.scene.world = w; w.use_nodes = True
bg = spec.get('background',[0.05,0.05,0.08])
w.node_tree.nodes['Background'].inputs[0].default_value = (*bg,1)
w.node_tree.nodes['Background'].inputs[1].default_value = spec.get('background_strength',1.0)
bpy.ops.wm.save_as_mainfile(filepath=spec['_blend'])
print('SCENE_OK', len(bpy.data.objects))
`;

async function buildScene(spec) {
  const id = crypto.randomBytes(6).toString('hex');
  const dir = path.join(OUT, 'scenes', id); fs.mkdirSync(dir, { recursive: true });
  spec = sanitizeSpec(spec); spec._blend = path.join(dir, 'scene.blend');
  fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(dir, 'build.py'), SCENE_PY);
  const r = await run(blenderBin, ['-b', '--python', path.join(dir, 'build.py'), '--', path.join(dir, 'spec.json')], 120000, dir);
  if (!fs.existsSync(spec._blend)) throw new Error('scene build failed: ' + (r.out + r.err).slice(-600));
  return { id, dir, blend: spec._blend };
}
function num(v, d, lo, hi) { v = Number(v); return isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; }
function vec(v, d, lo, hi) { return Array.isArray(v) ? [0,1,2].map(i => num(v[i], d[i], lo, hi)) : d; }
function sanitizeSpec(s) {
  s = s || {};
  const types = ['cube','sphere','cylinder','cone','torus','plane','monkey','text'];
  return {
    objects: (Array.isArray(s.objects) ? s.objects.slice(0, 100) : []).map(o => ({
      type: types.includes(o.type) ? o.type : 'cube', name: String(o.name || o.type || 'obj').slice(0,40),
      text: String(o.text || '').slice(0,60),
      location: vec(o.location, [0,0,0], -50, 50), scale: vec(o.scale, [1,1,1], 0.01, 20),
      rotation: vec(o.rotation, [0,0,0], -360, 360),
      color: Array.isArray(o.color) ? vec(o.color, [0.8,0.8,0.8], 0, 1) : null,
      metallic: num(o.metallic, 0, 0, 1), roughness: num(o.roughness, 0.5, 0, 1), smooth: !!o.smooth })),
    lights: (Array.isArray(s.lights) ? s.lights.slice(0, 8) : []).map(L => ({
      type: ['sun','point','spot','area'].includes(L.type) ? L.type : 'sun',
      location: vec(L.location, [5,-5,8], -50, 50), energy: num(L.energy, 3, 0, 10000),
      color: Array.isArray(L.color) ? vec(L.color, [1,1,1], 0, 1) : null })),
    camera: { location: vec(s.camera && s.camera.location, [6,-6,4], -100, 100),
              look_at: vec(s.camera && s.camera.look_at, [0,0,0.5], -50, 50) },
    background: vec(s.background, [0.05,0.05,0.08], 0, 1),
    background_strength: num(s.background_strength, 1, 0, 5) };
}
async function sceneFromArgs(a) {
  if (a.scene_id && /^[a-f0-9]{12}$/.test(a.scene_id)) {
    const dir = path.join(OUT, 'scenes', a.scene_id), blend = path.join(dir, 'scene.blend');
    if (fs.existsSync(blend)) return { id: a.scene_id, dir, blend };
    throw new Error('scene_id not found (server storage is temporary)');
  }
  return buildScene(a.spec || a);
}
const BLOCK = /\b(import\s+(os|sys|subprocess|socket|urllib|requests|shutil|pathlib|ctypes|pty|multiprocessing)|from\s+(os|sys|subprocess|socket|urllib|shutil|pathlib)\b|__import__|eval\s*\(|exec\s*\(|open\s*\(|compile\s*\()/;

const TOOLS = [
  { name: 'blender_status', description: 'Blender version, readiness, limits.', inputSchema: { type: 'object', properties: {} } },
  { name: 'create_scene', description: 'Create a Blender scene from primitives/materials/lights/camera spec. Returns scene_id for render_image/export_glb.',
    inputSchema: { type: 'object', properties: { spec: { type: 'object', description: '{objects:[{type:cube|sphere|cylinder|cone|torus|plane|monkey|text,text,location,scale,rotation,color[3],metallic,roughness,smooth}],lights:[{type:sun|point|spot|area,location,energy,color}],camera:{location,look_at},background[3]}' } }, required: ['spec'] } },
  { name: 'render_image', description: 'Render PNG (Cycles CPU). Pass scene_id or spec. Returns base64 PNG image.',
    inputSchema: { type: 'object', properties: { scene_id: { type: 'string' }, spec: { type: 'object' }, width: { type: 'number' }, height: { type: 'number' }, samples: { type: 'number' } } } },
  { name: 'export_glb', description: 'Export scene as GLB (base64, max 8MB). Pass scene_id or spec.',
    inputSchema: { type: 'object', properties: { scene_id: { type: 'string' }, spec: { type: 'object' } } } },
  { name: 'run_blender_python', description: 'Run sandboxed Blender Python (bpy/math only, no os/sys/network/file open, 120s timeout). Print output returned. Optionally render: set RENDER_PATH via spec render=true after building scene in code using bpy.context.scene.render.filepath="render.png".',
    inputSchema: { type: 'object', properties: { code: { type: 'string' }, render: { type: 'boolean' }, width: { type: 'number' }, height: { type: 'number' }, samples: { type: 'number' } }, required: ['code'] } },
];

async function callTool(name, a) {
  a = a || {};
  if (blenderState !== 'ready') throw new Error('Blender not ready: ' + blenderState);
  if (name === 'blender_status') {
    const r = await run(blenderBin, ['--version'], 30000);
    return text(JSON.stringify({ blender: r.out.split('\n')[0], state: blenderState, engine: 'Cycles CPU',
      limits: { maxObjects: 100, maxRender: '1024x1024', maxSamples: 64, pythonTimeoutSec: 120, glbMaxMB: 8, ratePerMin: 30, concurrency: 1 } }));
  }
  if (name === 'create_scene') {
    const s = await queued(() => buildScene(a.spec));
    return text(JSON.stringify({ scene_id: s.id, objects: (a.spec.objects || []).length, note: 'use scene_id in render_image/export_glb' }));
  }
  if (name === 'render_image') return queued(async () => {
    const s = await sceneFromArgs(a);
    const w = Math.round(num(a.width, 512, 64, 1024)), h = Math.round(num(a.height, 512, 64, 1024));
    const samples = Math.round(num(a.samples, 16, 1, 64));
    const png = path.join(s.dir, 'render.png');
    const py = `import bpy\nsc=bpy.context.scene\nsc.render.engine='CYCLES'\nsc.cycles.samples=${samples}\nsc.cycles.device='CPU'\nsc.render.resolution_x=${w}\nsc.render.resolution_y=${h}\nsc.render.filepath=r'${png}'\nbpy.ops.render.render(write_still=True)\nprint('RENDER_OK')`;
    fs.writeFileSync(path.join(s.dir, 'render.py'), py);
    const r = await run(blenderBin, ['-b', s.blend, '--python', path.join(s.dir, 'render.py')], 300000, s.dir);
    if (!fs.existsSync(png)) throw new Error('render failed: ' + (r.out + r.err).slice(-600));
    const b64 = fs.readFileSync(png).toString('base64');
    return { content: [{ type: 'image', data: b64, mimeType: 'image/png' },
      { type: 'text', text: JSON.stringify({ scene_id: s.id, width: w, height: h, samples, bytes: fs.statSync(png).size }) }] };
  });
  if (name === 'export_glb') return queued(async () => {
    const s = await sceneFromArgs(a);
    const glb = path.join(s.dir, 'scene.glb');
    const py = `import bpy\nbpy.ops.export_scene.gltf(filepath=r'${glb}', export_format='GLB')\nprint('GLB_OK')`;
    fs.writeFileSync(path.join(s.dir, 'export.py'), py);
    const r = await run(blenderBin, ['-b', s.blend, '--python', path.join(s.dir, 'export.py')], 180000, s.dir);
    if (!fs.existsSync(glb)) throw new Error('export failed: ' + (r.out + r.err).slice(-600));
    const size = fs.statSync(glb).size;
    if (size > 8 * 1024 * 1024) throw new Error('GLB too large: ' + size);
    return text(JSON.stringify({ scene_id: s.id, bytes: size, glb_base64: fs.readFileSync(glb).toString('base64') }));
  });
  if (name === 'run_blender_python') return queued(async () => {
    const code = String(a.code || '');
    if (code.length > 50000) throw new Error('code too large (50KB max)');
    if (BLOCK.test(code)) throw new Error('blocked: os/sys/subprocess/network/file-open/eval not allowed; use bpy/math/mathutils only');
    const dir = path.join(OUT, 'jobs', crypto.randomBytes(6).toString('hex'));
    fs.mkdirSync(dir, { recursive: true });
    let full = code;
    if (a.render) {
      const w = Math.round(num(a.width, 512, 64, 1024)), h = Math.round(num(a.height, 512, 64, 1024));
      const samples = Math.round(num(a.samples, 16, 1, 64));
      full += `\nimport bpy as _b\n_sc=_b.context.scene\n_sc.render.engine='CYCLES'\n_sc.cycles.samples=${samples}\n_sc.render.resolution_x=${w}\n_sc.render.resolution_y=${h}\n_sc.render.filepath=r'${path.join(dir, 'render.png')}'\n_b.ops.render.render(write_still=True)\nprint('RENDER_OK')\n`;
    }
    fs.writeFileSync(path.join(dir, 'job.py'), full);
    const r = await run(blenderBin, ['-b', '--python', path.join(dir, 'job.py')], 120000, dir);
    const content = [{ type: 'text', text: (r.out + '\n' + r.err).slice(-4000) }];
    const png = path.join(dir, 'render.png');
    if (a.render && fs.existsSync(png)) content.unshift({ type: 'image', data: fs.readFileSync(png).toString('base64'), mimeType: 'image/png' });
    return { content };
  });
  throw new Error('unknown tool ' + name);
}
function text(t) { return { content: [{ type: 'text', text: t }] }; }

const KEY = process.env.BLENDER_MCP_KEY || (() => {
  const f = path.join(ROOT, '.env.local');
  if (fs.existsSync(f)) { const m = fs.readFileSync(f, 'utf8').match(/BLENDER_MCP_KEY=(\S+)/); if (m) return m[1]; }
  const k = 'bmcp_' + crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(f, 'BLENDER_MCP_KEY=' + k + '\n', { mode: 0o600 }); return k;
})();
const hits = new Map();
function rateOk(ip) {
  const now = Date.now(), arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now); hits.set(ip, arr); return arr.length <= 30;
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type,x-api-key,authorization,mcp-session-id,mcp-protocol-version', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); res.end(obj === null ? '' : JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') return send(204, null);
  if (url.pathname === '/health') return send(200, { ok: true, server: 'blender-mcp', version: '1.0.0', tools: TOOLS.length, blender: blenderState });
  if (url.pathname === '/') return send(200, { name: 'Blender MCP', mcp: 'POST /api/mcp', health: '/health', auth: 'x-api-key header', tools: TOOLS.map(t => t.name) });
  if (url.pathname !== '/api/mcp' || req.method !== 'POST') return send(404, { error: 'not found' });
  if (!rateOk(req.socket.remoteAddress || '?')) return send(429, { error: 'rate limit 30/min' });
  const key = req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('key') || '';
  let body = '';
  req.on('data', d => { body += d; if (body.length > 262144) req.destroy(); });
  req.on('end', async () => {
    let msg; try { msg = JSON.parse(body); } catch { return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    const id = msg.id === undefined ? null : msg.id;
    const reply = result => send(200, { jsonrpc: '2.0', id, result });
    const fail = (code, message) => send(200, { jsonrpc: '2.0', id, error: { code, message } });
    try {
      if (msg.method === 'initialize') return reply({ protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-03-26',
        capabilities: { tools: {} }, serverInfo: { name: 'blender-mcp', version: '1.0.0' } });
      if (msg.method === 'ping') return reply({});
      if (msg.method && msg.method.startsWith('notifications/')) return send(202, null);
      if (msg.method === 'tools/list') return reply({ tools: TOOLS });
      if (msg.method === 'tools/call') {
        if (key !== KEY) return send(401, { jsonrpc: '2.0', id, error: { code: -32001, message: 'unauthorized: send x-api-key header' } });
        const result = await callTool(msg.params.name, msg.params.arguments);
        return reply(result);
      }
      return fail(-32601, 'method not found');
    } catch (e) { return reply({ content: [{ type: 'text', text: 'ERROR: ' + e.message }], isError: true }); }
  });
});
fs.mkdirSync(path.join(OUT, 'scenes'), { recursive: true });
server.listen(PORT, () => { console.log('blender-mcp on :' + PORT); ensureBlender(); });
