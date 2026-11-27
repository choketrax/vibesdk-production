/**
 * `cli_anything` — AI agent tool for interacting with CLI-Anything harnesses.
 *
 * Exposes agent-native CLI capabilities across 100+ software tools (Mermaid diagrams,
 * Draw.io, Blender, GIMP, Inkscape, LibreOffice, etc.) without requiring GUI automation.
 * All commands are executed within an isolated environment and enforce structured JSON output.
 */
import { tool, type Tool } from 'ai';
import { z } from 'zod';
import {
	listHubClis,
	searchHubClis,
	getHubCliInfo,
	installHubCli,
	runHarness,
} from '../../services/cli-anything/executor';

const DESCRIPTION = [
	'Invoke CLI-Anything harnesses to execute agent-native software operations without a GUI.',
	'',
	'Supported actions:',
	'  - `list`: Browse 100+ available agent-native CLIs in CLI-Hub (diagrams, 3D, audio, office, image, devops).',
	'  - `search`: Search for CLIs by keyword or capability (e.g. "mermaid", "diagram", "vector", "audio").',
	'  - `info`: Inspect parameters, capabilities, and requirements of a specific CLI.',
	'  - `install`: Install a software harness by name (e.g. "mermaid", "drawio").',
	'  - `run`: Execute a CLI-Anything command (e.g. entry_point "cli-anything-mermaid", subcommands ["project", "new", "-o", "chart.json"]).',
	'',
	'Returns structured JSON with execution details, parsed data, exit code, and duration.',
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

export function createCliAnythingTool(opts?: { defaultCwd?: string }): Tool {
	return tool({
		description: DESCRIPTION,
		inputSchema: cliAnythingInputSchema,
		execute: async (input: z.infer<typeof cliAnythingInputSchema>) => {
			const { action, cli, query, args, project, dryRun } = input;

			try {
				switch (action) {
					case 'list': {
						const res = await listHubClis({ cwd: opts?.defaultCwd });
						return JSON.stringify({
							action: 'list',
							success: res.success,
							output: res.data ?? res.rawOutput,
							error: res.error,
							durationMs: res.durationMs,
						}, null, 2);
					}

					case 'search': {
						if (!query) {
							return JSON.stringify({
								error: '`query` parameter is required for action "search".',
							});
						}
						const res = await searchHubClis(query, { cwd: opts?.defaultCwd });
						return JSON.stringify({
							action: 'search',
							query,
							success: res.success,
							output: res.data ?? res.rawOutput,
							error: res.error,
							durationMs: res.durationMs,
						}, null, 2);
					}

					case 'info': {
						if (!cli) {
							return JSON.stringify({
								error: '`cli` parameter is required for action "info".',
							});
						}
						const res = await getHubCliInfo(cli, { cwd: opts?.defaultCwd });
						return JSON.stringify({
							action: 'info',
							cli,
							success: res.success,
							output: res.data ?? res.rawOutput,
							error: res.error,
							durationMs: res.durationMs,
						}, null, 2);
					}

					case 'install': {
						if (!cli) {
							return JSON.stringify({
								error: '`cli` parameter is required for action "install".',
							});
						}
						const res = await installHubCli(cli, { cwd: opts?.defaultCwd });
						return JSON.stringify({
							action: 'install',
							cli,
							success: res.success,
							output: res.data ?? res.rawOutput,
							error: res.error,
							durationMs: res.durationMs,
						}, null, 2);
					}

					case 'run': {
						if (!cli) {
							return JSON.stringify({
								error: '`cli` parameter is required for action "run".',
							});
						}
						const subcommands = args ?? [];
						const res = await runHarness(cli, subcommands, {
							projectPath: project,
							cwd: opts?.defaultCwd,
							dryRun,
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
