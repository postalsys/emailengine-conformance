// A JSON-RPC call to the MCP endpoint in the legacy protocol era, with a bearer token.

import type { Instance } from '../instance.ts';

export const MCP_LEGACY_VERSION = '2025-06-18';

// JSON-RPC answers, read field by field by the assertions
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type McpAnswer = { status: number; body: Record<string, any> };

let rpcId = 0;

export async function mcpCall(instance: Instance, token: string, method: string, params: Record<string, unknown> = {}): Promise<McpAnswer> {
    const res = await fetch(`${instance.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': MCP_LEGACY_VERSION
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params })
    });
    return { status: res.status, body: (await res.json()) as McpAnswer['body'] };
}
