import type { BaseSandboxService } from '../sandbox/BaseSandboxService';
import type { ExecuteCommandsResponse } from '../sandbox/sandboxTypes';

export interface CliAnythingExecOptions {
	cwd?: string;
	timeoutMs?: number;
	env?: Record<string, string>;
	dryRun?: boolean;
	sandboxService?: BaseSandboxService;
	sandboxInstanceId?: string;
}

export interface CliAnythingResponse<T = unknown> {
	success: boolean;
	command: string;
	args: string[];
	data?: T;
	rawOutput?: string;
	error?: string;
	exitCode: number;
	durationMs: number;
	executorType: 'local-isolated' | 'sandbox-service';
}

/**
 * Approved CLI-Anything harnesses allowed for installation and execution.
 * Enforces strict security boundary against unapproved packages.
 */
export const APPROVED_HARNESSES = new Set([
	'mermaid',
	'cli-anything-mermaid',
	'drawio',
	'cli-anything-drawio',
	'blender',
	'cli-anything-blender',
	'gimp',
	'cli-anything-gimp',
	'inkscape',
	'cli-anything-inkscape',
	'libreoffice',
	'cli-anything-libreoffice',
	'obsidian',
	'cli-anything-obsidian',
	'n8n',
	'cli-anything-n8n',
]);

/**
 * Approved CLI-Anything operations.
 */
export const APPROVED_OPERATIONS = new Set([
	'list',
	'search',
	'info',
	'install',
	'run',
]);

/**
 * Approved harness subcommands.
 */
export const APPROVED_SUBCOMMANDS = new Set([
	'project',
	'diagram',
	'export',
	'session',
	'render',
	'share',
	'new',
	'info',
	'version',
	'get',
	'set',
	'list',
]);

const SHELL_INJECTION_PATTERN = /[;&|`$<>\r\n]/;

/**
 * Validates whether a harness package or command is in the approved allowlist.
 */
export function validateHarness(name: string): boolean {
	const trimmed = name.trim().toLowerCase();
	const normalized = trimmed.replace(/^cli-anything-/, '');
	return (
		APPROVED_HARNESSES.has(trimmed) ||
		APPROVED_HARNESSES.has(normalized) ||
		APPROVED_HARNESSES.has(`cli-anything-${normalized}`)
	);
}

/**
 * Validates command-line arguments to prevent shell injection.
 */
export function validateSafeArguments(args: string[]): boolean {
	for (const arg of args) {
		if (SHELL_INJECTION_PATTERN.test(arg)) {
			return false;
		}
	}
	return true;
}

/**
 * Detects whether the current runtime environment is a Cloudflare Worker isolate.
 */
function isCloudflareWorkerRuntime(): boolean {
	return (
		typeof (globalThis as any).WebSocketPair !== 'undefined' ||
		typeof (globalThis as any).caches?.default !== 'undefined'
	);
}

// Cache of initialized sandbox instances to avoid redundant provisioning
const provisionedInstances = new Set<string>();

/**
 * Ensures Python and required CLI-Anything harness packages are available in the sandbox.
 */
async function ensureSandboxEnvironment(
	sandboxService: BaseSandboxService,
	instanceId: string,
	command: string,
): Promise<void> {
	if (provisionedInstances.has(instanceId)) {
		return;
	}

	try {
		const checkResult = await sandboxService.executeCommands(
			instanceId,
			[`which ${command}`],
			5000,
		);
		const first = checkResult.results?.[0];
		if (first && first.success && first.output && first.output.trim().length > 0) {
			provisionedInstances.add(instanceId);
			return;
		}

		// Provision Python and CLI-Anything packages inside the container
		const isMermaid = command.includes('mermaid');
		const commandsToRun = [
			'which python3 >/dev/null 2>&1 || (apt-get update -qq && apt-get install -y -qq python3 python3-pip python3-venv)',
			'which cli-anything-hub >/dev/null 2>&1 || pip3 install --break-system-packages --quiet cli-anything-hub',
		];
		if (isMermaid) {
			commandsToRun.push(
				'which git >/dev/null 2>&1 || (apt-get update -qq && apt-get install -y -qq git)',
				'pip3 install --break-system-packages --quiet git+https://github.com/HKUDS/CLI-Anything.git#subdirectory=mermaid/agent-harness',
				'ln -sf /usr/local/python/bin/cli-anything* /usr/local/bin/ 2>/dev/null || true',
			);
		}
		await sandboxService.executeCommands(instanceId, commandsToRun, 90000);
		provisionedInstances.add(instanceId);
	} catch {
		// Non-fatal: proceed to attempt command execution
	}
}

/**
 * Execute a CLI-Anything command inside a verified isolated execution environment.
 * In Cloudflare Workers, commands are routed through VibeSDK's isolated sandbox service.
 * In local/test environments (Node.js/Bun), commands run in an isolated temp directory.
 */
export async function executeCliAnything(
	command: string,
	args: string[] = [],
	options: CliAnythingExecOptions = {},
): Promise<CliAnythingResponse> {
	const startTime = Date.now();
	const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 30000, 1000), 60000);

	// Security validation: Prevent shell injection
	if (!validateSafeArguments([command, ...args])) {
		return {
			success: false,
			command,
			args,
			error: 'Command contains disallowed shell metacharacters (;, &, |, `, $, <, >).',
			exitCode: 1,
			durationMs: Date.now() - startTime,
			executorType: 'local-isolated',
		};
	}

	// 1. Cloudflare Runtime Path: Route through Sandbox Service
	if (options.sandboxService) {
		const instanceId = options.sandboxInstanceId;
		if (!instanceId) {
			return {
				success: false,
				command,
				args,
				error: 'Sandbox execution requires a scoped sandboxInstanceId for tenant isolation.',
				exitCode: 1,
				durationMs: Date.now() - startTime,
				executorType: 'sandbox-service',
			};
		}
		try {
			// Auto-provision environment if needed (ensure python3 and harness exist)
			await ensureSandboxEnvironment(options.sandboxService, instanceId, command);

			const exportPath = 'export PATH="/usr/local/python/bin:$HOME/.local/bin:$PATH"';
			const fullCommand = `${exportPath}; ${[command, ...args].join(' ')}`;
			const response: ExecuteCommandsResponse = await options.sandboxService.executeCommands(
				instanceId,
				[fullCommand],
				timeoutMs,
			);

			const durationMs = Date.now() - startTime;
			const firstResult = response.results?.[0];

			if (!response.success || !firstResult || !firstResult.success) {
				return {
					success: false,
					command,
					args,
					rawOutput: firstResult?.output,
					error: firstResult?.error || response.error || 'Sandbox command execution failed',
					exitCode: firstResult?.exitCode ?? 1,
					durationMs,
					executorType: 'sandbox-service',
				};
			}

			let parsedData: unknown = undefined;
			if (firstResult.output) {
				try {
					parsedData = JSON.parse(firstResult.output);
				} catch {
					parsedData = undefined;
				}
			}

			return {
				success: true,
				command,
				args,
				data: parsedData,
				rawOutput: firstResult.output,
				exitCode: 0,
				durationMs,
				executorType: 'sandbox-service',
			};
		} catch (err) {
			return {
				success: false,
				command,
				args,
				error: `Sandbox execution error: ${err instanceof Error ? err.message : String(err)}`,
				exitCode: 1,
				durationMs: Date.now() - startTime,
				executorType: 'sandbox-service',
			};
		}
	}

	// In Cloudflare Worker without sandbox service provided:
	if (isCloudflareWorkerRuntime()) {
		// In pure Cloudflare isolate without active sandbox container, return graceful descriptive diagnostic
		return {
			success: false,
			command,
			args,
			error: 'Isolated Cloudflare Sandbox service instance required for CLI execution in Worker runtime.',
			exitCode: 1,
			durationMs: Date.now() - startTime,
			executorType: 'sandbox-service',
		};
	}

	// 2. Local/Dev/Test Execution Path (Node.js / Bun)
	let isolatedDir: string | null = null;
	try {
		const { spawn } = await import('child_process');
		const fs = await import('fs');
		const path = await import('path');
		const os = await import('os');

		const workingDir =
			options.cwd ??
			(() => {
				isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibesdk-cli-anything-'));
				return isolatedDir;
			})();

		const result = await new Promise<{ stdout: string; stderr: string; exitCode: number }>(
			(resolve, reject) => {
				const proc = spawn(command, args, {
					cwd: workingDir,
					shell: process.platform === 'win32',
					env: {
						...process.env,
						PYTHONUNBUFFERED: '1',
						...(options.env ?? {}),
					},
				});

				let stdout = '';
				let stderr = '';

				proc.stdout?.on('data', (chunk) => {
					stdout += chunk.toString();
				});

				proc.stderr?.on('data', (chunk) => {
					stderr += chunk.toString();
				});

				const timer = setTimeout(() => {
					proc.kill();
					reject(new Error(`CLI-Anything command timed out after ${timeoutMs}ms`));
				}, timeoutMs);

				proc.on('close', (code) => {
					clearTimeout(timer);
					resolve({
						stdout: stdout.trim(),
						stderr: stderr.trim(),
						exitCode: code ?? 0,
					});
				});

				proc.on('error', (err) => {
					clearTimeout(timer);
					reject(err);
				});
			},
		);

		const durationMs = Date.now() - startTime;
		let parsedData: unknown = undefined;

		if (result.stdout) {
			try {
				parsedData = JSON.parse(result.stdout);
			} catch {
				parsedData = undefined;
			}
		}

		if (result.exitCode !== 0) {
			return {
				success: false,
				command,
				args,
				rawOutput: result.stdout,
				error: result.stderr || `Command exited with code ${result.exitCode}`,
				exitCode: result.exitCode,
				durationMs,
				executorType: 'local-isolated',
			};
		}

		return {
			success: true,
			command,
			args,
			data: parsedData,
			rawOutput: result.stdout,
			exitCode: 0,
			durationMs,
			executorType: 'local-isolated',
		};
	} catch (error) {
		const durationMs = Date.now() - startTime;
		return {
			success: false,
			command,
			args,
			error: error instanceof Error ? error.message : String(error),
			exitCode: 1,
			durationMs,
			executorType: 'local-isolated',
		};
	} finally {
		if (isolatedDir) {
			try {
				const fs = await import('fs');
				fs.rmSync(isolatedDir, { recursive: true, force: true });
			} catch {
				// Cleanup error ignored
			}
		}
	}
}

/**
 * Resolves the python executable based on the environment (python3 in Linux sandbox, python in local Windows/macOS).
 */
function getPythonCommand(options?: CliAnythingExecOptions): string {
	return options?.sandboxService ? 'python3' : 'python';
}

/**
 * List CLIs available in the CLI-Anything Hub.
 */
export async function listHubClis(options?: CliAnythingExecOptions): Promise<CliAnythingResponse> {
	const python = getPythonCommand(options);
	return executeCliAnything(python, ['-m', 'cli_hub.cli', 'list'], options);
}

/**
 * Search the CLI-Anything Hub for tools matching a query.
 */
export async function searchHubClis(
	query: string,
	options?: CliAnythingExecOptions,
): Promise<CliAnythingResponse> {
	if (!validateSafeArguments([query])) {
		return {
			success: false,
			command: 'search',
			args: [query],
			error: 'Query contains disallowed characters.',
			exitCode: 1,
			durationMs: 0,
			executorType: 'local-isolated',
		};
	}
	const python = getPythonCommand(options);
	return executeCliAnything(python, ['-m', 'cli_hub.cli', 'search', query], options);
}

/**
 * Get detailed information about an approved CLI-Anything tool.
 */
export async function getHubCliInfo(
	name: string,
	options?: CliAnythingExecOptions,
): Promise<CliAnythingResponse> {
	if (!validateHarness(name)) {
		return {
			success: false,
			command: 'info',
			args: [name],
			error: `CLI "${name}" is not in the approved CLI-Anything allowlist.`,
			exitCode: 1,
			durationMs: 0,
			executorType: 'local-isolated',
		};
	}
	const python = getPythonCommand(options);
	return executeCliAnything(python, ['-m', 'cli_hub.cli', 'info', name], options);
}

/**
 * Install an approved CLI from the CLI-Anything Hub.
 */
export async function installHubCli(
	name: string,
	options?: CliAnythingExecOptions,
): Promise<CliAnythingResponse> {
	if (!validateHarness(name)) {
		return {
			success: false,
			command: 'install',
			args: [name],
			error: `Installation of "${name}" rejected: package is not in the approved CLI-Anything allowlist.`,
			exitCode: 1,
			durationMs: 0,
			executorType: 'local-isolated',
		};
	}
	const python = getPythonCommand(options);
	return executeCliAnything(python, ['-m', 'cli_hub.cli', 'install', name], {
		...options,
		timeoutMs: options?.timeoutMs ?? 60000,
	});
}

/**
 * Run an approved CLI-Anything harness with structured JSON output.
 */
export async function runHarness(
	entryPoint: string,
	subcommands: string[],
	options?: {
		projectPath?: string;
		cwd?: string;
		timeoutMs?: number;
		dryRun?: boolean;
		sandboxService?: BaseSandboxService;
		sandboxInstanceId?: string;
	},
): Promise<CliAnythingResponse> {
	if (!validateHarness(entryPoint)) {
		return {
			success: false,
			command: entryPoint,
			args: subcommands,
			error: `Execution of "${entryPoint}" rejected: package is not in the approved CLI-Anything allowlist.`,
			exitCode: 1,
			durationMs: 0,
			executorType: 'local-isolated',
		};
	}

	const args: string[] = ['--json'];

	if (options?.dryRun) {
		args.push('--dry-run');
	}

	if (options?.projectPath) {
		if (!validateSafeArguments([options.projectPath])) {
			return {
				success: false,
				command: entryPoint,
				args: subcommands,
				error: 'Project path contains disallowed shell characters.',
				exitCode: 1,
				durationMs: 0,
				executorType: 'local-isolated',
			};
		}
		args.push('--project', options.projectPath);
	}

	args.push(...subcommands);

	return executeCliAnything(entryPoint, args, {
		cwd: options?.cwd,
		timeoutMs: options?.timeoutMs,
		sandboxService: options?.sandboxService,
		sandboxInstanceId: options?.sandboxInstanceId,
	});
}
