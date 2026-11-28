import { Hono } from 'hono';
import { GitHubWebhookController } from '../controllers/githubWebhook/controller';
import { AppEnv } from '../../types/appenv';
import { adaptController } from '../honoAdapter';
import { AuthConfig, setAuthLevel } from '../../middleware/auth/routeAuth';

/**
 * Setup GitHub Webhook ingestion routes.
 * Public route verified via optional X-Hub-Signature-256 HMAC secret.
 */
export function setupGitHubWebhookRoutes(app: Hono<AppEnv>): void {
	app.post(
		'/api/webhooks/github',
		setAuthLevel(AuthConfig.public),
		adaptController(GitHubWebhookController, GitHubWebhookController.handleWebhook)
	);
}
