/**
 * The connection every widget uses: it talks to the chat app (Claude, ChatGPT...) through the
 * standard MCP Apps library only, receives the result of the tool that opened it, follows the
 * app's colours and light/dark theme, and resizes itself to its content.
 */
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { App } from "@modelcontextprotocol/ext-apps";
import { useState } from "react";

export interface ToolState<T> {
  app: App | null;
  /** The structured result of the tool that opened this widget (null until it arrives). */
  data: T | null;
  /** The arguments the model called the tool with (e.g. list_orders' filters). */
  input: Record<string, unknown>;
  error: string | null;
  setData: (data: T) => void;
}

export function useTool<T>(name: string): ToolState<T> {
  const [data, setData] = useState<T | null>(null);
  const [input, setInput] = useState<Record<string, unknown>>({});
  const [error, setError] = useState<string | null>(null);
  const { app, error: connectError } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput((params.arguments ?? {}) as Record<string, unknown>);
      created.ontoolresult = (result) => {
        if (result.isError) setError(textOf(result) || "The tool reported a problem.");
        else setData(result.structuredContent as T);
      };
    },
  });
  // The host's CSS variables (colours, fonts) and theme, applied to this document.
  useHostStyles(app, app?.getHostContext());
  return { app, data, input, error: error ?? connectError?.message ?? null, setData };
}

/** The text part of a tool result (used for error messages). */
export function textOf(result: { content?: { type: string; text?: string }[] }): string {
  return (result.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

/** Calls one of our server's tools from inside the widget. The host forwards it with the
 *  user's own sign-in, so the server checks the company exactly as for the model's calls. */
export async function callTool<T>(app: App, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) throw new Error(textOf(result) || `${name} failed.`);
  return result.structuredContent as T;
}

export const money = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
