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

// ============================================================
// INFO UPDATE SERVER
// ============================================================
const SERVER_VERSION = "2.3.0";
const SERVER_UPDATED_AT = "2026-02-20T12:00:00.000Z";
const SERVER_CHANGELOG = [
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
// Scene persistence
// ============================================================
const memoryScenes = new Map();

async function loadScene() {
  const token = currentToken();
  const blobName = sceneBlobName(token);
  if (!HAS_BLOB) {
    const s = memoryScenes.get(blobName);
    return s ? { name: s.name || "Scene", parts: s.parts || [], updatedAt: s.updatedAt || null }
             : { name: "Scene", parts: [], updatedAt: null };
  }
  try {
    const { blobs } = await list({ prefix: blobName, limit: 1 });
    if (!blobs.length) return { name: "Scene", parts: [], updatedAt: null };
    const res = await fetch(blobs[0].url, { cache: "no-store" });
    const data = await res.json();
    if (!Array.isArray(data.parts)) return { name: "Scene", parts: [], updatedAt: null };
    return { name: sanitizeSceneName(data.name) || "Scene", parts: data.parts, updatedAt: data.updatedAt || null };
  } catch {
    return { name: "Scene", parts: [], updatedAt: null };
  }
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
    parts: Array.isArray(scene.parts) ? scene.parts : [],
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

function clamp(n, lo, hi) {
  n = Number(n);
  if (!Number.isFinite(n)) n = lo;
  return Math.min(hi, Math.max(lo, n));
}

function sanitizePart(p, i) {
  p = p && typeof p === "object" ? p : {};
  const shape = ALLOWED_SHAPES.includes(p.shape) ? p.shape : "Box";
  const sizeIn = Array.isArray(p.size) ? p.size : [1, 1, 1];
  const size = [0, 1, 2].map((k) => clamp(sizeIn[k], 0.05, 30));
  const posIn = Array.isArray(p.position) ? p.position : [0, size[1] / 2, 0];
  const position = [clamp(posIn[0], -40, 40), clamp(posIn[1], -10, 60), clamp(posIn[2], -40, 40)];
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
  };
}

function sanitizeParts(raw) {
  if (!Array.isArray(raw)) return null;
  const parts = raw.slice(0, 40).map(sanitizePart);
  return parts.length ? parts : null;
}

// ============================================================
// AI generation (keyless-capable)
// ============================================================
function buildPrompt(promptRaw) {
  return [
    "Kamu membuat model 3D bergaya Roblox: blocky, tersusun dari primitif geometris sederhana.",
    'Balas HANYA dengan satu JSON array, tanpa teks lain dan tanpa blok markdown, berisi 1 sampai 16 objek "part".',
    "Setiap part adalah object dengan field persis berikut:",
    '{"name": string pendek, "shape": "Box"|"Sphere"|"Cylinder"|"Cone"|"Wedge"|"Torus"|"Capsule"|"Pyramid"|"Prism", "size": [x,y,z] (angka dalam stud, masing-masing 0.05-30), "position": [x,y,z] (posisi PUSAT part dalam stud; y=0 adalah lantai), "rotationX": angka (radian), "rotationY": angka (radian), "rotationZ": angka (radian), "color": [r,g,b] (0-255), "materialPreset": "SmoothPlastic"|"Metal"|"Neon"|"Glass"}',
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
      { name: "EyeL", shape: "Sphere", size: [0.18, 0.18, 0.18], position: [-0.2, 2.65, 0.41], color: [255, 60, 60], materialPreset: "Neon" },
      { name: "EyeR", shape: "Sphere", size: [0.18, 0.18, 0.18], position: [0.2, 2.65, 0.41], color: [255, 60, 60], materialPreset: "Neon" },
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
// Roblox's real Part.Shape enum only has 3 values (Ball=0, Block=1, Cylinder=2).
// RoBlend's extra shapes (Wedge, Torus, Capsule, Pyramid, Cone, Prism) have no
// native equivalent, so we pick the closest-fitting real Roblox class/shape:
// Wedge exports as the real "WedgePart" class (not a Shape number); flat-faced
// shapes (Pyramid, Prism) fall back to Block; round shapes (Cone, Torus,
// Capsule) fall back to Cylinder. This keeps the silhouette as close as
// possible to what RoBlend actually shows instead of everything collapsing
// into one shape.
const SHAPE_ENUM = { Sphere: 0, Box: 1, Cylinder: 2, Cone: 2, Wedge: 1, Torus: 2, Capsule: 2, Pyramid: 1, Prism: 1 };
const WEDGE_SHAPES = new Set(["Wedge"]);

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
  const size = p.size.map((v) => Math.max(0.05, v) * 4);
  const [x, y, z] = p.position;
  const [r, g, b] = p.color;
  const packed = (r << 16) | (g << 8) | b;
  const isWedge = WEDGE_SHAPES.has(p.shape);
  const className = isWedge ? "WedgePart" : "Part";
  const shapeNum = SHAPE_ENUM[p.shape] ?? 1;
  const shapeLine = isWedge ? "" : `\n    <int name="shape">${shapeNum}</int>`;
  const transparency = p.materialPreset === "Glass" ? 0.5 : 0;
  const m = rotationMatrixXYZ(p.rotationX || 0, p.rotationY || 0, p.rotationZ || 0);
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
   </Properties>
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
    description: "Describe an object in any language and this replaces the current scene with Roblox-style blocky 3D parts. Berjalan tanpa API key: coba keyless LLM lalu fallback prosedural.",
    inputSchema: { prompt: z.string().min(1) },
  }, async ({ prompt }) => {
    const parts = await generateParts(prompt);
    await saveScene({ parts });
    return { content: [{ type: "text", text: `Generated ${parts.length} part(s) for "${prompt}" (server v${SERVER_VERSION}).\n\n${JSON.stringify(parts, null, 2)}` }] };
  });

  registerToolCompat(server, "roblend_set_scene", {
    title: "Replace the whole RoBlend scene with parts you design",
    description: "Replaces the entire scene with a list of parts YOU design yourself.",
    inputSchema: { parts: z.array(PART_SHAPE).min(1).max(40) },
  }, async ({ parts }) => {
    const sanitized = sanitizeParts(parts) || [];
    await saveScene({ parts: sanitized });
    return { content: [{ type: "text", text: `Scene replaced with ${sanitized.length} part(s).` }] };
  });

  registerToolCompat(server, "roblend_add_part", {
    title: "Add one part to the RoBlend scene",
    description: "Adds a single part to the current scene without clearing existing parts.",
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
    },
  }, async (input) => {
    const scene = await loadScene();
    const part = sanitizePart(input, scene.parts.length);
    scene.parts.push(part);
    await saveScene(scene);
    return { content: [{ type: "text", text: `Added part "${part.name}". Scene now has ${scene.parts.length} part(s).` }] };
  });

  registerToolCompat(server, "roblend_list_parts", {
    title: "List parts in the RoBlend scene", description: "Returns every part currently in the scene.",
  }, async () => {
    const scene = await loadScene();
    return { content: [{ type: "text", text: JSON.stringify(scene.parts, null, 2) }] };
  });

  registerToolCompat(server, "roblend_remove_part", {
    title: "Remove a part from the RoBlend scene", description: "Removes one part by its name or id.",
    inputSchema: { nameOrId: z.string() },
  }, async ({ nameOrId }) => {
    const scene = await loadScene();
    const before = scene.parts.length;
    scene.parts = scene.parts.filter((p) => p.name !== nameOrId && p.id !== nameOrId);
    await saveScene(scene);
    return { content: [{ type: "text", text: `Removed ${before - scene.parts.length} part(s). ${scene.parts.length} remain.` }] };
  });

  registerToolCompat(server, "roblend_clear_scene", {
    title: "Clear the RoBlend scene", description: "Deletes every part in the current scene.",
  }, async () => {
    await saveScene({ parts: [] });
    return { content: [{ type: "text", text: "Scene cleared." }] };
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
// Viewer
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
  .pill { position: fixed; top: 14px; left: 14px; display: flex; align-items: center; gap: 7px; background: rgba(12,12,15,0.75); border: 1px solid #2a2a33; padding: 7px 12px; border-radius: 7px; font-size: 12px; color: #c9c9d1; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #39d97a; display: inline-block; }
  .stat-chip { position: fixed; bottom: 14px; left: 14px; background: rgba(12,12,15,0.75); border: 1px solid #2a2a33; padding: 6px 11px; border-radius: 6px; font-family: monospace; font-size: 11px; color: #9c9ca5; }
  .hint { position: fixed; bottom: 14px; right: 14px; background: rgba(12,12,15,0.75); border: 1px solid #2a2a33; padding: 6px 11px; border-radius: 6px; font-size: 11px; color: #80808a; }
  .empty { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; color: #6f6f78; font-size: 13px; padding: 20px; }
</style>
</head>
<body>
<canvas id="canvas3d"></canvas>
<div class="pill"><span class="dot"></span>RoBlend Live Viewer — <span id="updatedAt">memuat…</span></div>
<div class="stat-chip">Parts <b id="partCount" style="color:#ffc24d;">0</b></div>
<div class="hint">Drag: orbit · Scroll: zoom</div>
<div class="empty" id="emptyMsg" style="display:none;">Scene masih kosong.<br>Minta Claude bikin sesuatu lewat tool RoBlend.</div>
<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script>
<script>
${GEOMETRY_SCRIPT}
const canvas = document.getElementById('canvas3d');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1d1d23);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
scene.add(new THREE.AmbientLight(0xffffff, 0.6));
const dirLight = new THREE.DirectionalLight(0xffffff, 0.9);
dirLight.position.set(5, 10, 7);
scene.add(dirLight);
scene.add(new THREE.GridHelper(40, 40, 0x444455, 0x2a2a33));
let meshes = [];
let camAngleX = 0.6, camAngleY = 0.5, camDist = 14;
function updateCamera() {
  camera.position.x = camDist * Math.sin(camAngleX) * Math.cos(camAngleY);
  camera.position.y = camDist * Math.sin(camAngleY) + 2;
  camera.position.z = camDist * Math.cos(camAngleX) * Math.cos(camAngleY);
  camera.lookAt(0, 0.5, 0);
}
updateCamera();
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
canvas.addEventListener('wheel', (e) => { e.preventDefault(); camDist = Math.max(3, Math.min(60, camDist + e.deltaY * 0.015)); updateCamera(); }, { passive: false });
function applyMaterialPreset(mat, preset) {
  mat.metalness = 0; mat.roughness = 0.55; mat.transparent = false; mat.opacity = 1;
  mat.emissive = new THREE.Color(0x000000); mat.emissiveIntensity = 1;
  if (preset === 'Metal') { mat.metalness = 0.9; mat.roughness = 0.28; }
  else if (preset === 'Glass') { mat.transparent = true; mat.opacity = 0.35; mat.roughness = 0.05; }
  else if (preset === 'Neon') { mat.emissive = mat.color.clone(); mat.emissiveIntensity = 0.9; mat.roughness = 0.4; }
}
function rebuildScene(parts) {
  meshes.forEach((m) => { scene.remove(m); m.geometry.dispose(); m.material.dispose(); });
  meshes = [];
  parts.forEach((p) => {
    const geo = makeGeometry(p.shape, p.size);
    const colorInt = (p.color[0] << 16) | (p.color[1] << 8) | p.color[2];
    const mat = new THREE.MeshStandardMaterial({ color: colorInt, side: THREE.DoubleSide });
    applyMaterialPreset(mat, p.materialPreset);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(p.position[0], p.position[1], p.position[2]);
    mesh.rotation.set(p.rotationX || 0, p.rotationY || 0, p.rotationZ || 0);
    scene.add(mesh); meshes.push(mesh);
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
function resize() { const w = window.innerWidth, h = window.innerHeight; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); }
window.addEventListener('resize', resize); resize();
function animate() { requestAnimationFrame(animate); renderer.render(scene, camera); }
animate();
</script>
</body>
</html>`;

// ============================================================
// Lobby
// ============================================================
const LOBBY_HTML = `<!doctype html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>roblend</title>
<link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&display=swap" rel="stylesheet">
<style>
  :root { --bg-main:#0f1117; --bg-sidebar:#14171f; --bg-card:#1b1f2a; --accent:#2f6bff; --text-main:#ffffff; --text-muted:#9aa4bf; }
  * { box-sizing:border-box; margin:0; padding:0; font-family:'Press Start 2P', monospace; letter-spacing:0.5px; }
  body { background:var(--bg-main); color:var(--text-main); height:100vh; display:flex; flex-direction:column; overflow:hidden; }
  .topbar { height:60px; background:var(--bg-sidebar); border-bottom:2px solid #000; display:flex; align-items:center; justify-content:space-between; padding:0 20px; }
  .brand { display:flex; align-items:center; gap:10px; font-size:14px; font-weight:700; }
  .brand-logo { width:34px; height:34px; }
  .top-actions { display:flex; align-items:center; gap:10px; }
  .search-box { background:#0c0e14; border:2px solid #000; padding:8px 12px; color:#fff; width:160px; font-size:10px; }
  .btn-outline, .btn-primary, .btn-secondary { border:2px solid #000; box-shadow: inset 2px 2px 0 rgba(255,255,255,0.15), inset -2px -2px 0 rgba(0,0,0,0.6), 0 3px 0 #000; font-size:10px; cursor:pointer; }
  .btn-outline { background:#2a3040; color:#fff; padding:8px 12px; }
  .btn-primary { background:var(--accent); color:#fff; padding:12px; text-align:left; display:flex; gap:8px; align-items:center; font-weight:700; width:100%; }
  .btn-secondary { background:var(--bg-card); color:#fff; padding:10px; text-align:left; display:flex; gap:8px; align-items:center; width:100%; }
  .layout { display:flex; flex:1; overflow:hidden; }
  .sidebar { width:220px; background:var(--bg-sidebar); border-right:2px solid #000; padding:16px; display:flex; flex-direction:column; gap:10px; }
  .section-label { font-size:8px; margin-top:16px; color:var(--text-muted); }
  .nav-item { padding:10px 12px; cursor:pointer; font-size:10px; color:var(--text-muted); }
  .nav-item.active, .nav-item:hover { background:var(--accent); color:#fff; }
  .main { flex:1; padding:24px; overflow-y:auto; }
  h1 { font-size:18px; margin-bottom:24px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(160px,1fr)); gap:16px; }
  .card { background:var(--bg-card); border:2px solid #000; overflow:hidden; cursor:pointer; }
  .card-thumb { height:100px; background:#252b3b; display:flex; align-items:center; justify-content:center; }
  .card-thumb svg { width:36px; height:36px; fill:#ff6b4a; }
  .card-info { padding:12px; }
  .card-title { font-size:10px; margin-bottom:6px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .card-meta { font-size:8px; color:var(--text-muted); }
  .footer { height:56px; background:var(--bg-sidebar); border-top:2px solid #000; display:flex; align-items:center; padding:0 20px; gap:12px; font-size:10px; }
  .footer input { flex:1; max-width:400px; background:#0c0e14; border:2px solid #000; padding:8px 12px; color:#fff; font-size:10px; }
  #login-screen { position:fixed; inset:0; background:rgba(15,17,23,0.97); display:flex; align-items:center; justify-content:center; z-index:999; padding:16px; }
  #login-screen.hidden { opacity:0; visibility:hidden; pointer-events:none; }
  .login-box { background:var(--bg-sidebar); border:3px solid #000; padding:32px 28px; text-align:center; width:100%; max-width:340px; }
  .login-box h2 { margin-bottom:14px; font-size:13px; }
  .login-box p { font-size:8px; margin-bottom:20px; color:var(--text-muted); }
  .login-input { width:100%; background:#0c0e14; border:2px solid #000; padding:12px 14px; color:#fff; font-size:11px; margin-bottom:12px; text-align:center; }
  .login-btn { width:100%; background:var(--accent); color:#fff; border:2px solid #000; padding:14px; font-size:11px; font-weight:700; cursor:pointer; margin-bottom:12px; }
  .login-link { background:none; border:none; color:var(--text-muted); font-size:8px; cursor:pointer; text-decoration:underline; }
  .login-error { color:#ff5a5a; font-size:8px; margin-bottom:12px; display:none; }
  @media (max-width:720px) { .sidebar { display:none; } .search-box { display:none; } }
</style>
</head>
<body>
<div id="login-screen">
  <div class="login-box">
    <h2 id="login-title">Login roblend</h2>
    <p id="login-subtitle">Masukkan username &amp; password</p>
    <div class="login-error" id="login-error"></div>
    <input class="login-input" id="login-username" type="text" placeholder="username" maxlength="20" autocomplete="off">
    <input class="login-input" id="login-password" type="password" placeholder="password" maxlength="40">
    <button class="login-btn" id="login-btn" onclick="handleLogin()">Login</button>
    <button class="login-link" id="toggle-mode" onclick="toggleMode()">Belum punya akun? Daftar</button>
    <p style="margin-top:16px; font-size:7px; color:#5a637a;">*Akun tersimpan lokal di browser ini</p>
  </div>
</div>
<div id="app-content" style="display:none; height:100%; flex-direction:column;">
  <header class="topbar">
    <div class="brand">
      <svg class="brand-logo" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
        <rect width="64" height="64" fill="#0f1117"/>
        <rect x="2" y="2" width="60" height="60" fill="none" stroke="#000" stroke-width="4"/>
        <rect x="18" y="18" width="28" height="22" fill="#ff6b4a"/>
        <rect x="18" y="18" width="28" height="6" fill="#ff8a6b"/>
        <rect x="18" y="34" width="28" height="6" fill="#c94a2e"/>
        <rect x="24" y="26" width="6" height="6" fill="#0f1117"/>
        <rect x="34" y="26" width="6" height="6" fill="#0f1117"/>
        <rect x="26" y="28" width="2" height="2" fill="#fff"/>
        <rect x="36" y="28" width="2" height="2" fill="#fff"/>
        <rect x="8" y="24" width="10" height="6" fill="#ff6b4a"/>
        <rect x="4" y="18" width="6" height="14" fill="#ff6b4a"/>
        <rect x="46" y="24" width="10" height="6" fill="#ff6b4a"/>
        <rect x="54" y="18" width="6" height="14" fill="#ff6b4a"/>
        <rect x="22" y="40" width="6" height="8" fill="#c94a2e"/>
        <rect x="29" y="40" width="6" height="8" fill="#c94a2e"/>
        <rect x="36" y="40" width="6" height="8" fill="#c94a2e"/>
      </svg>
      <span>roblend</span>
    </div>
    <div class="top-actions">
      <input class="search-box" type="text" placeholder="Search">
      <button class="btn-outline" id="user-profile"><span id="user-name">@User</span></button>
      <button class="btn-outline" onclick="logout()">Logout</button>
    </div>
  </header>
  <div class="layout">
    <aside class="sidebar">
      <button class="btn-primary" onclick="openEditor()">+ New Experience</button>
      <button class="btn-secondary" onclick="openEditor()">Open from File...</button>
      <div class="section-label">JUMP TO</div>
      <div class="nav-item active">Home</div>
      <div class="nav-item" onclick="openEditor()">My Experiences</div>
      <div style="margin-top:auto; font-size:8px; color:var(--text-muted);">roblend &middot; MCP edition</div>
    </aside>
    <main class="main">
      <h1>Home</h1>
      <div class="section-label" style="margin-bottom:12px;">&#9662; Recent (dari cloud akun ini)</div>
      <div class="grid" id="recentGrid">
        <div class="card" id="loadingCard">
          <div class="card-thumb"><svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg></div>
          <div class="card-info"><div class="card-title">Memuat…</div><div class="card-meta">mengambil scene dari cloud</div></div>
        </div>
      </div>
    </main>
  </div>
  <footer class="footer">
    <span>Buka cepat:</span>
    <input type="text" id="quickOpenInput" placeholder="(opsional) catatan / nama scene">
    <button class="btn-outline" onclick="openEditor()">Open Editor</button>
    <span id="serverVerLobby" style="margin-left:auto; font-size:8px; color:var(--text-muted);"></span>
  </footer>
</div>
<script>
let mode = 'login';
function toggleMode() {
  mode = (mode === 'login') ? 'register' : 'login';
  document.getElementById('login-title').innerText = mode === 'login' ? 'Login roblend' : 'Daftar roblend';
  document.getElementById('login-subtitle').innerText = mode === 'login' ? 'Masukkan username & password' : 'Buat akun baru';
  document.getElementById('login-btn').innerText = mode === 'login' ? 'Login' : 'Daftar';
  document.getElementById('toggle-mode').innerText = mode === 'login' ? 'Belum punya akun? Daftar' : 'Sudah punya akun? Login';
  document.getElementById('login-error').style.display = 'none';
}
function showError(msg) { const el = document.getElementById('login-error'); el.innerText = msg; el.style.display = 'block'; }
function getUsers() { try { return JSON.parse(localStorage.getItem('roblend_users') || '{}'); } catch { return {}; } }
function saveUsers(users) { localStorage.setItem('roblend_users', JSON.stringify(users)); }
function genToken() { return Array.from(crypto.getRandomValues(new Uint8Array(12))).map((b) => b.toString(36)).join('').slice(0, 16); }
function handleLogin() {
  const username = document.getElementById('login-username').value.trim();
  const password = document.getElementById('login-password').value;
  if (!username || !password) return showError('Wajib diisi!');
  const users = getUsers();
  if (mode === 'register') {
    if (users[username]) return showError('Username sudah dipakai!');
    users[username] = { password, token: genToken() };
    saveUsers(users);
    finishLogin(username, users);
  } else {
    if (!users[username]) return showError('Akun tidak ditemukan!');
    if (users[username].password !== password) return showError('Password salah!');
    if (!users[username].token) { users[username].token = genToken(); saveUsers(users); }
    finishLogin(username, users);
  }
}
function finishLogin(username, users) {
  const token = users[username].token;
  const user = { name: username, token, avatar: 'https://api.dicebear.com/7.x/pixel-art/svg?seed=' + encodeURIComponent(username) };
  localStorage.setItem('roblend_session', JSON.stringify(user));
  showApp(user);
}
function showApp(user) {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app-content').style.display = 'flex';
  if (user) {
    document.getElementById('user-name').innerText = '@' + user.name;
    loadRecent(user.token);
  }
}
function logout() { localStorage.removeItem('roblend_session'); location.reload(); }
function openEditor() { window.location.href = '/editor'; }
document.getElementById('login-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') handleLogin(); });

function timeAgo(iso) {
  if (!iso) return 'belum pernah disimpan';
  try { return new Date(iso).toLocaleString('id-ID'); } catch { return iso; }
}
async function loadRecent(token) {
  const grid = document.getElementById('recentGrid');
  if (!grid) return;
  let data = null;
  try {
    const res = await fetch('/scene.json?token=' + encodeURIComponent(token), { cache: 'no-store' });
    data = await res.json();
  } catch {}
  grid.innerHTML = '';
  if (data && Array.isArray(data.parts)) {
    const card = document.createElement('div');
    card.className = 'card';
    card.onclick = openEditor;
    const thumb = document.createElement('div'); thumb.className = 'card-thumb';
    thumb.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg>';
    const info = document.createElement('div'); info.className = 'card-info';
    const title = document.createElement('div'); title.className = 'card-title';
    title.textContent = data.name || 'Scene';
    const meta = document.createElement('div'); meta.className = 'card-meta';
    meta.textContent = data.parts.length + ' part · ' + timeAgo(data.updatedAt);
    info.appendChild(title); info.appendChild(meta);
    card.appendChild(thumb); card.appendChild(info);
    grid.appendChild(card);
  }
  const newCard = document.createElement('div');
  newCard.className = 'card';
  newCard.onclick = openEditor;
  const thumb2 = document.createElement('div'); thumb2.className = 'card-thumb';
  thumb2.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg>';
  const info2 = document.createElement('div'); info2.className = 'card-info';
  const title2 = document.createElement('div'); title2.className = 'card-title';
  title2.textContent = '+ New Experience';
  const meta2 = document.createElement('div'); meta2.className = 'card-meta';
  meta2.textContent = 'Buka editor';
  info2.appendChild(title2); info2.appendChild(meta2);
  newCard.appendChild(thumb2); newCard.appendChild(info2);
  grid.appendChild(newCard);
}

async function loadServerVer() {
  try {
    const res = await fetch('/version', { cache: 'no-store' });
    const info = await res.json();
    const el = document.getElementById('serverVerLobby');
    if (el && info && info.version) el.textContent = 'server v' + info.version + (info.commit ? ' · ' + info.commit : '');
  } catch {}
}

window.onload = () => {
  loadServerVer();
  const saved = localStorage.getItem('roblend_session');
  if (saved) { try { showApp(JSON.parse(saved)); } catch { showApp(null); } }
};
</script>
</body>
</html>`;

// ============================================================
// Editor
// ============================================================
const EDITOR_HTML = `<!doctype html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>RoBlend</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Sora:wght@500;600;700;800&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  :root {
    --bg: #0f0f17;
    --panel: #171723;
    --panel2: #1c1c2a;
    --line: #28283c;
    --line-soft: #22223300;
    --text: #e8e8f0;
    --text-dim: #8c8ca0;
    --amber: #ffb020;
    --amber-soft: #ffc24d;
    --cyan: #4fd3e8;
    --danger: #ff5566;
  }
  body {
    font-family: 'Inter', sans-serif; color: var(--text); height: 100vh; overflow: hidden; font-size: 13px;
    background:
      radial-gradient(ellipse 900px 500px at 15% -10%, rgba(255,176,32,0.05), transparent 60%),
      radial-gradient(ellipse 700px 500px at 100% 110%, rgba(79,211,232,0.05), transparent 60%),
      var(--bg);
  }
  button { font-family: inherit; cursor: pointer; }
  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-thumb { background: #34344a; border-radius: 4px; }
  ::-webkit-scrollbar-track { background: transparent; }
  .app { width: 100%; height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
  .topbar { height: 46px; flex-shrink: 0; display: flex; align-items: center; gap: 8px; padding: 0 10px; background: var(--panel2); border-bottom: 1px solid #090910; box-shadow: 0 1px 0 rgba(255,176,32,0.06); }
  .logo { display: flex; align-items: center; gap: 8px; margin-right: 10px; font-family: 'Sora', sans-serif; font-weight: 700; font-size: 14.5px; letter-spacing: 0.2px; }
  .logo svg { filter: drop-shadow(0 0 5px rgba(255,176,32,0.5)); }
  .topbtn { display: flex; align-items: center; gap: 6px; background: var(--panel); border: 1px solid var(--line); color: #d4d4db; font-size: 11.5px; padding: 7px 11px; border-radius: 7px; transition: background 0.15s, border-color 0.15s, transform 0.1s; }
  .topbtn:hover { background: #22223344; border-color: #3a3a56; color: #fff; }
  .topbtn:active { transform: scale(0.96); }
  .topbtn.primary { background: linear-gradient(155deg, var(--amber-soft), var(--amber)); border-color: var(--amber); color: #1d1203; font-weight: 700; box-shadow: 0 0 0 rgba(255,176,32,0); }
  .topbtn.primary:hover { box-shadow: 0 2px 14px rgba(255,176,32,0.45); filter: brightness(1.04); }
  .name-input { background: #0b0b13; border: 1px solid var(--line); color: var(--text); font-size: 11.5px; padding: 7px 10px; border-radius: 7px; width: 150px; outline: none; transition: border-color 0.15s; }
  .name-input:focus { border-color: var(--amber); }
  .spacer { flex: 1; }
  .sync-pill { display: flex; align-items: center; gap: 6px; background: #0b0b13; border: 1px solid var(--line); border-radius: 7px; padding: 5px 10px; font-size: 11px; color: var(--text-dim); }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: #39d97a; display: inline-block; flex-shrink: 0; box-shadow: 0 0 6px rgba(57,217,122,0.7); }
  .dot.busy { background: #f5c24d; box-shadow: 0 0 6px rgba(245,194,77,0.7); }
  .ver-chip { background: #0b0b13; border: 1px solid var(--line); border-radius: 7px; padding: 5px 8px; font-size: 10.5px; color: var(--cyan); font-family: 'JetBrains Mono', monospace; }
  #updateBanner { display:none; background:#143a2a; border-bottom:1px solid #1f6b4a; color:#b9ffd6; padding:8px 12px; font-size:12px; align-items:center; gap:10px; }
  #updateBanner.show { display:flex; }
  #updateBanner button { margin-left:auto; background:#39d97a; border:none; color:#08281a; font-weight:700; padding:5px 12px; border-radius:6px; cursor:pointer; font-size:11.5px; }
  .main { flex: 1; display: flex; min-height: 0; overflow: hidden; }
  .toolbar { width: 52px; flex-shrink: 0; background: var(--panel); border-right: 1px solid #090910; display: flex; flex-direction: column; align-items: center; padding: 12px 0; gap: 6px; overflow-y: auto; }
  .tool-btn { width: 34px; height: 34px; flex-shrink: 0; border-radius: 8px; border: 1px solid var(--line); background: #1e1e2c; color: #9b9ba5; display: flex; align-items: center; justify-content: center; transition: background 0.15s, color 0.15s, transform 0.1s; }
  .tool-btn:hover { background: #262638; color: #fff; }
  .tool-btn:active { transform: scale(0.92); }
  .tool-btn.active { background: var(--amber); color: #1d1203; border-color: var(--amber); box-shadow: 0 0 10px rgba(255,176,32,0.4); }
  .tool-btn:disabled { opacity: 0.3; cursor: not-allowed; }
  .tool-divider { width: 24px; height: 1px; background: var(--line); margin: 6px 0; flex-shrink: 0; }
  .center { flex: 1; min-width: 0; display: flex; flex-direction: column; overflow: hidden; }
  .outliner { height: 150px; flex-shrink: 0; background: var(--bg); border-bottom: 1px solid #090910; display: flex; flex-direction: column; overflow: hidden; }
  .outliner-head { padding: 9px 12px; font-size: 10.5px; font-weight: 700; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.6px; flex-shrink: 0; }
  .outliner-list { flex: 1; overflow-y: auto; padding: 0 8px 8px; }
  .outliner-empty { color: #55555e; font-size: 11.5px; padding: 10px 8px; }
  .outliner-item { width: 100%; display: flex; align-items: center; gap: 8px; padding: 6px 8px; border: none; border-radius: 6px; text-align: left; background: transparent; border-left: 2px solid transparent; transition: background 0.12s, border-color 0.12s; }
  .outliner-item:hover { background: #20202e; }
  .outliner-item.active { background: rgba(79,211,232,0.1); border-left-color: var(--cyan); }
  .outliner-item .dot2 { width: 9px; height: 9px; border-radius: 3px; flex-shrink: 0; }
  .outliner-item span.label { font-size: 12px; color: #b7b7c0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .viewport { flex: 1; min-height: 0; position: relative; background:
      linear-gradient(rgba(255,255,255,0.025) 1px, transparent 1px) 0 0/28px 28px,
      linear-gradient(90deg, rgba(255,255,255,0.025) 1px, transparent 1px) 0 0/28px 28px,
      #16161f;
    overflow: hidden; }
  #canvas3d { width: 100%; height: 100%; display: block; touch-action: none; cursor: grab; }
  #canvas3d:active { cursor: grabbing; }
  .pill { position: absolute; top: 14px; left: 14px; display: flex; align-items: center; gap: 7px; background: rgba(14,14,20,0.72); border: 1px solid #2a2a3c; padding: 6px 11px; border-radius: 7px; backdrop-filter: blur(4px); font-size: 11px; color: #c9c9d1; pointer-events: none; }
  .hint-chip { position: absolute; bottom: 14px; right: 14px; background: rgba(14,14,20,0.72); border: 1px solid #2a2a3c; padding: 5px 10px; border-radius: 6px; font-size: 10px; color: var(--text-dim); backdrop-filter: blur(4px); pointer-events: none; }
  .right-panel { width: 270px; flex-shrink: 0; background: var(--panel); border-left: 1px solid #090910; display: flex; flex-direction: column; overflow-y: auto; padding: 14px; gap: 14px; }
  .box { background: var(--bg); border: 1px solid #22223a; border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 4px; }
  .box-title { font-size: 10px; font-weight: 700; color: var(--amber-soft); text-transform: uppercase; letter-spacing: 0.6px; }
  .box-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; gap: 8px; }
  .box-head span.sel { font-size: 10.5px; color: #6f6f78; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .del-btn { flex-shrink: 0; width: 24px; height: 24px; border-radius: 6px; border: 1px solid #3a2420; background: #251714; color: #ff8a7a; display: flex; align-items: center; justify-content: center; transition: background 0.15s, border-color 0.15s; }
  .del-btn:hover { background: var(--danger); color: #1a0a08; border-color: var(--danger); }
  .del-btn:disabled { opacity: 0.35; cursor: default; }
  .axis-row { display: flex; align-items: center; gap: 8px; }
  .axis-row span.axis { width: 20px; font-size: 11px; font-weight: 700; }
  .axis-row input, select { flex: 1; background: #0e0e18; border: 1px solid #2a2a3c; border-radius: 5px; padding: 5px 8px; color: #e7e7ec; font-family: 'JetBrains Mono', monospace; font-size: 11px; outline: none; }
  select { font-family: 'Inter', sans-serif; padding: 6px 8px; }
  .hr { height: 1px; background: #25253a; margin: 6px 0; }
  .field-row { display: flex; align-items: center; gap: 8px; }
  .field-row span.label2 { width: 46px; font-size: 10.5px; color: #8c8c96; flex-shrink: 0; }
  .swatch { width: 22px; height: 22px; border-radius: 5px; background: #ffffff; border: 1px solid #3a3a42; flex-shrink: 0; padding: 0; }
  .note { font-size: 10.5px; color: #80808a; line-height: 1.5; }
  .toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%) translateY(20px); background: #202026; border: 1px solid #33333d; color: #e7e7ec; padding: 10px 16px; border-radius: 8px; font-size: 12px; box-shadow: 0 10px 24px rgba(0,0,0,0.4); opacity: 0; pointer-events: none; transition: opacity 0.2s, transform 0.2s; z-index: 999; max-width: 80vw; text-align: center; }
  .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
  .modal-backdrop { display:none; position:fixed; inset:0; background:rgba(0,0,0,0.78); z-index:1000; align-items:center; justify-content:center; padding:16px; }
  .modal-backdrop.show { display:flex; }
  .modal-card { background:#191925; border:1px solid #2a2a3c; border-radius:12px; max-width:440px; width:100%; max-height:86vh; overflow-y:auto; padding:20px; font-size:12.5px; line-height:1.65; color:#e7e7ec; }
  .modal-title { display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; }
  .modal-title strong { color:#ffc24d; font-size:13.5px; }
  .modal-close { background:none; border:none; color:#9b9ba5; font-size:18px; cursor:pointer; line-height:1; }
  .setting-row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:6px 0; }
  .setting-row label { color:#c9c9d1; font-size:12px; flex:1; }
  .setting-row input[type=number], .setting-row select { width:110px; background:#0e0e18; border:1px solid #2a2a3c; border-radius:5px; padding:5px 8px; color:#e7e7ec; font-family:'JetBrains Mono',monospace; font-size:11px; outline:none; }
  .setting-row input[type=checkbox] { width:16px; height:16px; accent-color:#ffb020; }
  .setting-row input[type=color] { width:44px; height:26px; padding:0; border:1px solid #3a3a42; border-radius:5px; background:transparent; }
  .modal-divider { height:1px; background:#25253a; margin:8px 0; }
  .modal-actions { display:flex; gap:8px; margin-top:16px; }
  .modal-actions button { flex:1; background:#232334; border:1px solid #2c2c40; color:#d4d4db; padding:8px; border-radius:6px; cursor:pointer; font-size:11px; }
  .modal-actions button:hover { background:#2e2e42; }
  @media (max-width: 760px) {
    .right-panel { position: fixed; top: 46px; bottom: 0; right: 0; width: 82vw; max-width: 300px; transform: translateX(100%); transition: transform 0.2s ease; z-index: 40; box-shadow: -12px 0 26px rgba(0,0,0,0.45); }
    .right-panel.open { transform: translateX(0); }
  }
</style>
</head>
<body>
<div class="app">
  <div class="topbar">
    <div class="logo">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#ffb020" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M12 3v9M4 7.5l8 4.5 8-4.5"/></svg>
      RoBlend
    </div>
    <input class="name-input" id="sceneName" value="Scene" title="Nama scene">
    <button class="topbtn" id="saveCloudBtn">Simpan ke Cloud</button>
    <button class="topbtn" id="refreshBtn">Ambil dari Cloud</button>
    <div class="spacer"></div>
    <span class="ver-chip" id="serverVer">v…</span>
    <div class="sync-pill"><span class="dot" id="syncDot"></span><span id="syncLabel">tersinkron</span></div>
    <button class="topbtn" id="settingsBtn" title="Settings">⚙</button>
    <button class="topbtn" id="mcpBtn" title="Setup MCP connector">MCP</button>
    <button class="topbtn primary" id="exportBtn">Export .rbxmx</button>
  </div>

  <div id="updateBanner">
    <span id="updateBannerText">Server baru saja di-update.</span>
    <button onclick="location.reload()">Reload Sekarang</button>
  </div>

  <div class="main">
    <div class="toolbar" id="toolbar">
      <button class="tool-btn active" data-tool="select" title="Select"><svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M5 3l14 7-6 2-2 6-6-15z"/></svg></button>
      <button class="tool-btn" data-tool="move" title="Move (Gizmo)"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M2 12h20M5 9l-3 3 3 3M19 9l3 3-3 3M9 5l3-3 3 3M9 19l3 3 3-3"/></svg></button>
      <button class="tool-btn" data-tool="rotate" title="Rotate (Gizmo)"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12a8 8 0 1 1 2.5 5.8M4 12v5h5"/></svg></button>
      <button class="tool-btn" data-tool="scale" title="Scale (Gizmo)"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="12" width="8" height="8" rx="1.5"/><path d="M12 12L20 4M20 4h-6M20 4v6"/></svg></button>
      <div class="tool-divider"></div>
      <button class="tool-btn" data-tool="cube" title="Add Box"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M12 3v9M4 7.5l8 4.5 8-4.5"/></svg></button>
      <button class="tool-btn" data-tool="sphere" title="Add Sphere"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="8.5"/><ellipse cx="12" cy="12" rx="8.5" ry="3.3"/><path d="M12 3.5v17"/></svg></button>
      <button class="tool-btn" data-tool="cylinder" title="Add Cylinder"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><ellipse cx="12" cy="5.2" rx="6.6" ry="2.3"/><path d="M5.4 5.2v13.6c0 1.3 3 2.3 6.6 2.3s6.6-1 6.6-2.3V5.2"/></svg></button>
      <button class="tool-btn" data-tool="cone" title="Add Cone"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 3l7 17H5L12 3z"/></svg></button>
      <button class="tool-btn" data-tool="wedge" title="Add Wedge"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M4 20V8l16 12H4z"/></svg></button>
      <button class="tool-btn" data-tool="torus" title="Add Torus"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><ellipse cx="12" cy="12" rx="9" ry="5"/><ellipse cx="12" cy="12" rx="3.5" ry="1.8"/></svg></button>
      <button class="tool-btn" data-tool="capsule" title="Add Capsule"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="7" y="3" width="10" height="18" rx="5"/></svg></button>
      <button class="tool-btn" data-tool="pyramid" title="Add Pyramid"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 3l8 17H4L12 3zM12 3v17"/></svg></button>
      <button class="tool-btn" data-tool="prism" title="Add Prism"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><polygon points="12,3 20,7.5 20,16.5 12,21 4,16.5 4,7.5"/></svg></button>
      <button class="tool-btn" data-tool="delete" title="Delete selected"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg></button>
      <div class="tool-divider"></div>
      <button class="tool-btn" id="undoBtn" title="Undo (Ctrl+Z)"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h12a5 5 0 0 1 5 5v5"/></svg></button>
      <button class="tool-btn" id="redoBtn" title="Redo (Ctrl+Y)"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14l5-5-5-5"/><path d="M20 9H8a5 5 0 0 0-5 5v5"/></svg></button>
      <button class="tool-btn" id="focusBtn" title="Focus selected (F)"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg></button>
    </div>
    <div class="center">
      <div class="outliner">
        <div class="outliner-head">Explorer</div>
        <div class="outliner-list" id="outliner"></div>
      </div>
      <div class="viewport">
        <canvas id="canvas3d"></canvas>
        <div class="pill">Drag: orbit · Gizmo: Move/Rotate/Scale · F: focus · Del: hapus</div>
        <div class="hint-chip" id="emptyHint" style="display:none;">Scene kosong — pakai toolbar, atau minta Claude bikin lewat chat</div>
      </div>
    </div>
    <div class="right-panel" id="rightPanel">
      <div class="outliner-head" style="padding:0 0 2px;">Properties</div>
      <div class="box">
        <div class="box-head">
          <span class="box-title">Part</span>
          <button class="del-btn" id="deleteBtn" title="Hapus objek"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg></button>
        </div>
        <div class="field-row"><span class="label2">Name</span><input id="partName" value=""></div>
        <div class="field-row" style="margin-top:6px;"><span class="label2">Shape</span>
          <select id="shapeSelect">
            <option value="Box">Box</option>
            <option value="Sphere">Sphere</option>
            <option value="Cylinder">Cylinder</option>
            <option value="Cone">Cone</option>
            <option value="Wedge">Wedge</option>
            <option value="Torus">Torus</option>
            <option value="Capsule">Capsule</option>
            <option value="Pyramid">Pyramid</option>
            <option value="Prism">Prism</option>
          </select>
        </div>
      </div>
      <div class="box">
        <span class="box-title">Transform</span>
        <div class="axis-row"><span class="axis" style="color:#ff7b6b;">X</span><input id="posX" value="0.00"></div>
        <div class="axis-row"><span class="axis" style="color:#74d98a;">Y</span><input id="posY" value="0.00"></div>
        <div class="axis-row"><span class="axis" style="color:#7fb0ff;">Z</span><input id="posZ" value="0.00"></div>
        <div class="hr"></div>
        <div class="field-row"><span class="label2">Rotate X</span><input id="rotXVal" value="0°"></div>
        <div class="field-row"><span class="label2">Rotate Y</span><input id="rotVal" value="0°"></div>
        <div class="field-row"><span class="label2">Rotate Z</span><input id="rotZVal" value="0°"></div>
        <div class="field-row"><span class="label2">Size X</span><input id="sizeX" value="1.00"></div>
        <div class="field-row"><span class="label2">Size Y</span><input id="sizeY" value="1.00"></div>
        <div class="field-row"><span class="label2">Size Z</span><input id="sizeZ" value="1.00"></div>
      </div>
      <div class="box">
        <span class="box-title">Material</span>
        <div class="field-row" style="margin-top:8px;"><input type="color" class="swatch" id="colorSwatch" value="#ffffff"><input id="colorHex" value="#FFFFFF"></div>
        <select id="matSelect">
          <option value="SmoothPlastic">SmoothPlastic</option>
          <option value="Metal">Metal</option>
          <option value="Neon">Neon</option>
          <option value="Glass">Glass</option>
        </select>
      </div>
      <div class="note">Generate otomatis dari deskripsi teks dilakukan lewat chat Claude. Halaman ini buat edit manual dan lihat hasilnya.</div>
    </div>
  </div>
</div>

<!-- Settings modal -->
<div class="modal-backdrop" id="settingsModal">
  <div class="modal-card">
    <div class="modal-title">
      <strong>⚙ Settings</strong>
      <button class="modal-close" id="closeSettingsModal">✕</button>
    </div>
    <div class="setting-row">
      <label>Show Grid</label>
      <input type="checkbox" id="setShowGrid" checked>
    </div>
    <div class="setting-row">
      <label>Grid Size (studs)</label>
      <input type="number" id="setGridSize" value="20" min="4" max="200">
    </div>
    <div class="modal-divider"></div>
    <div class="setting-row">
      <label>Snap Move</label>
      <select id="setSnapMove">
        <option value="0">Off</option>
        <option value="0.25">0.25</option>
        <option value="0.5">0.5</option>
        <option value="1">1</option>
        <option value="2">2</option>
        <option value="4">4</option>
      </select>
    </div>
    <div class="setting-row">
      <label>Snap Rotate</label>
      <select id="setSnapRotate">
        <option value="0">Off</option>
        <option value="5">5°</option>
        <option value="15">15°</option>
        <option value="30">30°</option>
        <option value="45">45°</option>
        <option value="90">90°</option>
      </select>
    </div>
    <div class="setting-row">
      <label>Snap Scale</label>
      <select id="setSnapScale">
        <option value="0">Off</option>
        <option value="0.1">0.1</option>
        <option value="0.25">0.25</option>
        <option value="0.5">0.5</option>
        <option value="1">1</option>
      </select>
    </div>
    <div class="modal-divider"></div>
    <div class="setting-row">
      <label>Auto Save</label>
      <input type="checkbox" id="setAutoSave" checked>
    </div>
    <div class="setting-row">
      <label>Auto Save Interval</label>
      <select id="setAutoSaveMs">
        <option value="3000">3 detik</option>
        <option value="5000">5 detik</option>
        <option value="10000">10 detik</option>
        <option value="30000">30 detik</option>
      </select>
    </div>
    <div class="modal-divider"></div>
    <div class="setting-row">
      <label>Background</label>
      <input type="color" id="setBg" value="#1a1a28">
    </div>
    <div class="setting-row">
      <label>Camera FOV</label>
      <input type="number" id="setFov" value="50" min="20" max="120">
    </div>
    <div class="setting-row">
      <label>Gizmo Size (px)</label>
      <input type="number" id="setGizmoPx" value="100" min="60" max="200">
    </div>
    <div class="modal-actions">
      <button id="resetSettingsBtn">Reset Settings</button>
      <button id="resetCameraBtn">Reset Camera</button>
    </div>
  </div>
</div>

<!-- MCP modal -->
<div class="modal-backdrop" id="mcpModal">
  <div class="modal-card">
    <div class="modal-title">
      <strong>Setup MCP — Sambungkan ke Claude</strong>
      <button class="modal-close" id="closeMcpModal">✕</button>
    </div>
    <ol style="padding-left:18px; color:#c9c9d1; display:flex; flex-direction:column; gap:10px; margin-bottom:16px;">
      <li>Salin URL MCP di bawah ini — URL sudah membawa token akun kamu.</li>
      <li>Di Claude, buka <b style="color:#fff;">Settings → Connectors → Add custom connector</b>.</li>
      <li>Tempel URL MCP tadi, lalu simpan.</li>
      <li>Kembali ke chat Claude dan minta misalnya: <i style="color:#ffb38a;">"Bikin pedang perak pakai roblend_generate_model"</i>.</li>
    </ol>
    <div style="background:#0e0e18; border:1px solid #2a2a3c; border-radius:8px; padding:10px; display:flex; align-items:center; gap:8px; margin-bottom:14px;">
      <input id="mcpUrlInput" readonly style="flex:1; background:transparent; border:none; color:#7fb0ff; font-family:'JetBrains Mono',monospace; font-size:11px; outline:none; min-width:0;">
      <button id="copyMcpUrlBtn" style="background:#ffb020; border:none; color:#1d1203; font-weight:700; padding:7px 12px; border-radius:6px; cursor:pointer; font-size:11px; flex-shrink:0;">Copy</button>
    </div>
    <div style="font-size:11px; color:#80808a;">Server jalan tanpa API key: <code style="color:#ffb38a;">roblend_generate_model</code> pakai LLM keyless (Pollinations) + fallback prosedural.</div>
  </div>
</div>

<div class="toast" id="toast"></div>
<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script>
<script>
${GEOMETRY_SCRIPT}

// ============================================================
// Info Update Server
// ============================================================
let knownDeployKey = null;
async function checkServerVersion(initial) {
  try {
    const res = await fetch('/version', { cache: 'no-store' });
    const info = await res.json();
    document.getElementById('serverVer').textContent = 'v' + info.version;
    const key = (info.deployment || '') + '|' + (info.commit || '') + '|' + info.version + '|' + info.updatedAt;
    if (initial) { knownDeployKey = key; return; }
    if (knownDeployKey && key !== knownDeployKey) {
      knownDeployKey = key;
      const banner = document.getElementById('updateBanner');
      const text = document.getElementById('updateBannerText');
      text.textContent = 'Server baru di-update ke v' + info.version +
        (info.commit ? ' (' + info.commit + ')' : '') +
        ' — ' + new Date(info.updatedAt).toLocaleString('id-ID') +
        '. Reload untuk pakai versi terbaru.';
      banner.classList.add('show');
      toast('Update server tersedia: v' + info.version);
    }
  } catch {}
}

// ============================================================
// Settings system
// ============================================================
const DEFAULT_SETTINGS = {
  showGrid: true,
  gridSize: 20,
  snapMove: 0,
  snapRotate: 0,
  snapScale: 0,
  autoSave: true,
  autoSaveMs: 5000,
  bgColor: '#1a1a28',
  fov: 50,
  gizmoPx: 100,
};
let settings = { ...DEFAULT_SETTINGS };
try {
  const saved = JSON.parse(localStorage.getItem('roblend_settings') || 'null');
  if (saved && typeof saved === 'object') settings = { ...DEFAULT_SETTINGS, ...saved };
} catch {}

function saveSettings() {
  try { localStorage.setItem('roblend_settings', JSON.stringify(settings)); } catch {}
}

function syncSettingsUI() {
  document.getElementById('setShowGrid').checked = !!settings.showGrid;
  document.getElementById('setGridSize').value = settings.gridSize;
  document.getElementById('setSnapMove').value = String(settings.snapMove);
  document.getElementById('setSnapRotate').value = String(settings.snapRotate);
  document.getElementById('setSnapScale').value = String(settings.snapScale);
  document.getElementById('setAutoSave').checked = !!settings.autoSave;
  document.getElementById('setAutoSaveMs').value = String(settings.autoSaveMs);
  document.getElementById('setBg').value = settings.bgColor || '#1a1a28';
  document.getElementById('setFov').value = settings.fov;
  document.getElementById('setGizmoPx').value = settings.gizmoPx;
}

// ============================================================
// Toast & sync
// ============================================================
let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}
function setSync(state) {
  const dot = document.getElementById('syncDot');
  const label = document.getElementById('syncLabel');
  if (state === 'busy') { dot.classList.add('busy'); label.textContent = 'menyimpan…'; }
  else if (state === 'dirty') { dot.classList.remove('busy'); label.textContent = 'belum disimpan'; dot.style.background = '#f5c24d'; }
  else { dot.classList.remove('busy'); dot.style.background = '#39d97a'; label.textContent = 'tersinkron'; }
}

// ============================================================
// Three.js setup
// ============================================================
const canvas = document.getElementById('canvas3d');
const scene = new THREE.Scene();
scene.background = new THREE.Color(settings.bgColor || '#1a1a28');
const camera = new THREE.PerspectiveCamera(settings.fov || 50, 1, 0.1, 2000);
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
scene.add(new THREE.AmbientLight(0xffffff, 0.6));
const dirLight = new THREE.DirectionalLight(0xffffff, 0.9);
dirLight.position.set(5, 10, 7);
scene.add(dirLight);

let gridHelper = null;
function rebuildGrid() {
  if (gridHelper) {
    scene.remove(gridHelper);
    gridHelper.geometry.dispose();
    gridHelper.material.dispose();
    gridHelper = null;
  }
  if (settings.showGrid && settings.gridSize > 0) {
    const size = Math.max(4, Math.min(200, Number(settings.gridSize) || 20));
    gridHelper = new THREE.GridHelper(size, size, 0x444455, 0x2a2a33);
    scene.add(gridHelper);
  }
}

// ============================================================
// Gizmo (dengan hitbox gede)
// ============================================================
const gizmo = new THREE.Group();
gizmo.visible = false;
scene.add(gizmo);
const translateGroup = new THREE.Group();
const rotateGroup = new THREE.Group();
const scaleGroup = new THREE.Group();
gizmo.add(translateGroup, rotateGroup, scaleGroup);

function gizmoMaterial(color) {
  return new THREE.MeshBasicMaterial({ color: color, transparent: true, opacity: 0.95, depthTest: false, depthWrite: false });
}
const invisibleMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthTest: false });

function setGizmoMesh(mesh, type, axis) {
  mesh.userData.gizmo = { type: type, axis: axis };
  mesh.renderOrder = 999;
  return mesh;
}
function orientAxis(mesh, axis) {
  if (axis === 'x') mesh.rotation.z = -Math.PI / 2;
  else if (axis === 'z') mesh.rotation.x = Math.PI / 2;
}
const AXIS_COLORS = { x: 0xff5566, y: 0x55dd77, z: 0x5599ff };

['x','y','z'].forEach(function(axis) {
  const color = AXIS_COLORS[axis];
  const dir = new THREE.Vector3(axis === 'x' ? 1 : 0, axis === 'y' ? 1 : 0, axis === 'z' ? 1 : 0);

  // ---- Translate: shaft + tip + hitboxes
  const tShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.85, 8), gizmoMaterial(color));
  orientAxis(tShaft, axis);
  tShaft.position.copy(dir.clone().multiplyScalar(0.45));
  setGizmoMesh(tShaft, 'translate', axis);
  translateGroup.add(tShaft);

  const tTip = new THREE.Mesh(new THREE.ConeGeometry(0.12, 0.28, 10), gizmoMaterial(color));
  orientAxis(tTip, axis);
  tTip.position.copy(dir.clone().multiplyScalar(0.95));
  setGizmoMesh(tTip, 'translate', axis);
  translateGroup.add(tTip);

  // Hitbox 1: tip (bulat gede)
  const tHitTip = new THREE.Mesh(new THREE.SphereGeometry(0.25, 8, 6), invisibleMat);
  tHitTip.position.copy(dir.clone().multiplyScalar(0.95));
  setGizmoMesh(tHitTip, 'translate', axis);
  translateGroup.add(tHitTip);

  // Hitbox 2: shaft (kapsul/cylinder gede)
  const tHitShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.85, 8), invisibleMat);
  orientAxis(tHitShaft, axis);
  tHitShaft.position.copy(dir.clone().multiplyScalar(0.45));
  setGizmoMesh(tHitShaft, 'translate', axis);
  translateGroup.add(tHitShaft);

  // ---- Scale: shaft + box + hitboxes
  const sShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.8, 8), gizmoMaterial(color));
  orientAxis(sShaft, axis);
  sShaft.position.copy(dir.clone().multiplyScalar(0.42));
  setGizmoMesh(sShaft, 'scale', axis);
  scaleGroup.add(sShaft);

  const sBox = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.22, 0.22), gizmoMaterial(color));
  sBox.position.copy(dir.clone().multiplyScalar(0.92));
  setGizmoMesh(sBox, 'scale', axis);
  scaleGroup.add(sBox);

  const sHit = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.36, 0.36), invisibleMat);
  sHit.position.copy(dir.clone().multiplyScalar(0.92));
  setGizmoMesh(sHit, 'scale', axis);
  scaleGroup.add(sHit);

  // ---- Rotate: ring + hitbox (torus gede)
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.85, 0.045, 8, 48), gizmoMaterial(color));
  if (axis === 'x') ring.rotation.y = Math.PI / 2;
  else if (axis === 'y') ring.rotation.x = Math.PI / 2;
  setGizmoMesh(ring, 'rotate', axis);
  rotateGroup.add(ring);

  const ringHit = new THREE.Mesh(new THREE.TorusGeometry(0.85, 0.2, 8, 48), invisibleMat);
  if (axis === 'x') ringHit.rotation.y = Math.PI / 2;
  else if (axis === 'y') ringHit.rotation.x = Math.PI / 2;
  setGizmoMesh(ringHit, 'rotate', axis);
  rotateGroup.add(ringHit);
});

const centerScale = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.22, 0.22), gizmoMaterial(0xffffff));
setGizmoMesh(centerScale, 'scale', 'uniform');
scaleGroup.add(centerScale);
const centerScaleHit = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), invisibleMat);
setGizmoMesh(centerScaleHit, 'scale', 'uniform');
scaleGroup.add(centerScaleHit);

// ============================================================
// Token & scene URL
// ============================================================
function readToken() {
  try {
    const session = JSON.parse(localStorage.getItem('roblend_session') || 'null');
    if (session && session.token) return session.token;
  } catch {}
  let anon = localStorage.getItem('roblend_anon_token');
  if (!anon) {
    anon = Array.from(crypto.getRandomValues(new Uint8Array(12))).map((b) => b.toString(36)).join('').slice(0, 16);
    localStorage.setItem('roblend_anon_token', anon);
  }
  return anon;
}
const SCENE_TOKEN = readToken();
function sceneUrl() { return '/scene.json?token=' + encodeURIComponent(SCENE_TOKEN); }

// ============================================================
// State
// ============================================================
let objects = [];
let selected = null;
let dirty = false;
let lastRemoteUpdatedAt = null;
function markDirty() { dirty = true; setSync('dirty'); }

// Undo/redo system
const undoStack = [];
const redoStack = [];
const MAX_UNDO = 50;
function getCurrentState() {
  return {
    name: (document.getElementById('sceneName').value || 'Scene').trim() || 'Scene',
    parts: objects.map(partFromMesh),
  };
}
function restoreState(state) {
  if (!state) return;
  document.getElementById('sceneName').value = state.name || 'Scene';
  rebuildFromParts(state.parts || []);
  dirty = true;
  setSync('dirty');
}
function pushUndoState(state) {
  if (!state) state = getCurrentState();
  undoStack.push(state);
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack.length = 0;
}
function undo() {
  if (!undoStack.length) { toast('Tidak ada yang bisa di-undo'); return; }
  redoStack.push(getCurrentState());
  const prev = undoStack.pop();
  restoreState(prev);
  toast('Undo');
}
function redo() {
  if (!redoStack.length) { toast('Tidak ada yang bisa di-redo'); return; }
  undoStack.push(getCurrentState());
  const next = redoStack.pop();
  restoreState(next);
  toast('Redo');
}
function refreshUndoButtons() {
  document.getElementById('undoBtn').disabled = !undoStack.length;
  document.getElementById('redoBtn').disabled = !redoStack.length;
}

// ============================================================
// Object helpers
// ============================================================
function applyMaterialPreset(mesh, preset) {
  mesh.userData.materialPreset = preset;
  const mat = mesh.material;
  mat.metalness = 0; mat.roughness = 0.55; mat.transparent = false; mat.opacity = 1;
  mat.emissive = new THREE.Color(0x000000); mat.emissiveIntensity = 1;
  if (preset === 'Metal') { mat.metalness = 0.9; mat.roughness = 0.28; }
  else if (preset === 'Glass') { mat.transparent = true; mat.opacity = 0.35; mat.roughness = 0.05; }
  else if (preset === 'Neon') { mat.emissive = mat.color.clone(); mat.emissiveIntensity = 0.9; mat.roughness = 0.4; }
  mat.needsUpdate = true;
}
function createMesh(p) {
  const geo = makeGeometry(p.shape, p.size);
  const colorInt = (p.color[0] << 16) | (p.color[1] << 8) | p.color[2];
  const mat = new THREE.MeshStandardMaterial({ color: colorInt, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = p.name;
  mesh.userData.id = p.id;
  mesh.userData.shape = p.shape;
  mesh.userData.size = p.size.slice();
  mesh.position.set(p.position[0], p.position[1], p.position[2]);
  mesh.rotation.set(p.rotationX || 0, p.rotationY || 0, p.rotationZ || 0);
  applyMaterialPreset(mesh, p.materialPreset);
  return mesh;
}
function partFromMesh(mesh) {
  const c = mesh.material.color;
  return {
    id: mesh.userData.id,
    name: mesh.name,
    shape: mesh.userData.shape,
    size: mesh.userData.size.slice(),
    position: [mesh.position.x, mesh.position.y, mesh.position.z],
    rotationX: mesh.rotation.x,
    rotationY: mesh.rotation.y,
    rotationZ: mesh.rotation.z,
    color: [Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255)],
    materialPreset: mesh.userData.materialPreset || 'SmoothPlastic',
  };
}
function setObjectSize(obj, newSize) {
  obj.userData.size = newSize.slice();
  obj.geometry.dispose();
  obj.geometry = makeGeometry(obj.userData.shape, obj.userData.size);
}
function rebuildFromParts(parts) {
  objects.forEach((m) => { scene.remove(m); m.geometry.dispose(); m.material.dispose(); });
  objects = [];
  parts.forEach((p) => { const mesh = createMesh(p); scene.add(mesh); objects.push(mesh); });
  selectObject(objects[0] || null);
  renderOutliner();
  document.getElementById('emptyHint').style.display = objects.length ? 'none' : 'block';
}

// ============================================================
// Camera
// ============================================================
let camAngleX = 0.6, camAngleY = 0.5, camDist = 12;
const cameraTarget = new THREE.Vector3(0, 0.5, 0);
function updateCamera() {
  camera.position.x = cameraTarget.x + camDist * Math.sin(camAngleX) * Math.cos(camAngleY);
  camera.position.y = cameraTarget.y + camDist * Math.sin(camAngleY) + 2;
  camera.position.z = cameraTarget.z + camDist * Math.cos(camAngleX) * Math.cos(camAngleY);
  camera.lookAt(cameraTarget);
}
function resetCamera() {
  cameraTarget.set(0, 0.5, 0);
  camAngleX = 0.6; camAngleY = 0.5; camDist = 12;
  updateCamera();
}
function focusSelected() {
  if (!selected) { toast('Pilih objek dulu'); return; }
  cameraTarget.copy(selected.position);
  const sz = Math.max(1, ...(selected.userData.size || [1,1,1]));
  camDist = Math.max(3, sz * 3.5 + 2);
  camAngleX = 0.6; camAngleY = 0.5;
  updateCamera();
}
updateCamera();

// ============================================================
// Raycasting & Gizmo drag math
// ============================================================
const raycaster = new THREE.Raycaster();
const pointerNdc = new THREE.Vector2();
let canvasRect = { width: 1, height: 1, top: 0, left: 0 };
function refreshCanvasRect() {
  const r = canvas.getBoundingClientRect();
  canvasRect = { width: r.width || 1, height: r.height || 1, top: r.top, left: r.left };
}
function activeTool() { const b = document.querySelector('.tool-btn.active'); return b ? b.dataset.tool : 'select'; }

function setupRay(e) {
  pointerNdc.x = ((e.clientX - canvasRect.left) / canvasRect.width) * 2 - 1;
  pointerNdc.y = -((e.clientY - canvasRect.top) / canvasRect.height) * 2 + 1;
  raycaster.setFromCamera(pointerNdc, camera);
  return raycaster.ray;
}
function raycastAt(e) {
  setupRay(e);
  const hits = raycaster.intersectObjects(objects, false);
  return hits.length ? hits[0].object : null;
}
function raycastGizmoAt(e, group) {
  setupRay(e);
  const hits = raycaster.intersectObjects(group.children, true);
  if (!hits.length) return null;
  let obj = hits[0].object;
  while (obj && !obj.userData.gizmo) obj = obj.parent;
  return obj ? obj.userData.gizmo : null;
}
function closestParamOnAxis(ray, point, dir) {
  // Parameter s pada garis point + s*dir yang paling dekat dengan ray.
  const O = ray.origin, D = ray.direction;
  const w = new THREE.Vector3().subVectors(O, point);
  const b = D.dot(dir);
  const d = D.dot(w);
  const e = dir.dot(w);
  const denom = 1 - b * b;
  if (Math.abs(denom) < 1e-6) return 0;
  return (e - b * d) / denom;
}
function intersectPlane(ray, point, normal) {
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, point);
  const hit = new THREE.Vector3();
  return ray.intersectPlane(plane, hit) ? hit : null;
}
function angleOnPlane(p, c, axis) {
  if (axis === 'y') return Math.atan2(p.x - c.x, p.z - c.z);
  if (axis === 'x') return Math.atan2(p.z - c.z, p.y - c.y);
  return Math.atan2(p.y - c.y, p.x - c.x);
}
function snapDelta(v, snap) {
  if (!snap || snap <= 0) return v;
  return Math.round(v / snap) * snap;
}

// ============================================================
// Gizmo visibility
// ============================================================
function updateGizmo() {
  const tool = activeTool();
  if (!selected || !(tool === 'move' || tool === 'rotate' || tool === 'scale')) {
    gizmo.visible = false;
    return;
  }
  gizmo.visible = true;
  gizmo.position.copy(selected.position);
  const dist = camera.position.distanceTo(selected.position);
  const fovRad = camera.fov * Math.PI / 180;
  const worldPerPixel = (2 * Math.tan(fovRad / 2) * dist) / Math.max(1, canvasRect.height);
  const s = worldPerPixel * (settings.gizmoPx || 100);
  gizmo.scale.setScalar(Math.max(0.1, Math.min(30, s)));
  translateGroup.visible = tool === 'move';
  rotateGroup.visible = tool === 'rotate';
  scaleGroup.visible = tool === 'scale';
}

// ============================================================
// Gizmo drag state
// ============================================================
let gizmoDrag = null;
let gizmoDragBefore = null;

function startGizmoDrag(g, e) {
  if (!selected) return;
  const ray = setupRay(e);
  const axisVec = new THREE.Vector3(g.axis === 'x' ? 1 : 0, g.axis === 'y' ? 1 : 0, g.axis === 'z' ? 1 : 0);
  const startRot = { x: selected.rotation.x, y: selected.rotation.y, z: selected.rotation.z };
  const startSize = selected.userData.size.slice();
  const startPos = selected.position.clone();
  let startT = 0, startAngle = 0;
  if (g.type !== 'rotate' && g.axis !== 'uniform') startT = closestParamOnAxis(ray, startPos, axisVec);
  if (g.type === 'rotate') {
    const p = intersectPlane(ray, startPos, axisVec);
    startAngle = p ? angleOnPlane(p, startPos, g.axis) : 0;
  }
  gizmoDragBefore = getCurrentState();
  gizmoDrag = { handle: g, axisVec, startPos, startRot, startSize, startT, startAngle, startClientY: e.clientY };
}
function moveGizmoDrag(e) {
  const d = gizmoDrag;
  if (!d || !selected) return;
  const ray = setupRay(e);

  if (d.handle.type === 'translate') {
    const t = closestParamOnAxis(ray, d.startPos, d.axisVec);
    let delta = t - d.startT;
    if (settings.snapMove > 0) delta = snapDelta(delta, settings.snapMove);
    selected.position.copy(d.startPos).addScaledVector(d.axisVec, delta);
  } else if (d.handle.type === 'scale') {
    if (d.handle.axis === 'uniform') {
      const dy = e.clientY - d.startClientY;
      const f = Math.max(0.05, 1 - dy * 0.01);
      let ns = d.startSize.map((v) => Math.max(0.05, v * f));
      if (settings.snapScale > 0) ns = ns.map((v) => Math.max(0.05, snapDelta(v, settings.snapScale)));
      setObjectSize(selected, ns);
    } else {
      const t = closestParamOnAxis(ray, d.startPos, d.axisVec);
      let delta = t - d.startT;
      if (settings.snapScale > 0) delta = snapDelta(delta, settings.snapScale);
      const idx = d.handle.axis === 'x' ? 0 : d.handle.axis === 'y' ? 1 : 2;
      const ns = d.startSize.slice();
      ns[idx] = Math.max(0.05, ns[idx] + delta * 1.5);
      setObjectSize(selected, ns);
    }
  } else if (d.handle.type === 'rotate') {
    const p = intersectPlane(ray, d.startPos, d.axisVec);
    if (p) {
      const ang = angleOnPlane(p, d.startPos, d.handle.axis);
      let delta = ang - d.startAngle;
      if (settings.snapRotate > 0) {
        const snapRad = settings.snapRotate * Math.PI / 180;
        delta = snapDelta(delta, snapRad);
      }
      if (d.handle.axis === 'x') selected.rotation.x = d.startRot.x + delta;
      if (d.handle.axis === 'y') selected.rotation.y = d.startRot.y + delta;
      if (d.handle.axis === 'z') selected.rotation.z = d.startRot.z + delta;
    }
  }
  syncFields(selected);
  updateGizmo();
}
function finishGizmoDrag() {
  if (!gizmoDrag) return;
  gizmoDrag = null;
  if (gizmoDragBefore) {
    const now = getCurrentState();
    if (JSON.stringify(now) !== JSON.stringify(gizmoDragBefore)) {
      undoStack.push(gizmoDragBefore);
      if (undoStack.length > MAX_UNDO) undoStack.shift();
      redoStack.length = 0;
      markDirty();
    }
    gizmoDragBefore = null;
  }
  refreshUndoButtons();
}

// ============================================================
// Pointer events
// ============================================================
let isDragging = false, orbitAllowed = false, dragMoved = false, prevX = 0, prevY = 0, downX = 0, downY = 0;

canvas.addEventListener('pointerdown', (e) => {
  refreshCanvasRect();
  prevX = downX = e.clientX; prevY = downY = e.clientY; dragMoved = false;
  const tool = activeTool();

  // Gizmo first
  if (selected && (tool === 'move' || tool === 'rotate' || tool === 'scale')) {
    const group = tool === 'move' ? translateGroup : tool === 'rotate' ? rotateGroup : scaleGroup;
    const g = raycastGizmoAt(e, group);
    if (g) {
      e.preventDefault();
      try { canvas.setPointerCapture(e.pointerId); } catch {}
      startGizmoDrag(g, e);
      return;
    }
  }
  // Fallback: kalau tool transform tapi klik object langsung
  if (tool === 'move' || tool === 'rotate' || tool === 'scale') {
    const hit = raycastAt(e);
    if (hit) {
      if (selected !== hit) { selectObject(hit); renderOutliner(); }
      return;
    }
  }
  isDragging = true; orbitAllowed = true;
});

window.addEventListener('pointermove', (e) => {
  if (gizmoDrag) {
    e.preventDefault();
    moveGizmoDrag(e);
    return;
  }
  if (!isDragging) return;
  const dx = e.clientX - prevX, dy = e.clientY - prevY;
  if (Math.abs(e.clientX - downX) > 3 || Math.abs(e.clientY - downY) > 3) dragMoved = true;
  if (orbitAllowed) {
    camAngleX -= dx * 0.01;
    camAngleY = Math.max(-1.4, Math.min(1.4, camAngleY + dy * 0.01));
    prevX = e.clientX; prevY = e.clientY;
    updateCamera();
  }
});

window.addEventListener('pointerup', (e) => {
  if (gizmoDrag) { finishGizmoDrag(); return; }
  if (!isDragging) return;
  isDragging = false;
  if (!dragMoved && orbitAllowed) {
    const hit = raycastAt(e);
    if (hit) { selectObject(hit); renderOutliner(); }
  }
  orbitAllowed = false;
});

window.addEventListener('pointercancel', () => {
  if (gizmoDrag) finishGizmoDrag();
  isDragging = false; orbitAllowed = false;
});

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  camDist = Math.max(3, Math.min(60, camDist + e.deltaY * 0.01));
  updateCamera();
}, { passive: false });

// ============================================================
// Fields & selection
// ============================================================
function syncFields(obj) {
  document.getElementById('posX').value = obj.position.x.toFixed(2);
  document.getElementById('posY').value = obj.position.y.toFixed(2);
  document.getElementById('posZ').value = obj.position.z.toFixed(2);
  document.getElementById('rotXVal').value = Math.round(obj.rotation.x * 180 / Math.PI) + '°';
  document.getElementById('rotVal').value = Math.round(obj.rotation.y * 180 / Math.PI) + '°';
  document.getElementById('rotZVal').value = Math.round(obj.rotation.z * 180 / Math.PI) + '°';
  document.getElementById('sizeX').value = obj.userData.size[0].toFixed(2);
  document.getElementById('sizeY').value = obj.userData.size[1].toFixed(2);
  document.getElementById('sizeZ').value = obj.userData.size[2].toFixed(2);
  document.getElementById('partName').value = obj.name;
  document.getElementById('shapeSelect').value = obj.userData.shape;
  const hex = '#' + obj.material.color.getHexString();
  document.getElementById('colorHex').value = hex.toUpperCase();
  document.getElementById('colorSwatch').value = hex;
  document.getElementById('matSelect').value = obj.userData.materialPreset || 'SmoothPlastic';
}
function selectObject(obj) {
  selected = obj;
  document.getElementById('deleteBtn').disabled = !obj;
  if (!obj) return;
  syncFields(obj);
}
function renderOutliner() {
  const list = document.getElementById('outliner');
  list.innerHTML = '';
  if (!objects.length) { list.innerHTML = '<div class="outliner-empty">Belum ada objek.</div>'; return; }
  objects.forEach((obj) => {
    const btn = document.createElement('button');
    btn.className = 'outliner-item' + (obj === selected ? ' active' : '');
    const dot = document.createElement('span'); dot.className = 'dot2'; dot.style.background = '#' + obj.material.color.getHexString();
    const label = document.createElement('span'); label.className = 'label'; label.textContent = obj.name;
    btn.appendChild(dot); btn.appendChild(label);
    btn.addEventListener('click', () => { selectObject(obj); renderOutliner(); });
    list.appendChild(btn);
  });
}

// ============================================================
// Delete / add / toolbar
// ============================================================
function deleteObject(obj) {
  if (!obj) return;
  pushUndoState();
  scene.remove(obj); obj.geometry.dispose(); obj.material.dispose();
  objects = objects.filter((o) => o !== obj);
  selectObject(objects[objects.length - 1] || null);
  renderOutliner();
  document.getElementById('emptyHint').style.display = objects.length ? 'none' : 'block';
  markDirty();
  refreshUndoButtons();
}
document.getElementById('deleteBtn').addEventListener('click', () => { if (selected) deleteObject(selected); });

document.getElementById('toolbar').addEventListener('click', (e) => {
  const btn = e.target.closest('.tool-btn');
  if (!btn) return;
  const tool = btn.dataset.tool;
  if (!tool) return; // undo/redo/focus tidak punya data-tool
  const shapeMap = { cube: 'Box', sphere: 'Sphere', cylinder: 'Cylinder', cone: 'Cone', wedge: 'Wedge', torus: 'Torus', capsule: 'Capsule', pyramid: 'Pyramid', prism: 'Prism' };
  if (shapeMap[tool]) {
    pushUndoState();
    const shape = shapeMap[tool];
    const part = { id: 'local-' + Date.now(), name: shape + '_' + (objects.length + 1), shape, size: [1, 1, 1], position: [(Math.random() - 0.5) * 3, 0.5, (Math.random() - 0.5) * 3], rotationX: 0, rotationY: 0, rotationZ: 0, color: [255, 123, 77], materialPreset: 'SmoothPlastic' };
    const mesh = createMesh(part);
    scene.add(mesh); objects.push(mesh);
    selectObject(mesh); renderOutliner();
    document.getElementById('emptyHint').style.display = 'none';
    markDirty();
    refreshUndoButtons();
    document.querySelectorAll('.tool-btn').forEach((b) => b.classList.remove('active'));
    document.querySelector('.tool-btn[data-tool="select"]').classList.add('active');
    return;
  }
  if (tool === 'delete') { if (selected) deleteObject(selected); else toast('Pilih objek dulu'); return; }
  document.querySelectorAll('.tool-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
});

document.getElementById('undoBtn').addEventListener('click', undo);
document.getElementById('redoBtn').addEventListener('click', redo);
document.getElementById('focusBtn').addEventListener('click', focusSelected);

// ============================================================
// Property inputs
// ============================================================
['posX','posY','posZ','rotXVal','rotVal','rotZVal','sizeX','sizeY','sizeZ'].forEach((id) => {
  document.getElementById(id).addEventListener('change', (e) => {
    if (!selected) return;
    pushUndoState();
    const v = parseFloat(e.target.value) || 0;
    if (id === 'posX') selected.position.x = v;
    if (id === 'posY') selected.position.y = v;
    if (id === 'posZ') selected.position.z = v;
    if (id === 'rotXVal') selected.rotation.x = v * Math.PI / 180;
    if (id === 'rotVal') selected.rotation.y = v * Math.PI / 180;
    if (id === 'rotZVal') selected.rotation.z = v * Math.PI / 180;
    if (id === 'sizeX' || id === 'sizeY' || id === 'sizeZ') {
      const idx = { sizeX: 0, sizeY: 1, sizeZ: 2 }[id];
      const ns = selected.userData.size.slice();
      ns[idx] = Math.max(0.05, v);
      setObjectSize(selected, ns);
    }
    markDirty();
    refreshUndoButtons();
  });
});
document.getElementById('partName').addEventListener('change', (e) => {
  if (!selected) return;
  const nm = e.target.value.trim();
  if (!nm) return;
  pushUndoState();
  selected.name = nm;
  renderOutliner();
  markDirty();
  refreshUndoButtons();
});
document.getElementById('shapeSelect').addEventListener('change', (e) => {
  if (!selected) return;
  pushUndoState();
  selected.userData.shape = e.target.value;
  selected.geometry.dispose();
  selected.geometry = makeGeometry(selected.userData.shape, selected.userData.size);
  markDirty();
  refreshUndoButtons();
});
function syncColor(hex) {
  if (!selected) return;
  selected.material.color.set(hex);
  if (selected.userData.materialPreset === 'Neon') selected.material.emissive = selected.material.color.clone();
  document.getElementById('colorHex').value = hex.toUpperCase();
  renderOutliner();
  markDirty();
}
document.getElementById('colorHex').addEventListener('change', (e) => { if (selected) pushUndoState(); syncColor(e.target.value); refreshUndoButtons(); });
document.getElementById('colorSwatch').addEventListener('change', (e) => { if (selected) pushUndoState(); syncColor(e.target.value); refreshUndoButtons(); });
document.getElementById('colorSwatch').addEventListener('input', (e) => syncColor(e.target.value));
document.getElementById('matSelect').addEventListener('change', (e) => {
  if (!selected) return;
  pushUndoState();
  applyMaterialPreset(selected, e.target.value);
  markDirty();
  refreshUndoButtons();
});

// ============================================================
// Export .rbxmx — DOWNLOAD file
// ============================================================
const SHAPE_ENUM = { Sphere: 0, Box: 1, Cylinder: 2, Cone: 2, Wedge: 1, Torus: 2, Capsule: 2, Pyramid: 1, Prism: 1 };
const WEDGE_SHAPES = new Set(['Wedge']);
function xmlEscape(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function rotationMatrixXYZ(rx, ry, rz) {
  const a = Math.cos(rx), b = Math.sin(rx);
  const c = Math.cos(ry), d = Math.sin(ry);
  const e = Math.cos(rz), f = Math.sin(rz);
  const ae = a * e, af = a * f, be = b * e, bf = b * f;
  return { R00: c * e, R01: -c * f, R02: d, R10: af + be * d, R11: ae - bf * d, R12: -b * c, R20: bf - ae * d, R21: be + af * d, R22: a * c };
}
function partToXml(p, idx) {
  const refId = 'ROBLEND-' + idx + '-' + Date.now().toString(36);
  const size = p.size.map((v) => Math.max(0.05, v) * 4);
  const x = p.position[0], y = p.position[1], z = p.position[2];
  const r = p.color[0], g = p.color[1], b = p.color[2];
  const packed = (r << 16) | (g << 8) | b;
  const isWedge = WEDGE_SHAPES.has(p.shape);
  const className = isWedge ? 'WedgePart' : 'Part';
  const shapeNum = SHAPE_ENUM[p.shape] !== undefined ? SHAPE_ENUM[p.shape] : 1;
  const shapeLine = isWedge ? '' : ('\\n    <int name="shape">' + shapeNum + '</int>');
  const transparency = p.materialPreset === 'Glass' ? 0.5 : 0;
  const m = rotationMatrixXYZ(p.rotationX || 0, p.rotationY || 0, p.rotationZ || 0);
  return '  <Item class="' + className + '" referent="' + refId + '">\\n' +
    '   <Properties>\\n' +
    '    <string name="Name">' + xmlEscape(p.name) + '</string>\\n' +
    '    <Vector3 name="size"><X>' + size[0].toFixed(3) + '</X><Y>' + size[1].toFixed(3) + '</Y><Z>' + size[2].toFixed(3) + '</Z></Vector3>\\n' +
    '    <CoordinateFrame name="CFrame">\\n' +
    '     <X>' + x.toFixed(3) + '</X><Y>' + y.toFixed(3) + '</Y><Z>' + z.toFixed(3) + '</Z>\\n' +
    '     <R00>' + m.R00.toFixed(4) + '</R00><R01>' + m.R01.toFixed(4) + '</R01><R02>' + m.R02.toFixed(4) + '</R02>\\n' +
    '     <R10>' + m.R10.toFixed(4) + '</R10><R11>' + m.R11.toFixed(4) + '</R11><R12>' + m.R12.toFixed(4) + '</R12>\\n' +
    '     <R20>' + m.R20.toFixed(4) + '</R20><R21>' + m.R21.toFixed(4) + '</R21><R22>' + m.R22.toFixed(4) + '</R22>\\n' +
    '    </CoordinateFrame>\\n' +
    '    <Color3uint8 name="Color3uint8">' + packed + '</Color3uint8>' + shapeLine + '\\n' +
    '    <string name="Material">' + p.materialPreset + '</string>\\n' +
    '    <float name="Transparency">' + transparency + '</float>\\n' +
    '    <bool name="Anchored">true</bool>\\n' +
    '    <bool name="CanCollide">true</bool>\\n' +
    '   </Properties>\\n' +
    '  </Item>';
}
function buildRbxmx(parts) {
  const items = parts.map(partToXml).join('\\n');
  return '<?xml version="1.0" encoding="utf-8"?>\\n' +
    '<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd" version="4">\\n' +
    ' <Item class="Model" referent="ROBLEND-ROOT">\\n' +
    '  <Properties><string name="Name">RoBlend Export</string></Properties>\\n' +
    items + '\\n' +
    ' </Item>\\n' +
    '</roblox>\\n';
}
document.getElementById('exportBtn').addEventListener('click', () => {
  if (!objects.length) { toast('Scene kosong.'); return; }
  const xml = buildRbxmx(objects.map(partFromMesh));
  const name = (document.getElementById('sceneName').value || 'scene')
    .trim().replace(/[^a-zA-Z0-9_-]+/g, '_') || 'scene';
  // application/octet-stream, not application/xml: Chrome on Android recognizes xml
  // mimetypes and silently renames the download to .xml, overriding a.download.
  const blob = new Blob([xml], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name + '.rbxmx';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('File di-download: ' + a.download);
});

// ============================================================
// Cloud save / load + Auto-save system
// ============================================================
async function saveToCloud(opts) {
  opts = opts || {};
  setSync('busy');
  try {
    const parts = objects.map(partFromMesh);
    const name = (document.getElementById('sceneName').value || 'Scene').trim() || 'Scene';
    const res = await fetch(sceneUrl(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parts }) });
    const data = await res.json();
    lastRemoteUpdatedAt = data.updatedAt;
    if (data.name) document.getElementById('sceneName').value = data.name;
    dirty = false;
    setSync('synced');
    if (!opts.silent) toast('Tersimpan ke dashboard akun: "' + (data.name || name) + '".');
  } catch (err) {
    setSync('dirty');
    toast('Gagal menyimpan: ' + err.message);
  }
}
document.getElementById('saveCloudBtn').addEventListener('click', () => saveToCloud());

async function loadFromCloud(opts) {
  opts = opts || {};
  try {
    const res = await fetch(sceneUrl(), { cache: 'no-store' });
    const data = await res.json();
    if (data.updatedAt === lastRemoteUpdatedAt && !opts.force) return;
    lastRemoteUpdatedAt = data.updatedAt;
    if (data.name) document.getElementById('sceneName').value = data.name;
    rebuildFromParts(data.parts || []);
    dirty = false;
    setSync('synced');
    if (!opts.silent) toast('Dimuat dari cloud: ' + (data.parts || []).length + ' part.');
  } catch (err) {
    if (!opts.silent) toast('Gagal memuat dari cloud: ' + err.message);
  }
}
document.getElementById('refreshBtn').addEventListener('click', () => loadFromCloud({ force: true }));

let autoSaveTimer = null;
function setupAutoSave() {
  if (autoSaveTimer) { clearInterval(autoSaveTimer); autoSaveTimer = null; }
  if (!settings.autoSave) return;
  const ms = Math.max(1000, Number(settings.autoSaveMs) || 5000);
  autoSaveTimer = setInterval(() => {
    if (dirty) saveToCloud({ silent: true });
  }, ms);
}

// ============================================================
// Apply settings
// ============================================================
function applySettings() {
  rebuildGrid();
  try { scene.background = new THREE.Color(settings.bgColor || '#1a1a28'); } catch {}
  const fov = Math.max(20, Math.min(120, Number(settings.fov) || 50));
  if (camera.fov !== fov) {
    camera.fov = fov;
    camera.updateProjectionMatrix();
  }
  setupAutoSave();
}

// Bind settings inputs
function bindSettings() {
  const on = (id, key, parse) => {
    const el = document.getElementById(id);
    el.addEventListener('change', () => {
      let v;
      if (el.type === 'checkbox') v = el.checked;
      else v = parse ? parse(el.value) : el.value;
      settings[key] = v;
      saveSettings();
      applySettings();
    });
  };
  on('setShowGrid', 'showGrid');
  on('setGridSize', 'gridSize', (v) => Math.max(4, Math.min(200, Number(v) || 20)));
  on('setSnapMove', 'snapMove', (v) => Number(v) || 0);
  on('setSnapRotate', 'snapRotate', (v) => Number(v) || 0);
  on('setSnapScale', 'snapScale', (v) => Number(v) || 0);
  on('setAutoSave', 'autoSave');
  on('setAutoSaveMs', 'autoSaveMs', (v) => Number(v) || 5000);
  on('setBg', 'bgColor');
  on('setFov', 'fov', (v) => Math.max(20, Math.min(120, Number(v) || 50)));
  on('setGizmoPx', 'gizmoPx', (v) => Math.max(60, Math.min(200, Number(v) || 100)));
}
bindSettings();

document.getElementById('settingsBtn').addEventListener('click', () => {
  syncSettingsUI();
  document.getElementById('settingsModal').classList.add('show');
});
document.getElementById('closeSettingsModal').addEventListener('click', () => {
  document.getElementById('settingsModal').classList.remove('show');
});
document.getElementById('settingsModal').addEventListener('click', (e) => {
  if (e.target === document.getElementById('settingsModal')) {
    document.getElementById('settingsModal').classList.remove('show');
  }
});
document.getElementById('resetSettingsBtn').addEventListener('click', () => {
  settings = { ...DEFAULT_SETTINGS };
  saveSettings();
  syncSettingsUI();
  applySettings();
  toast('Settings di-reset ke default');
});
document.getElementById('resetCameraBtn').addEventListener('click', () => {
  resetCamera();
  toast('Camera di-reset');
});

// ============================================================
// MCP modal
// ============================================================
const mcpUrl = location.origin + '/mcp/' + SCENE_TOKEN;
document.getElementById('mcpBtn').addEventListener('click', () => {
  document.getElementById('mcpUrlInput').value = mcpUrl;
  document.getElementById('mcpModal').classList.add('show');
});
document.getElementById('closeMcpModal').addEventListener('click', () => {
  document.getElementById('mcpModal').classList.remove('show');
});
document.getElementById('mcpModal').addEventListener('click', (e) => {
  if (e.target === document.getElementById('mcpModal')) {
    document.getElementById('mcpModal').classList.remove('show');
  }
});
document.getElementById('copyMcpUrlBtn').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(mcpUrl); toast('URL MCP disalin: ' + mcpUrl); }
  catch { toast('URL MCP: ' + mcpUrl); }
});

// ============================================================
// Keyboard shortcuts
// ============================================================
document.addEventListener('keydown', (e) => {
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.ctrlKey || e.metaKey) {
    if (e.key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if ((e.key === 'z' && e.shiftKey) || e.key === 'y') { e.preventDefault(); redo(); }
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    if (selected) { e.preventDefault(); deleteObject(selected); }
  } else if (e.key === 'f' || e.key === 'F') {
    focusSelected();
  } else if (e.key === 'r' || e.key === 'R') {
    resetCamera();
  } else if (e.key === '1') {
    document.querySelector('.tool-btn[data-tool="select"]').click();
  } else if (e.key === '2') {
    document.querySelector('.tool-btn[data-tool="move"]').click();
  } else if (e.key === '3') {
    document.querySelector('.tool-btn[data-tool="rotate"]').click();
  } else if (e.key === '4') {
    document.querySelector('.tool-btn[data-tool="scale"]').click();
  }
});

// ============================================================
// Init
// ============================================================
refreshCanvasRect();
applySettings();
syncSettingsUI();
checkServerVersion(true);
setInterval(() => checkServerVersion(false), 15000);
loadFromCloud({ silent: true });
setInterval(() => { if (!dirty) loadFromCloud({ silent: true }); }, 4000);
refreshUndoButtons();

function resize() {
  refreshCanvasRect();
  if (!canvasRect.width || !canvasRect.height) return;
  renderer.setSize(canvasRect.width, canvasRect.height, false);
  camera.aspect = canvasRect.width / canvasRect.height;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
setTimeout(resize, 100);
function animate() { requestAnimationFrame(animate); updateGizmo(); renderer.render(scene, camera); }
animate();
</script>
</body>
</html>`;

// ============================================================
// HTTP app
// ============================================================
const app = express();
app.use(express.json({ limit: "2mb" }));

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, x-vercel-protection-bypass");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

app.get(["/scene.json", "/scene.json/:token"], async (req, res) => {
  try {
    const token = req.params.token || req.query.token || null;
    const scene = await sceneContext.run(token, () => loadScene());
    res.json(scene);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.post(["/scene.json", "/scene.json/:token"], async (req, res) => {
  try {
    const token = req.params.token || req.query.token || null;
    const parts = sanitizeParts((req.body && req.body.parts) || []) || [];
    const name = sanitizeSceneName(req.body && req.body.name) || null;
    const scene = await sceneContext.run(token, () => saveScene({ name, parts }));
    res.json(scene);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

app.get("/version", (req, res) => res.json(serverInfo()));
app.get("/healthz", (req, res) => res.json(serverInfo()));

app.get("/viewer", (req, res) => res.type("html").send(VIEWER_HTML));
app.get("/editor", (req, res) => res.type("html").send(EDITOR_HTML));
app.get("/lobby", (req, res) => res.type("html").send(LOBBY_HTML));
app.get("/", (req, res) => res.type("html").send(LOBBY_HTML));

async function handleMcp(req, res) {
  const token = req.params.token || null;
  try {
    await sceneContext.run(token, async () => {
      const server = createMcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => { try { transport.close(); } catch {} });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
  } catch (err) {
    console.error("MCP request failed:", err);
    if (!res.headersSent) res.status(500).json({ error: String((err && err.message) || err) });
  }
}
app.get(["/mcp", "/mcp/:token"], handleMcp);
app.post(["/mcp", "/mcp/:token"], handleMcp);

app.use((err, req, res, next) => {
  console.error("Unhandled error:", err);
  if (!res.headersSent) res.status(500).json({ error: String((err && err.message) || err) });
});

if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log("RoBlend MCP server listening on :" + PORT));
}

export default app;
