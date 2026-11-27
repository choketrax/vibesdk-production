import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
	listHubClis,
	searchHubClis,
	getHubCliInfo,
	runHarness,
	installHubCli,
	validateHarness,
	validateSafeArguments,
} from './executor';
import { createCliAnythingTool } from '../../agents/think/cli-anything-tool';

describe('CLI-Anything Integration Service', () => {
	const tempDirs: string[] = [];

	function getTempDir(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-cli-test-'));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(() => {
		for (const d of tempDirs) {
			try {
				fs.rmSync(d, { recursive: true, force: true });
			} catch {
				// cleanup
			}
		}
		tempDirs.length = 0;
	});

	it('should validate approved packages and reject unapproved packages', () => {
		expect(validateHarness('mermaid')).toBe(true);
		expect(validateHarness('cli-anything-mermaid')).toBe(true);
		expect(validateHarness('drawio')).toBe(true);
		expect(validateHarness('blender')).toBe(true);
		expect(validateHarness('gimp')).toBe(true);

		// Unapproved packages must be rejected
		expect(validateHarness('malicious-pkg')).toBe(false);
		expect(validateHarness('curl')).toBe(false);
		expect(validateHarness('bash')).toBe(false);
	});

	it('should detect and reject shell injection metacharacters', () => {
		expect(validateSafeArguments(['project', 'new'])).toBe(true);
		expect(validateSafeArguments(['diagram.json'])).toBe(true);

		// Shell metacharacters must be blocked
		expect(validateSafeArguments(['test; rm -rf /'])).toBe(false);
		expect(validateSafeArguments(['test && whoami'])).toBe(false);
		expect(validateSafeArguments(['test | cat'])).toBe(false);
		expect(validateSafeArguments(['test `id`'])).toBe(false);
		expect(validateSafeArguments(['test $(id)'])).toBe(false);
	});

	it('should list available software harnesses from CLI-Hub', async () => {
		const result = await listHubClis();
		expect(result.success).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(result.rawOutput).toBeDefined();
		expect(result.rawOutput).toContain('mermaid');
		expect(result.rawOutput).toContain('diagrams');
	}, 30000);

	it('should search CLI-Hub for diagram-related harnesses', async () => {
		const result = await searchHubClis('diagram');
		expect(result.success).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(result.rawOutput?.toLowerCase()).toContain('mermaid');
	}, 30000);

	it('should retrieve detailed information for the mermaid harness', async () => {
		const result = await getHubCliInfo('mermaid');
		expect(result.success).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(result.rawOutput).toContain('Mermaid Live Editor');
		expect(result.rawOutput).toContain('cli-anything-mermaid');
	}, 30000);

	it('should reject unapproved package installation and execution', async () => {
		const installRes = await installHubCli('unapproved-crypto-miner');
		expect(installRes.success).toBe(false);
		expect(installRes.error).toContain('not in the approved CLI-Anything allowlist');

		const runRes = await runHarness('unapproved-binary', ['exploit']);
		expect(runRes.success).toBe(false);
		expect(runRes.error).toContain('not in the approved CLI-Anything allowlist');
	});

	it('should execute an actual software operation using cli-anything-mermaid', async () => {
		const sandboxDir = getTempDir();
		const projectFile = path.join(sandboxDir, 'test-diagram.json');

		// 1. Create a new Mermaid project using CLI-Anything
		const createResult = await runHarness(
			'cli-anything-mermaid',
			['project', 'new', '-o', projectFile],
			{ cwd: sandboxDir },
		);

		expect(createResult.success).toBe(true);
		expect(createResult.exitCode).toBe(0);
		expect(fs.existsSync(projectFile)).toBe(true);

		const createData = createResult.data as Record<string, unknown>;
		expect(createData).toBeDefined();
		expect(createData.action).toBe('new_project');
		expect(createData.sample).toBe('flowchart');

		// 2. Export shareable render URL from the created project
		const shareResult = await runHarness(
			'cli-anything-mermaid',
			['export', 'share'],
			{
				projectPath: projectFile,
				cwd: sandboxDir,
			},
		);

		expect(shareResult.success).toBe(true);
		expect(shareResult.exitCode).toBe(0);

		const shareData = shareResult.data as Record<string, unknown>;
		expect(shareData).toBeDefined();
		expect(shareData.action).toBe('share');
		expect(typeof shareData.url).toBe('string');
		expect((shareData.url as string).startsWith('https://mermaid.live/edit#pako:')).toBe(true);
	}, 30000);

	it('should execute CLI-Anything operations through the ThinkAgent tool interface', async () => {
		const sandboxDir = getTempDir();
		const tool = createCliAnythingTool({ defaultCwd: sandboxDir });

		// Test info action
		const infoOutputStr = await (tool.execute as Function)({
			action: 'info',
			cli: 'mermaid',
		});
		const infoOutput = JSON.parse(infoOutputStr);
		expect(infoOutput.success).toBe(true);
		expect(infoOutput.action).toBe('info');
		expect(infoOutput.output).toContain('Mermaid');

		// Test real execution action through agent tool
		const runOutputStr = await (tool.execute as Function)({
			action: 'run',
			cli: 'cli-anything-mermaid',
			args: ['project', 'new', '-o', 'agent-spec.json'],
		});
		const runOutput = JSON.parse(runOutputStr);
		expect(runOutput.success).toBe(true);
		expect(runOutput.action).toBe('run');
		expect(runOutput.data).toBeDefined();
		expect(runOutput.data.action).toBe('new_project');
	}, 30000);
});
