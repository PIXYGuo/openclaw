import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { MessagePresentationButton } from "openclaw/plugin-sdk/interactive-runtime";
import {
  definePluginEntry,
  type OpenClawPluginApi,
  type OpenClawPluginCommandDefinition,
  type PluginCommandContext,
  type PluginCommandResult,
} from "openclaw/plugin-sdk/plugin-entry";
import { normalizeOptionalString } from "openclaw/plugin-sdk/text-runtime";

const execFileAsync = promisify(execFile);

const PLUGIN_ID = "content-factory";
const CALLBACK_NAMESPACE = "factory";
const DEFAULT_REPO_ROOT = "/mnt/files/AIGC/ComfyUI-WorkFisher-V2";
const DEFAULT_DOMAIN = "safe-story";
const DEFAULT_PROJECT_ID = "bell-tower-dry-run";
const CALLBACK_CACHE_RELATIVE = ["plugins", PLUGIN_ID, "callbacks.json"] as const;

type FactoryGatewayUpdate = {
  schema_version: "factory_gateway_update.v1";
  channel: string;
  kind: "slash_command" | "callback" | "text";
  text?: string;
  callback_data?: Record<string, unknown>;
  chat_id_hash: string;
  thread_id_hash: string;
  actor_hash: string;
  message_id_hash: string;
};

type FactoryGatewayButton = {
  label: string;
  callback_data: Record<string, unknown>;
};

type FactoryGatewayResponse = {
  schema_version: "factory_gateway_response.v1";
  reply_text: string;
  buttons?: FactoryGatewayButton[];
  warnings?: string[];
};

type FactoryGatewaySettings = {
  repoRoot: string;
  inputRoot: string;
  outputRoot: string;
  defaultDomain: string;
  defaultProjectId: string;
  pythonCommand: string;
};

type GatewayRunnerParams = {
  settings: FactoryGatewaySettings;
  update: FactoryGatewayUpdate;
  observedAt: string;
};

type GatewayRunner = (params: GatewayRunnerParams) => Promise<FactoryGatewayResponse>;

type ContentFactoryDeps = {
  runGateway?: GatewayRunner;
  now?: () => Date;
};

type CallbackCacheEntry = {
  callbackData: Record<string, unknown>;
  createdAt: string;
};

type CallbackCacheFile = {
  schema_version: "content_factory_callback_cache.v1";
  entries: Record<string, CallbackCacheEntry>;
};

type TelegramInteractiveContext = {
  channel: "telegram";
  senderId?: string;
  callbackId: string;
  conversationId: string;
  parentConversationId?: string;
  threadId?: number;
  callback: {
    payload: string;
    messageId: number;
    chatId: string;
  };
  respond: {
    reply: (params: { text: string; buttons?: TelegramButtonRows }) => Promise<void>;
    editMessage: (params: { text: string; buttons?: TelegramButtonRows }) => Promise<void>;
  };
};

type TelegramButtonRows = Array<Array<{ text: string; callback_data: string }>>;

function sha256Text(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => sortJson(entry));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).toSorted()) {
      sorted[key] = sortJson(record[key]);
    }
    return sorted;
  }
  return value;
}

function readConfigString(config: Record<string, unknown> | undefined, key: string): string | null {
  return normalizeOptionalString(config?.[key]) ?? null;
}

function resolveSettings(api: OpenClawPluginApi): FactoryGatewaySettings {
  const pluginConfig = api.pluginConfig ?? {};
  const env = process.env;
  const repoRoot =
    readConfigString(pluginConfig, "repoRoot") ??
    normalizeOptionalString(env.CONTENT_FACTORY_REPO_ROOT) ??
    DEFAULT_REPO_ROOT;
  const inputRoot =
    readConfigString(pluginConfig, "inputRoot") ??
    normalizeOptionalString(env.CONTENT_FACTORY_INPUT_ROOT) ??
    path.join(repoRoot, "ComfyUI", "input", "projects");
  const outputRoot =
    readConfigString(pluginConfig, "outputRoot") ??
    normalizeOptionalString(env.CONTENT_FACTORY_OUTPUT_ROOT) ??
    path.join(repoRoot, "ComfyUI", "output", "projects");
  return {
    repoRoot,
    inputRoot,
    outputRoot,
    defaultDomain:
      readConfigString(pluginConfig, "defaultDomain") ??
      normalizeOptionalString(env.CONTENT_FACTORY_DEFAULT_DOMAIN) ??
      DEFAULT_DOMAIN,
    defaultProjectId:
      readConfigString(pluginConfig, "defaultProjectId") ??
      normalizeOptionalString(env.CONTENT_FACTORY_DEFAULT_PROJECT_ID) ??
      DEFAULT_PROJECT_ID,
    pythonCommand:
      readConfigString(pluginConfig, "pythonCommand") ??
      normalizeOptionalString(env.CONTENT_FACTORY_PYTHON) ??
      "python3",
  };
}

async function assertGatewayReady(settings: FactoryGatewaySettings): Promise<string | null> {
  const entrypoint = path.join(
    settings.repoRoot,
    "project",
    "scripts",
    "entrypoints",
    "run_telegram_factory_gateway.py",
  );
  for (const [label, filePath] of [
    ["repoRoot", settings.repoRoot],
    ["inputRoot", settings.inputRoot],
    ["outputRoot", settings.outputRoot],
    ["gateway entrypoint", entrypoint],
  ] as const) {
    try {
      await fs.access(filePath);
    } catch {
      return `Content Factory ${label} is not available: ${filePath}`;
    }
  }
  return null;
}

async function runPythonGateway(params: GatewayRunnerParams): Promise<FactoryGatewayResponse> {
  const readyError = await assertGatewayReady(params.settings);
  if (readyError) {
    throw new Error(readyError);
  }
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-content-factory-"));
  const updatePath = path.join(tempDir, "update.json");
  try {
    await fs.writeFile(updatePath, `${JSON.stringify(params.update, null, 2)}\n`, "utf8");
    const pythonPath = process.env.PYTHONPATH
      ? `${params.settings.repoRoot}${path.delimiter}${process.env.PYTHONPATH}`
      : params.settings.repoRoot;
    const { stdout } = await execFileAsync(
      params.settings.pythonCommand,
      [
        "-m",
        "project.scripts.entrypoints.run_telegram_factory_gateway",
        "--input-root",
        params.settings.inputRoot,
        "--output-root",
        params.settings.outputRoot,
        "--update-json",
        updatePath,
        "--default-domain",
        params.settings.defaultDomain,
        "--default-project-id",
        params.settings.defaultProjectId,
        "--observed-at",
        params.observedAt,
      ],
      {
        cwd: params.settings.repoRoot,
        env: { ...process.env, PYTHONPATH: pythonPath },
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    return normalizeGatewayResponse(JSON.parse(stdout) as unknown);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

function normalizeGatewayResponse(value: unknown): FactoryGatewayResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Content Factory returned an invalid response.");
  }
  const record = value as Record<string, unknown>;
  if (record.schema_version !== "factory_gateway_response.v1") {
    throw new Error("Content Factory returned an unsupported response schema.");
  }
  const replyText = normalizeOptionalString(record.reply_text);
  if (!replyText) {
    throw new Error("Content Factory returned an empty reply.");
  }
  const buttons = Array.isArray(record.buttons)
    ? record.buttons.flatMap((entry): FactoryGatewayButton[] => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return [];
        }
        const button = entry as Record<string, unknown>;
        const label = normalizeOptionalString(button.label);
        const callback = button.callback_data;
        if (!label || !callback || typeof callback !== "object" || Array.isArray(callback)) {
          return [];
        }
        return [{ label, callback_data: callback as Record<string, unknown> }];
      })
    : [];
  return {
    schema_version: "factory_gateway_response.v1",
    reply_text: replyText,
    ...(buttons.length > 0 ? { buttons } : {}),
  };
}

function callbackCachePath(api: OpenClawPluginApi): string {
  return path.join(api.runtime.state.resolveStateDir(), ...CALLBACK_CACHE_RELATIVE);
}

async function readCallbackCache(api: OpenClawPluginApi): Promise<CallbackCacheFile> {
  try {
    const raw = await fs.readFile(callbackCachePath(api), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid callback cache");
    }
    const record = parsed as Record<string, unknown>;
    if (record.schema_version !== "content_factory_callback_cache.v1") {
      throw new Error("invalid callback cache schema");
    }
    const entries = record.entries;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
      throw new Error("invalid callback cache entries");
    }
    return {
      schema_version: "content_factory_callback_cache.v1",
      entries: entries as Record<string, CallbackCacheEntry>,
    };
  } catch {
    return { schema_version: "content_factory_callback_cache.v1", entries: {} };
  }
}

async function writeCallbackCache(api: OpenClawPluginApi, cache: CallbackCacheFile): Promise<void> {
  const filePath = callbackCachePath(api);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(cache, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

async function storeCallback(params: {
  api: OpenClawPluginApi;
  callbackData: Record<string, unknown>;
  createdAt: string;
}): Promise<string> {
  const cache = await readCallbackCache(params.api);
  const digest = createHash("sha256")
    .update(stableJson({ callbackData: params.callbackData, createdAt: params.createdAt }))
    .digest("hex")
    .slice(0, 20);
  cache.entries[digest] = {
    callbackData: params.callbackData,
    createdAt: params.createdAt,
  };
  await writeCallbackCache(params.api, cache);
  return digest;
}

async function loadCallback(
  api: OpenClawPluginApi,
  id: string,
): Promise<Record<string, unknown> | null> {
  const cache = await readCallbackCache(api);
  const entry = cache.entries[id.trim()];
  return entry?.callbackData ?? null;
}

function commandUpdate(params: {
  ctx: PluginCommandContext;
  commandText: string;
  args?: string;
}): FactoryGatewayUpdate {
  const args = params.args?.trim();
  const text =
    args && params.commandText === "/factory"
      ? args
      : `${params.commandText}${args ? ` ${args}` : ""}`;
  const kind = args && params.commandText === "/factory" ? "text" : "slash_command";
  const chatSource = params.ctx.from ?? params.ctx.to ?? params.ctx.sessionKey ?? "unknown-chat";
  const threadSource =
    params.ctx.messageThreadId == null ? chatSource : String(params.ctx.messageThreadId);
  const actorSource = params.ctx.senderId ?? "unknown-actor";
  const messageSource = `${params.ctx.commandBody}:${params.ctx.sessionId ?? ""}`;
  return {
    schema_version: "factory_gateway_update.v1",
    channel: params.ctx.channel || "telegram",
    kind,
    text,
    chat_id_hash: sha256Text(chatSource),
    thread_id_hash: sha256Text(threadSource),
    actor_hash: sha256Text(actorSource),
    message_id_hash: sha256Text(messageSource),
  };
}

function callbackUpdate(params: {
  ctx: TelegramInteractiveContext;
  callbackData: Record<string, unknown>;
}): FactoryGatewayUpdate {
  return {
    schema_version: "factory_gateway_update.v1",
    channel: "telegram",
    kind: "callback",
    callback_data: params.callbackData,
    chat_id_hash: sha256Text(params.ctx.conversationId),
    thread_id_hash: sha256Text(
      params.ctx.threadId == null ? params.ctx.conversationId : String(params.ctx.threadId),
    ),
    actor_hash: sha256Text(params.ctx.senderId ?? "unknown-actor"),
    message_id_hash: sha256Text(`${params.ctx.callbackId}:${params.ctx.callback.messageId}`),
  };
}

function responseText(response: FactoryGatewayResponse): string {
  const warnings = response.warnings?.length ? `\n\nWarnings: ${response.warnings.join(", ")}` : "";
  return `${response.reply_text}${warnings}`;
}

async function responseButtons(params: {
  api: OpenClawPluginApi;
  response: FactoryGatewayResponse;
  createdAt: string;
}): Promise<MessagePresentationButton[]> {
  const buttons = params.response.buttons ?? [];
  const resolved: MessagePresentationButton[] = [];
  for (const button of buttons) {
    const id = await storeCallback({
      api: params.api,
      callbackData: button.callback_data,
      createdAt: params.createdAt,
    });
    resolved.push({
      label: button.label,
      value: `${CALLBACK_NAMESPACE}:${id}`,
    });
  }
  return resolved;
}

function toTelegramButtons(buttons: MessagePresentationButton[]): TelegramButtonRows | undefined {
  if (buttons.length === 0) {
    return undefined;
  }
  return buttons.map((button) => [
    {
      text: button.label,
      callback_data: button.value ?? "",
    },
  ]);
}

async function renderCommandResult(params: {
  api: OpenClawPluginApi;
  response: FactoryGatewayResponse;
  observedAt: string;
}): Promise<PluginCommandResult> {
  const buttons = await responseButtons({
    api: params.api,
    response: params.response,
    createdAt: params.observedAt,
  });
  return {
    text: responseText(params.response),
    continueAgent: false,
    ...(buttons.length > 0
      ? {
          presentation: {
            title: "漫剧工厂",
            tone: "info",
            blocks: [{ type: "buttons", buttons }],
          },
        }
      : {}),
  };
}

function safeFailure(message: string): PluginCommandResult {
  return {
    text: `漫剧工厂暂不可用：${message}\n\n请确认 Content Factory 路径配置后再发送 /factory。`,
    continueAgent: false,
    isError: true,
  };
}

function isTelegramInteractiveContext(value: unknown): value is TelegramInteractiveContext {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.channel === "telegram" &&
    typeof record.callbackId === "string" &&
    typeof record.conversationId === "string" &&
    record.callback != null &&
    typeof record.callback === "object" &&
    !Array.isArray(record.callback) &&
    record.respond != null &&
    typeof record.respond === "object" &&
    !Array.isArray(record.respond)
  );
}

function createFactoryCommand(params: {
  api: OpenClawPluginApi;
  deps: Required<ContentFactoryDeps>;
  commandName: string;
  description: string;
  acceptsArgs?: boolean;
}): OpenClawPluginCommandDefinition {
  return {
    name: params.commandName.slice(1),
    description: params.description,
    channels: ["telegram"],
    acceptsArgs: params.acceptsArgs,
    nativeProgressMessages: { telegram: "漫剧工厂处理中..." },
    async handler(ctx) {
      const settings = resolveSettings(params.api);
      const observedAt = params.deps.now().toISOString();
      try {
        const response = await params.deps.runGateway({
          settings,
          update: commandUpdate({
            ctx,
            commandText: params.commandName,
            args: ctx.args,
          }),
          observedAt,
        });
        return await renderCommandResult({
          api: params.api,
          response,
          observedAt,
        });
      } catch (error) {
        return safeFailure(error instanceof Error ? error.message : "unknown error");
      }
    },
  };
}

export function createContentFactoryPluginEntry(deps: ContentFactoryDeps = {}) {
  const resolvedDeps: Required<ContentFactoryDeps> = {
    runGateway: deps.runGateway ?? runPythonGateway,
    now: deps.now ?? (() => new Date()),
  };
  return definePluginEntry({
    id: PLUGIN_ID,
    name: "Content Factory",
    description: "Telegram/OpenClaw command gateway for Content Factory.",
    register(api: OpenClawPluginApi) {
      const commands = [
        {
          commandName: "/factory",
          description: "Open the Content Factory mobile dashboard.",
          acceptsArgs: true,
        },
        {
          commandName: "/factory_status",
          description: "Show Content Factory project status.",
        },
        {
          commandName: "/factory_cards",
          description: "Show Content Factory cards.",
        },
        {
          commandName: "/factory_pending",
          description: "Show Content Factory pending actions.",
        },
        {
          commandName: "/factory_health",
          description: "Show Content Factory health.",
        },
        {
          commandName: "/factory_logs",
          description: "Show recent Content Factory session logs.",
        },
      ] as const;
      for (const command of commands) {
        api.registerCommand(createFactoryCommand({ api, deps: resolvedDeps, ...command }));
      }

      api.registerInteractiveHandler({
        channel: "telegram",
        namespace: CALLBACK_NAMESPACE,
        handler: async (rawCtx: unknown) => {
          if (!isTelegramInteractiveContext(rawCtx)) {
            return { handled: false };
          }
          const callbackData = await loadCallback(api, rawCtx.callback.payload);
          if (!callbackData) {
            await rawCtx.respond.reply({ text: "按钮已过期，请重新发送 /factory。" });
            return { handled: true };
          }
          const settings = resolveSettings(api);
          const observedAt = resolvedDeps.now().toISOString();
          try {
            const response = await resolvedDeps.runGateway({
              settings,
              update: callbackUpdate({ ctx: rawCtx, callbackData }),
              observedAt,
            });
            const buttons = await responseButtons({ api, response, createdAt: observedAt });
            await rawCtx.respond.editMessage({
              text: responseText(response),
              buttons: toTelegramButtons(buttons),
            });
          } catch (error) {
            await rawCtx.respond.reply({
              text:
                safeFailure(error instanceof Error ? error.message : "unknown error").text ??
                "漫剧工厂暂不可用。",
            });
          }
          return { handled: true };
        },
      });
    },
  });
}

export default createContentFactoryPluginEntry();
