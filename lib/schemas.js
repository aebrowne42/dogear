import { readdir, readFile, writeFile, unlink } from "node:fs/promises";
import { replaceFile } from "./replace.js";
import { cleanDefinition } from "./typecheck.js";
import { createHash } from "node:crypto";

const BUILTIN_DIR = new URL("../schemas/", import.meta.url);
import { SCHEMAS_DIR as CUSTOM_DIR } from "./paths.js";
export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * A fingerprint of what a reading depends on: the fields (names, kinds, descriptions, rules), the instructions and the
 * windowing. Stored with each reading (`schema_rev`), so a type can tell which documents were read with an older version.
 */
export const schemaRev = (def) => createHash("sha256").update(JSON.stringify([def.schema ?? null, def.instructions ?? "", def.chunk ?? null])).digest("hex").slice(0, 12);

export class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; if (code) this.code = code; }
}

async function loadDir(dir, builtin) {
  const out = [];
  for (const f of await readdir(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const def = JSON.parse(await readFile(new URL(f, dir), "utf8"));
      out.push({ ...def, builtin });
    } catch (e) {
      console.warn(`Skipping bad schema file ${f}: ${e.message}`);
    }
  }
  return out;
}

const MAX_CUSTOM_PER_USER = 50;
// Custom schemas belong to the account that made them (user id); "local"/missing = made before accounts existed.
const ownerOf = (s) => s.owner ?? "local";
// `system`: command-line maintenance scripts working across every library (never a signed-in user; see lib/auth.js).
export const SYSTEM_USER = Object.freeze({ id: "system", username: "system", system: true, admin: true });
const visibleTo = (s, user) => s.builtin || user.system === true || ownerOf(s) === user.id;

async function allSchemas() {
  return [...(await loadDir(BUILTIN_DIR, true)), ...(await loadDir(CUSTOM_DIR, false))];
}

export async function listSchemas(user) {
  return (await allSchemas()).filter((s) => visibleTo(s, user))
    .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
}

export async function getSchema(id, user) {
  const found = (await allSchemas()).find((s) => s.id === id);
  if (!found || !visibleTo(found, user)) throw new HttpError(404, `Unknown schema "${id}"`);
  return found;
}

const PRIMITIVES = new Set(["string", "number", "integer", "boolean"]);

/** `type` may be "string" or ["string","null"]; the non-null member is what matters here. */
export const baseType = (node) => (Array.isArray(node?.type) ? node.type.find((t) => t !== "null") : node?.type);

/** An object with no fixed properties but typed values ({"type":"object","additionalProperties":{...}}) = a free-form key/value map. */
export const isMapNode = (n) =>
  baseType(n) === "object" && !n.properties && n.additionalProperties && typeof n.additionalProperties === "object";

// Keywords that only matter to a validator. Sent to the model they just bloat (or break) the constrained-decoding
// grammar, so they are removed there and enforced afterwards by lib/validate.js against the original schema.
const MODEL_STRIP = new Set([
  "$schema", "$id", "title", "const", "default", "examples", "format", "pattern", "minimum", "maximum",
  "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "minItems", "maxItems", "uniqueItems",
]);
const modelKeywords = (node) => Object.fromEntries(Object.entries(node).filter(([k]) => !MODEL_STRIP.has(k)));

/**
 * LM Studio's strict structured output wants every property required and additionalProperties false. Let schema
 * authors write ordinary JSON Schema and convert here: all properties required, primitives nullable, validation
 * keywords dropped, and free-form maps turned into [{key, value}] arrays (convert back with unmapData).
 */
export function strictify(node) {
  if (!node || typeof node !== "object") return node;
  const t = baseType(node);
  if (PRIMITIVES.has(t)) {
    const out = { ...modelKeywords(node), type: [t, "null"] };
    if (Array.isArray(node.enum) && !node.enum.includes(null)) out.enum = [...node.enum, null];
    return out;
  }
  if (t === "array") return { ...modelKeywords(node), type: "array", items: strictify(node.items) };
  if (isMapNode(node)) {
    return {
      type: "array", ...(node.description ? { description: node.description } : {}),
      items: {
        type: "object", additionalProperties: false, required: ["key", "value"],
        properties: { key: { type: "string" }, value: strictify(node.additionalProperties) },
      },
    };
  }
  if (t === "object") {
    const props = Object.fromEntries(Object.entries(node.properties ?? {}).map(([k, v]) => [k, strictify(v)]));
    const { required, additionalProperties, ...rest } = modelKeywords(node);
    return { ...rest, type: "object", properties: props, required: Object.keys(props), additionalProperties: false };
  }
  return node;
}

/** Undo strictify's map encoding on extracted data: [{key,value}] -> {key: value} wherever the schema declares a map. */
export function unmapData(node, data) {
  if (!node || typeof node !== "object" || data == null) return data;
  if (isMapNode(node)) {
    if (!Array.isArray(data)) return data;
    const seen = new Set();
    return Object.fromEntries(data.filter((e) => e && e.key != null).map((e) => {
      let k = String(e.key);
      while (seen.has(k)) k += "_"; // duplicate labels on one document: keep both
      seen.add(k);
      return [k, unmapData(node.additionalProperties, e.value)];
    }));
  }
  const t = baseType(node);
  if (t === "array" && Array.isArray(data)) return data.map((x) => unmapData(node.items, x));
  if (t === "object" && node.properties && typeof data === "object") {
    for (const k of Object.keys(node.properties)) if (k in data) data[k] = unmapData(node.properties[k], data[k]);
  }
  return data;
}

function validateNode(node, path, depth = 0) {
  if (!node || typeof node !== "object") throw new HttpError(400, `Schema: ${path} must be an object`);
  if (depth > 8) throw new HttpError(400, "Schema is nested too deeply (max 8 levels)");
  const t = baseType(node);
  if (isMapNode(node)) {
    validateNode(node.additionalProperties, `${path}{}`, depth + 1);
  } else if (t === "object") {
    for (const [k, v] of Object.entries(node.properties ?? {})) validateNode(v, `${path}.${k}`, depth + 1);
  } else if (t === "array") {
    validateNode(node.items, `${path}[]`, depth + 1);
  } else if (!PRIMITIVES.has(t)) {
    throw new HttpError(400, `Schema: ${path} needs a type of object, array, string, number, integer or boolean`);
  }
}

/**
 * Save a type of the account's own (new, or a change to one it owns). What is stored went through cleanDefinition
 * (lib/typecheck.js): refused with a message when it can't work, repaired where the repair is obvious.
 * @returns the stored definition, plus `notes` (what was repaired) and `previous` (the definition it replaces, or null)
 */
export async function saveCustomSchema(input, user) {
  if (!input || typeof input !== "object") throw new HttpError(400, "Body must be a JSON object");
  if (!ID_RE.test(input.id ?? "")) throw new HttpError(400, "id must be lowercase letters, digits, - or _ (max 64)");
  if (input.id === "auto") throw new HttpError(400, '"auto" is reserved');
  if (!input.name || typeof input.name !== "string") throw new HttpError(400, "name is required");
  if (input.schema?.type !== "object") throw new HttpError(400, "schema.type must be \"object\"");
  validateNode(input.schema, "schema");
  const { def, notes } = cleanDefinition(input);
  const all = await allSchemas();
  const existing = all.find((s) => s.id === def.id);
  if (existing?.builtin) throw new HttpError(409, `"${def.id}" is a built-in schema; choose another id`);
  if (existing && !visibleTo(existing, user)) throw new HttpError(409, `The id "${def.id}" is already taken; choose another`);
  if (!existing && !user.admin && all.filter((s) => !s.builtin && ownerOf(s) === user.id).length >= MAX_CUSTOM_PER_USER) {
    throw new HttpError(429, `Custom schema limit reached (${MAX_CUSTOM_PER_USER})`);
  }
  const clean = { ...def, owner: existing ? ownerOf(existing) : user.id };
  // written whole to a temp file and renamed over the old one: a crash mid-write never leaves half a type
  const file = new URL(`${def.id}.json`, CUSTOM_DIR), tmp = new URL(`${def.id}.json.${process.pid}.${Date.now()}.tmp`, CUSTOM_DIR);
  await writeFile(tmp, JSON.stringify(clean, null, 2));
  await replaceFile(tmp, file);
  return { ...clean, builtin: false, notes, previous: existing ?? null };
}

export async function deleteCustomSchema(id, user) {
  if (!ID_RE.test(id)) throw new HttpError(400, "Bad id");
  const s = await getSchema(id, user);
  if (s.builtin) throw new HttpError(403, "Built-in schemas cannot be deleted");
  await unlink(new URL(`${id}.json`, CUSTOM_DIR));
}

/** Hand custom schemas made before accounts existed to `ownerId`; remove an account's schemas when it is deleted. */
export async function claimLegacySchemas(ownerId) {
  let n = 0;
  for (const s of await loadDir(CUSTOM_DIR, false)) {
    if (ownerOf(s) !== "local") continue;
    const { builtin, ...def } = s;
    await writeFile(new URL(`${s.id}.json`, CUSTOM_DIR), JSON.stringify({ ...def, owner: ownerId }, null, 2));
    n++;
  }
  return n;
}
export async function deleteSchemasFor(ownerId) {
  let n = 0;
  for (const s of await loadDir(CUSTOM_DIR, false)) if (ownerOf(s) === ownerId && ID_RE.test(s.id)) { await unlink(new URL(`${s.id}.json`, CUSTOM_DIR)).catch(() => {}); n++; }
  return n;
}
/** Every schema id in use by anyone (ids share one namespace: they are file names). */
export async function allSchemaIds() {
  return new Set((await allSchemas()).map((s) => s.id));
}
