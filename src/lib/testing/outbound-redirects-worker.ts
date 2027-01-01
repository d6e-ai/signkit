import { dispatchWebhook } from '$lib/application/webhooks/webhook-service';
import { resolvePublicWebhookAddresses } from '$lib/security/webhook-url';
import { consoleInvitationNotes } from '$lib/server/console-invitation-notes';

/**
 * Worker that `outbound-redirects.spec.ts` runs in workerd: each path makes one
 * of this server's outbound requests with the shipped code and returns its result.
 */
const INVITATION_ID: string = '01900000-0000-7000-8000-000000000001';

const calls: Readonly<Record<string, () => Promise<unknown>>> = {
	'/note': () =>
		consoleInvitationNotes.note(
			{
				invitationId: INVITATION_ID,
				recipientEmail: 'invitee@example.com',
				expiresAt: '2026-09-19T12:00:00.000Z',
				inviterSubject: '0190aaaa-0000-7000-8000-000000000001',
				locale: 'ja'
			},
			{}
		),
	'/forget': () => consoleInvitationNotes.forget(INVITATION_ID, {}),
	'/webhook': () =>
		dispatchWebhook({
			url: 'https://hooks.example.com/signkit',
			secret: 'skwh1_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
			timestamp: '1789257600',
			body: '{"eventType":"envelope.completed"}',
			eventType: 'envelope.completed',
			endpointId: '01900000-0000-7000-8000-000000000401',
			auditEventId: '01900000-0000-7000-8000-000000000501'
		}),
	'/resolve': () =>
		resolvePublicWebhookAddresses('hooks.example.com').catch((error: Error): string => error.name)
};

export default {
	async fetch(request: Request): Promise<Response> {
		return Response.json(await calls[new URL(request.url).pathname]());
	}
};
