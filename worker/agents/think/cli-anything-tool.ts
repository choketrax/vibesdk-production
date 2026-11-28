/**
 * `cli_anything` — AI agent tool for interacting with CLI-Anything harnesses.
 *
 * Exposes agent-native CLI capabilities across 100+ software tools (Mermaid diagrams,
 * Draw.io, Blender, GIMP, Inkscape, LibreOffice, etc.) without requiring GUI automation.
 * In Cloudflare Workers isolates, commands are routed through VibeSDK's isolated sandbox service.
 * In local/test environments, commands run in dedicated isolated temp directories.
 * Strictly enforces an approved package allowlist and non-interactive JSON mode.
 */
import { tool, type Tool } from 'ai';
import { z } from 'zod';
import {
	listHubClis,
	searchHubClis,
	getHubCliInfo,
	installHubCli,
	runHarness,
	validateHarness,
} from '../../services/cli-anything/executor';
import type { BaseSandboxService } from '../../services/sandbox/BaseSandboxService';

const DESCRIPTION = [
	'Invoke CLI-Anything harnesses to execute agent-native software operations without a GUI.',
	'',
	'Supported actions:',
	'  - `list`: Browse 100+ available agent-native CLIs in CLI-Hub (diagrams, 3D, audio, office, image, devops).',
	'  - `search`: Search for CLIs by keyword or capability (e.g. "mermaid", "diagram", "vector", "audio").',
	'  - `info`: Inspect parameters, capabilities, and requirements of a specific CLI.',
	'  - `install`: Install an approved software harness by name (e.g. "mermaid", "drawio").',
	'  - `run`: Execute an approved CLI-Anything command (e.g. entry_point "cli-anything-mermaid", subcommands ["project", "new", "-o", "chart.json"]).',
	'',
	'Security & Execution:',
	'  - Only approved packages (mermaid, drawio, blender, gimp, inkscape, libreoffice, obsidian, n8n) are permitted.',
	'  - All executions run in an isolated sandbox and return structured JSON.',
].join('\n');

export const cliAnythingInputSchema = z.object({
	action: z
		.enum(['list', 'search', 'info', 'install', 'run'])
		.describe('Action to perform with CLI-Anything.'),
	cli: z
		.string()
		.optional()
		.describe('Target CLI name or entry point (e.g. "mermaid", "cli-anything-mermaid").'),
	query: z
		.string()
		.optional()
		.describe('Search query for the `search` action.'),
	args: z
		.array(z.string())
		.optional()
		.describe('Subcommands and arguments for the `run` action (e.g. ["project", "new", "-o", "diag.json"]).'),
	project: z
		.string()
		.optional()
		.describe('Path to the project file for stateful harnesses (--project).'),
	dryRun: z
		.boolean()
		.optional()
		.describe('Whether to run in dry-run mode without saving changes to disk.'),
});

export interface CliAnythingToolOptions {
	env?: Env;
	agentId?: string;
	sessionId?: string;
	sandboxInstanceId?: string;
	defaultCwd?: string;
}

export function createCliAnythingTool(opts?: CliAnythingToolOptions): Tool {
	const sessionId = opts?.sessionId || opts?.agentId;
	const agentId = opts?.agentId;
	const sandboxInstanceId = opts?.sandboxInstanceId || opts?.agentId || 'sandbox-default';

	const getSandbox = async (): Promise<BaseSandboxService | undefined> => {
		if (!sessionId || !agentId) return undefined;
		try {
			const { getSandboxService } = await import('../../services/sandbox/factory');
			return getSandboxService(sessionId, agentId, opts?.env);
		} catch (err) {
			console.warn('[createCliAnythingTool] Failed to resolve SandboxService:', err);
			return undefined;
		}
	};

	return tool({
		description: DESCRIPTION,
		inputSchema: cliAnythingInputSchema,
		execute: async (input: z.infer<typeof cliAnythingInputSchema>) => {
			const { action, cli, query, args, project, dryRun } = input;
			const sandboxService = await getSandbox();
			const execOpts = {
				cwd: opts?.defaultCwd,
				sandboxService,
				sandboxInstanceId,
			};

			try {
				switch (action) {
					case 'list': {
						const res = await listHubClis(execOpts);
						return JSON.stringify({
							action: 'list',
							success: res.success,
							output: res.data ?? res.rawOutput,
							error: res.error,
							executorType: res.executorType,
							durationMs: res.durationMs,
						}, null, 2);
					}

					case 'search': {
						if (!query) {
							return JSON.stringify({
								error: '`query` parameter is required for action "search".',
							});
						}
						const res = await searchHubClis(query, execOpts);
						return JSON.stringify({
							action: 'search',
							query,
							success: res.success,
							output: res.data ?? res.rawOutput,
							error: res.error,
							executorType: res.executorType,
							durationMs: res.durationMs,
						}, null, 2);
					}

					case 'info': {
						if (!cli) {
							return JSON.stringify({
								error: '`cli` parameter is required for action "info".',
							});
						}
						const res = await getHubCliInfo(cli, execOpts);
						return JSON.stringify({
							action: 'info',
							cli,
							success: res.success,
							output: res.data ?? res.rawOutput,
							error: res.error,
							executorType: res.executorType,
							durationMs: res.durationMs,
						}, null, 2);
					}

					case 'install': {
						if (!cli) {
							return JSON.stringify({
								error: '`cli` parameter is required for action "install".',
							});
						}
						if (!validateHarness(cli)) {
							return JSON.stringify({
								error: `Installation rejected: "${cli}" is not an approved CLI-Anything package.`,
							});
						}
						const res = await installHubCli(cli, execOpts);
						return JSON.stringify({
							action: 'install',
							cli,
							success: res.success,
							output: res.data ?? res.rawOutput,
							error: res.error,
							executorType: res.executorType,
							durationMs: res.durationMs,
						}, null, 2);
					}

					case 'run': {
						if (!cli) {
							return JSON.stringify({
								error: '`cli` parameter is required for action "run".',
							});
						}
						if (!validateHarness(cli)) {
							return JSON.stringify({
								error: `Execution rejected: "${cli}" is not an approved CLI-Anything package.`,
							});
						}
						const subcommands = args ?? [];
						const res = await runHarness(cli, subcommands, {
							projectPath: project,
							cwd: opts?.defaultCwd,
							dryRun,
							sandboxService,
							sandboxInstanceId,
						});
						return JSON.stringify({
							action: 'run',
							cli,
							subcommands,
							success: res.success,
							data: res.data,
							rawOutput: res.rawOutput,
							error: res.error,
							exitCode: res.exitCode,
							executorType: res.executorType,
							durationMs: res.durationMs,
						}, null, 2);
					}

					default: {
						return JSON.stringify({
							error: `Unsupported action: ${String(action)}`,
						});
					}
				}
			} catch (err) {
				return JSON.stringify({
					error: `CLI-Anything execution failed: ${err instanceof Error ? err.message : String(err)}`,
				});
			}
		},
	});
}
