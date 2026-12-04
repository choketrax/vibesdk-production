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

/**
 * Validates and sanitizes MCP endpoint to protect against SSRF and unauthorized traversal.
 */
export function validateMcpEndpoint(urlStr: string): URL {
	const url = new URL(urlStr);
	const host = url.hostname.toLowerCase();

	// Deny cloud metadata services
	if (
		host === '169.254.169.254' ||
		host === 'metadata.google.internal' ||
		host === 'instance-data' ||
		host === '100.100.100.200'
	) {
		throw new Error(`SSRF blocked: Disallowed cloud metadata host (${host})`);
	}

	// Local daemon is allowed on 127.0.0.1 or localhost
	if (host === '127.0.0.1' || host === 'localhost') {
		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			throw new Error(`SSRF blocked: Disallowed protocol ${url.protocol}`);
		}
		return url;
	}

	// Remote endpoints MUST use HTTPS
	if (url.protocol !== 'https:') {
		throw new Error('SSRF blocked: Remote MCP endpoints must use HTTPS');
	}

	// Deny private IP ranges for remote endpoints
	if (
		/^10\./.test(host) ||
		/^192\.168\./.test(host) ||
		/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host) ||
		/^0\./.test(host)
	) {
		throw new Error(`SSRF blocked: Private IP address access denied (${host})`);
	}

	return url;
}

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
	const rawEndpoint = options.endpoint?.trim() || DEFAULT_LOCAL_MCP_ENDPOINT;
	const timeoutMs = options.timeoutMs ?? 15000;

	let validatedUrl: URL;
	try {
		validatedUrl = validateMcpEndpoint(rawEndpoint);
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			success: false,
			error: msg,
		};
	}

	if (validatedUrl.protocol === 'https:' && !options.token?.trim()) {
		return {
			success: false,
			error: 'MCP authentication required: Missing bearer token for remote endpoint',
		};
	}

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
		const response = await fetch(validatedUrl.toString(), {
			method: 'POST',
			headers,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: Date.now(),
				method,
				params,
			}),
			signal: controller.signal,
			redirect: 'error',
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
