/**
 * `github_mcp` — lets the ThinkAgent invoke GitHub MCP Server tools
 * (list_issues, get_issue, create_pull_request, search_code, etc.)
 * via the local daemon (http://127.0.0.1:8082/mcp) or configured MCP endpoint.
 */
import { tool, type Tool } from 'ai';
import { z } from 'zod';
import { callGitHubMcp } from '../../services/github/mcpClient';

export interface GitHubMcpToolOptions {
	endpoint?: string;
	token?: string;
}

const DESCRIPTION = [
	'Interact with GitHub repositories, issues, pull requests, and code via the GitHub MCP Server.',
	'Use action "list_tools" to discover available GitHub MCP tools, or "call_tool" with toolName and arguments.',
].join(' ');

export function createThinkGitHubMcpTool(options: GitHubMcpToolOptions = {}): Tool {
	return tool({
		description: DESCRIPTION,
		inputSchema: z.object({
			action: z
				.enum(['list_tools', 'call_tool'])
				.describe('Whether to list available GitHub MCP tools or call a specific tool.'),
			toolName: z
				.string()
				.optional()
				.describe('Name of the GitHub MCP tool to call (required for call_tool, e.g. "get_issue").'),
			arguments: z
				.record(z.string(), z.unknown())
				.optional()
				.describe('JSON arguments object to pass to the GitHub MCP tool.'),
		}),
		execute: async (args: {
			action: 'list_tools' | 'call_tool';
			toolName?: string;
			arguments?: Record<string, unknown>;
		}) => {
			if (args.action === 'list_tools') {
				const res = await callGitHubMcp('tools/list', {}, options);
				return JSON.stringify(res);
			}

			if (!args.toolName?.trim()) {
				return JSON.stringify({
					success: false,
					error: 'toolName is required when action is "call_tool"',
				});
			}

			const res = await callGitHubMcp(
				'tools/call',
				{
					name: args.toolName.trim(),
					arguments: args.arguments ?? {},
				},
				options
			);
			return JSON.stringify(res);
		},
	});
}
