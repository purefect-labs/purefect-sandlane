/*
 * Copyright © 2024-2026 杭州熵闪科技(Hangzhou Sunshine Technology Corporation). All rights reserved. https://www.purefect.cn
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { isDeepStrictEqual } from "node:util";
import { ToolCallFailed, ToolGatewayError } from "../../spi/tool-provider.js";
import type { ManagedPurefectClient } from "./purefect-adapter.js";

export const META_GET_RAW = "pf.designer.meta.MetaManager::get_raw";
export const META_REPLACE = "pf.designer.meta.MetaManager::replace";

const LOCALES = ["zh_cn", "zh_tw", "en_us", "ja_jp", "de_de", "id_id"] as const;
const MODEL_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,255}$/;
const FIELD_CODE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

type Edit = Readonly<{
  mode: "preview" | "apply";
  model_code: string;
  field_code: string;
  label: string;
  locale?: (typeof LOCALES)[number];
  update_default_name?: boolean;
  expected_version?: number;
}>;

type JsonObject = Record<string, unknown>;
type Definition = { descriptors: JsonObject; schema: Record<string, JsonObject[]> };

export const MODEL_FIELD_LABEL_EDIT_SCHEMA = {
  type: "object",
  description:
    "Bounded model field display-label edit. Preview returns the version and proposed changes. Apply requires expected_version.",
  properties: {
    mode: { type: "string", enum: ["preview", "apply"] },
    model_code: { type: "string", maxLength: 256 },
    field_code: { type: "string", maxLength: 128 },
    label: { type: "string", maxLength: 256 },
    locale: { type: "string", enum: [...LOCALES] },
    update_default_name: {
      type: "boolean",
      description: "Also update the model field's default name when locale is set."
    },
    expected_version: { type: "integer", minimum: 1 }
  },
  required: ["mode", "model_code", "field_code", "label"],
  additionalProperties: false
} as const;

function object(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function validateModelFieldLabelEdit(value: unknown): asserts value is Edit {
  if (
    !object(value) ||
    Object.keys(value).some(key => !Object.hasOwn(MODEL_FIELD_LABEL_EDIT_SCHEMA.properties, key))
  )
    throw new ToolGatewayError("PUREFECT_TOOL_REJECTED", "invalid metadata_edit arguments");
  const { mode, model_code, field_code, label, locale, update_default_name, expected_version } =
    value;
  if (
    (mode !== "preview" && mode !== "apply") ||
    typeof model_code !== "string" ||
    !MODEL_CODE.test(model_code) ||
    typeof field_code !== "string" ||
    !FIELD_CODE.test(field_code) ||
    typeof label !== "string" ||
    !label.trim() ||
    [...label].length > 256 ||
    CONTROL.test(label) ||
    (locale !== undefined && !LOCALES.some(language => language === locale)) ||
    (update_default_name !== undefined &&
      (locale === undefined || typeof update_default_name !== "boolean")) ||
    (mode === "apply"
      ? typeof expected_version !== "number" ||
        !Number.isSafeInteger(expected_version) ||
        expected_version < 1
      : expected_version !== undefined)
  )
    throw new ToolGatewayError(
      "PUREFECT_TOOL_REJECTED",
      "invalid metadata_edit fields or expected_version"
    );
}

function own(item: JsonObject): boolean {
  return item.mt_source == null || item.mt_source === "";
}

function exactItem(items: JsonObject[], code: string): JsonObject | undefined {
  const matches = items.filter(item => item.code === code);
  if (matches.length > 1) throw new ToolCallFailed("META_EDIT_DEFINITION_INVALID", true);
  return matches[0];
}

/** Preserve the full raw descriptors and every schema group. This operation only handles the
 * current Model schema shape. Reject unexpected shapes rather than building a partial replace. */
function modelDefinition(result: unknown, code: string): Definition {
  const data = object(result) && result.success === true ? result.data : undefined;
  const id = object(data) && object(data.descriptors) ? data.descriptors._id : undefined;
  if (
    !object(data) ||
    !object(data.descriptors) ||
    !object(data.schema) ||
    data.descriptors._code !== code ||
    data.descriptors._type !== "model" ||
    typeof data.descriptors._version !== "number" ||
    !Number.isSafeInteger(data.descriptors._version) ||
    data.descriptors._version < 1 ||
    !(
      (typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
      (typeof id === "string" && /^[1-9][0-9]{0,18}$/.test(id))
    ) ||
    !Array.isArray(data.schema.attributes)
  )
    throw new ToolCallFailed("META_EDIT_DEFINITION_INVALID", true);
  const entries = Object.entries(data.schema).map(([group, items]) => {
    if (
      !Array.isArray(items) ||
      !items.every(
        item => object(item) && (item.mt_source == null || typeof item.mt_source === "string")
      )
    )
      throw new ToolCallFailed("META_EDIT_DEFINITION_INVALID", true);
    return [group, items];
  });
  return { descriptors: data.descriptors, schema: Object.fromEntries(entries) };
}

function ownDefinition(raw: Definition): Definition {
  return {
    descriptors: raw.descriptors,
    schema: Object.fromEntries(
      Object.entries(raw.schema).map(([group, items]) => [group, items.filter(own)])
    )
  };
}

function setItem(items: JsonObject[], current: JsonObject | undefined, replacement: JsonObject) {
  if (!current) return [...items, replacement];
  return items.map(item => (item === current ? replacement : item));
}

function comparableDefinition(definition: Definition) {
  const { _version, _modify_date, _modify_name, ...descriptors } = definition.descriptors;
  return {
    descriptors,
    schema: Object.fromEntries(
      Object.entries(definition.schema).filter(([, items]) => items.length)
    )
  };
}

/** The existing replace endpoint checks the expected version atomically. There is no automatic
 * retry after dispatch. A failed post-write read leaves a successful write explicitly unverified. */
export async function editModelFieldLabel(
  request: Edit,
  client: ManagedPurefectClient,
  signal: AbortSignal,
  maxRequestBytes: number
): Promise<unknown> {
  const query = { type: "model", code: request.model_code };
  const raw = modelDefinition(await client.request(META_GET_RAW, query), request.model_code);
  const version = raw.descriptors._version as number;
  const identity = { model_code: request.model_code, field_code: request.field_code, version };
  if (request.mode === "apply" && request.expected_version !== version)
    return { status: "version_conflict", ...identity };

  const field = exactItem(raw.schema.attributes!, request.field_code);
  if (!field || !own(field)) throw new ToolCallFailed("META_EDIT_FIELD_NOT_OWN", true);
  const target = ownDefinition(raw);
  const changes: Record<string, { before: string | null; after: string }> = {};
  const setLabel = (item: JsonObject, key: string) => {
    const before = item[key];
    if (before != null && typeof before !== "string")
      throw new ToolCallFailed("META_EDIT_DEFINITION_INVALID", true);
    if (before !== request.label) changes[key] = { before: before ?? null, after: request.label };
    return { ...item, [key]: request.label };
  };
  if (!request.locale || request.update_default_name)
    target.schema.attributes = setItem(target.schema.attributes!, field, setLabel(field, "name"));
  if (request.locale) {
    const translated = exactItem(raw.schema.i18n ?? [], request.field_code);
    if (translated && !own(translated)) throw new ToolCallFailed("META_EDIT_I18N_NOT_OWN", true);
    target.schema.i18n = setItem(
      target.schema.i18n ?? [],
      translated,
      setLabel(translated ?? { code: request.field_code }, request.locale)
    );
  }
  if (!Object.keys(changes).length) return { status: "unchanged", ...identity };
  if (Buffer.byteLength(JSON.stringify(target)) > maxRequestBytes)
    throw new ToolCallFailed("REQUEST_TOO_LARGE", true);
  if (request.mode === "preview") return { status: "preview", ...identity, changes };

  signal.throwIfAborted();
  await client.request(META_REPLACE, target);
  try {
    signal.throwIfAborted();
    const after = modelDefinition(await client.request(META_GET_RAW, query), request.model_code);
    if (
      after.descriptors._version === version + 1 &&
      isDeepStrictEqual(comparableDefinition(ownDefinition(after)), comparableDefinition(target))
    )
      return { status: "verified", ...identity, version: version + 1, changes };
  } catch {
    signal.throwIfAborted();
    // Replace succeeded, but the follow-up read did not. Do not replay the write.
  }
  return { status: "written_unverified", ...identity, previous_version: version };
}
