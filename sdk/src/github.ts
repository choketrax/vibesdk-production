import type { VibeClient } from './client';
import type { BuildSession } from './session';
import type { BuildOptions } from './types';

export interface GitHubWebhookEventPayload {
	action?: string;
	repository?: {
		full_name?: string;
		html_url?: string;
		default_branch?: string;
	};
	issue?: {
		number?: number;
		title?: string;
		body?: string;
		labels?: Array<{ name?: string }>;
	};
	pull_request?: {
		number?: number;
		title?: string;
		body?: string;
		head?: { ref?: string };
		base?: { ref?: string };
	};
	comment?: {
		body?: string;
	};
}

export interface GitHubMcpConnectionOptions {
	endpoint?: string;
	token?: string;
	timeoutMs?: number;
}

export interface GitHubMcpBridgeClient {
	listTools: () => Promise<unknown>;
	callTool: (toolName: string, args?: Record<string, unknown>) => Promise<unknown>;
}

export interface AgenticWorkflowExportOptions {
	enableCodeReviewAgent?: boolean;
	enableIssueTriageAgent?: boolean;
	enableCloudflareDeploy?: boolean;
}

export interface AgenticWorkflowFile {
	path: string;
	content: string;
}

const DEFAULT_LOCAL_MCP_URL = 'http://127.0.0.1:8082/mcp';

function parseMcpResponse(raw: string, contentType: string): unknown {
	if (contentType.includes('text/event-stream') || raw.startsWith('event:')) {
		for (const line of raw.split(/\r?\n/)) {
			if (line.startsWith('data:')) {
				const jsonStr = line.slice(5).trim();
				if (jsonStr && jsonStr !== '[DONE]') {
					return JSON.parse(jsonStr);
				}
			}
		}
		throw new Error('No JSON-RPC data frame found in SSE response');
	}
	return JSON.parse(raw);
}

/**
 * High-level bridge connecting VibeClient with GitHub Agentic Workflows,
 * GitHub MCP Server, and GitHub Webhook event dispatching.
 */
export class VibeGitHubBridge {
	constructor(private readonly client: VibeClient) {}

	/**
	 * Convert a GitHub webhook payload into a VibeSDK prompt, or return null if not actionable.
	 */
	buildPromptFromWebhook(event: string, payload: GitHubWebhookEventPayload): string | null {
		const repo = payload.repository?.full_name ?? 'unknown/repo';

		if (event === 'issues' && payload.issue) {
			const hasVibeLabel =
				payload.issue.labels?.some((l) => l.name === 'fix-with-vibe') ?? false;
			if (payload.action === 'opened' || (payload.action === 'labeled' && hasVibeLabel)) {
				return [
					`Resolve GitHub issue #${payload.issue.number} in ${repo}: "${payload.issue.title}".`,
					payload.issue.body ? `Issue body:\n${payload.issue.body}` : '',
				]
					.filter(Boolean)
					.join('\n\n');
			}
		}

		if (event === 'pull_request' && payload.pull_request) {
			if (payload.action === 'opened' || payload.action === 'synchronize') {
				return [
					`Review PR #${payload.pull_request.number} in ${repo}: "${payload.pull_request.title}".`,
					`Branch: ${payload.pull_request.head?.ref ?? 'unknown'} -> ${payload.pull_request.base?.ref ?? 'main'}`,
				].join('\n\n');
			}
		}

		if (event === 'issue_comment' && payload.comment?.body && payload.issue) {
			if (payload.comment.body.includes('@vibe')) {
				return [
					`Respond to @vibe on ${repo}#${payload.issue.number} ("${payload.issue.title}").`,
					payload.comment.body,
				].join('\n\n');
			}
		}

		return null;
	}

	/**
	 * Automatically spin up a VibeSDK BuildSession from an incoming GitHub webhook event.
	 */
	async handleWebhookEvent(
		event: string,
		payload: GitHubWebhookEventPayload,
		options: BuildOptions = {}
	): Promise<BuildSession | null> {
		const prompt = this.buildPromptFromWebhook(event, payload);
		if (!prompt) {
			return null;
		}
		return this.client.build(prompt, options);
	}

	/**
	 * Connect to a running GitHub MCP Server (local daemon or hosted endpoint).
	 */
	connectMcp(options: GitHubMcpConnectionOptions = {}): GitHubMcpBridgeClient {
		const endpoint = options.endpoint?.trim() || DEFAULT_LOCAL_MCP_URL;
		const timeoutMs = options.timeoutMs ?? 15000;

		const invoke = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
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
				const res = await fetch(endpoint, {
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
				const text = await res.text();
				if (!res.ok) {
					throw new Error(`GitHub MCP HTTP ${res.status}: ${text.slice(0, 300)}`);
				}
				const parsed = parseMcpResponse(
					text,
					res.headers.get('content-type') || ''
				) as { result?: unknown; error?: { message?: string } };
				if (parsed.error) {
					throw new Error(parsed.error.message || 'GitHub MCP error');
				}
				return parsed.result;
			} finally {
				clearTimeout(timer);
			}
		};

		return {
			listTools: () => invoke('tools/list', {}),
			callTool: (toolName: string, args: Record<string, unknown> = {}) =>
				invoke('tools/call', { name: toolName, arguments: args }),
		};
	}

	/**
	 * Generate gh-aw markdown workflows and Cloudflare CI/CD YAML for a repository.
	 */
	generateAgenticWorkflows(options: AgenticWorkflowExportOptions = {}): AgenticWorkflowFile[] {
		const {
			enableCodeReviewAgent = true,
			enableIssueTriageAgent = true,
			enableCloudflareDeploy = true,
		} = options;

		const files: AgenticWorkflowFile[] = [];

		if (enableCodeReviewAgent) {
			files.push({
				path: '.github/workflows/vibe-code-review.md',
				content: [
					'---',
					'on:',
					'  pull_request:',
					'    types: [opened, synchronize]',
					'permissions:',
					'  contents: read',
					'  pull-requests: write',
					'---',
					'',
					'# VibeSDK Automated Code Review',
					'',
					'Review the pull request diff for type safety, security issues, and regressions.',
				].join('\n'),
			});
		}

		if (enableIssueTriageAgent) {
			files.push({
				path: '.github/workflows/vibe-issue-triage.md',
				content: [
					'---',
					'on:',
					'  issues:',
					'    types: [opened, labeled]',
					'permissions:',
					'  contents: write',
					'  issues: write',
					'  pull-requests: write',
					'---',
					'',
					'# VibeSDK Issue Triage & Auto-Fix',
					'',
					'Investigate the issue and open a PR if labeled `fix-with-vibe`.',
				].join('\n'),
			});
		}

		if (enableCloudflareDeploy) {
			files.push({
				path: '.github/workflows/ci-deploy.yml',
				content: [
					'name: CI & Cloudflare Deploy',
					'on:',
					'  push:',
					'    branches: [main]',
					'  pull_request:',
					'    branches: [main]',
					'jobs:',
					'  verify:',
					'    runs-on: ubuntu-latest',
					'    steps:',
					'      - uses: actions/checkout@v4',
					'      - uses: oven-sh/setup-bun@v2',
					'      - run: bun install --frozen-lockfile',
					'      - run: bun run typecheck --if-present',
					'      - run: bun test --if-present',
				].join('\n'),
			});
		}

		return files;
	}
}
