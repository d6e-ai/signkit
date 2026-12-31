import { describe, expect, it, vi } from 'vitest';
import {
	InvalidIssueCommandError,
	type EnvelopeIssueApplicationPort,
	type IssueEnvelopeResult
} from '$lib/application/envelopes/issue';
import { createEnvelopeIssueHandler } from './envelope-issue';
import { instanceScopedLocals } from './http-handler-test-support';

const ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000001';
const ISSUE_AUDIT_ID: string = '01960000-0000-7000-8000-000000000010';
const COMPLETED_AUDIT_ID: string = '01960000-0000-7000-8000-000000000011';

function apiKeyLocals(
	scopes: readonly ('envelopes:read' | 'drafts:write' | 'envelopes:send')[]
): App.Locals {
	return {
		principal: null,
		instanceMembership: null,
		bootstrapped: true,
		identityState: 'anonymous',
		accessTokenAuthentication: { state: 'absent' },
		apiKeyAuthentication: {
			state: 'authenticated',
			principal: {
				apiKeyId: '01920000-0000-7000-8000-000000000099',
				ownerUserId: 'user-owner',
				ownerRole: 'owner',
				scopes: [...scopes]
			}
		}
	} as unknown as App.Locals;
}

function makeEvent(
	body: unknown,
	options: {
		locals?: App.Locals;
		idempotencyKey?: string | null;
		contentType?: string | null;
	} = {}
): Parameters<ReturnType<typeof createEnvelopeIssueHandler>>[0] {
	const headers = new Headers();
	if (options.contentType !== null) {
		headers.set('content-type', options.contentType ?? 'application/json');
	}
	if (options.idempotencyKey !== null) {
		headers.set('idempotency-key', options.idempotencyKey ?? 'issue-key-1');
	}
	return {
		locals: options.locals ?? apiKeyLocals(['envelopes:send']),
		params: { envelopeId: ENVELOPE_ID },
		platform: undefined,
		request: new Request(`https://signkit.example/api/v1/envelopes/${ENVELOPE_ID}/issue`, {
			method: 'POST',
			headers,
			body: typeof body === 'string' ? body : JSON.stringify(body)
		}),
		url: new URL(`https://signkit.example/api/v1/envelopes/${ENVELOPE_ID}/issue`)
	} as unknown as Parameters<ReturnType<typeof createEnvelopeIssueHandler>>[0];
}

describe('createEnvelopeIssueHandler', () => {
	it('enforces envelopes:send scope for API keys', async () => {
		const issue = vi.fn();
		const handler = createEnvelopeIssueHandler(() => ({ issue }));
		const response = await handler(
			makeEvent(
				{ expectedGeneration: 1 },
				{ locals: apiKeyLocals(['envelopes:read', 'drafts:write']) }
			)
		);
		expect(response.status).toBe(403);
		expect(issue).not.toHaveBeenCalled();
	});

	it('returns 200 with { issued } and sets Idempotency-Replayed on replay', async () => {
		const publishedResult: IssueEnvelopeResult = {
			outcome: 'published',
			result: {
				envelopeId: ENVELOPE_ID,
				status: 'completed',
				generation: 1,
				commitSha: 'a'.repeat(40),
				documentSetHash: 'b'.repeat(64),
				recipients: [],
				completedAt: '2026-12-31T10:00:00.000Z',
				issueAuditEventId: ISSUE_AUDIT_ID,
				completedAuditEventId: COMPLETED_AUDIT_ID
			}
		};
		const issue = vi
			.fn<EnvelopeIssueApplicationPort['issue']>()
			.mockResolvedValueOnce(publishedResult)
			.mockResolvedValueOnce({ outcome: 'replayed', result: publishedResult.result });
		const handler = createEnvelopeIssueHandler(() => ({ issue }));

		const first = await handler(makeEvent({ expectedGeneration: 1 }));
		expect(first.status).toBe(200);
		expect(first.headers.get('cache-control')).toBe('no-store');
		expect(first.headers.get('idempotency-replayed')).toBeNull();
		expect(await first.json()).toEqual({ issued: publishedResult.result });

		const second = await handler(makeEvent({ expectedGeneration: 1 }));
		expect(second.status).toBe(200);
		expect(second.headers.get('idempotency-replayed')).toBe('true');
	});

	it('rejects non-cc roles and missing Idempotency-Key', async () => {
		const issue = vi.fn();
		const handler = createEnvelopeIssueHandler(() => ({ issue }));

		const missingKey = await handler(
			makeEvent({ expectedGeneration: 1 }, { idempotencyKey: null })
		);
		expect(missingKey.status).toBe(400);

		const badRole = await handler(
			makeEvent({
				expectedGeneration: 1,
				recipients: [{ email: 's@example.com', name: 'S', role: 'signer', locale: 'en' }]
			})
		);
		expect(badRole.status).toBe(400);

		const duplicateEmails = await handler(
			makeEvent({
				expectedGeneration: 1,
				recipients: [
					{ email: 'notify@example.com', name: 'First', role: 'cc', locale: 'en' },
					{ email: 'NOTIFY@example.com', name: 'Second', role: 'cc', locale: 'ja' }
				]
			})
		);
		expect(duplicateEmails.status).toBe(400);
		const duplicateBody = (await duplicateEmails.json()) as {
			type: string;
			errors?: Array<{ path: string; message: string }>;
		};
		expect(duplicateBody.type).toBe('urn:signkit:problem:validation-error');
		expect(duplicateBody.errors).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					path: 'recipients.1.email',
					message: 'Recipient email addresses must be unique within an envelope.'
				})
			])
		);
		expect(issue).not.toHaveBeenCalled();
	});

	it.each([
		['not_found', 404],
		['immutable', 409],
		['empty_draft', 409],
		['generation_conflict', 409],
		['fields_present', 409],
		['idempotency_conflict', 409],
		['audit_conflict', 409],
		['send_budget_exceeded', 400],
		['document_render_failed', 503],
		['integrity_error', 503]
	] as const)('maps %s to HTTP %d problem+json', async (outcome, expectedStatus) => {
		const handler = createEnvelopeIssueHandler(() => ({
			issue: async () => ({ outcome })
		}));
		const response = await handler(makeEvent({ expectedGeneration: 1 }));
		expect(response.status).toBe(expectedStatus);
		expect(response.headers.get('content-type')).toContain('application/problem+json');
	});

	it('supports human session authentication and normalizes omitted vs empty recipients', async () => {
		const issue = vi.fn<EnvelopeIssueApplicationPort['issue']>(async () => ({
			outcome: 'published',
			result: {
				envelopeId: ENVELOPE_ID,
				status: 'completed',
				generation: 1,
				commitSha: 'a'.repeat(40),
				documentSetHash: 'b'.repeat(64),
				recipients: [],
				completedAt: '2026-12-31T10:00:00.000Z',
				issueAuditEventId: ISSUE_AUDIT_ID,
				completedAuditEventId: COMPLETED_AUDIT_ID
			}
		}));
		const handler = createEnvelopeIssueHandler(() => ({ issue }));
		const sessionLocals = instanceScopedLocals('active');

		const resOmitted = await handler(
			makeEvent({ expectedGeneration: 1 }, { locals: sessionLocals })
		);
		const resEmpty = await handler(
			makeEvent({ expectedGeneration: 1, recipients: [] }, { locals: sessionLocals })
		);
		expect(resOmitted.status).toBe(200);
		expect(resEmpty.status).toBe(200);
		expect(issue).toHaveBeenNthCalledWith(
			1,
			{ id: 'user-1', createdByUserId: 'user-1', actorType: 'user' },
			ENVELOPE_ID,
			{ idempotencyKey: 'issue-key-1', expectedGeneration: 1, recipients: [] }
		);
		expect(issue).toHaveBeenNthCalledWith(
			2,
			{ id: 'user-1', createdByUserId: 'user-1', actorType: 'user' },
			ENVELOPE_ID,
			{ idempotencyKey: 'issue-key-1', expectedGeneration: 1, recipients: [] }
		);
	});

	it('returns 401, 413, 415, 429, and 400 on auth, transport, envelopeId, and domain errors', async () => {
		const issue = vi.fn<EnvelopeIssueApplicationPort['issue']>(async () => {
			throw new InvalidIssueCommandError('Domain validation rejected command');
		});
		const handler = createEnvelopeIssueHandler(() => ({ issue }));

		const anonymousLocals = {
			principal: null,
			instanceMembership: null,
			bootstrapped: true,
			identityState: 'anonymous',
			accessTokenAuthentication: { state: 'absent' },
			apiKeyAuthentication: { state: 'absent' }
		} as unknown as App.Locals;
		expect(
			(await handler(makeEvent({ expectedGeneration: 1 }, { locals: anonymousLocals }))).status
		).toBe(401);

		const rateLimitedLocals = {
			...anonymousLocals,
			apiKeyAuthentication: { state: 'rate_limited', retryAfterSeconds: 30 }
		} as unknown as App.Locals;
		expect(
			(await handler(makeEvent({ expectedGeneration: 1 }, { locals: rateLimitedLocals }))).status
		).toBe(429);

		expect(
			(await handler(makeEvent({ expectedGeneration: 1 }, { contentType: 'text/plain' }))).status
		).toBe(415);

		expect(
			(await handler(makeEvent(JSON.stringify({ expectedGeneration: 1, pad: 'x'.repeat(70_000) }))))
				.status
		).toBe(413);

		const badIdEvent = makeEvent({ expectedGeneration: 1 });
		badIdEvent.params.envelopeId = 'not-a-uuid';
		expect((await handler(badIdEvent)).status).toBe(400);

		const domainErrorResponse = await handler(makeEvent({ expectedGeneration: 1 }));
		expect(domainErrorResponse.status).toBe(400);
		expect(issue).toHaveBeenCalledTimes(1);
	});
});
