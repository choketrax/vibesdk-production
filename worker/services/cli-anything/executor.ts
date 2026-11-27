import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export interface CliAnythingExecOptions {
	cwd?: string;
	timeoutMs?: number;
	env?: Record<string, string>;
	dryRun?: boolean;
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
}

export interface HubCliEntry {
	name: string;
	display_name: string;
	version?: string;
	description?: string;
	category?: string;
	entry_point?: string;
	status?: string;
	install_cmd?: string;
}

/**
 * Execute a CLI-Anything command inside an isolated environment.
 * If options.cwd is not specified, a dedicated temporary execution directory
 * is created and automatically cleaned up upon completion.
 */
export async function executeCliAnything(
	command: string,
	args: string[] = [],
	options: CliAnythingExecOptions = {},
): Promise<CliAnythingResponse> {
	const startTime = Date.now();
	const timeoutMs = options.timeoutMs ?? 30000;

	let isolatedDir: string | null = null;
	const workingDir = options.cwd ?? (() => {
		isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibesdk-cli-anything-'));
		return isolatedDir;
	})();

	try {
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

		// Attempt to parse stdout as JSON if possible
		if (result.stdout) {
			try {
				parsedData = JSON.parse(result.stdout);
			} catch {
				// Non-JSON or hybrid text output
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
		};
	} finally {
		if (isolatedDir) {
			try {
				fs.rmSync(isolatedDir, { recursive: true, force: true });
			} catch {
				// Ignore cleanup errors
			}
		}
	}
}

/**
 * List CLIs available in the CLI-Anything Hub.
 */
export async function listHubClis(options?: CliAnythingExecOptions): Promise<CliAnythingResponse> {
	return executeCliAnything('python', ['-m', 'cli_hub.cli', 'list'], options);
}

/**
 * Search the CLI-Anything Hub for tools matching a query.
 */
export async function searchHubClis(
	query: string,
	options?: CliAnythingExecOptions,
): Promise<CliAnythingResponse> {
	return executeCliAnything('python', ['-m', 'cli_hub.cli', 'search', query], options);
}

/**
 * Get detailed information about a CLI-Anything tool.
 */
export async function getHubCliInfo(
	name: string,
	options?: CliAnythingExecOptions,
): Promise<CliAnythingResponse> {
	return executeCliAnything('python', ['-m', 'cli_hub.cli', 'info', name], options);
}

/**
 * Install a CLI from the CLI-Anything Hub.
 */
export async function installHubCli(
	name: string,
	options?: CliAnythingExecOptions,
): Promise<CliAnythingResponse> {
	return executeCliAnything('python', ['-m', 'cli_hub.cli', 'install', name], {
		...options,
		timeoutMs: options?.timeoutMs ?? 120000, // installs can take longer
	});
}

/**
 * Run an installed CLI-Anything harness with structured JSON output.
 */
export async function runHarness(
	entryPoint: string,
	subcommands: string[],
	options?: {
		projectPath?: string;
		cwd?: string;
		timeoutMs?: number;
		dryRun?: boolean;
	},
): Promise<CliAnythingResponse> {
	const args: string[] = ['--json'];

	if (options?.dryRun) {
		args.push('--dry-run');
	}

	if (options?.projectPath) {
		args.push('--project', options.projectPath);
	}

	args.push(...subcommands);

	// Try direct entryPoint first (e.g. cli-anything-mermaid)
	return executeCliAnything(entryPoint, args, {
		cwd: options?.cwd,
		timeoutMs: options?.timeoutMs,
	});
}
