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
// Per-account scene isolation
// ============================================================
const sceneContext = new AsyncLocalStorage();
function currentToken() {
  return sceneContext.getStore() || null;
}
function sanitizeToken(token) {
  if (typeof token !== "string") return null;
  const clean = token.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  return clean || null;
}
function sceneBlobName(token) {
  const clean = sanitizeToken(token);
  return clean ? `roblend-scene-${clean}.json` : SCENE_BLOB_NAME;
}

// ============================================================
// Scene persistence
// ============================================================
const memoryScenes = new Map();

async function loadScene() {
  const token = currentToken();
  const blobName = sceneBlobName(token);
  if (!HAS_BLOB) return memoryScenes.get(blobName) || { parts: [], updatedAt: null };
  try {
    const { blobs } = await list({ prefix: blobName, limit: 1 });
    if (!blobs.length) return { parts: [], updatedAt: null };
    const res = await fetch(blobs[0].url, { cache: "no-store" });
    const data = await res.json();
    if (!Array.isArray(data.parts)) return { parts: [], updatedAt: null };
    return data;
  } catch {
    return { parts: [], updatedAt: null };
  }
}

async function saveScene(scene) {
  const token = currentToken();
  const blobName = sceneBlobName(token);
  scene.updatedAt = new Date().toISOString();
  if (HAS_BLOB) {
    await put(blobName, JSON.stringify(scene), {
      access: "public",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/json",
    });
  } else {
    memoryScenes.set(blobName, scene);
  }
  return scene;
}

const ALLOWED_SHAPES = ["Box", "Sphere", "Cylinder"];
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
  const rotationYIn = Number(p.rotationY);
  const rotationY = Number.isFinite(rotationYIn) ? rotationYIn : 0;
  return { id: p.id && typeof p.id === "string" ? p.id : randomUUID(), name, shape, size, position, rotationY, color, materialPreset };
}

function sanitizeParts(raw) {
  if (!Array.isArray(raw)) return null;
  const parts = raw.slice(0, 40).map(sanitizePart);
  return parts.length ? parts : null;
}

// ============================================================
// AI generation — Anthropic (jika ada key) / Pollinations keyless / prosedural
// ============================================================
function buildPrompt(promptRaw) {
  return [
    "Kamu membuat model 3D bergaya Roblox: blocky, tersusun dari primitif geometris sederhana (kotak, bola, silinder).",
    'Balas HANYA dengan satu JSON array, tanpa teks lain dan tanpa blok markdown, berisi 1 sampai 16 objek "part".',
    "Setiap part adalah object dengan field persis berikut:",
    '{"name": string pendek, "shape": "Box"|"Sphere"|"Cylinder", "size": [x,y,z] (angka dalam stud, masing-masing 0.05-30), "position": [x,y,z] (posisi PUSAT part dalam stud; y=0 adalah lantai, model harus berdiri menempel/di atas lantai), "color": [r,g,b] (masing-masing 0-255), "materialPreset": "SmoothPlastic"|"Metal"|"Neon"|"Glass"}',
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
      { name: "Roof", shape: "Box", size: [4.6, 0.45, 4.6], position: [0, 2.72, 0], color: [200, 60, 50], materialPreset: "SmoothPlastic" },
      { name: "Door", shape: "Box", size: [0.9, 1.6, 0.12], position: [0, 0.8, 2.05], color: [110, 70, 40], materialPreset: "SmoothPlastic" },
      { name: "WindowL", shape: "Box", size: [0.9, 0.9, 0.12], position: [-1.2, 1.5, 2.05], color: [130, 200, 255], materialPreset: "Glass" },
      { name: "WindowR", shape: "Box", size: [0.9, 0.9, 0.12], position: [1.2, 1.5, 2.05], color: [130, 200, 255], materialPreset: "Glass" },
    ];
  }
  if (has("mobil", "car", "truck", "kendaraan")) {
    return [
      { name: "Body", shape: "Box", size: [2.0, 0.8, 4.0], position: [0, 0.8, 0], color: [220, 50, 50], materialPreset: "Metal" },
      { name: "Cabin", shape: "Box", size: [1.7, 0.7, 1.8], position: [0, 1.5, -0.2], color: [180, 220, 255], materialPreset: "Glass" },
      { name: "WheelFL", shape: "Cylinder", size: [0.7, 0.4, 0.7], position: [-1.0, 0.35, 1.2], rotationY: Math.PI / 2, color: [35, 35, 40], materialPreset: "SmoothPlastic" },
      { name: "WheelFR", shape: "Cylinder", size: [0.7, 0.4, 0.7], position: [1.0, 0.35, 1.2], rotationY: Math.PI / 2, color: [35, 35, 40], materialPreset: "SmoothPlastic" },
      { name: "WheelBL", shape: "Cylinder", size: [0.7, 0.4, 0.7], position: [-1.0, 0.35, -1.2], rotationY: Math.PI / 2, color: [35, 35, 40], materialPreset: "SmoothPlastic" },
      { name: "WheelBR", shape: "Cylinder", size: [0.7, 0.4, 0.7], position: [1.0, 0.35, -1.2], rotationY: Math.PI / 2, color: [35, 35, 40], materialPreset: "SmoothPlastic" },
    ];
  }
  if (has("pohon", "tree")) {
    return [
      { name: "Trunk", shape: "Cylinder", size: [0.6, 2.8, 0.6], position: [0, 1.4, 0], color: [120, 75, 40], materialPreset: "SmoothPlastic" },
      { name: "Leaves1", shape: "Sphere", size: [2.6, 2.2, 2.6], position: [0, 3.4, 0], color: [45, 160, 70], materialPreset: "SmoothPlastic" },
      { name: "Leaves2", shape: "Sphere", size: [1.8, 1.6, 1.8], position: [0.8, 4.2, 0.4], color: [55, 180, 80], materialPreset: "SmoothPlastic" },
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
  if (has("meja", "table", "desk")) {
    return [
      { name: "Top", shape: "Box", size: [2.4, 0.18, 1.2], position: [0, 1.0, 0], color: [150, 100, 60], materialPreset: "SmoothPlastic" },
      { name: "Leg1", shape: "Box", size: [0.16, 1.0, 0.16], position: [-1.0, 0.5, 0.45], color: [120, 80, 45], materialPreset: "SmoothPlastic" },
      { name: "Leg2", shape: "Box", size: [0.16, 1.0, 0.16], position: [1.0, 0.5, 0.45], color: [120, 80, 45], materialPreset: "SmoothPlastic" },
      { name: "Leg3", shape: "Box", size: [0.16, 1.0, 0.16], position: [-1.0, 0.5, -0.45], color: [120, 80, 45], materialPreset: "SmoothPlastic" },
      { name: "Leg4", shape: "Box", size: [0.16, 1.0, 0.16], position: [1.0, 0.5, -0.45], color: [120, 80, 45], materialPreset: "SmoothPlastic" },
    ];
  }
  if (has("karakter", "character", "orang", "manusia", "player", "avatar")) {
    return [
      { name: "Torso", shape: "Box", size: [1.2, 1.4, 0.6], position: [0, 1.4, 0], color: [60, 130, 220], materialPreset: "SmoothPlastic" },
      { name: "Head", shape: "Sphere", size: [0.75, 0.75, 0.75], position: [0, 2.5, 0], color: [240, 200, 160], materialPreset: "SmoothPlastic" },
      { name: "ArmL", shape: "Box", size: [0.35, 1.3, 0.35], position: [-0.8, 1.4, 0], color: [240, 200, 160], materialPreset: "SmoothPlastic" },
      { name: "ArmR", shape: "Box", size: [0.35, 1.3, 0.35], position: [0.8, 1.4, 0], color: [240, 200, 160], materialPreset: "SmoothPlastic" },
      { name: "LegL", shape: "Box", size: [0.45, 1.4, 0.45], position: [-0.3, 0.7, 0], color: [40, 60, 120], materialPreset: "SmoothPlastic" },
      { name: "LegR", shape: "Box", size: [0.45, 1.4, 0.45], position: [0.3, 0.7, 0], color: [40, 60, 120], materialPreset: "SmoothPlastic" },
    ];
  }
  if (has("benteng", "castle", "menara", "tower")) {
    return [
      { name: "Base", shape: "Box", size: [4, 3, 4], position: [0, 1.5, 0], color: [160, 160, 170], materialPreset: "SmoothPlastic" },
      { name: "TowerL", shape: "Cylinder", size: [1.2, 5, 1.2], position: [-1.5, 2.5, -1.5], color: [140, 140, 150], materialPreset: "SmoothPlastic" },
      { name: "TowerR", shape: "Cylinder", size: [1.2, 5, 1.2], position: [1.5, 2.5, -1.5], color: [140, 140, 150], materialPreset: "SmoothPlastic" },
      { name: "RoofL", shape: "Sphere", size: [1.4, 1.4, 1.4], position: [-1.5, 5.3, -1.5], color: [180, 50, 50], materialPreset: "SmoothPlastic" },
      { name: "RoofR", shape: "Sphere", size: [1.4, 1.4, 1.4], position: [1.5, 5.3, -1.5], color: [180, 50, 50], materialPreset: "SmoothPlastic" },
      { name: "Gate", shape: "Box", size: [1.2, 2.0, 0.2], position: [0, 1.0, 2.05], color: [80, 50, 30], materialPreset: "SmoothPlastic" },
    ];
  }

  return [
    { name: "Base", shape: "Box", size: [2.2, 2.2, 2.2], position: [0, 1.1, 0], color: [255, 123, 77], materialPreset: "SmoothPlastic" },
    { name: "Top", shape: "Sphere", size: [1.2, 1.2, 1.2], position: [0, 2.6, 0], color: [255, 200, 90], materialPreset: "Metal" },
  ];
}

async function fetchWithTimeout(url, options, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function generatePartsKeyless(promptRaw) {
  const system = "Kamu generator model 3D Roblox. Balas HANYA JSON array parts.";
  const user = buildPrompt(promptRaw);

  try {
    const res = await fetchWithTimeout(
      "https://text.pollinations.ai/openai",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "openai",
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          temperature: 0.4,
        }),
      },
      6500
    );
    if (res.ok) {
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content || "";
      const raw = extractJsonArray(content);
      const parts = raw ? sanitizeParts(raw) : null;
      if (parts) return parts;
    }
  } catch (e) {
    console.error("Pollinations openai endpoint failed:", e.message);
  }

  try {
    const url = "https://text.pollinations.ai/" + encodeURIComponent(system + "\n\n" + user);
    const res = await fetchWithTimeout(url, { method: "GET" }, 5000);
    if (res.ok) {
      const text = await res.text();
      const raw = extractJsonArray(text);
      const parts = raw ? sanitizeParts(raw) : null;
      if (parts) return parts;
    }
  } catch (e) {
    console.error("Pollinations GET failed:", e.message);
  }

  return null;
}

async function generateParts(promptRaw) {
  if (anthropic) {
    try {
      const msg = await anthropic.messages.create({
        model: "claude-sonnet-4-20250514",
        max_tokens: 4096,
        messages: [{ role: "user", content: buildPrompt(promptRaw) }],
      });
      const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      const raw = extractJsonArray(text);
      const parts = raw ? sanitizeParts(raw) : null;
      if (parts) return parts;
    } catch (err) {
      console.error("Anthropic generate failed:", err.message);
    }
  }

  const keyless = await generatePartsKeyless(promptRaw);
  if (keyless) return keyless;

  return fallbackParts(promptRaw);
}

// ============================================================
// Roblox .rbxmx export
// ============================================================
const SHAPE_ENUM = { Sphere: 0, Box: 1, Cylinder: 2 };

function xmlEscape(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function partToXml(p, idx) {
  const refId = "ROBLEND-" + idx + "-" + Date.now().toString(36);
  const size = p.size.map((v) => Math.max(0.05, v) * 4);
  const [x, y, z] = p.position;
  const [r, g, b] = p.color;
  const packed = (r << 16) | (g << 8) | b;
  const shapeNum = SHAPE_ENUM[p.shape] ?? 1;
  const transparency = p.materialPreset === "Glass" ? 0.5 : 0;
  const ry = p.rotationY || 0;
  const cos = Math.cos(ry), sin = Math.sin(ry);
  return `  <Item class="Part" referent="${refId}">
   <Properties>
    <string name="Name">${xmlEscape(p.name)}</string>
    <Vector3 name="size"><X>${size[0].toFixed(3)}</X><Y>${size[1].toFixed(3)}</Y><Z>${size[2].toFixed(3)}</Z></Vector3>
    <CoordinateFrame name="CFrame">
     <X>${x.toFixed(3)}</X><Y>${y.toFixed(3)}</Y><Z>${z.toFixed(3)}</Z>
     <R00>${cos.toFixed(4)}</R00><R01>0</R01><R02>${sin.toFixed(4)}</R02>
     <R10>0</R10><R11>1</R11><R12>0</R12>
     <R20>${(-sin).toFixed(4)}</R20><R21>0</R21><R22>${cos.toFixed(4)}</R22>
    </CoordinateFrame>
    <Color3uint8 name="Color3uint8">${packed}</Color3uint8>
    <int name="shape">${shapeNum}</int>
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
// MCP server factory (per-request, stateless — aman di Vercel)
// ============================================================
const PART_SHAPE = z.object({
  name: z.string().optional(),
  shape: z.enum(["Box", "Sphere", "Cylinder"]).default("Box"),
  size: z.tuple([z.number(), z.number(), z.number()]).default([1, 1, 1]),
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0.5, 0]),
  rotationY: z.number().default(0).describe("Rotation around the vertical (Y) axis, in radians"),
  color: z.tuple([z.number(), z.number(), z.number()]).default([255, 123, 77]),
  materialPreset: z.enum(["SmoothPlastic", "Metal", "Neon", "Glass"]).default("SmoothPlastic"),
});

function registerToolCompat(server, name, config, handler) {
  if (typeof server.registerTool === "function") {
    server.registerTool(name, config, handler);
  } else {
    const schema = config.inputSchema ? config.inputSchema.shape || config.inputSchema : {};
    server.tool(name, config.description || "", schema, handler);
  }
}

function createMcpServer() {
  const server = new McpServer({ name: "roblend", version: "1.0.0" });

  registerToolCompat(
    server,
    "roblend_generate_model",
    {
      title: "Generate a RoBlend 3D model",
      description:
        "Describe an object in any language and this replaces the current scene with Roblox-style blocky 3D parts. " +
        "Berjalan tanpa API key: coba keyless LLM lalu fallback prosedural. Returns the generated parts.",
      inputSchema: { prompt: z.string().min(1).describe("What to build, e.g. 'small gold sword' or 'pedang perak kecil'") },
    },
    async ({ prompt }) => {
      const parts = await generateParts(prompt);
      await saveScene({ parts });
      return { content: [{ type: "text", text: `Generated ${parts.length} part(s) for "${prompt}".\n\n${JSON.stringify(parts, null, 2)}` }] };
    }
  );

  registerToolCompat(
    server,
    "roblend_set_scene",
    {
      title: "Replace the whole RoBlend scene with parts you design",
      description:
        "Replaces the entire scene with a list of parts YOU design yourself. Use this if roblend_generate_model output isn't what you want.",
      inputSchema: { parts: z.array(PART_SHAPE).min(1).max(40) },
    },
    async ({ parts }) => {
      const sanitized = sanitizeParts(parts) || [];
      await saveScene({ parts: sanitized });
      return { content: [{ type: "text", text: `Scene replaced with ${sanitized.length} part(s).` }] };
    }
  );

  registerToolCompat(
    server,
    "roblend_add_part",
    {
      title: "Add one part to the RoBlend scene",
      description: "Adds a single Box/Sphere/Cylinder part to the current scene without clearing existing parts.",
      inputSchema: {
        name: z.string().optional(),
        shape: z.enum(["Box", "Sphere", "Cylinder"]).default("Box"),
        size: z.tuple([z.number(), z.number(), z.number()]).default([1, 1, 1]),
        position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0.5, 0]),
        rotationY: z.number().default(0),
        color: z.tuple([z.number(), z.number(), z.number()]).default([255, 123, 77]),
        materialPreset: z.enum(["SmoothPlastic", "Metal", "Neon", "Glass"]).default("SmoothPlastic"),
      },
    },
    async (input) => {
      const scene = await loadScene();
      const part = sanitizePart(input, scene.parts.length);
      scene.parts.push(part);
      await saveScene(scene);
      return { content: [{ type: "text", text: `Added part "${part.name}". Scene now has ${scene.parts.length} part(s).` }] };
    }
  );

  registerToolCompat(
    server,
    "roblend_list_parts",
    { title: "List parts in the RoBlend scene", description: "Returns every part currently in the scene." },
    async () => {
      const scene = await loadScene();
      return { content: [{ type: "text", text: JSON.stringify(scene.parts, null, 2) }] };
    }
  );

  registerToolCompat(
    server,
    "roblend_remove_part",
    {
      title: "Remove a part from the RoBlend scene",
      description: "Removes one part by its name or id (see roblend_list_parts for current names/ids).",
      inputSchema: { nameOrId: z.string() },
    },
    async ({ nameOrId }) => {
      const scene = await loadScene();
      const before = scene.parts.length;
      scene.parts = scene.parts.filter((p) => p.name !== nameOrId && p.id !== nameOrId);
      await saveScene(scene);
      return { content: [{ type: "text", text: `Removed ${before - scene.parts.length} part(s). ${scene.parts.length} remain.` }] };
    }
  );

  registerToolCompat(
    server,
    "roblend_clear_scene",
    { title: "Clear the RoBlend scene", description: "Deletes every part in the current scene." },
    async () => {
      await saveScene({ parts: [] });
      return { content: [{ type: "text", text: "Scene cleared." }] };
    }
  );

  registerToolCompat(
    server,
    "roblend_export_rbxmx",
    {
      title: "Export the RoBlend scene as a Roblox .rbxmx model",
      description:
        "Returns the current scene as Roblox XML (.rbxmx) text. Save it to a file with a .rbxmx extension and import it into Roblox Studio (Insert > Model from File).",
    },
    async () => {
      const scene = await loadScene();
      if (!scene.parts.length) return { content: [{ type: "text", text: "Scene is empty — nothing to export." }] };
      return { content: [{ type: "text", text: buildRbxmx(scene.parts) }] };
    }
  );

  return server;
}

// ============================================================
// Viewer page
// ============================================================
const VIEWER_HTML = `<!doctype html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>RoBlend — Live Viewer</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: 'Segoe UI', sans-serif; background: #151418; color: #e7e7ec; height: 100vh; overflow: hidden; }
  #canvas3d { width: 100%; height: 100%; display: block; touch-action: none; cursor: grab; }
  #canvas3d:active { cursor: grabbing; }
  .pill { position: fixed; top: 14px; left: 14px; display: flex; align-items: center; gap: 7px; background: rgba(12,12,15,0.75); border: 1px solid #2a2a33; padding: 7px 12px; border-radius: 7px; backdrop-filter: blur(4px); font-size: 12px; color: #c9c9d1; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #39d97a; display: inline-block; }
  .stat-chip { position: fixed; bottom: 14px; left: 14px; background: rgba(12,12,15,0.75); border: 1px solid #2a2a33; padding: 6px 11px; border-radius: 6px; font-family: monospace; font-size: 11px; color: #9c9ca5; backdrop-filter: blur(4px); }
  .hint { position: fixed; bottom: 14px; right: 14px; background: rgba(12,12,15,0.75); border: 1px solid #2a2a33; padding: 6px 11px; border-radius: 6px; font-size: 11px; color: #80808a; backdrop-filter: blur(4px); }
  .empty { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; color: #6f6f78; font-size: 13px; padding: 20px; }
</style>
</head>
<body>
<canvas id="canvas3d"></canvas>
<div class="pill"><span class="dot"></span>RoBlend Live Viewer — <span id="updatedAt">memuat…</span></div>
<div class="stat-chip">Parts <b id="partCount" style="color:#ff8a5c;">0</b></div>
<div class="hint">Drag: orbit · Scroll: zoom</div>
<div class="empty" id="emptyMsg" style="display:none;">Scene masih kosong.<br>Minta Claude bikin sesuatu lewat tool RoBlend.</div>
<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script>
<script>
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
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  camDist = Math.max(3, Math.min(60, camDist + e.deltaY * 0.015));
  updateCamera();
}, { passive: false });
function makeGeometry(shape, size) {
  const [sx, sy, sz] = size;
  if (shape === 'Sphere') return new THREE.SphereGeometry(sx / 2, 18, 14);
  if (shape === 'Cylinder') return new THREE.CylinderGeometry(sx / 2, sx / 2, sy, 16);
  return new THREE.BoxGeometry(sx, sy, sz);
}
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
    const mat = new THREE.MeshStandardMaterial({ color: colorInt });
    applyMaterialPreset(mat, p.materialPreset);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(p.position[0], p.position[1], p.position[2]);
    mesh.rotation.y = p.rotationY || 0;
    scene.add(mesh);
    meshes.push(mesh);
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
  } catch (err) {
    document.getElementById('updatedAt').textContent = 'gagal memuat scene';
  }
}
pollScene();
setInterval(pollScene, 2000);
function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();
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
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><rect width='64' height='64' fill='%230f1117'/><rect x='2' y='2' width='60' height='60' fill='none' stroke='%23000' stroke-width='4'/><rect x='18' y='18' width='28' height='22' fill='%23ff6b4a'/><rect x='18' y='18' width='28' height='6' fill='%23ff8a6b'/><rect x='18' y='34' width='28' height='6' fill='%23c94a2e'/><rect x='24' y='26' width='6' height='6' fill='%230f1117'/><rect x='34' y='26' width='6' height='6' fill='%230f1117'/><rect x='26' y='28' width='2' height='2' fill='%23fff'/><rect x='36' y='28' width='2' height='2' fill='%23fff'/><rect x='8' y='24' width='10' height='6' fill='%23ff6b4a'/><rect x='4' y='18' width='6' height='14' fill='%23ff6b4a'/><rect x='46' y='24' width='10' height='6' fill='%23ff6b4a'/><rect x='54' y='18' width='6' height='14' fill='%23ff6b4a'/><rect x='22' y='40' width='6' height='8' fill='%23c94a2e'/><rect x='29' y='40' width='6' height='8' fill='%23c94a2e'/><rect x='36' y='40' width='6' height='8' fill='%23c94a2e'/></svg>">
<link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&display=swap" rel="stylesheet">
<style>
  :root {
    --bg-main: #0f1117; --bg-sidebar: #14171f; --bg-card: #1b1f2a;
    --accent: #2f6bff; --text-main: #ffffff; --text-muted: #9aa4bf; --border: #252a37;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Press Start 2P', 'Minecraftia', monospace; letter-spacing: 0.5px; -webkit-font-smoothing: none; image-rendering: pixelated; }
  body { background: var(--bg-main); color: var(--text-main); height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
  body { padding-left: max(0px, env(safe-area-inset-left, 0px)); padding-right: max(0px, env(safe-area-inset-right, 0px)); }
  h1, h2, .brand span, .btn-primary, .btn-secondary, .nav-item.active, .section-title, .card-title, .file-name, .file-badge { color: #fff; text-shadow: 2px 2px 0 #3f3f3f, 3px 3px 0 #000; }
  .card-meta, .file-path, .section-label, .login-box p, .nav-item { color: var(--text-muted); text-shadow: 1px 1px 0 #000; }
  .topbar { height: 60px; background: var(--bg-sidebar); border-bottom: 2px solid #000; box-shadow: inset 0 -2px 0 #2a3040; display: flex; align-items: center; justify-content: space-between; padding: 0 20px; flex-shrink: 0; gap: 10px; }
  .brand { display: flex; align-items: center; gap: 10px; font-size: 14px; font-weight: 700; }
  .brand-logo { width: 34px; height: 34px; flex-shrink: 0; }
  .top-actions { display: flex; align-items: center; gap: 10px; }
  .search-box { background: #0c0e14; border: 2px solid #000; box-shadow: inset 2px 2px 0 #000, inset -2px -2px 0 #2a3040; padding: 8px 12px; color: var(--text-main); width: 160px; font-size: 10px; }
  .search-box::placeholder { color: #5a637a; }
  .btn-outline, .btn-primary, .btn-secondary { border-radius: 0; border: 2px solid #000; box-shadow: inset 2px 2px 0 rgba(255,255,255,0.15), inset -2px -2px 0 rgba(0,0,0,0.6), 0 3px 0 #000; font-size: 10px; cursor: pointer; transition: transform 0.05s; text-shadow: 2px 2px 0 #000; }
  .btn-outline:active, .btn-primary:active, .btn-secondary:active { transform: translateY(2px); box-shadow: inset 2px 2px 0 rgba(255,255,255,0.15), inset -2px -2px 0 rgba(0,0,0,0.6), 0 1px 0 #000; }
  .btn-outline { background: #2a3040; color: #fff; padding: 8px 12px; white-space: nowrap; }
  .btn-outline:hover { background: #3a4258; }
  .btn-primary { background: var(--accent); color: #fff; padding: 12px; text-align: left; display: flex; gap: 8px; align-items: center; font-weight: 700; width: 100%; }
  .btn-primary:hover { background: #4b82ff; }
  .btn-secondary { background: var(--bg-card); color: #fff; padding: 10px; text-align: left; display: flex; gap: 8px; align-items: center; width: 100%; }
  .btn-secondary:hover { background: #252b3b; }
  .layout { display: flex; flex: 1; overflow: hidden; }
  .sidebar { width: 220px; background: var(--bg-sidebar); border-right: 2px solid #000; padding: 16px; display: flex; flex-direction: column; gap: 10px; flex-shrink: 0; overflow-y: auto; }
  .section-label { font-size: 8px; margin-top: 16px; text-transform: uppercase; }
  .nav-item { padding: 10px 12px; cursor: pointer; display: flex; gap: 10px; align-items: center; font-size: 10px; border: 2px solid transparent; }
  .nav-item.active, .nav-item:hover { background: var(--accent); color: #fff; border: 2px solid #000; box-shadow: inset 2px 2px 0 rgba(255,255,255,0.2), inset -2px -2px 0 rgba(0,0,0,0.6), 0 3px 0 #000; }
  .main { flex: 1; padding: 24px; overflow-y: auto; }
  .header-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; flex-wrap: wrap; gap: 10px; }
  h1 { font-size: 18px; }
  .section-title { font-size: 11px; color: #fff; margin: 20px 0 12px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 16px; }
  .card { background: var(--bg-card); border: 2px solid #000; box-shadow: inset 2px 2px 0 rgba(255,255,255,0.08), inset -2px -2px 0 rgba(0,0,0,0.6), 0 4px 0 #000; overflow: hidden; cursor: pointer; transition: transform 0.1s; }
  .card:hover { transform: translateY(-2px); border-color: #fff; }
  .card-thumb { height: 100px; background: #252b3b; display: flex; align-items: center; justify-content: center; border-bottom: 2px solid #000; }
  .card-thumb svg { width: 36px; height: 36px; fill: #ff6b4a; }
  .card-info { padding: 12px; }
  .card-title { font-size: 10px; margin-bottom: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .card-meta { font-size: 8px; }
  .footer { height: 56px; background: var(--bg-sidebar); border-top: 2px solid #000; box-shadow: inset 0 2px 0 #2a3040; display: flex; align-items: center; padding: 0 20px; gap: 12px; font-size: 10px; flex-shrink: 0; }
  .footer input { flex: 1; max-width: 400px; background: #0c0e14; border: 2px solid #000; box-shadow: inset 2px 2px 0 #000; padding: 8px 12px; color: var(--text-main); font-size: 10px; }
  #login-screen { position: fixed; inset: 0; background: rgba(15, 17, 23, 0.97); display: flex; align-items: center; justify-content: center; z-index: 999; transition: opacity 0.35s ease, visibility 0.35s ease; padding: 16px; }
  #login-screen.hidden { opacity: 0; visibility: hidden; pointer-events: none; }
  .login-box { background: var(--bg-sidebar); border: 3px solid #000; box-shadow: inset 3px 3px 0 rgba(255,255,255,0.1), inset -3px -3px 0 rgba(0,0,0,0.6), 0 6px 0 #000; padding: 32px 28px; text-align: center; width: 100%; max-width: 340px; animation: popIn 0.4s cubic-bezier(.2,1.2,.4,1); }
  @keyframes popIn { from { transform: scale(0.9); opacity: 0; } to { transform: scale(1); opacity: 1; } }
  .login-box h2 { margin-bottom: 14px; font-size: 13px; }
  .login-box p { font-size: 8px; margin-bottom: 20px; line-height: 1.6; }
  .login-input { width: 100%; background: #0c0e14; border: 2px solid #000; box-shadow: inset 2px 2px 0 #000, inset -2px -2px 0 #2a3040; padding: 12px 14px; color: var(--text-main); font-size: 11px; margin-bottom: 12px; text-align: center; }
  .login-input::placeholder { color: #5a637a; }
  .login-btn { width: 100%; background: var(--accent); color: #fff; border: 2px solid #000; box-shadow: inset 2px 2px 0 rgba(255,255,255,0.15), inset -2px -2px 0 rgba(0,0,0,0.6), 0 4px 0 #000; padding: 14px; font-size: 11px; font-weight: 700; cursor: pointer; text-shadow: 2px 2px 0 #000; transition: transform 0.05s; margin-bottom: 12px; }
  .login-btn:hover { background: #4b82ff; }
  .login-btn:active { transform: translateY(3px); box-shadow: inset 2px 2px 0 rgba(255,255,255,0.15), 0 1px 0 #000; }
  .login-link { background: none; border: none; color: var(--text-muted); font-size: 8px; cursor: pointer; text-decoration: underline; text-shadow: 1px 1px 0 #000; }
  .login-link:hover { color: #fff; }
  .login-error { color: #ff5a5a; font-size: 8px; margin-bottom: 12px; text-shadow: 1px 1px 0 #000; display: none; }
  #user-profile { display: flex; align-items: center; gap: 8px; padding: 4px 10px 4px 4px; }
  #user-avatar { width: 24px; height: 24px; border-radius: 50%; border: 2px solid #000; background: #2a3040; display: none; object-fit: cover; }
  @media (max-width: 720px) {
    .sidebar { display: none; }
    .search-box { display: none; }
    .topbar { padding: 0 12px; }
    .main { padding: 16px; }
  }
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
      <button class="btn-outline" id="user-profile"><img id="user-avatar" alt="avatar"><span id="user-name">@User</span></button>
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
      <div class="header-row">
        <h1>Home</h1>
        <button class="btn-outline" onclick="location.reload()">Refresh</button>
      </div>
      <div class="section-title">&#9662; Recent</div>
      <div class="grid">
        <div class="card" onclick="openEditor()">
          <div class="card-thumb"><svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg></div>
          <div class="card-info"><div class="card-title">RoBlend Scene</div><div class="card-meta">Tersimpan di cloud &middot; dibagi dengan Claude</div></div>
        </div>
        <div class="card" onclick="openEditor()">
          <div class="card-thumb"><svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg></div>
          <div class="card-info"><div class="card-title">+ New Experience</div><div class="card-meta">Mulai scene baru</div></div>
        </div>
      </div>
    </main>
  </div>
  <footer class="footer">
    <span>Buka cepat:</span>
    <input type="text" id="quickOpenInput" placeholder="(opsional) catatan / nama scene">
    <button class="btn-outline" onclick="openEditor()">Open Editor</button>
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
  hideError();
}
function showError(msg) { const el = document.getElementById('login-error'); el.innerText = msg; el.style.display = 'block'; }
function hideError() { document.getElementById('login-error').style.display = 'none'; }
function getUsers() { try { return JSON.parse(localStorage.getItem('roblend_users') || '{}'); } catch { return {}; } }
function saveUsers(users) { localStorage.setItem('roblend_users', JSON.stringify(users)); }
function handleLogin() {
  hideError();
  const username = document.getElementById('login-username').value.trim();
  const password = document.getElementById('login-password').value;
  if (!username || !password) { showError('Username & password wajib diisi!'); return; }
  if (username.length < 3) { showError('Username minimal 3 karakter!'); return; }
  if (password.length < 3) { showError('Password minimal 3 karakter!'); return; }
  const users = getUsers();
  if (mode === 'register') {
    if (users[username]) { showError('Username sudah dipakai!'); return; }
    users[username] = { password, token: genToken() };
    saveUsers(users);
    finishLogin(username, users);
  } else {
    if (!users[username]) { showError('Akun tidak ditemukan! Daftar dulu.'); return; }
    if (users[username].password !== password) { showError('Password salah!'); return; }
    if (!users[username].token) { users[username].token = genToken(); saveUsers(users); }
    finishLogin(username, users);
  }
}
function genToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12))).map((b) => b.toString(36)).join('').slice(0, 16);
}
function finishLogin(username, users) {
  const token = (users[username] && users[username].token) || genToken();
  const user = { name: username, token, avatar: \`https://api.dicebear.com/7.x/pixel-art/svg?seed=\${encodeURIComponent(username)}\` };
  localStorage.setItem('roblend_session', JSON.stringify(user));
  showApp(user);
}
function showApp(user) {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app-content').style.display = 'flex';
  if (user) {
    document.getElementById('user-name').innerText = '@' + user.name;
    if (user.avatar) { const avatar = document.getElementById('user-avatar'); avatar.src = user.avatar; avatar.style.display = 'block'; }
  }
}
function logout() { localStorage.removeItem('roblend_session'); location.reload(); }
function openEditor() { window.location.href = '/editor'; }
document.getElementById('login-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') handleLogin(); });
window.onload = () => {
  const saved = localStorage.getItem('roblend_session');
  if (saved) { try { showApp(JSON.parse(saved)); } catch { showApp(null); } }
};
</script>
</body>
</html>`;

// ============================================================
// Editor page
// ============================================================
const EDITOR_HTML = `<!doctype html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>RoBlend</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: 'Inter', sans-serif; background: #151418; color: #e7e7ec; height: 100vh; overflow: hidden; font-size: 13px; }
  button { font-family: inherit; cursor: pointer; }
  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-thumb { background: #33333c; border-radius: 4px; }
  ::-webkit-scrollbar-track { background: transparent; }
  .app { width: 100%; height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
  .topbar { height: 46px; flex-shrink: 0; display: flex; align-items: center; gap: 8px; padding: 0 10px; background: #1a1a1f; border-bottom: 1px solid #0e0e11; }
  .logo { display: flex; align-items: center; gap: 8px; margin-right: 10px; font-weight: 800; font-size: 14px; }
  .topbtn { display: flex; align-items: center; gap: 6px; background: #232329; border: 1px solid #2d2d36; color: #d4d4db; font-size: 11.5px; padding: 7px 11px; border-radius: 7px; }
  .topbtn:hover { background: #2c2c34; color: #fff; }
  .topbtn.primary { background: #ff7b4d; border-color: #ff7b4d; color: #1a1209; font-weight: 700; }
  .topbtn.primary:hover { background: #ff9466; }
  .spacer { flex: 1; }
  .sync-pill { display: flex; align-items: center; gap: 6px; background: #101013; border: 1px solid #262630; border-radius: 7px; padding: 5px 10px; font-size: 11px; color: #8c8c96; }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: #39d97a; display: inline-block; flex-shrink: 0; }
  .dot.busy { background: #f5c24d; }
  .main { flex: 1; display: flex; min-height: 0; overflow: hidden; }
  .toolbar { width: 52px; flex-shrink: 0; background: #18181d; border-right: 1px solid #0e0e11; display: flex; flex-direction: column; align-items: center; padding: 12px 0; gap: 6px; }
  .tool-btn { width: 34px; height: 34px; border-radius: 8px; border: 1px solid #2b2b33; background: #1f1f26; color: #9b9ba5; display: flex; align-items: center; justify-content: center; }
  .tool-btn:hover { background: #262630; color: #fff; }
  .tool-btn.active { background: #ff7b4d; color: #1a1209; border-color: #ff7b4d; }
  .tool-divider { width: 24px; height: 1px; background: #2b2b33; margin: 6px 0; }
  .center { flex: 1; min-width: 0; display: flex; flex-direction: column; overflow: hidden; }
  .outliner { height: 150px; flex-shrink: 0; background: #151418; border-bottom: 1px solid #0e0e11; display: flex; flex-direction: column; overflow: hidden; }
  .outliner-head { padding: 9px 12px; font-size: 10.5px; font-weight: 700; color: #7b7b85; text-transform: uppercase; letter-spacing: 0.6px; flex-shrink: 0; }
  .outliner-list { flex: 1; overflow-y: auto; padding: 0 8px 8px; }
  .outliner-empty { color: #55555e; font-size: 11.5px; padding: 10px 8px; }
  .outliner-item { width: 100%; display: flex; align-items: center; gap: 8px; padding: 6px 8px; border: none; border-radius: 6px; text-align: left; background: transparent; border-left: 2px solid transparent; }
  .outliner-item:hover { background: #1e1e24; }
  .outliner-item.active { background: rgba(255,123,77,0.12); border-left-color: #ff7b4d; }
  .outliner-item .dot2 { width: 9px; height: 9px; border-radius: 3px; flex-shrink: 0; }
  .outliner-item span.label { font-size: 12px; color: #b7b7c0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .viewport { flex: 1; min-height: 0; position: relative; background: #1d1d23; overflow: hidden; }
  #canvas3d { width: 100%; height: 100%; display: block; touch-action: none; cursor: grab; }
  #canvas3d:active { cursor: grabbing; }
  .pill { position: absolute; top: 14px; left: 14px; display: flex; align-items: center; gap: 7px; background: rgba(12,12,15,0.7); border: 1px solid #2a2a33; padding: 6px 11px; border-radius: 7px; backdrop-filter: blur(4px); font-size: 11px; color: #c9c9d1; pointer-events: none; }
  .hint-chip { position: absolute; bottom: 14px; right: 14px; background: rgba(12,12,15,0.7); border: 1px solid #2a2a33; padding: 5px 10px; border-radius: 6px; font-size: 10px; color: #80808a; backdrop-filter: blur(4px); pointer-events: none; }
  .right-panel { width: 270px; flex-shrink: 0; background: #18181d; border-left: 1px solid #0e0e11; display: flex; flex-direction: column; overflow-y: auto; padding: 14px; gap: 14px; }
  .box { background: #151418; border: 1px solid #262630; border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 4px; }
  .box-title { font-size: 10px; font-weight: 700; color: #ff8a5c; text-transform: uppercase; letter-spacing: 0.6px; }
  .box-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; gap: 8px; }
  .box-head span.sel { font-size: 10.5px; color: #6f6f78; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .del-btn { flex-shrink: 0; width: 24px; height: 24px; border-radius: 6px; border: 1px solid #3a2420; background: #251714; color: #ff8a7a; display: flex; align-items: center; justify-content: center; }
  .del-btn:hover { background: #ff4d4d; color: #1a0a08; border-color: #ff4d4d; }
  .del-btn:disabled { opacity: 0.35; cursor: default; }
  .axis-row { display: flex; align-items: center; gap: 8px; }
  .axis-row span.axis { width: 20px; font-size: 11px; font-weight: 700; }
  .axis-row input, select { flex: 1; background: #101013; border: 1px solid #2b2b33; border-radius: 5px; padding: 5px 8px; color: #e7e7ec; font-family: 'JetBrains Mono', monospace; font-size: 11px; outline: none; }
  select { font-family: 'Inter', sans-serif; padding: 6px 8px; }
  .hr { height: 1px; background: #24242c; margin: 6px 0; }
  .field-row { display: flex; align-items: center; gap: 8px; }
  .field-row span.label2 { width: 46px; font-size: 10.5px; color: #8c8c96; flex-shrink: 0; }
  .swatch { width: 22px; height: 22px; border-radius: 5px; background: #ffffff; border: 1px solid #3a3a42; flex-shrink: 0; padding: 0; }
  .note { font-size: 10.5px; color: #80808a; line-height: 1.5; }
  .toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%) translateY(20px); background: #202026; border: 1px solid #33333d; color: #e7e7ec; padding: 10px 16px; border-radius: 8px; font-size: 12px; box-shadow: 0 10px 24px rgba(0,0,0,0.4); opacity: 0; pointer-events: none; transition: opacity 0.2s, transform 0.2s; z-index: 999; max-width: 80vw; text-align: center; }
  .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
  @media (max-width: 760px) {
    .right-panel { position: fixed; top: 46px; bottom: 0; right: 0; width: 82vw; max-width: 300px; transform: translateX(100%); transition: transform 0.2s ease; z-index: 40; box-shadow: -12px 0 26px rgba(0,0,0,0.45); }
    .right-panel.open { transform: translateX(0); }
    .panel-toggle { display: flex !important; }
  }
</style>
</head>
<body>
<div class="app">
  <div class="topbar">
    <div class="logo">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#ff7b4d" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M12 3v9M4 7.5l8 4.5 8-4.5"/></svg>
      RoBlend
    </div>
    <button class="topbtn" id="saveCloudBtn">Simpan ke Cloud</button>
    <button class="topbtn" id="refreshBtn">Ambil dari Cloud</button>
    <div class="spacer"></div>
    <div class="sync-pill"><span class="dot" id="syncDot"></span><span id="syncLabel">tersinkron</span></div>
    <button class="topbtn" id="mcpBtn" title="Setup MCP connector">MCP</button>
    <button class="topbtn primary" id="exportBtn">Export .rbxmx</button>
  </div>
  <div class="main">
    <div class="toolbar" id="toolbar">
      <button class="tool-btn active" data-tool="select" title="Select"><svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M5 3l14 7-6 2-2 6-6-15z"/></svg></button>
      <button class="tool-btn" data-tool="move" title="Move"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M2 12h20M5 9l-3 3 3 3M19 9l3 3-3 3M9 5l3-3 3 3M9 19l3 3 3-3"/></svg></button>
      <button class="tool-btn" data-tool="rotate" title="Rotate"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12a8 8 0 1 1 2.5 5.8M4 12v5h5"/></svg></button>
      <button class="tool-btn" data-tool="scale" title="Scale"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="12" width="8" height="8" rx="1.5"/><path d="M12 12L20 4M20 4h-6M20 4v6"/></svg></button>
      <div class="tool-divider"></div>
      <button class="tool-btn" data-tool="cube" title="Add cube"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M12 3v9M4 7.5l8 4.5 8-4.5"/></svg></button>
      <button class="tool-btn" data-tool="sphere" title="Add sphere"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="8.5"/><ellipse cx="12" cy="12" rx="8.5" ry="3.3"/><path d="M12 3.5v17"/></svg></button>
      <button class="tool-btn" data-tool="cylinder" title="Add cylinder"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6"><ellipse cx="12" cy="5.2" rx="6.6" ry="2.3"/><path d="M5.4 5.2v13.6c0 1.3 3 2.3 6.6 2.3s6.6-1 6.6-2.3V5.2"/></svg></button>
      <button class="tool-btn" data-tool="delete" title="Delete selected"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg></button>
    </div>
    <div class="center">
      <div class="outliner">
        <div class="outliner-head">Explorer</div>
        <div class="outliner-list" id="outliner"></div>
      </div>
      <div class="viewport">
        <canvas id="canvas3d"></canvas>
        <div class="pill">Drag: orbit · Pilih tool lalu drag objek: edit</div>
        <div class="hint-chip" id="emptyHint" style="display:none;">Scene kosong — pakai toolbar, atau minta Claude bikin lewat chat</div>
      </div>
    </div>
    <div class="right-panel" id="rightPanel">
      <div class="outliner-head" style="padding:0 0 2px;">Properties</div>
      <div class="box">
        <div class="box-head">
          <span class="box-title">Transform</span>
          <span class="sel" id="selLabel">—</span>
          <button class="del-btn" id="deleteBtn" title="Hapus objek"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg></button>
        </div>
        <div class="axis-row"><span class="axis" style="color:#ff7b6b;">X</span><input id="posX" value="0.00"></div>
        <div class="axis-row"><span class="axis" style="color:#74d98a;">Y</span><input id="posY" value="0.00"></div>
        <div class="axis-row"><span class="axis" style="color:#7fb0ff;">Z</span><input id="posZ" value="0.00"></div>
        <div class="hr"></div>
        <div class="field-row"><span class="label2">Rotate Y</span><input id="rotVal" value="0°"></div>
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
      <div class="note">Generate otomatis dari deskripsi teks dilakukan lewat chat Claude (sambungkan RoBlend sebagai connector). Halaman ini buat edit manual dan lihat hasilnya.</div>
    </div>
  </div>
</div>

<!-- Modal Setup MCP -->
<div id="mcpModal" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.78); z-index:1000; align-items:center; justify-content:center; padding:16px;">
  <div style="background:#18181d; border:1px solid #2b2b33; border-radius:12px; max-width:480px; width:100%; max-height:86vh; overflow-y:auto; padding:20px; font-size:12.5px; line-height:1.65; color:#e7e7ec;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
      <strong style="color:#ff8a5c; font-size:13.5px;">Setup MCP — Sambungkan ke Claude</strong>
      <button id="closeMcpModal" style="background:none; border:none; color:#9b9ba5; font-size:18px; cursor:pointer; line-height:1;">✕</button>
    </div>
    <ol style="padding-left:18px; color:#c9c9d1; display:flex; flex-direction:column; gap:10px; margin-bottom:16px;">
      <li>Salin URL MCP di bawah ini — URL sudah membawa token akun kamu, jadi scene tiap akun terpisah otomatis.</li>
      <li>Di Claude (web/desktop), buka <b style="color:#fff;">Settings → Connectors → Add custom connector</b> (atau menu MCP).</li>
      <li>Tempel URL MCP tadi, lalu simpan.</li>
      <li>Kembali ke chat Claude dan minta misalnya: <i style="color:#ffb38a;">"Bikin pedang perak kecil pakai roblend_generate_model"</i> atau <i style="color:#ffb38a;">"pakai roblend_set_scene"</i>. Scene di editor ini otomatis tersinkron beberapa detik kemudian.</li>
    </ol>
    <div style="background:#101013; border:1px solid #2b2b33; border-radius:8px; padding:10px; display:flex; align-items:center; gap:8px; margin-bottom:14px;">
      <input id="mcpUrlInput" readonly style="flex:1; background:transparent; border:none; color:#7fb0ff; font-family:'JetBrains Mono',monospace; font-size:11px; outline:none; min-width:0;">
      <button id="copyMcpUrlBtn" style="background:#ff7b4d; border:none; color:#1a1209; font-weight:700; padding:7px 12px; border-radius:6px; cursor:pointer; font-size:11px; flex-shrink:0;">Copy</button>
    </div>
    <div style="font-size:11px; color:#80808a;">
      Server jalan <b style="color:#c9c9d1;">tanpa API key</b>: <code style="color:#ffb38a;">roblend_generate_model</code> pakai LLM keyless (Pollinations) + fallback prosedural; atau Claude bisa kirim part langsung via <code style="color:#ffb38a;">roblend_set_scene</code>.
    </div>
  </div>
</div>

<div class="toast" id="toast"></div>
<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script>
<script>
let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}
function setSync(state) {
  const dot = document.getElementById('syncDot');
  const label = document.getElementById('syncLabel');
  if (state === 'busy') { dot.classList.add('busy'); label.textContent = 'menyimpan…'; }
  else if (state === 'dirty') { dot.classList.remove('busy'); label.textContent = 'belum disimpan'; dot.style.background = '#f5c24d'; }
  else { dot.classList.remove('busy'); dot.style.background = '#39d97a'; label.textContent = 'tersinkron'; }
}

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
scene.add(new THREE.GridHelper(20, 20, 0x444455, 0x2a2a33));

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

let objects = [];
let selected = null;
let dirty = false;
let lastRemoteUpdatedAt = null;

function markDirty() { dirty = true; setSync('dirty'); }

function makeGeometry(shape, size) {
  const [sx, sy, sz] = size;
  if (shape === 'Sphere') return new THREE.SphereGeometry(sx / 2, 18, 14);
  if (shape === 'Cylinder') return new THREE.CylinderGeometry(sx / 2, sx / 2, sy, 16);
  return new THREE.BoxGeometry(sx, sy, sz);
}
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
  const mat = new THREE.MeshStandardMaterial({ color: colorInt });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = p.name;
  mesh.userData.id = p.id;
  mesh.userData.shape = p.shape;
  mesh.userData.size = p.size.slice();
  mesh.position.set(p.position[0], p.position[1], p.position[2]);
  mesh.rotation.y = p.rotationY || 0;
  applyMaterialPreset(mesh, p.materialPreset);
  return mesh;
}
function partFromMesh(mesh) {
  return {
    id: mesh.userData.id,
    name: mesh.name,
    shape: mesh.userData.shape,
    size: mesh.userData.size,
    position: [mesh.position.x, mesh.position.y, mesh.position.z],
    rotationY: mesh.rotation.y,
    color: ['r','g','b'].map((k,i)=>Math.round(mesh.material.color.toArray()[i]*255)),
    materialPreset: mesh.userData.materialPreset || 'SmoothPlastic',
  };
}

function rebuildFromParts(parts) {
  objects.forEach((m) => { scene.remove(m); m.geometry.dispose(); m.material.dispose(); });
  objects = [];
  parts.forEach((p) => { const mesh = createMesh(p); scene.add(mesh); objects.push(mesh); });
  selectObject(objects[0] || null);
  renderOutliner();
  document.getElementById('emptyHint').style.display = objects.length ? 'none' : 'block';
}

let camAngleX = 0.6, camAngleY = 0.5, camDist = 12;
function updateCamera() {
  camera.position.x = camDist * Math.sin(camAngleX) * Math.cos(camAngleY);
  camera.position.y = camDist * Math.sin(camAngleY) + 2;
  camera.position.z = camDist * Math.cos(camAngleX) * Math.cos(camAngleY);
  camera.lookAt(0, 0.5, 0);
}
updateCamera();

const raycaster = new THREE.Raycaster();
const pointerNdc = new THREE.Vector2();
function activeTool() { const b = document.querySelector('.tool-btn.active'); return b ? b.dataset.tool : 'select'; }
function raycastAt(e) {
  const rect = canvas.getBoundingClientRect();
  pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointerNdc, camera);
  const hits = raycaster.intersectObjects(objects, false);
  return hits.length ? hits[0].object : null;
}

let isDragging = false, dragMoved = false, prevX = 0, prevY = 0, downX = 0, downY = 0;
let transformMode = null, transformObj = null, startPos = null, startRotY = 0, startSize = null;

canvas.addEventListener('pointerdown', (e) => {
  isDragging = true; dragMoved = false; prevX = e.clientX; prevY = e.clientY; downX = e.clientX; downY = e.clientY;
  transformMode = null; transformObj = null;
  const tool = activeTool();
  if (tool === 'move' || tool === 'rotate' || tool === 'scale') {
    const hit = raycastAt(e);
    const target = hit || selected;
    if (target) {
      transformObj = target; transformMode = tool;
      startPos = target.position.clone(); startRotY = target.rotation.y; startSize = target.userData.size.slice();
      if (hit && selected !== hit) { selectObject(hit); renderOutliner(); }
    }
  }
});
window.addEventListener('pointerup', (e) => {
  if (!isDragging) return;
  isDragging = false;
  if (!dragMoved && !transformMode) {
    const hit = raycastAt(e);
    if (hit) { selectObject(hit); renderOutliner(); }
  }
  if (transformMode) markDirty();
  transformMode = null; transformObj = null;
});
canvas.addEventListener('pointermove', (e) => {
  if (!isDragging) return;
  const dx = e.clientX - prevX, dy = e.clientY - prevY;
  if (Math.abs(e.clientX - downX) > 3 || Math.abs(e.clientY - downY) > 3) dragMoved = true;
  if (transformMode && transformObj) {
    const ddx = e.clientX - downX, ddy = e.clientY - downY;
    if (transformMode === 'move') {
      const rightX = Math.cos(camAngleX), rightZ = -Math.sin(camAngleX);
      const speed = camDist * 0.0025;
      transformObj.position.x = startPos.x + ddx * speed * rightX;
      transformObj.position.z = startPos.z + ddx * speed * rightZ;
      transformObj.position.y = Math.max(0, startPos.y - ddy * speed);
    } else if (transformMode === 'rotate') {
      transformObj.rotation.y = startRotY + ddx * 0.012;
    } else if (transformMode === 'scale') {
      const f = Math.max(0.1, Math.min(6, 1 - ddy * 0.006));
      const newSize = startSize.map((v) => Math.max(0.05, v * f));
      transformObj.userData.size = newSize;
      transformObj.geometry.dispose();
      transformObj.geometry = makeGeometry(transformObj.userData.shape, newSize);
    }
    if (selected === transformObj) syncFields(transformObj);
    prevX = e.clientX; prevY = e.clientY;
    return;
  }
  camAngleX -= dx * 0.01;
  camAngleY = Math.max(-1.4, Math.min(1.4, camAngleY + dy * 0.01));
  prevX = e.clientX; prevY = e.clientY;
  updateCamera();
});
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  camDist = Math.max(3, Math.min(30, camDist + e.deltaY * 0.01));
  updateCamera();
}, { passive: false });

function syncFields(obj) {
  document.getElementById('posX').value = obj.position.x.toFixed(2);
  document.getElementById('posY').value = obj.position.y.toFixed(2);
  document.getElementById('posZ').value = obj.position.z.toFixed(2);
  document.getElementById('rotVal').value = Math.round(obj.rotation.y * 180 / Math.PI) + '°';
  document.getElementById('sizeX').value = obj.userData.size[0].toFixed(2);
  document.getElementById('sizeY').value = obj.userData.size[1].toFixed(2);
  document.getElementById('sizeZ').value = obj.userData.size[2].toFixed(2);
  const hex = '#' + obj.material.color.getHexString();
  document.getElementById('colorHex').value = hex.toUpperCase();
  document.getElementById('colorSwatch').value = hex;
  document.getElementById('matSelect').value = obj.userData.materialPreset || 'SmoothPlastic';
}
function selectObject(obj) {
  selected = obj;
  document.getElementById('deleteBtn').disabled = !obj;
  if (!obj) { document.getElementById('selLabel').textContent = '—'; return; }
  document.getElementById('selLabel').textContent = obj.name;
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
function deleteObject(obj) {
  if (!obj) return;
  scene.remove(obj); obj.geometry.dispose(); obj.material.dispose();
  objects = objects.filter((o) => o !== obj);
  selectObject(objects[objects.length - 1] || null);
  renderOutliner();
  document.getElementById('emptyHint').style.display = objects.length ? 'none' : 'block';
  markDirty();
}
document.getElementById('deleteBtn').addEventListener('click', () => { if (selected) deleteObject(selected); });

document.getElementById('toolbar').addEventListener('click', (e) => {
  const btn = e.target.closest('.tool-btn');
  if (!btn) return;
  const tool = btn.dataset.tool;
  if (['cube','sphere','cylinder'].includes(tool)) {
    const shapeMap = { cube: 'Box', sphere: 'Sphere', cylinder: 'Cylinder' };
    const shape = shapeMap[tool];
    const part = { id: 'local-' + Date.now(), name: shape + '_' + (objects.length+1), shape, size: [1,1,1], position: [(Math.random()-0.5)*3, 0.5, (Math.random()-0.5)*3], rotationY: 0, color: [255,123,77], materialPreset: 'SmoothPlastic' };
    const mesh = createMesh(part);
    scene.add(mesh); objects.push(mesh);
    selectObject(mesh); renderOutliner();
    document.getElementById('emptyHint').style.display = 'none';
    markDirty();
    document.querySelectorAll('.tool-btn').forEach((b) => b.classList.remove('active'));
    document.querySelector('.tool-btn[data-tool="select"]').classList.add('active');
    return;
  }
  if (tool === 'delete') { if (selected) deleteObject(selected); else toast('Pilih objek dulu'); return; }
  document.querySelectorAll('.tool-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
});

['posX','posY','posZ','rotVal','sizeX','sizeY','sizeZ'].forEach((id) => {
  document.getElementById(id).addEventListener('change', (e) => {
    if (!selected) return;
    const v = parseFloat(e.target.value) || 0;
    if (id === 'posX') selected.position.x = v;
    if (id === 'posY') selected.position.y = v;
    if (id === 'posZ') selected.position.z = v;
    if (id === 'rotVal') selected.rotation.y = v * Math.PI / 180;
    if (id === 'sizeX' || id === 'sizeY' || id === 'sizeZ') {
      const idx = { sizeX: 0, sizeY: 1, sizeZ: 2 }[id];
      selected.userData.size[idx] = Math.max(0.05, v);
      selected.geometry.dispose();
      selected.geometry = makeGeometry(selected.userData.shape, selected.userData.size);
    }
    markDirty();
  });
});
function syncColor(hex) {
  if (!selected) return;
  selected.material.color.set(hex);
  if (selected.userData.materialPreset === 'Neon') selected.material.emissive = selected.material.color.clone();
  document.getElementById('colorHex').value = hex.toUpperCase();
  renderOutliner();
  markDirty();
}
document.getElementById('colorHex').addEventListener('change', (e) => syncColor(e.target.value));
document.getElementById('colorSwatch').addEventListener('input', (e) => syncColor(e.target.value));
document.getElementById('matSelect').addEventListener('change', (e) => { if (selected) { applyMaterialPreset(selected, e.target.value); markDirty(); } });

const SHAPE_ENUM = { Sphere: 0, Box: 1, Cylinder: 2 };
function xmlEscape(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function partToXml(p, idx) {
  const refId = 'ROBLEND-' + idx + '-' + Date.now().toString(36);
  const size = p.size.map((v) => Math.max(0.05, v) * 4);
  const [x,y,z] = p.position;
  const [r,g,b] = p.color;
  const packed = (r<<16)|(g<<8)|b;
  const shapeNum = SHAPE_ENUM[p.shape] ?? 1;
  const transparency = p.materialPreset === 'Glass' ? 0.5 : 0;
  const ry = p.rotationY || 0, cos = Math.cos(ry), sin = Math.sin(ry);
  return \`  <Item class="Part" referent="\${refId}">
   <Properties>
    <string name="Name">\${xmlEscape(p.name)}</string>
    <Vector3 name="size"><X>\${size[0].toFixed(3)}</X><Y>\${size[1].toFixed(3)}</Y><Z>\${size[2].toFixed(3)}</Z></Vector3>
    <CoordinateFrame name="CFrame">
     <X>\${x.toFixed(3)}</X><Y>\${y.toFixed(3)}</Y><Z>\${z.toFixed(3)}</Z>
     <R00>\${cos.toFixed(4)}</R00><R01>0</R01><R02>\${sin.toFixed(4)}</R02>
     <R10>0</R10><R11>1</R11><R12>0</R12>
     <R20>\${(-sin).toFixed(4)}</R20><R21>0</R21><R22>\${cos.toFixed(4)}</R22>
    </CoordinateFrame>
    <Color3uint8 name="Color3uint8">\${packed}</Color3uint8>
    <int name="shape">\${shapeNum}</int>
    <string name="Material">\${p.materialPreset}</string>
    <float name="Transparency">\${transparency}</float>
    <bool name="Anchored">true</bool>
    <bool name="CanCollide">true</bool>
   </Properties>
  </Item>\`;
}
function buildRbxmx(parts) {
  const items = parts.map(partToXml).join('\\n');
  return \`<?xml version="1.0" encoding="utf-8"?>
<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd" version="4">
 <Item class="Model" referent="ROBLEND-ROOT">
  <Properties><string name="Name">RoBlend Export</string></Properties>
\${items}
 </Item>
</roblox>
\`;
}
document.getElementById('exportBtn').addEventListener('click', async () => {
  if (!objects.length) { toast('Scene kosong.'); return; }
  const xml = buildRbxmx(objects.map(partFromMesh));
  try { await navigator.clipboard.writeText(xml); toast('XML .rbxmx disalin ke clipboard — simpan sebagai file .rbxmx lalu import ke Roblox Studio.'); }
  catch { toast('Gagal menyalin ke clipboard.'); }
});

async function saveToCloud(opts) {
  opts = opts || {};
  setSync('busy');
  try {
    const parts = objects.map(partFromMesh);
    const res = await fetch(sceneUrl(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parts }) });
    const data = await res.json();
    lastRemoteUpdatedAt = data.updatedAt;
    dirty = false;
    setSync('synced');
    if (!opts.silent) toast('Tersimpan ke cloud.');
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
    rebuildFromParts(data.parts || []);
    dirty = false;
    setSync('synced');
    if (!opts.silent) toast('Dimuat dari cloud: ' + (data.parts || []).length + ' part.');
  } catch (err) {
    if (!opts.silent) toast('Gagal memuat dari cloud: ' + err.message);
  }
}
document.getElementById('refreshBtn').addEventListener('click', () => loadFromCloud({ force: true }));

const mcpUrl = location.origin + '/mcp/' + SCENE_TOKEN;
const mcpModal = document.getElementById('mcpModal');
document.getElementById('mcpBtn').addEventListener('click', () => {
  document.getElementById('mcpUrlInput').value = mcpUrl;
  mcpModal.style.display = 'flex';
});
document.getElementById('closeMcpModal').addEventListener('click', () => { mcpModal.style.display = 'none'; });
mcpModal.addEventListener('click', (e) => { if (e.target === mcpModal) mcpModal.style.display = 'none'; });
document.getElementById('copyMcpUrlBtn').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(mcpUrl); toast('URL MCP disalin: ' + mcpUrl); }
  catch { toast('URL MCP: ' + mcpUrl); }
});

loadFromCloud({ silent: true });
setInterval(() => { if (!dirty) loadFromCloud({ silent: true }); }, 4000);

function resize() {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  renderer.setSize(rect.width, rect.height, false);
  camera.aspect = rect.width / rect.height;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
setTimeout(resize, 100);
function animate() { requestAnimationFrame(animate); renderer.render(scene, camera); }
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
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});
app.post(["/scene.json", "/scene.json/:token"], async (req, res) => {
  try {
    const token = req.params.token || req.query.token || null;
    const parts = sanitizeParts((req.body && req.body.parts) || []) || [];
    const scene = await sceneContext.run(token, () => saveScene({ parts }));
    res.json(scene);
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.get("/viewer", (req, res) => res.type("html").send(VIEWER_HTML));
app.get("/editor", (req, res) => res.type("html").send(EDITOR_HTML));
app.get("/lobby", (req, res) => res.type("html").send(LOBBY_HTML));
app.get("/", (req, res) => res.type("html").send(LOBBY_HTML));
app.get("/healthz", (req, res) => res.json({ ok: true, hasAnthropicKey: !!anthropic, keylessFallback: true, hasBlobStore: HAS_BLOB }));

async function handleMcp(req, res) {
  const token = req.params.token || null;
  try {
    await sceneContext.run(token, async () => {
      const server = createMcpServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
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
  app.listen(PORT, () => console.log(`RoBlend MCP server listening on :${PORT}`));
}

export default app;
