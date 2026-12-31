import { describe, expect, it } from 'vitest';
import { hashAuditEventV3, sha256TextHex } from '$lib/domain/audit';
import {
	buildCompletionManifest,
	canonicalManifestJson,
	CompletionArtifactIntegrityError,
	type BuildCompletionManifestInput
} from './completion-manifest';
import { COMPLETION_PDF_MANIFEST_SCHEMA } from './completion-pdf';
import {
	issuePdfSealAuthorization,
	type TrustedPdfSealCompletion
} from '$lib/application/pdf-seals/pdf-seal-authorization-issuer';
import type { CompletionEvidenceAuditEvent } from '$lib/ports/completion-artifact-store';

const ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000201';
const COMMIT_SHA: string = '0123456789abcdef0123456789abcdef01234567';
const ARCHIVE_SHA: string = 'a'.repeat(64);
const DOC_SET_HASH: string = 'b'.repeat(64);
const DOC_SHA: string = 'c'.repeat(64);
const DOC_ID: string = '01950000-0000-7000-8000-000000000001';
const CC_ID: string = '01930000-0000-7000-8000-000000000001';
const AGENT_ID: string = '01920000-0000-7000-8000-000000000099';
const ISSUE_EVENT_ID: string = '01960000-0000-7000-8000-000000000203';
const COMPLETED_EVENT_ID: string = '01960000-0000-7000-8000-000000000204';

async function buildIssuedChain(
	options: {
		ccRecipients?: readonly { id: string; role: 'cc'; routingOrder: 1 }[];
		completedActorType?: 'user' | 'agent' | 'recipient';
		completedActorId?: string;
	} = {}
): Promise<CompletionEvidenceAuditEvent[]> {
	const ccRecipients = options.ccRecipients ?? [];
	const t1: string = '2026-12-31T00:00:00.000Z';
	const t2: string = '2026-12-31T00:01:00.000Z';
	const t3: string = '2026-12-31T00:02:00.000Z';

	const p1 = { title: 'Certificate' };
	const h1 = await hashAuditEventV3(
		{
			sequence: 1,
			eventType: 'envelope.created',
			actorType: 'agent',
			actorId: AGENT_ID,
			occurredAt: t1,
			payload: p1,
			previousHash: null
		},
		{ envelopeId: ENVELOPE_ID }
	);

	const p2 = { commitSha: COMMIT_SHA, generation: 1 };
	const h2 = await hashAuditEventV3(
		{
			sequence: 2,
			eventType: 'draft.revision_created',
			actorType: 'agent',
			actorId: AGENT_ID,
			occurredAt: t2,
			payload: p2,
			previousHash: h1
		},
		{ envelopeId: ENVELOPE_ID }
	);

	const p3 = {
		commitSha: COMMIT_SHA,
		generation: 1,
		recipients: ccRecipients,
		documentSetHash: DOC_SET_HASH,
		documentCount: 1,
		documents: [{ id: DOC_ID, sha256: DOC_SHA, byteSize: 1024, pageCount: 1 }]
	};
	const h3 = await hashAuditEventV3(
		{
			sequence: 3,
			eventType: 'envelope.issued',
			actorType: 'agent',
			actorId: AGENT_ID,
			occurredAt: t3,
			payload: p3,
			previousHash: h2
		},
		{ envelopeId: ENVELOPE_ID }
	);

	const p4 = {
		completedAt: t3,
		issueAuditEventId: ISSUE_EVENT_ID,
		sentCommitSha: COMMIT_SHA
	};
	const completedActorType = options.completedActorType ?? 'agent';
	const completedActorId = options.completedActorId ?? AGENT_ID;
	const h4 = await hashAuditEventV3(
		{
			sequence: 4,
			eventType: 'envelope.completed',
			actorType: completedActorType,
			actorId: completedActorId,
			occurredAt: t3,
			payload: p4,
			previousHash: h3
		},
		{ envelopeId: ENVELOPE_ID }
	);

	return [
		{
			id: '01960000-0000-7000-8000-000000000201',
			sequence: 1,
			eventType: 'envelope.created',
			actorType: 'agent',
			actorId: AGENT_ID,
			payloadJson: JSON.stringify(p1),
			previousHash: null,
			eventHash: h1,
			occurredAt: t1,
			hashVersion: 3
		},
		{
			id: '01960000-0000-7000-8000-000000000202',
			sequence: 2,
			eventType: 'draft.revision_created',
			actorType: 'agent',
			actorId: AGENT_ID,
			payloadJson: JSON.stringify(p2),
			previousHash: h1,
			eventHash: h2,
			occurredAt: t2,
			hashVersion: 3
		},
		{
			id: ISSUE_EVENT_ID,
			sequence: 3,
			eventType: 'envelope.issued',
			actorType: 'agent',
			actorId: AGENT_ID,
			payloadJson: JSON.stringify(p3),
			previousHash: h2,
			eventHash: h3,
			occurredAt: t3,
			hashVersion: 3
		},
		{
			id: COMPLETED_EVENT_ID,
			sequence: 4,
			eventType: 'envelope.completed',
			actorType: completedActorType,
			actorId: completedActorId,
			payloadJson: JSON.stringify(p4),
			previousHash: h3,
			eventHash: h4,
			occurredAt: t3,
			hashVersion: 3
		}
	];
}

function issuedManifestInput(
	auditEvents: readonly CompletionEvidenceAuditEvent[],
	recipients: BuildCompletionManifestInput['recipients'] = []
): BuildCompletionManifestInput {
	return {
		envelopeId: ENVELOPE_ID,
		title: 'Certificate',
		sentCommitSha: COMMIT_SHA,
		draftArchiveSha256: ARCHIVE_SHA,
		fieldGeneration: 0,
		documentSetHash: DOC_SET_HASH,
		documents: [
			{
				id: DOC_ID,
				kind: 'pdf',
				position: 0,
				title: 'Certificate.pdf',
				sha256: DOC_SHA,
				byteSize: 1024,
				pageCount: 1
			}
		],
		recipients,
		fields: [],
		auditEvents
	};
}

describe('one-way issued completion evidence and PAdES authorization', () => {
	it('builds a valid completion manifest for 0-recipient and CC-only issued envelopes', async () => {
		const zeroEvents = await buildIssuedChain();
		const zeroManifest = await buildCompletionManifest(issuedManifestInput(zeroEvents));
		expect(zeroManifest.recipients).toEqual([]);
		expect(zeroManifest.fields).toEqual([]);
		expect(zeroManifest.documentSetHash).toBe(DOC_SET_HASH);
		expect(zeroManifest.signingInstructions).toBeUndefined();

		const ccEvents = await buildIssuedChain({
			ccRecipients: [{ id: CC_ID, role: 'cc', routingOrder: 1 }]
		});
		const ccManifest = await buildCompletionManifest(
			issuedManifestInput(ccEvents, [
				{
					id: CC_ID,
					role: 'cc',
					routingOrder: 1,
					status: 'pending',
					decisionEventId: null,
					decisionOccurredAt: null
				}
			])
		);
		expect(ccManifest.recipients).toHaveLength(1);
		expect(ccManifest.recipients[0].role).toBe('cc');
	});

	it('authorizes PAdES B-T instance sealing for a verified one-way issued envelope', async () => {
		const events = await buildIssuedChain();
		const input = issuedManifestInput(events);
		const manifest = await buildCompletionManifest(input);
		const manifestSha256: string = await sha256TextHex(canonicalManifestJson(manifest));
		const pdfSha256: string = 'd'.repeat(64);
		const certSha256: string = 'e'.repeat(64);
		const tsaSha256: string = 'f'.repeat(64);

		const snapshot: TrustedPdfSealCompletion = {
			completion: input,
			publishedManifestSha256: manifestSha256,
			executedPdfByteSize: 4096,
			executedPdfManifest: {
				schema: COMPLETION_PDF_MANIFEST_SCHEMA,
				artifactKind: 'executed-agreement-v1',
				envelopeId: ENVELOPE_ID,
				manifestSha256,
				pdfSha256,
				pageCount: 2,
				appendixFirstPage: 2,
				documents: [{ sha256: DOC_SHA, firstPage: 1, lastPage: 1 }],
				fields: [],
				generatedAt: '2026-12-31T00:02:30.000Z'
			}
		};

		const token = await issuePdfSealAuthorization(
			{
				envelopeId: ENVELOPE_ID,
				operationId: '01970000-0000-7000-8000-000000000001',
				requestedProfile: 'pades-b-t',
				sourceSha256: pdfSha256,
				sourceByteSize: 4096,
				signerCertificateSha256: certSha256,
				sealPolicyId: 'policy-1',
				validationPolicyId: 'val-policy-1',
				tsaPolicyId: 'tsa-policy-1',
				tsaTrustBundleSha256: tsaSha256
			},
			{
				identity: { issuer: 'https://issuer.example.com', audience: 'https://signkit.example.com' },
				policy: {
					requestedProfile: 'pades-b-t',
					signerCertificateSha256: certSha256,
					sealPolicyId: 'policy-1',
					validationPolicyId: 'val-policy-1',
					tsaPolicyId: 'tsa-policy-1',
					tsaTrustBundleSha256: tsaSha256
				},
				readTrustedCompletion: async () => snapshot,
				sign: async () => new Uint8Array(64).fill(7),
				now: () => new Date('2026-12-31T00:05:00.000Z')
			}
		);

		expect(token).not.toBeNull();
	});

	it('fails closed if an operator actor forges envelope.completed without envelope.issued', async () => {
		const t1 = '2026-12-31T00:00:00.000Z';
		const p1 = { title: 'Forged' };
		const h1 = await hashAuditEventV3(
			{
				sequence: 1,
				eventType: 'envelope.created',
				actorType: 'user',
				actorId: 'attacker',
				occurredAt: t1,
				payload: p1,
				previousHash: null
			},
			{ envelopeId: ENVELOPE_ID }
		);
		const p2 = {
			commitSha: COMMIT_SHA,
			generation: 1,
			recipients: [{ id: CC_ID, role: 'signer', routingOrder: 1 }]
		};
		const h2 = await hashAuditEventV3(
			{
				sequence: 2,
				eventType: 'envelope.ready',
				actorType: 'user',
				actorId: 'attacker',
				occurredAt: t1,
				payload: p2,
				previousHash: h1
			},
			{ envelopeId: ENVELOPE_ID }
		);
		const p3 = { completedAt: t1 };
		const h3 = await hashAuditEventV3(
			{
				sequence: 3,
				eventType: 'envelope.completed',
				actorType: 'user',
				actorId: 'attacker',
				occurredAt: t1,
				payload: p3,
				previousHash: h2
			},
			{ envelopeId: ENVELOPE_ID }
		);

		await expect(
			buildCompletionManifest(
				issuedManifestInput(
					[
						{
							id: '01960000-0000-7000-8000-000000000301',
							sequence: 1,
							eventType: 'envelope.created',
							actorType: 'user',
							actorId: 'attacker',
							payloadJson: JSON.stringify(p1),
							previousHash: null,
							eventHash: h1,
							occurredAt: t1,
							hashVersion: 3
						},
						{
							id: '01960000-0000-7000-8000-000000000302',
							sequence: 2,
							eventType: 'envelope.ready',
							actorType: 'user',
							actorId: 'attacker',
							payloadJson: JSON.stringify(p2),
							previousHash: h1,
							eventHash: h2,
							occurredAt: t1,
							hashVersion: 3
						},
						{
							id: '01960000-0000-7000-8000-000000000303',
							sequence: 3,
							eventType: 'envelope.completed',
							actorType: 'user',
							actorId: 'attacker',
							payloadJson: JSON.stringify(p3),
							previousHash: h2,
							eventHash: h3,
							occurredAt: t1,
							hashVersion: 3
						}
					],
					[
						{
							id: CC_ID,
							role: 'signer',
							routingOrder: 1,
							status: 'completed',
							decisionEventId: null,
							decisionOccurredAt: null
						}
					]
				)
			)
		).rejects.toThrow(CompletionArtifactIntegrityError);
	});

	it('fails closed when envelope.completed actor differs from envelope.issued actor', async () => {
		const tampered = await buildIssuedChain({ completedActorId: 'other-actor' });
		await expect(buildCompletionManifest(issuedManifestInput(tampered))).rejects.toThrow(
			CompletionArtifactIntegrityError
		);
	});
});
