/**
 * Lightweight JSON-RPC 2.0 client for GitHub MCP Server (HTTP / SSE transport).
 * Works with local daemon (http://127.0.0.1:8082/mcp) or GitHub hosted MCP (https://api.githubcopilot.com/mcp).
 */

export interface McpClientOptions {
	endpoint?: string;
	token?: string;
	timeoutMs?: number;
}

export interface McpToolCallResult {
	success: boolean;
	data?: unknown;
	error?: string;
}

const DEFAULT_LOCAL_MCP_ENDPOINT = 'http://127.0.0.1:8082/mcp';

function parseMcpHttpResponse(rawBody: string, contentType: string): unknown {
	if (contentType.includes('text/event-stream') || rawBody.startsWith('event:')) {
		const lines = rawBody.split(/\r?\n/);
		for (const line of lines) {
			if (line.startsWith('data:')) {
				const jsonStr = line.slice(5).trim();
				if (jsonStr && jsonStr !== '[DONE]') {
					return JSON.parse(jsonStr);
				}
			}
		}
		throw new Error('No JSON-RPC data frame found in SSE response');
	}
	return JSON.parse(rawBody);
}

export async function callGitHubMcp(
	method: 'tools/list' | 'tools/call',
	params: Record<string, unknown>,
	options: McpClientOptions = {}
): Promise<McpToolCallResult> {
	const endpoint = options.endpoint?.trim() || DEFAULT_LOCAL_MCP_ENDPOINT;
	const timeoutMs = options.timeoutMs ?? 15000;

	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		Accept: 'application/json, text/event-stream',
	};

	if (options.token?.trim()) {
		headers['Authorization'] = `Bearer ${options.token.trim()}`;
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const response = await fetch(endpoint, {
			method: 'POST',
			headers,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: Date.now(),
				method,
				params,
			}),
			signal: controller.signal,
		});

		const rawText = await response.text();
		if (!response.ok) {
			return {
				success: false,
				error: `GitHub MCP HTTP ${response.status}: ${rawText.slice(0, 300)}`,
			};
		}

		const parsed = parseMcpHttpResponse(
			rawText,
			response.headers.get('content-type') || ''
		) as { result?: unknown; error?: { message?: string; code?: number } };

		if (parsed.error) {
			return {
				success: false,
				error: parsed.error.message || `MCP error code ${parsed.error.code ?? 'unknown'}`,
			};
		}

		return {
			success: true,
			data: parsed.result,
		};
	} catch (error) {
		return {
			success: false,
			error: error instanceof Error ? error.message : 'Failed to reach GitHub MCP server',
		};
	} finally {
		clearTimeout(timer);
	}
}
