import { BaseController } from '../baseController';
import type { ApiResponse, ControllerResponse } from '../types';
import type { RouteContext } from '../../types/route-context';
import type { PlatformStatusData } from './types';

export class StatusController extends BaseController {
    static async getPlatformStatus(
        _request: Request,
        _env: Env,
        _ctx: ExecutionContext,
        context: RouteContext
    ): Promise<ControllerResponse<ApiResponse<PlatformStatusData>>> {
        const messaging = context.config.globalMessaging ?? { globalUserMessage: '', changeLogs: '' };
        const globalUserMessage = messaging.globalUserMessage ?? '';
        const changeLogs = messaging.changeLogs ?? '';

        const data: PlatformStatusData = {
            globalUserMessage,
            changeLogs,
            hasActiveMessage: globalUserMessage.trim().length > 0,
        };

        return StatusController.createSuccessResponse(data);
    }

    static async verifySandbox(
        request: Request,
        env: Env,
        _ctx: ExecutionContext,
        _context: RouteContext
    ): Promise<Response> {
        const url = new URL(request.url);
        const testTenantId = `tenant-${Date.now().toString(36)}`;
        const startTime = Date.now();

        try {
            const { getSandboxService } = await import('../../../services/sandbox/factory');
            const sandboxService = getSandboxService(testTenantId, 'verifier', env);

            // 1. Verify echo sandbox-ready
            const echoStart = Date.now();
            const echoResp = await sandboxService.executeCommands(testTenantId, ['echo sandbox-ready'], 15000);
            const echoDuration = Date.now() - echoStart;

            // 2. Prep environment (install cli-anything-hub)
            const prepStart = Date.now();
            const prepResp = await sandboxService.executeCommands(testTenantId, [
                'pip3 install --break-system-packages --quiet cli-anything-hub',
                'echo "PATH is: $PATH"',
                'find /usr /root -name "cli-anything*" 2>/dev/null || true',
            ], 60000);
            const prepDuration = Date.now() - prepStart;

            // 3. Verify python3 --version, python3 -m pip --version, and python3 -m cli_hub.cli --help
            const verifStart = Date.now();
            const verifResp = await sandboxService.executeCommands(testTenantId, [
                'python3 --version',
                'python3 -m pip --version',
                'python3 -m cli_hub.cli --help',
            ], 30000);
            const verifDuration = Date.now() - verifStart;

            // 4. Test Mermaid harness execution if requested
            let mermaidResult = null;
            let mermaidInstallResp = null;
            if (url.searchParams.get('mermaid') === 'true') {
                // Ensure git and mermaid harness are installed
                mermaidInstallResp = await sandboxService.executeCommands(testTenantId, [
                    'which git >/dev/null 2>&1 || (apt-get update -qq && apt-get install -y -qq git)',
                    'pip3 install --break-system-packages --quiet git+https://github.com/HKUDS/CLI-Anything.git#subdirectory=mermaid/agent-harness',
                    'ln -sf /usr/local/python/bin/cli-anything* /usr/local/bin/ 2>/dev/null || true',
                    'which cli-anything-mermaid || true',
                ], 90000);

                const { createCliAnythingTool } = await import('../../../agents/think/cli-anything-tool');
                const tool = createCliAnythingTool({
                    env,
                    sessionId: testTenantId,
                    agentId: testTenantId,
                    sandboxInstanceId: testTenantId,
                });

                const toolOutputStr = await (tool.execute as Function)({
                    action: 'run',
                    cli: 'cli-anything-mermaid',
                    args: ['project', 'new', '-o', 'tenant-diagram.json'],
                });

                mermaidResult = JSON.parse(toolOutputStr);
            }

            return new Response(JSON.stringify({
                success: true,
                tenantId: testTenantId,
                totalDurationMs: Date.now() - startTime,
                step7_echo: {
                    durationMs: echoDuration,
                    ...echoResp,
                },
                step8_prep: {
                    durationMs: prepDuration,
                    ...prepResp,
                },
                step8_verification: {
                    durationMs: verifDuration,
                    ...verifResp,
                },
                step9_install: mermaidInstallResp,
                step9_mermaid: mermaidResult,
            }, null, 2), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        } catch (err) {
            return new Response(JSON.stringify({
                success: false,
                tenantId: testTenantId,
                totalDurationMs: Date.now() - startTime,
                error: err instanceof Error ? err.message : String(err),
            }, null, 2), {
                status: 500,
                headers: { 'Content-Type': 'application/json' },
            });
        }
    }
}
