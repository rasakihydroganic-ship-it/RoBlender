import express from "express";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import Anthropic from "@anthropic-ai/sdk";
import { put, list } from "@vercel/blob";

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
const anthropic = ANTHROPIC_API_KEY ? new Anthropic({ apiKey: ANTHROPIC_API_KEY }) : null;
const SCENE_BLOB_NAME = "roblend-scene.json";
const HAS_BLOB = !!process.env.BLOB_READ_WRITE_TOKEN;

const ROBLEND_FAVICON = "data:image/png;base64,PLACEHOLDER_FAVICON_BASE64";
const ROBLEND_LOGO = "data:image/png;base64,PLACEHOLDER_LOGO_BASE64";

// ============================================================
// INFO UPDATE SERVER
// ============================================================
const SERVER_VERSION = "2.4.0";
const SERVER_UPDATED_AT = new Date().toISOString();
const SERVER_CHANGELOG = [
  { version: "2.4.0", date: "2026-12-30", notes: "Baseplate 1000x1000 otomatis, animasi part (spin/bob), joystick movement di viewer, toolbar tambah part langsung dari browser." },
  { version: "2.3.0", date: "2026-02-20", notes: "Gizmo hitbox gede + constant screen size, Settings panel, Snap system, Undo/Redo, Auto-save, Focus/Reset camera, Export .rbxmx download file" },
  { version: "2.2.0", date: "2026-02-14", notes: "Info update otomatis di editor/lobby, /version, MCP roblend_server_info" },
  { version: "2.1.0", date: "2026-02-10", notes: "Scene name + dashboard Recent, Gizmo Move/Rotate/Scale, 9 shape" },
  { version: "2.0.0", date: "2026-02-01", notes: "Generate model tanpa API key (keyless LLM + fallback prosedural)" },
];

function serverInfo() {
  return {
    ok: true,
    version: SERVER_VERSION,
    updatedAt: SERVER_UPDATED_AT,
    deployment: process.env.VERCEL_DEPLOYMENT_ID || null,
    commit: process.env.VERCEL_GIT_COMMIT_SHA ? process.env.VERCEL_GIT_COMMIT_SHA.slice(0, 7) : null,
    env: process.env.VERCEL_ENV || "local",
    hasAnthropicKey: !!anthropic,
    keylessFallback: true,
    hasBlobStore: HAS_BLOB,
    changelog: SERVER_CHANGELOG,
  };
}

// ============================================================
// Per-account scene isolation
// ============================================================
const sceneContext = new AsyncLocalStorage();
function currentToken() { return sceneContext.getStore() || null; }
function sanitizeToken(token) {
  if (typeof token !== "string") return null;
  const clean = token.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  return clean || null;
}
function sceneBlobName(token) {
  const clean = sanitizeToken(token);
  return clean ? `roblend-scene-${clean}.json` : SCENE_BLOB_NAME;
}
function sanitizeSceneName(name) {
  if (typeof name !== "string") return null;
  const clean = name.trim().slice(0, 60);
  return clean || null;
}

// ============================================================
// Baseplate helper (FITUR BARU)
// ============================================================
const BASEPLATE_ID = "baseplate-auto";
function makeBaseplate() {
  return {
    id: BASEPLATE_ID,
    name: "Baseplate",
    shape: "Box",
    size: [1000, 1, 1000],
    position: [0, -0.5, 0],
    rotationX: 0, rotationY: 0, rotationZ: 0,
    color: [60, 120, 60],
    materialPreset: "SmoothPlastic",
    animation: null,
  };
}
function ensureBaseplate(parts) {
  if (!Array.isArray(parts)) parts = [];
  if (!parts.some((p) => p && (p.id === BASEPLATE_ID || p.name === "Baseplate"))) {
    return [makeBaseplate(), ...parts];
  }
  return parts;
}

// ============================================================
// Scene persistence
// ============================================================
const memoryScenes = new Map();

async function loadScene() {
  const token = currentToken();
  const blobName = sceneBlobName(token);
  let result;
  if (!HAS_BLOB) {
    const s = memoryScenes.get(blobName);
    result = s ? { name: s.name || "Scene", parts: s.parts || [], updatedAt: s.updatedAt || null }
               : { name: "Scene", parts: [], updatedAt: null };
  } else {
    try {
      const { blobs } = await list({ prefix: blobName, limit: 1 });
      if (!blobs.length) {
        result = { name: "Scene", parts: [], updatedAt: null };
      } else {
        const res = await fetch(blobs[0].url, { cache: "no-store" });
        const data = await res.json();
        if (!Array.isArray(data.parts)) {
          result = { name: "Scene", parts: [], updatedAt: null };
        } else {
          result = { name: sanitizeSceneName(data.name) || "Scene", parts: data.parts, updatedAt: data.updatedAt || null };
        }
      }
    } catch {
      result = { name: "Scene", parts: [], updatedAt: null };
    }
  }
  result.parts = ensureBaseplate(result.parts);
  return result;
}

async function saveScene(scene) {
  const token = currentToken();
  const blobName = sceneBlobName(token);
  let name = sanitizeSceneName(scene.name);
  if (!name) {
    const existing = await loadScene();
    name = sanitizeSceneName(existing.name) || "Scene";
  }
  const out = {
    name,
    parts: ensureBaseplate(Array.isArray(scene.parts) ? scene.parts : []),
    updatedAt: new Date().toISOString(),
  };
  if (HAS_BLOB) {
    await put(blobName, JSON.stringify(out), {
      access: "public", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json",
    });
  } else {
    memoryScenes.set(blobName, out);
  }
  return out;
}

const ALLOWED_SHAPES = ["Box", "Sphere", "Cylinder", "Cone", "Wedge", "Torus", "Capsule", "Pyramid", "Prism"];
const ALLOWED_MATERIALS = ["SmoothPlastic", "Metal", "Neon", "Glass"];
const ALLOWED_ANIM_TYPES = ["spin", "bob", "pulse"];

function clamp(n, lo, hi) {
  n = Number(n);
  if (!Number.isFinite(n)) n = lo;
  return Math.min(hi, Math.max(lo, n));
}

// FITUR BARU: sanitasi field animation
function sanitizeAnimation(a) {
  if (!a || typeof a !== "object") return null;
  if (!ALLOWED_ANIM_TYPES.includes(a.type)) return null;
  const speed = clamp(a.speed ?? 1, 0.05, 10);
  const amplitude = clamp(a.amplitude ?? 0.3, 0.01, 10);
  return { type: a.type, speed, amplitude };
}

function sanitizePart(p, i) {
  p = p && typeof p === "object" ? p : {};
  const shape = ALLOWED_SHAPES.includes(p.shape) ? p.shape : "Box";
  const sizeIn = Array.isArray(p.size) ? p.size : [1, 1, 1];
  const size = [0, 1, 2].map((k) => clamp(sizeIn[k], 0.05, 1000));
  const posIn = Array.isArray(p.position) ? p.position : [0, size[1] / 2, 0];
  const position = [clamp(posIn[0], -1000, 1000), clamp(posIn[1], -10, 200), clamp(posIn[2], -1000, 1000)];
  const colorIn = Array.isArray(p.color) ? p.color : [255, 123, 77];
  const color = [0, 1, 2].map((k) => Math.round(clamp(colorIn[k], 0, 255)));
  const materialPreset = ALLOWED_MATERIALS.includes(p.materialPreset) ? p.materialPreset : "SmoothPlastic";
  const name = typeof p.name === "string" && p.name.trim() ? p.name.trim().slice(0, 40) : shape + "_" + (i + 1);
  const rx = Number(p.rotationX), ry = Number(p.rotationY), rz = Number(p.rotationZ);
  return {
    id: p.id && typeof p.id === "string" ? p.id : randomUUID(),
    name, shape, size, position,
    rotationX: Number.isFinite(rx) ? rx : 0,
    rotationY: Number.isFinite(ry) ? ry : 0,
    rotationZ: Number.isFinite(rz) ? rz : 0,
    color, materialPreset,
    animation: sanitizeAnimation(p.animation), // FITUR BARU
  };
}

function sanitizeParts(raw) {
  if (!Array.isArray(raw)) return null;
  const parts = raw.slice(0, 200).map(sanitizePart);
  return parts.length ? parts : null;
}

// ============================================================
// AI generation (keyless-capable)
// ============================================================
function buildPrompt(promptRaw) {
  return [
    "Kamu membuat model 3D bergaya Roblox: blocky, tersusun dari primitif geometris sederhana — tapi harus terlihat RAPI dan DETAIL, bukan kasar/ngasal.",
    'Balas HANYA dengan satu JSON array, tanpa teks lain dan tanpa blok markdown, berisi 12 sampai 40 objek "part" (pakai sebanyak mungkin part yang masuk akal untuk subjeknya — jangan cuma 2-3 part).',
    "Setiap part adalah object dengan field persis berikut:",
    '{"name": string pendek, "shape": "Box"|"Sphere"|"Cylinder"|"Cone"|"Wedge"|"Torus"|"Capsule"|"Pyramid"|"Prism", "size": [x,y,z] (angka dalam stud, masing-masing 0.05-30), "position": [x,y,z] (posisi PUSAT part dalam stud; y=0 adalah lantai), "rotationX": angka (radian), "rotationY": angka (radian), "rotationZ": angka (radian), "color": [r,g,b] (0-255), "materialPreset": "SmoothPlastic"|"Metal"|"Neon"|"Glass", "animation": null atau {"type":"spin"|"bob"|"pulse","speed":angka,"amplitude":angka}}',
    "",
    "Aturan komposisi WAJIB supaya hasilnya enak dilihat:",
    "1. Pecah tiap bagian besar (badan, kepala, dsb) jadi beberapa part kecil yang saling OVERLAP/numpuk dikit, jangan 1 part gede polos — ini yang bikin siluet keliatan lebih halus/organik walau cuma primitif.",
    "2. Setiap detail (mata, gigi, sirip, tanduk, pola, aksesoris) harus MENEMPEL/overlap ke part utama di bawahnya, JANGAN ngambang terpisah sendirian di udara tanpa part lain di dekatnya.",
    "3. Kalau subjeknya simetris kiri-kanan (makhluk, kendaraan, dst), bikin pasangan part kiri & kanan dengan posisi X yang dicerminkan persis (mirror), biar gak miring sebelah.",
    "4. Kasih variasi warna buat kesan shading: bagian atas sedikit lebih terang, bagian bawah/dasar sedikit lebih gelap dari warna utamanya.",
    "5. Pilih shape yang paling mendekati bentuk aslinya per bagian (jangan asal Box semua) — gigi/sirip pakai Wedge atau Prism kecil berbaris, bukan satu Prism besar sendirian.",
    "6. Hanya beri field animation pada part yang masuk akal untuk beranimasi (misal baling-baling, mata berkedip via pulse, bagian yang mengambang). Jangan beri animation pada semua part.",
    "",
    'Buatkan model untuk deskripsi berikut: "' + promptRaw + '"',
  ].join("\n");
}

function extractJsonArray(text) {
  if (typeof text !== "string") return null;
  const cleaned = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.parts)) return parsed.parts;
    } catch {}
  }
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.parts)) return parsed.parts;
  } catch {}
  return null;
}

function fallbackParts(promptRaw) {
  const p = String(promptRaw || "").toLowerCase();
  const has = (...words) => words.some((w) => p.includes(w));
  if (has("pedang", "sword", "katana")) {
    return [
      { name: "Blade", shape: "Box", size: [0.35, 3.2, 0.12], position: [0, 2.1, 0], color: [210, 215, 225], materialPreset: "Metal" },
      { name: "Guard", shape: "Box", size: [1.5, 0.22, 0.28], position: [0, 0.5, 0], color: [190, 150, 40], materialPreset: "Metal" },
      { name: "Handle", shape: "Cylinder", size: [0.28, 1.0, 0.28], position: [0, 0.0, 0], color: [90, 50, 30], materialPreset: "SmoothPlastic" },
      { name: "Pommel", shape: "Sphere", size: [0.38, 0.38, 0.38], position: [0, -0.6, 0], color: [190, 150, 40], materialPreset: "Metal" },
    ];
  }
  if (has("rumah", "house", "home", "gedung", "building")) {
    return [
      { name: "Base", shape: "Box", size: [4, 2.5, 4], position: [0, 1.25, 0], color: [225, 205, 165], materialPreset: "SmoothPlastic" },
      { name: "Roof", shape: "Pyramid", size: [4.6, 2.0, 4.6], position: [0, 3.5, 0], color: [200, 60, 50], materialPreset: "SmoothPlastic" },
      { name: "Door", shape: "Box", size: [0.9, 1.6, 0.12], position: [0, 0.8, 2.05], color: [110, 70, 40], materialPreset: "SmoothPlastic" },
    ];
  }
  if (has("pohon", "tree")) {
    return [
      { name: "Trunk", shape: "Cylinder", size: [0.6, 2.8, 0.6], position: [0, 1.4, 0], color: [120, 75, 40], materialPreset: "SmoothPlastic" },
      { name: "Leaves1", shape: "Cone", size: [2.6, 2.4, 2.6], position: [0, 3.9, 0], color: [45, 160, 70], materialPreset: "SmoothPlastic" },
    ];
  }
  if (has("robot")) {
    return [
      { name: "LegL", shape: "Box", size: [0.4, 1.0, 0.4], position: [-0.35, 0.5, 0], color: [150, 155, 165], materialPreset: "Metal" },
      { name: "LegR", shape: "Box", size: [0.4, 1.0, 0.4], position: [0.35, 0.5, 0], color: [150, 155, 165], materialPreset: "Metal" },
      { name: "Torso", shape: "Box", size: [1.2, 1.2, 0.7], position: [0, 1.6, 0], color: [90, 110, 140], materialPreset: "Metal" },
      { name: "Head", shape: "Box", size: [0.8, 0.8, 0.8], position: [0, 2.6, 0], color: [170, 180, 195], materialPreset: "Metal" },
      { name: "EyeL", shape: "Sphere", size: [0.18, 0.18, 0.18], position: [-0.2, 2.65, 0.41], color: [255, 60, 60], materialPreset: "Neon", animation: { type: "pulse", speed: 2, amplitude: 0.5 } },
      { name: "EyeR", shape: "Sphere", size: [0.18, 0.18, 0.18], position: [0.2, 2.65, 0.41], color: [255, 60, 60], materialPreset: "Neon", animation: { type: "pulse", speed: 2, amplitude: 0.5 } },
      { name: "ArmL", shape: "Box", size: [0.35, 1.0, 0.35], position: [-0.8, 1.55, 0], color: [90, 110, 140], materialPreset: "Metal" },
      { name: "ArmR", shape: "Box", size: [0.35, 1.0, 0.35], position: [0.8, 1.55, 0], color: [90, 110, 140], materialPreset: "Metal" },
    ];
  }
  return [
    { name: "Base", shape: "Box", size: [2.2, 2.2, 2.2], position: [0, 1.1, 0], color: [255, 123, 77], materialPreset: "SmoothPlastic" },
    { name: "Top", shape: "Cone", size: [1.2, 1.2, 1.2], position: [0, 2.6, 0], color: [255, 200, 90], materialPreset: "Metal" },
  ];
}

async function fetchWithTimeout(url, options, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...options, signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}

async function generatePartsKeyless(promptRaw) {
  const system = "Kamu generator model 3D Roblox. Balas HANYA JSON array parts.";
  const user = buildPrompt(promptRaw);
  try {
    const res = await fetchWithTimeout("https://text.pollinations.ai/openai", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai", messages: [{ role: "system", content: system }, { role: "user", content: user }], temperature: 0.4 }),
    }, 6500);
    if (res.ok) {
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content || "";
      const raw = extractJsonArray(content);
      const parts = raw ? sanitizeParts(raw) : null;
      if (parts) return parts;
    }
  } catch (e) { console.error("Pollinations openai failed:", e.message); }
  try {
    const url = "https://text.pollinations.ai/" + encodeURIComponent(system + "\n\n" + user);
    const res = await fetchWithTimeout(url, { method: "GET" }, 5000);
    if (res.ok) {
      const text = await res.text();
      const raw = extractJsonArray(text);
      const parts = raw ? sanitizeParts(raw) : null;
      if (parts) return parts;
    }
  } catch (e) { console.error("Pollinations GET failed:", e.message); }
  return null;
}

async function generateParts(promptRaw) {
  if (anthropic) {
    try {
      const msg = await anthropic.messages.create({
        model: "claude-sonnet-4-20250514", max_tokens: 4096,
        messages: [{ role: "user", content: buildPrompt(promptRaw) }],
      });
      const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      const raw = extractJsonArray(text);
      const parts = raw ? sanitizeParts(raw) : null;
      if (parts) return parts;
    } catch (err) { console.error("Anthropic generate failed:", err.message); }
  }
  const keyless = await generatePartsKeyless(promptRaw);
  if (keyless) return keyless;
  return fallbackParts(promptRaw);
}

// ============================================================
// Roblox .rbxmx export
// ============================================================
const SHAPE_ENUM = { Sphere: 0, Box: 1, Cylinder: 2, Cone: 2, Wedge: 1, Torus: 2, Capsule: 2, Pyramid: 1, Prism: 2 };
const WEDGE_SHAPES = new Set(["Wedge"]);
const MESH_TYPE_PYRAMID = 8;

function xmlEscape(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function rotationMatrixXYZ(rx, ry, rz) {
  const a = Math.cos(rx), b = Math.sin(rx);
  const c = Math.cos(ry), d = Math.sin(ry);
  const e = Math.cos(rz), f = Math.sin(rz);
  const ae = a * e, af = a * f, be = b * e, bf = b * f;
  return {
    R00: c * e, R01: -c * f, R02: d,
    R10: af + be * d, R11: ae - bf * d, R12: -b * c,
    R20: bf - ae * d, R21: be + af * d, R22: a * c,
  };
}

function partToXml(p, idx) {
  const refId = "ROBLEND-" + idx + "-" + Date.now().toString(36);
  const size = p.size.map((v) => Math.max(0.05, v));
  const [x, y, z] = p.position;
  const [r, g, b] = p.color;
  const packed = (r << 16) | (g << 8) | b;
  const isWedge = WEDGE_SHAPES.has(p.shape);
  const isPyramid = p.shape === "Pyramid";
  const className = isWedge ? "WedgePart" : "Part";
  const shapeNum = SHAPE_ENUM[p.shape] ?? 1;
  const shapeLine = isWedge ? "" : `\n    <int name="shape">${shapeNum}</int>`;
  const meshRef = isPyramid ? "ROBLEND-MESH-" + idx + "-" + Date.now().toString(36) : null;
  const meshItem = isPyramid ? `
  <Item class="SpecialMesh" referent="${meshRef}">
   <Properties>
    <token name="MeshType">${MESH_TYPE_PYRAMID}</token>
    <Vector3 name="Scale"><X>1</X><Y>1</Y><Z>1</Z></Vector3>
   </Properties>
  </Item>` : "";
  const transparency = p.materialPreset === "Glass" ? 0.5 : 0;
  const wedgeYFix = isWedge ? Math.PI : 0;
  const m = rotationMatrixXYZ(p.rotationX || 0, (p.rotationY || 0) + wedgeYFix, p.rotationZ || 0);
  return `  <Item class="${className}" referent="${refId}">
   <Properties>
    <string name="Name">${xmlEscape(p.name)}</string>
    <Vector3 name="size"><X>${size[0].toFixed(3)}</X><Y>${size[1].toFixed(3)}</Y><Z>${size[2].toFixed(3)}</Z></Vector3>
    <CoordinateFrame name="CFrame">
     <X>${x.toFixed(3)}</X><Y>${y.toFixed(3)}</Y><Z>${z.toFixed(3)}</Z>
     <R00>${m.R00.toFixed(4)}</R00><R01>${m.R01.toFixed(4)}</R01><R02>${m.R02.toFixed(4)}</R02>
     <R10>${m.R10.toFixed(4)}</R10><R11>${m.R11.toFixed(4)}</R11><R12>${m.R12.toFixed(4)}</R12>
     <R20>${m.R20.toFixed(4)}</R20><R21>${m.R21.toFixed(4)}</R21><R22>${m.R22.toFixed(4)}</R22>
    </CoordinateFrame>
    <Color3uint8 name="Color3uint8">${packed}</Color3uint8>${shapeLine}
    <string name="Material">${p.materialPreset}</string>
    <float name="Transparency">${transparency}</float>
    <bool name="Anchored">true</bool>
    <bool name="CanCollide">true</bool>
   </Properties>${meshItem}
  </Item>`;
}

function buildRbxmx(parts) {
  const items = parts.map(partToXml).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd" version="4">
 <Item class="Model" referent="ROBLEND-ROOT">
  <Properties><string name="Name">RoBlend Export</string></Properties>
${items}
 </Item>
</roblox>
`;
}

// ============================================================
// MCP server factory
// ============================================================
const ANIMATION_SHAPE = z.object({
  type: z.enum(["spin", "bob", "pulse"]),
  speed: z.number().default(1),
  amplitude: z.number().default(0.3),
}).nullable().optional();

const PART_SHAPE = z.object({
  name: z.string().optional(),
  shape: z.enum(["Box", "Sphere", "Cylinder", "Cone", "Wedge", "Torus", "Capsule", "Pyramid", "Prism"]).default("Box"),
  size: z.tuple([z.number(), z.number(), z.number()]).default([1, 1, 1]),
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0.5, 0]),
  rotationX: z.number().default(0),
  rotationY: z.number().default(0),
  rotationZ: z.number().default(0),
  color: z.tuple([z.number(), z.number(), z.number()]).default([255, 123, 77]),
  materialPreset: z.enum(["SmoothPlastic", "Metal", "Neon", "Glass"]).default("SmoothPlastic"),
  animation: ANIMATION_SHAPE,
});

function registerToolCompat(server, name, config, handler) {
  if (typeof server.registerTool === "function") server.registerTool(name, config, handler);
  else {
    const schema = config.inputSchema ? config.inputSchema.shape || config.inputSchema : {};
    server.tool(name, config.description || "", schema, handler);
  }
}

function createMcpServer() {
  const server = new McpServer({ name: "roblend", version: SERVER_VERSION });

  registerToolCompat(server, "roblend_generate_model", {
    title: "Generate a RoBlend 3D model",
    description: "Describe an object in any language and this replaces the current scene with Roblox-style blocky 3D parts (baseplate 1000x1000 otomatis dipertahankan). Berjalan tanpa API key: coba keyless LLM lalu fallback prosedural.",
    inputSchema: { prompt: z.string().min(1) },
  }, async ({ prompt }) => {
    const parts = await generateParts(prompt);
    await saveScene({ parts });
    return { content: [{ type: "text", text: `Generated ${parts.length} part(s) for "${prompt}" (server v${SERVER_VERSION}).\n\n${JSON.stringify(parts, null, 2)}` }] };
  });

  registerToolCompat(server, "roblend_set_scene", {
    title: "Replace the whole RoBlend scene with parts you design",
    description: "Replaces the entire scene with a list of parts YOU design yourself. Baseplate 1000x1000 otomatis tetap dipertahankan.",
    inputSchema: { parts: z.array(PART_SHAPE).min(1).max(200) },
  }, async ({ parts }) => {
    const sanitized = sanitizeParts(parts) || [];
    await saveScene({ parts: sanitized });
    return { content: [{ type: "text", text: `Scene replaced with ${sanitized.length} part(s).` }] };
  });

  registerToolCompat(server, "roblend_add_part", {
    title: "Add one part to the RoBlend scene",
    description: "Adds a single part to the current scene without clearing existing parts. Bisa diberi field animation (spin/bob/pulse).",
    inputSchema: {
      name: z.string().optional(),
      shape: z.enum(["Box", "Sphere", "Cylinder", "Cone", "Wedge", "Torus", "Capsule", "Pyramid", "Prism"]).default("Box"),
      size: z.tuple([z.number(), z.number(), z.number()]).default([1, 1, 1]),
      position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0.5, 0]),
      rotationX: z.number().default(0),
      rotationY: z.number().default(0),
      rotationZ: z.number().default(0),
      color: z.tuple([z.number(), z.number(), z.number()]).default([255, 123, 77]),
      materialPreset: z.enum(["SmoothPlastic", "Metal", "Neon", "Glass"]).default("SmoothPlastic"),
      animation: ANIMATION_SHAPE,
    },
  }, async (input) => {
    const scene = await loadScene();
    const part = sanitizePart(input, scene.parts.length);
    scene.parts.push(part);
    await saveScene(scene);
    return { content: [{ type: "text", text: `Added part "${part.name}". Scene now has ${scene.parts.length} part(s).` }] };
  });

  registerToolCompat(server, "roblend_set_animation", {
    title: "Set or clear animation on an existing part",
    description: "Sets (or clears, with type omitted/null) the animation of one existing part by name or id.",
    inputSchema: {
      nameOrId: z.string(),
      animation: ANIMATION_SHAPE,
    },
  }, async ({ nameOrId, animation }) => {
    const scene = await loadScene();
    const part = scene.parts.find((p) => p.name === nameOrId || p.id === nameOrId);
    if (!part) return { content: [{ type: "text", text: `Part "${nameOrId}" not found.` }] };
    part.animation = sanitizeAnimation(animation);
    await saveScene(scene);
    return { content: [{ type: "text", text: `Animation for "${part.name}" set to ${JSON.stringify(part.animation)}.` }] };
  });

  registerToolCompat(server, "roblend_list_parts", {
    title: "List parts in the RoBlend scene", description: "Returns every part currently in the scene (termasuk Baseplate).",
  }, async () => {
    const scene = await loadScene();
    return { content: [{ type: "text", text: JSON.stringify(scene.parts, null, 2) }] };
  });

  registerToolCompat(server, "roblend_remove_part", {
    title: "Remove a part from the RoBlend scene",
    description: "Removes one part by its name or id. Baseplate tidak bisa dihapus lewat tool ini.",
    inputSchema: { nameOrId: z.string() },
  }, async ({ nameOrId }) => {
    const scene = await loadScene();
    if (nameOrId === "Baseplate" || nameOrId === BASEPLATE_ID) {
      return { content: [{ type: "text", text: "Baseplate tidak bisa dihapus." }] };
    }
    const before = scene.parts.length;
    scene.parts = scene.parts.filter((p) => p.name !== nameOrId && p.id !== nameOrId);
    await saveScene(scene);
    return { content: [{ type: "text", text: `Removed ${before - scene.parts.length} part(s). ${scene.parts.length} remain.` }] };
  });

  registerToolCompat(server, "roblend_clear_scene", {
    title: "Clear the RoBlend scene", description: "Deletes every part in the current scene except the baseplate.",
  }, async () => {
    await saveScene({ parts: [] });
    return { content: [{ type: "text", text: "Scene cleared (baseplate tetap ada)." }] };
  });

  registerToolCompat(server, "roblend_export_rbxmx", {
    title: "Export the RoBlend scene as a Roblox .rbxmx model", description: "Returns the current scene as Roblox XML (.rbxmx) text.",
  }, async () => {
    const scene = await loadScene();
    if (!scene.parts.length) return { content: [{ type: "text", text: "Scene is empty — nothing to export." }] };
    return { content: [{ type: "text", text: buildRbxmx(scene.parts) }] };
  });

  registerToolCompat(server, "roblend_server_info", {
    title: "Info versi & update server RoBlend",
    description: "Returns current RoBlend server version, last updated time, deployment info, and changelog.",
  }, async () => {
    return { content: [{ type: "text", text: JSON.stringify(serverInfo(), null, 2) }] };
  });

  return server;
}

// ============================================================
// Shared geometry helper
// ============================================================
const GEOMETRY_SCRIPT = `
function fitGeometry(geo, size) {
  geo.computeBoundingBox();
  const center = new THREE.Vector3();
  geo.boundingBox.getCenter(center);
  geo.translate(-center.x, -center.y, -center.z);
  geo.computeBoundingBox();
  const s = new THREE.Vector3();
  geo.boundingBox.getSize(s);
  const sx = Math.max(0.05, size[0]);
  const sy = Math.max(0.05, size[1]);
  const sz = Math.max(0.05, size[2]);
  geo.scale(sx / Math.max(1e-5, s.x), sy / Math.max(1e-5, s.y), sz / Math.max(1e-5, s.z));
  return geo;
}
function makeWedgeGeometry() {
  const v = [-0.5,-0.5,-0.5, 0.5,-0.5,-0.5, -0.5,0.5,-0.5, 0.5,0.5,-0.5, -0.5,-0.5,0.5, 0.5,-0.5,0.5];
  const idx = [0,1,3, 0,3,2, 0,4,5, 0,5,1, 0,2,4, 1,5,3, 2,3,5, 2,5,4];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}
function makePyramidGeometry() {
  const v = [-0.5,-0.5,-0.5, 0.5,-0.5,-0.5, 0.5,-0.5,0.5, -0.5,-0.5,0.5, 0,0.5,0];
  const idx = [0,1,4, 1,2,4, 2,3,4, 3,0,4, 0,3,2, 0,2,1];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}
function makeCapsuleGeometry() {
  const pts = [];
  const r = 0.25; const seg = 8;
  for (let i = 0; i <= seg; i++) { const t = -Math.PI/2 + (Math.PI/2) * (i/seg); pts.push(new THREE.Vector2(Math.max(0.001, r * Math.cos(t)), -0.25 + r * Math.sin(t))); }
  for (let i = 0; i <= seg; i++) { const t = (Math.PI/2) * (i/seg); pts.push(new THREE.Vector2(Math.max(0.001, r * Math.cos(t)), 0.25 + r * Math.sin(t))); }
  return new THREE.LatheGeometry(pts, 20);
}
function makeGeometry(shape, size) {
  let geo;
  if (shape === 'Sphere') geo = new THREE.SphereGeometry(0.5, 20, 16);
  else if (shape === 'Cylinder') geo = new THREE.CylinderGeometry(0.5, 0.5, 1, 20);
  else if (shape === 'Cone') geo = new THREE.ConeGeometry(0.5, 1, 20);
  else if (shape === 'Wedge') geo = makeWedgeGeometry();
  else if (shape === 'Pyramid') geo = makePyramidGeometry();
  else if (shape === 'Torus') { geo = new THREE.TorusGeometry(0.35, 0.15, 12, 32); geo.rotateX(Math.PI/2); }
  else if (shape === 'Capsule') geo = makeCapsuleGeometry();
  else if (shape === 'Prism') geo = new THREE.CylinderGeometry(0.5, 0.5, 1, 6);
  else geo = new THREE.BoxGeometry(1, 1, 1);
  return fitGeometry(geo, size);
}
`;

// ============================================================
// Viewer (dengan joystick, animasi, dan toolbar tambah part)
// ============================================================
const VIEWER_HTML = `<!doctype html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>RoBlend — Live Viewer</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: 'Segoe UI', sans-serif; background: #12121c; color: #e7e7ec; height: 100vh; overflow: hidden; }
  #canvas3d { width: 100%; height: 100%; display: block; touch-action: none; cursor: grab; }
  #canvas3d:active { cursor: grabbing; }
  .pill { position: fixed; top: 14px; left: 14px; display: flex; align-items: center; gap: 7px; background: rgba(12,12,15,0.75); border: 1px solid #2a2a33; padding: 7px 12px; border-radius: 7px; font-size: 12px; color: #c9c9d1; z-index: 20; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #39d97a; display: inline-block; }
  .stat-chip { position: fixed; bottom: 14px; left: 120px; background: rgba(12,12,15,0.75); border: 1px solid #2a2a33; padding: 6px 11px; border-radius: 6px; font-family: monospace; font-size: 11px; color: #9c9ca5; z-index: 20; }
  .hint { position: fixed; top: 14px; right: 14px; background: rgba(12,12,15,0.75); border: 1px solid #2a2a33; padding: 6px 11px; border-radius: 6px; font-size: 11px; color: #80808a; z-index: 20; }
  .empty { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; color: #6f6f78; font-size: 13px; padding: 20px; }

  /* FITUR BARU: Joystick kiri = gerak kamera */
  #joyL { position: fixed; left: 24px; bottom: 24px; width: 100px; height: 100px; border-radius: 50%;
    background: rgba(255,255,255,0.07); border: 1px solid rgba(255,255,255,0.15); touch-action: none; z-index: 20; }
  #joyLStick { position: absolute; left: 32px; top: 32px; width: 36px; height: 36px; border-radius: 50%;
    background: rgba(255,140,80,0.55); pointer-events: none; }

  /* FITUR BARU: Toolbar tambah part */
  #toolbar { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); display: flex; gap: 6px;
    background: rgba(12,12,15,0.8); border: 1px solid #2a2a33; padding: 6px; border-radius: 8px; z-index: 20; flex-wrap: wrap; max-width: 90vw; justify-content: center; }
  #toolbar button { background: #2a2f3d; color: #fff; border: 1px solid #3a3f4d; border-radius: 6px;
    padding: 6px 10px; font-size: 11px; cursor: pointer; }
  #toolbar button:hover { background: #ff6b4a; }
  #toolbar button:disabled { opacity: 0.5; cursor: wait; }
</style>
</head>
<body>
<canvas id="canvas3d"></canvas>
<div class="pill"><span class="dot"></span>RoBlend Live Viewer — <span id="updatedAt">memuat…</span></div>
<div class="stat-chip">Parts <b id="partCount" style="color:#ffc24d;">0</b></div>
<div class="hint">Drag: orbit · Scroll: zoom · Joystick: gerak</div>
<div class="empty" id="emptyMsg" style="display:none;">Scene masih kosong.<br>Minta Claude bikin sesuatu lewat tool RoBlend.</div>

<div id="toolbar">
  <button onclick="addPart('Box')">+ Box</button>
  <button onclick="addPart('Sphere')">+ Sphere</button>
  <button onclick="addPart('Cylinder')">+ Cylinder</button>
  <button onclick="addPart('Cone')">+ Cone</button>
  <button onclick="addPart('Wedge')">+ Wedge</button>
  <button onclick="addPart('Torus')">+ Torus</button>
</div>

<div id="joyL"><div id="joyLStick"></div></div>

<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script>
<script>
${GEOMETRY_SCRIPT}
const canvas = document.getElementById('canvas3d');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1d1d23);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 2000);
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
scene.add(new THREE.AmbientLight(0xffffff, 0.6));
const dirLight = new THREE.DirectionalLight(0xffffff, 0.9);
dirLight.position.set(5, 10, 7);
scene.add(dirLight);
scene.add(new THREE.GridHelper(1000, 100, 0x444455, 0x2a2a33));

let meshes = [];
let meshData = []; // {mesh, part, baseY}
let camAngleX = 0.6, camAngleY = 0.5, camDist = 14;
let camTarget = new THREE.Vector3(0, 0.5, 0); // FITUR BARU: target kamera bisa digeser joystick

function updateCamera() {
  camera.position.x = camTarget.x + camDist * Math.sin(camAngleX) * Math.cos(camAngleY);
  camera.position.y = camTarget.y + camDist * Math.sin(camAngleY) + 2;
  camera.position.z = camTarget.z + camDist * Math.cos(camAngleX) * Math.cos(camAngleY);
  camera.lookAt(camTarget);
}
updateCamera();

// --- drag untuk orbit kamera (mouse/touch di luar joystick & toolbar) ---
let isDragging = false, prevX = 0, prevY = 0;
canvas.addEventListener('pointerdown', (e) => { isDragging = true; prevX = e.clientX; prevY = e.clientY; });
window.addEventListener('pointerup', () => { isDragging = false; });
canvas.addEventListener('pointermove', (e) => {
  if (!isDragging) return;
  camAngleX -= (e.clientX - prevX) * 0.01;
  camAngleY = Math.max(-1.4, Math.min(1.4, camAngleY + (e.clientY - prevY) * 0.01));
  prevX = e.clientX; prevY = e.clientY;
  updateCamera();
});
canvas.addEventListener('wheel', (e) => { e.preventDefault(); camDist = Math.max(3, Math.min(400, camDist + e.deltaY * 0.03)); updateCamera(); }, { passive: false });

// ============================================================
// FITUR BARU: Joystick movement (kiri = geser target kamera)
// ============================================================
const joyL = document.getElementById('joyL');
const joyLStick = document.getElementById('joyLStick');
let joyActive = false, joyStart = { x: 0, y: 0 };
let moveVec = { x: 0, y: 0 };
const JOY_RADIUS = 40;

function joyPointerDown(e) {
  joyActive = true;
  joyStart = { x: e.clientX, y: e.clientY };
  e.stopPropagation();
}
function joyPointerMove(e) {
  if (!joyActive) return;
  let dx = e.clientX - joyStart.x;
  let dy = e.clientY - joyStart.y;
  const len = Math.hypot(dx, dy);
  if (len > JOY_RADIUS) { dx = dx / len * JOY_RADIUS; dy = dy / len * JOY_RADIUS; }
  joyLStick.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
  moveVec.x = dx / JOY_RADIUS;
  moveVec.y = dy / JOY_RADIUS;
}
function joyPointerUp() {
  joyActive = false;
  moveVec = { x: 0, y: 0 };
  joyLStick.style.transform = 'translate(0,0)';
}
joyL.addEventListener('pointerdown', joyPointerDown);
window.addEventListener('pointermove', joyPointerMove);
window.addEventListener('pointerup', joyPointerUp);

function applyJoystickMovement() {
  if (moveVec.x === 0 && moveVec.y === 0) return;
  const forward = new THREE.Vector3(Math.sin(camAngleX), 0, Math.cos(camAngleX));
  const right = new THREE.Vector3(Math.sin(camAngleX + Math.PI / 2), 0, Math.cos(camAngleX + Math.PI / 2));
  const speed = 0.35;
  camTarget.addScaledVector(forward, -moveVec.y * speed);
  camTarget.addScaledVector(right, moveVec.x * speed);
  updateCamera();
}

// ============================================================
// Material + animasi
// ============================================================
function applyMaterialPreset(mat, preset) {
  mat.metalness = 0; mat.roughness = 0.55; mat.transparent = false; mat.opacity = 1;
  mat.emissive = new THREE.Color(0x000000); mat.emissiveIntensity = 1;
  if (preset === 'Metal') { mat.metalness = 0.9; mat.roughness = 0.28; }
  else if (preset === 'Glass') { mat.transparent = true; mat.opacity = 0.35; mat.roughness = 0.05; }
  else if (preset === 'Neon') { mat.emissive = mat.color.clone(); mat.emissiveIntensity = 0.9; mat.roughness = 0.4; }
}

// FITUR BARU: animasi per part (spin/bob/pulse)
function applyAnimation(entry, t) {
  const anim = entry.part.animation;
  if (!anim) return;
  if (anim.type === 'spin') {
    entry.mesh.rotation.y += 0.016 * (anim.speed || 1);
  } else if (anim.type === 'bob') {
    entry.mesh.position.y = entry.baseY + Math.sin(t * (anim.speed || 1)) * (anim.amplitude || 0.3);
  } else if (anim.type === 'pulse') {
    const s = 1 + Math.sin(t * (anim.speed || 1) * 2) * 0.15 * (anim.amplitude || 1);
    entry.mesh.scale.set(s, s, s);
  }
}

function rebuildScene(parts) {
  meshes.forEach((m) => { scene.remove(m); m.geometry.dispose(); m.material.dispose(); });
  meshes = []; meshData = [];
  parts.forEach((p) => {
    const geo = makeGeometry(p.shape, p.size);
    const colorInt = (p.color[0] << 16) | (p.color[1] << 8) | p.color[2];
    const mat = new THREE.MeshStandardMaterial({ color: colorInt, side: THREE.DoubleSide });
    applyMaterialPreset(mat, p.materialPreset);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(p.position[0], p.position[1], p.position[2]);
    mesh.rotation.set(p.rotationX || 0, p.rotationY || 0, p.rotationZ || 0);
    scene.add(mesh); meshes.push(mesh);
    meshData.push({ mesh, part: p, baseY: p.position[1] });
  });
  document.getElementById('partCount').textContent = parts.length;
  document.getElementById('emptyMsg').style.display = parts.length ? 'none' : 'flex';
}

let lastUpdatedAt = null;
async function pollScene() {
  try {
    const res = await fetch('/scene.json', { cache: 'no-store' });
    const data = await res.json();
    if (data.updatedAt !== lastUpdatedAt) {
      lastUpdatedAt = data.updatedAt;
      rebuildScene(data.parts || []);
      document.getElementById('updatedAt').textContent = data.updatedAt ? 'diperbarui ' + new Date(data.updatedAt).toLocaleTimeString() : 'belum ada perubahan';
    }
  } catch { document.getElementById('updatedAt').textContent = 'gagal memuat scene'; }
}
pollScene(); setInterval(pollScene, 2000);

// ============================================================
// FITUR BARU: Toolbar tambah part langsung dari viewer
// ============================================================
async function addPart(shape) {
  const btns = document.querySelectorAll('#toolbar button');
  btns.forEach((b) => (b.disabled = true));
  try {
    await fetch('/api/add-part', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shape,
        size: [1, 1, 1],
        position: [camTarget.x, 1, camTarget.z],
        color: [255, 123, 77],
        materialPreset: 'SmoothPlastic',
      }),
    });
    lastUpdatedAt = null; // paksa refresh di poll berikutnya
    await pollScene();
  } catch (e) {
    console.error('Gagal tambah part:', e);
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}
window.addPart = addPart;

function resize() { const w = window.innerWidth, h = window.innerHeight; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); }
window.addEventListener('resize', resize); resize();

function animate(timeMs) {
  requestAnimationFrame(animate);
  const t = timeMs / 1000;
  applyJoystickMovement();
  meshData.forEach((entry) => applyAnimation(entry, t));
  renderer.render(scene, camera);
}
requestAnimationFrame(animate);
</script>
</body>
</html>`;

// ============================================================
// Express app + routes
// ============================================================
const app = express();
app.use(express.json({ limit: "2mb" }));

app.get("/version", (req, res) => res.json(serverInfo()));

app.get("/scene.json", async (req, res) => {
  const scene = await loadScene();
  res.json(scene);
});

app.get("/viewer", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(VIEWER_HTML);
});

// FITUR BARU: endpoint toolbar tambah part dari browser
app.post("/api/add-part", async (req, res) => {
  try {
    const scene = await loadScene();
    const part = sanitizePart(req.body, scene.parts.length);
    scene.parts.push(part);
    const saved = await saveScene(scene);
    res.json({ ok: true, part, updatedAt: saved.updatedAt });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post("/api/set-animation", async (req, res) => {
  try {
    const { nameOrId, animation } = req.body || {};
    const scene = await loadScene();
    const part = scene.parts.find((p) => p.name === nameOrId || p.id === nameOrId);
    if (!part) return res.status(404).json({ ok: false, error: "Part not found" });
    part.animation = sanitizeAnimation(animation);
    const saved = await saveScene(scene);
    res.json({ ok: true, part, updatedAt: saved.updatedAt });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// MCP endpoint
const mcpServer = createMcpServer();
app.all("/mcp", async (req, res) => {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => transport.close());
  await mcpServer.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`RoBlend server v${SERVER_VERSION} jalan di port ${PORT}`);
});
