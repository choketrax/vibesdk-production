import { describe, it, expect, mock } from 'bun:test';
import { runHarness, installHubCli } from './executor';
import type { BaseSandboxService } from '../sandbox/BaseSandboxService';

describe('CLI-Anything Sandbox Routing', () => {
	it('should route execution through sandboxService when provided', async () => {
		const mockExecuteCommands = mock(async (instanceId: string, commands: string[], timeout?: number) => {
			const cmd = commands[0] || '';
			if (cmd.includes('which python3')) {
				return {
					success: true,
					results: [{ command: cmd, success: true, output: '/usr/bin/python3', exitCode: 0 }],
				};
			}
			if (cmd.includes('which cli-anything-mermaid')) {
				return {
					success: true,
					results: [{ command: cmd, success: true, output: '/usr/local/bin/cli-anything-mermaid', exitCode: 0 }],
				};
			}
			if (cmd.includes('cli-anything-mermaid')) {
				const jsonPayload = JSON.stringify({
					action: 'new_project',
					sample: 'flowchart',
					diagram: 'graph TD;\n    A-->B;',
					output_file: 'sandbox-diagram.json',
				});
				return {
					success: true,
					results: [{ command: cmd, success: true, output: jsonPayload, exitCode: 0 }],
				};
			}
			return {
				success: true,
				results: [{ command: cmd, success: true, output: '', exitCode: 0 }],
			};
		});

		const mockSandbox: Partial<BaseSandboxService> = {
			executeCommands: mockExecuteCommands as any,
		};

		const res = await runHarness('cli-anything-mermaid', ['project', 'new', '-o', 'sandbox-diagram.json'], {
			sandboxService: mockSandbox as BaseSandboxService,
			sandboxInstanceId: 'test-sandbox-instance-123',
		});

		expect(res.success).toBe(true);
		expect(res.exitCode).toBe(0);
		expect(res.data).toBeDefined();
		const data = res.data as any;
		expect(data.action).toBe('new_project');
		expect(data.sample).toBe('flowchart');

		// Verify executeCommands was called with the instanceId and command
		expect(mockExecuteCommands).toHaveBeenCalled();
		const calls = mockExecuteCommands.mock.calls;
		expect(calls.some(call => call[0] === 'test-sandbox-instance-123')).toBe(true);
	});

	it('should route installation through sandboxService when provided', async () => {
		const mockExecuteCommands = mock(async (instanceId: string, commands: string[], timeout?: number) => {
			const cmd = commands[0] || '';
			if (cmd.includes('which python3')) {
				return {
					success: true,
					results: [{ command: cmd, success: true, output: '/usr/bin/python3', exitCode: 0 }],
				};
			}
			if (cmd.includes('install')) {
				return {
					success: true,
					results: [{ command: cmd, success: true, output: 'Successfully installed cli-anything-mermaid-0.1.0', exitCode: 0 }],
				};
			}
			return {
				success: true,
				results: [{ command: cmd, success: true, output: '', exitCode: 0 }],
			};
		});

		const mockSandbox: Partial<BaseSandboxService> = {
			executeCommands: mockExecuteCommands as any,
		};

		const res = await installHubCli('mermaid', {
			sandboxService: mockSandbox as BaseSandboxService,
			sandboxInstanceId: 'test-sandbox-instance-456',
		});

		expect(res.success).toBe(true);
		expect(res.rawOutput).toContain('Successfully installed');
	});
});
