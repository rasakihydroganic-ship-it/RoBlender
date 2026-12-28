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
// AI generation — Anthropic jika ada key, kalau tidak fallback keyless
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
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.parts)) return parsed.parts;
    return null;
  } catch {
    return null;
  }
}

// Fallback prosedural sederhana kalau LLM keyless juga gagal
function fallbackParts(promptRaw) {
  const p = String(promptRaw || "").toLowerCase();
  if (p.includes("pedang") || p.includes("sword")) {
    return [
      { name: "Blade", shape: "Box", size: [0.4, 3, 0.1], position: [0, 2, 0], color: [200, 200, 210], materialPreset: "Metal" },
      { name: "Guard", shape: "Box", size: [1.4, 0.25, 0.25], position: [0, 0.5, 0], color: [180, 140, 40], materialPreset: "Metal" },
      { name: "Handle", shape: "Cylinder", size: [0.3, 1, 0.3], position: [0, -0.1, 0], color: [90, 50, 30], materialPreset: "SmoothPlastic" },
    ];
  }
  if (p.includes("rumah") || p.includes("house")) {
    return [
      { name: "Base", shape: "Box", size: [4, 2.5, 4], position: [0, 1.25, 0], color: [220, 200, 160], materialPreset: "SmoothPlastic" },
      { name: "Roof", shape: "Box", size: [4.4, 0.5, 4.4], position: [0, 2.75, 0], color: [200, 60, 50], materialPreset: "SmoothPlastic" },
    ];
  }
  return [
    { name: "FallbackCube", shape: "Box", size: [2, 2, 2], position: [0, 1, 0], color: [255, 123, 77], materialPreset: "SmoothPlastic" },
  ];
}

async function generatePartsKeyless(promptRaw) {
  const body = {
    model: "openai",
    jsonMode: true,
    messages: [
      { role: "system", content: "Kamu adalah generator model 3D Roblox. Balas hanya JSON array." },
      { role: "user", content: buildPrompt(promptRaw) },
    ],
  };

  const res = await fetch("https://text.pollinations.ai/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  });

  if (!res.ok) throw new Error(`Pollinations error ${res.status}: ${await res.text()}`);

  const text = await res.text();
  const raw = extractJsonArray(text);
  if (!raw) throw new Error("Pollinations tidak membalas JSON array yang valid:\n" + text.slice(0, 500));

  const parts = sanitizeParts(raw);
  if (!parts) throw new Error("Hasil generate keyless kosong/tidak valid.");
  return parts;
}

async function generateParts(promptRaw) {
  // 1) Kalau ada ANTHROPIC_API_KEY, pakai Anthropic
  if (anthropic) {
    try {
      const msg = await anthropic.messages.create({
        model: "claude-sonnet-4-20250514",
        max_tokens: 4096,
        messages: [{ role: "user", content: buildPrompt(promptRaw) }],
      });
      const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      const raw = extractJsonArray(text);
      if (!raw) throw new Error("Anthropic tidak membalas JSON array yang valid.");
      const parts = sanitizeParts(raw);
      if (!parts) throw new Error("Hasil generate Anthropic kosong/tidak valid.");
      return parts;
    } catch (err) {
      console.error("Anthropic generate failed, fallback keyless:", err.message);
    }
  }

  // 2) Keyless: Pollinations
  try {
    return await generatePartsKeyless(promptRaw);
  } catch (err) {
    console.error("Keyless generate failed, fallback prosedural:", err.message);
    return fallbackParts(promptRaw);
  }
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
// MCP server
// ============================================================
const mcp = new McpServer({ name: "roblend", version: "1.0.0" });

mcp.registerTool(
  "roblend_generate_model",
  {
    title: "Generate a RoBlend 3D model",
    description:
      "Describe an object in any language and this replaces the current scene with Roblox-style blocky 3D parts. " +
      "Works with ANTHROPIC_API_KEY if present; otherwise falls back to a keyless LLM (Pollinations) and finally a simple procedural fallback. " +
      "Returns the generated parts.",
    inputSchema: { prompt: z.string().min(1).describe("What to build, e.g. 'small gold sword' or 'pedang perak kecil'") },
  },
  async ({ prompt }) => {
    const parts = await generateParts(prompt);
    await saveScene({ parts });
    return { content: [{ type: "text", text: `Generated ${parts.length} part(s) for "${prompt}".\n\n${JSON.stringify(parts, null, 2)}` }] };
  }
);

const PART_SHAPE = z.object({
  name: z.string().optional(),
  shape: z.enum(["Box", "Sphere", "Cylinder"]).default("Box"),
  size: z.tuple([z.number(), z.number(), z.number()]).default([1, 1, 1]),
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0.5, 0]),
  rotationY: z.number().default(0).describe("Rotation around the vertical (Y) axis, in radians"),
  color: z.tuple([z.number(), z.number(), z.number()]).default([255, 123, 77]),
  materialPreset: z.enum(["SmoothPlastic", "Metal", "Neon", "Glass"]).default("SmoothPlastic"),
});

mcp.registerTool(
  "roblend_set_scene",
  {
    title: "Replace the whole RoBlend scene with parts you design",
    description:
      "Replaces the entire scene with a list of parts YOU (the calling Claude) design yourself. " +
      "Use this to build any described object: work out a reasonable set of Box/Sphere/Cylinder parts " +
      "(name, shape, size in studs, position of each part's CENTER in studs with y=0 as the floor, " +
      "color as [r,g,b] 0-255, materialPreset) and pass them here.",
    inputSchema: { parts: z.array(PART_SHAPE).min(1).max(40) },
  },
  async ({ parts }) => {
    const sanitized = sanitizeParts(parts) || [];
    await saveScene({ parts: sanitized });
    return { content: [{ type: "text", text: `Scene replaced with ${sanitized.length} part(s).` }] };
  }
);

mcp.registerTool(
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

mcp.registerTool(
  "roblend_list_parts",
  { title: "List parts in the RoBlend scene", description: "Returns every part currently in the scene." },
  async () => {
    const scene = await loadScene();
    return { content: [{ type: "text", text: JSON.stringify(scene.parts, null, 2) }] };
  }
);

mcp.registerTool(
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

mcp.registerTool(
  "roblend_clear_scene",
  { title: "Clear the RoBlend scene", description: "Deletes every part in the current scene." },
  async () => {
    await saveScene({ parts: [] });
    return { content: [{ type: "text", text: "Scene cleared." }] };
  }
);

mcp.registerTool(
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

// ============================================================
// HTML pages (VIEWER_HTML, LOBBY_HTML, EDITOR_HTML)
// ============================================================
// ... sama persis seperti versi sebelumnya ...
// (tempel VIEWER_HTML, LOBBY_HTML, EDITOR_HTML dari jawaban sebelumnya di sini)

// ============================================================
// HTTP app
// ============================================================
const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, x-vercel-protection-bypass");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

app.get(["/scene.json", "/scene.json/:token"], async (req, res) => {
  const token = req.params.token || req.query.token || null;
  const scene = await sceneContext.run(token, () => loadScene());
  res.json(scene);
});
app.post(["/scene.json", "/scene.json/:token"], async (req, res) => {
  const token = req.params.token || req.query.token || null;
  const parts = sanitizeParts((req.body && req.body.parts) || []) || [];
  const scene = await sceneContext.run(token, () => saveScene({ parts }));
  res.json(scene);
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
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => transport.close());
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
  } catch (err) {
    console.error("MCP request failed:", err);
    if (!res.headersSent) res.status(500).json({ error: String((err && err.message) || err) });
  }
}
app.get(["/mcp", "/mcp/:token"], handleMcp);
app.post(["/mcp", "/mcp/:token"], handleMcp);

if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`RoBlend MCP server listening on :${PORT}`));
}

export default app;
