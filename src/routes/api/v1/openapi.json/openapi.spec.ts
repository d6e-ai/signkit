import type { RequestEvent } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { GET } from './+server';
import { openApiDocument } from '$lib/openapi/document';

function createEvent(): RequestEvent {
	return {
		request: new Request('https://signkit.example/api/v1/openapi.json'),
		url: new URL('https://signkit.example/api/v1/openapi.json')
	} as unknown as RequestEvent;
}

describe('GET /api/v1/openapi.json', () => {
	it('serves OpenAPI 3.1 for the live /api/v1 surface without secrets', async () => {
		const response = await GET(createEvent());
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');

		const document = (await response.json()) as Record<string, unknown>;
		expect(document).toEqual(openApiDocument());
		expect(document.openapi).toBe('3.1.0');
		expect((document.info as { version: string }).version).toBe('v1');

		const paths = document.paths as Record<string, unknown>;
		for (const path of [
			'/api/v1/system/capabilities',
			'/api/v1/system/maintenance/health',
			'/api/v1/openapi.json',
			'/api/v1/contacts',
			'/api/v1/contacts/search',
			'/api/v1/contacts/{contactId}',
			'/api/v1/envelopes',
			'/api/v1/envelopes/{envelopeId}/draft/commits',
			'/api/v1/envelopes/{envelopeId}/draft/docx',
			'/api/v1/envelopes/{envelopeId}/docx',
			'/api/v1/envelopes/{envelopeId}/ready',
			'/api/v1/envelopes/{envelopeId}/reopen',
			'/api/v1/envelopes/{envelopeId}/fields',
			'/api/v1/envelopes/{envelopeId}/send',
			'/api/v1/envelopes/{envelopeId}/issue',
			'/api/v1/envelopes/{envelopeId}/void',
			'/api/v1/envelopes/{envelopeId}/completion-artifact',
			'/api/v1/envelopes/{envelopeId}/completion-artifact/retry',
			'/api/v1/envelopes/{envelopeId}/evidence',
			'/api/v1/envelopes/{envelopeId}/completion-artifact/evidence',
			'/api/v1/envelopes/{envelopeId}/pdf',
			'/api/v1/envelopes/{envelopeId}/completion-artifact/pdf',
			'/api/v1/envelopes/{envelopeId}/reissue',
			'/api/v1/envelopes/{envelopeId}/recipients/{recipientId}/reissue',
			'/api/v1/signing/signature-assets',
			'/api/v1/completion-artifacts',
			'/api/v1/webhooks',
			'/api/v1/webhooks/{webhookId}/revoke',
			'/api/v1/system/webhooks/drain',
			'/api/v1/system/objects/orphan-sweep',
			'/api/v1/system/instance-display/maintain',
			'/api/v1/system/dashboard-search/backfill',
			'/api/v1/instance/invitations/{invitationId}/accept',
			'/api/v1/envelopes/{envelopeId}/revisions',
			'/api/v1/envelopes/{envelopeId}/revisions/diff',
			'/api/v1/envelopes/{envelopeId}/revisions/{revisionRef}'
		]) {
			expect(paths[path]).toBeDefined();
		}

		const components = document.components as {
			schemas: {
				ProblemDetail: { required: string[] };
				Contact: {
					required: string[];
					additionalProperties: boolean;
					properties: Record<string, unknown> & { version: { maximum: number } };
				};
			};
		};
		expect(components.schemas.ProblemDetail.required).toEqual(
			expect.arrayContaining(['type', 'title', 'status', 'detail', 'instance'])
		);
		expect(components.schemas.Contact.required).toEqual(
			expect.arrayContaining(['id', 'email', 'name', 'locale', 'version', 'createdAt', 'updatedAt'])
		);
		expect(components.schemas.Contact.additionalProperties).toBe(false);
		expect(components.schemas.Contact.properties.version.maximum).toBe(2_147_483_647);
		expect(components.schemas.Contact.properties).not.toHaveProperty('ownerUserId');
		expect(components.schemas.Contact.properties).not.toHaveProperty('organizationId');

		const health = paths['/api/v1/system/maintenance/health'] as {
			get: { security: unknown; responses: Record<string, unknown> };
		};
		expect(health.get.security).toEqual([{ DeliveryWorkerSecret: [] }]);
		const healthSchema = (document.components as { schemas: Record<string, unknown> }).schemas
			.MaintenanceHealth;
		expect(healthSchema).toMatchObject({
			additionalProperties: false,
			properties: {
				queues: {
					minItems: 8,
					maxItems: 8,
					items: {
						additionalProperties: false,
						properties: {
							queue: { enum: expect.arrayContaining(['completion_artifact_pdf_repair']) }
						}
					}
				}
			}
		});
		const send = paths['/api/v1/envelopes/{envelopeId}/send'] as { post: { description: string } };
		expect(send.post.description).toContain('urn:signkit:problem:send-completion-budget-exceeded');
		const issue = paths['/api/v1/envelopes/{envelopeId}/issue'] as {
			post: { description: string; responses: Record<string, unknown> };
		};
		expect(issue.post.responses['400']).toBeDefined();

		const serialized = JSON.stringify(document);
		expect(serialized).not.toContain('repositoryArchiveKey');
		expect(serialized).not.toContain('archiveKey');
		expect(serialized).not.toContain('DELIVERY_WORKER_SECRET');
		expect(serialized).not.toContain('skwh1_');
		expect(serialized).not.toContain('SESSION_ENCRYPTION_KEY');
		expect(serialized).not.toContain('CLOUDFLARE_EMAIL_API_TOKEN');

		const revisionHistorySchema = (
			document.components as {
				schemas: {
					DraftRevisionHistoryPage: { additionalProperties: boolean };
					DraftExactRevision: { additionalProperties: boolean };
					RevisionDiff: { additionalProperties: boolean };
				};
			}
		).schemas;
		expect(revisionHistorySchema.DraftRevisionHistoryPage.additionalProperties).toBe(false);
		expect(revisionHistorySchema.DraftExactRevision.additionalProperties).toBe(false);
		expect(revisionHistorySchema.RevisionDiff.additionalProperties).toBe(false);

		const envelopeSchema = (
			document.components as {
				schemas: {
					Envelope: { additionalProperties: boolean; properties: Record<string, unknown> };
				};
			}
		).schemas.Envelope;
		expect(envelopeSchema.additionalProperties).toBe(false);
		expect(envelopeSchema.properties).not.toHaveProperty('repositoryArchiveKey');

		const deliveryItemSchema = (
			document.components as {
				schemas: {
					EnvelopeDeliveryItem: {
						required: string[];
						additionalProperties: boolean;
						properties: Record<string, unknown>;
					};
					EnvelopeDeliveriesResponse: { additionalProperties: boolean };
				};
			}
		).schemas.EnvelopeDeliveryItem;
		expect(deliveryItemSchema.additionalProperties).toBe(false);
		expect(deliveryItemSchema.required).toEqual(
			expect.arrayContaining([
				'recipientId',
				'recipientRole',
				'routingOrder',
				'status',
				'retryable',
				'attempts',
				'availableAt',
				'deliveredAt',
				'updatedAt',
				'errorCode'
			])
		);
		const errorCodeDescription: string = (
			deliveryItemSchema.properties.errorCode as { description: string }
		).description;
		for (const code of [
			'e_quota_exceeded',
			'mail_rate_limited',
			'delivery_attempts_exhausted',
			'recipient_rejected',
			'envelope_terminal',
			'capability_superseded',
			'delivery_not_eligible'
		]) {
			expect(errorCodeDescription).toContain(code);
		}
		expect(deliveryItemSchema.properties).not.toHaveProperty('lastError');
		expect(deliveryItemSchema.properties).not.toHaveProperty('deliveryId');
		expect(
			(
				document.components as {
					schemas: { EnvelopeDeliveriesResponse: { additionalProperties: boolean } };
				}
			).schemas.EnvelopeDeliveriesResponse.additionalProperties
		).toBe(false);
	});
});
