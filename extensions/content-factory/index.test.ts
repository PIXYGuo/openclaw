import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  OpenClawPluginApi,
  OpenClawPluginCommandDefinition,
  PluginCommandContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { describe, expect, it, vi } from "vitest";
import { createContentFactoryPluginEntry } from "./index.js";

type GatewayCall = {
  settings: {
    repoRoot: string;
    inputRoot: string;
    outputRoot: string;
    defaultDomain: string;
    defaultProjectId: string;
    pythonCommand: string;
  };
  update: {
    kind: string;
    text?: string;
    callback_data?: Record<string, unknown>;
  };
  observedAt: string;
};

type InteractiveHandler = {
  channel: string;
  namespace: string;
  handler: (ctx: unknown) => Promise<{ handled?: boolean } | void> | { handled?: boolean } | void;
};

function createCommandContext(args?: string): PluginCommandContext {
  return {
    channel: "telegram",
    senderId: "123456789",
    from: "telegram:chat-1",
    to: "telegram:chat-1",
    accountId: "default",
    messageThreadId: 10,
    isAuthorizedSender: true,
    commandBody: args ? `/factory ${args}` : "/factory",
    args,
    config: {},
    requestConversationBinding: async () => ({
      status: "error",
      message: "unsupported",
    }),
    detachConversationBinding: async () => ({ removed: false }),
    getCurrentConversationBinding: async () => null,
  };
}

async function withRegisteredFactory(
  run: (params: {
    stateDir: string;
    commands: OpenClawPluginCommandDefinition[];
    interactiveHandlers: InteractiveHandler[];
    gatewayCalls: GatewayCall[];
  }) => Promise<void>,
) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-content-factory-test-"));
  try {
    const commands: OpenClawPluginCommandDefinition[] = [];
    const interactiveHandlers: InteractiveHandler[] = [];
    const gatewayCalls: GatewayCall[] = [];
    const entry = createContentFactoryPluginEntry({
      now: () => new Date("2026-05-12T12:00:00.000Z"),
      runGateway: async (params) => {
        gatewayCalls.push(params);
        return {
          schema_version: "factory_gateway_response.v1",
          reply_text: "漫剧工厂\n项目：bell-tower-dry-run",
          buttons: [
            {
              label: "当前看板",
              callback_data: {
                schema_version: "factory_callback.v1",
                action: "list_cards",
                domain: "safe-story",
                project_id: "bell-tower-dry-run",
              },
            },
          ],
        };
      },
    });
    const api = createTestPluginApi({
      id: "content-factory",
      name: "Content Factory",
      pluginConfig: {
        repoRoot: "/repo",
        inputRoot: "/repo/ComfyUI/input/projects",
        outputRoot: "/repo/ComfyUI/output/projects",
      },
      runtime: {
        state: {
          resolveStateDir: () => stateDir,
        },
      } as unknown as OpenClawPluginApi["runtime"],
      registerCommand: (command) => {
        commands.push(command);
      },
      registerInteractiveHandler: (handler) => {
        interactiveHandlers.push(handler);
      },
    });
    entry.register(api);
    await run({ stateDir, commands, interactiveHandlers, gatewayCalls });
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

describe("content-factory plugin", () => {
  it("registers the /factory command family for Telegram", async () => {
    await withRegisteredFactory(async ({ commands, interactiveHandlers }) => {
      expect(commands.map((command) => command.name)).toEqual([
        "factory",
        "factory_status",
        "factory_cards",
        "factory_pending",
        "factory_health",
        "factory_logs",
      ]);
      expect(commands.every((command) => command.channels?.includes("telegram"))).toBe(true);
      expect(commands[0]?.acceptsArgs).toBe(true);
      expect(interactiveHandlers).toHaveLength(1);
      expect(interactiveHandlers[0]?.namespace).toBe("factory");
    });
  });

  it("routes /factory through the local WorkFisher gateway and returns Telegram-safe buttons", async () => {
    await withRegisteredFactory(async ({ commands, gatewayCalls }) => {
      const factory = commands.find((command) => command.name === "factory");
      if (!factory) {
        throw new Error("factory command missing");
      }
      const result = await factory.handler(createCommandContext());

      expect(gatewayCalls).toHaveLength(1);
      expect(gatewayCalls[0]?.settings.repoRoot).toBe("/repo");
      expect(gatewayCalls[0]?.update).toMatchObject({
        schema_version: "factory_gateway_update.v1",
        channel: "telegram",
        kind: "slash_command",
        text: "/factory",
      });
      expect(result.text).toContain("漫剧工厂");
      const buttons = result.presentation?.blocks.flatMap((block) =>
        block.type === "buttons" ? block.buttons : [],
      );
      expect(buttons?.[0]?.label).toBe("当前看板");
      expect(buttons?.[0]?.value).toMatch(/^factory:[a-f0-9]{20}$/);
      expect(JSON.stringify(result)).not.toContain("factory_callback.v1");
    });
  });

  it("uses /factory arguments as natural-language operator text", async () => {
    await withRegisteredFactory(async ({ commands, gatewayCalls }) => {
      const factory = commands.find((command) => command.name === "factory");
      if (!factory) {
        throw new Error("factory command missing");
      }
      await factory.handler(createCommandContext("ep01 S03 image 人物不像，重做"));

      expect(gatewayCalls[0]?.update).toMatchObject({
        kind: "text",
        text: "ep01 S03 image 人物不像，重做",
      });
    });
  });

  it("resolves Telegram button callbacks back to cached factory_callback.v1 payloads", async () => {
    await withRegisteredFactory(async ({ commands, interactiveHandlers, gatewayCalls }) => {
      const factory = commands.find((command) => command.name === "factory");
      if (!factory) {
        throw new Error("factory command missing");
      }
      const result = await factory.handler(createCommandContext());
      const button = result.presentation?.blocks.flatMap((block) =>
        block.type === "buttons" ? block.buttons : [],
      )[0];
      const payload = button?.value?.replace("factory:", "");
      if (!payload) {
        throw new Error("callback payload missing");
      }
      const editMessage = vi.fn(async () => {});
      const reply = vi.fn(async () => {});

      await interactiveHandlers[0]?.handler({
        channel: "telegram",
        senderId: "123456789",
        callbackId: "callback-1",
        conversationId: "chat-1",
        threadId: 10,
        callback: {
          payload,
          messageId: 99,
          chatId: "chat-1",
        },
        respond: {
          editMessage,
          reply,
        },
      });

      expect(gatewayCalls).toHaveLength(2);
      expect(gatewayCalls[1]?.update.kind).toBe("callback");
      expect(gatewayCalls[1]?.update.callback_data).toMatchObject({
        schema_version: "factory_callback.v1",
        action: "list_cards",
      });
      expect(editMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining("漫剧工厂"),
        }),
      );
      expect(reply).not.toHaveBeenCalled();
    });
  });

  it("fails closed with an actionable setup reply when the gateway is unavailable", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-content-factory-test-"));
    try {
      const commands: OpenClawPluginCommandDefinition[] = [];
      const entry = createContentFactoryPluginEntry({
        now: () => new Date("2026-05-12T12:00:00.000Z"),
      });
      entry.register(
        createTestPluginApi({
          pluginConfig: {
            repoRoot: "/definitely/missing/content-factory",
          },
          runtime: {
            state: {
              resolveStateDir: () => stateDir,
            },
          } as unknown as OpenClawPluginApi["runtime"],
          registerCommand: (command) => {
            commands.push(command);
          },
        }),
      );
      const result = await commands[0]?.handler(createCommandContext());

      expect(result?.isError).toBe(true);
      expect(result?.text).toContain("Content Factory repoRoot is not available");
      expect(result?.continueAgent).toBe(false);
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });
});
