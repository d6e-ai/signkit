import { describe, expect, it } from 'vitest';
import { parseAllowOneWayIssuance } from '../../../../tools/pdf-seal-authority/cloudflare/issuer';
import { sentPdfObjectKey } from '$lib/application/documents/sent-document-pdf';
import { hashAuditEventV3, sha256TextHex } from '$lib/domain/audit';
import { documentSetHash, type DocumentSetManifest } from '$lib/domain/document-set';
import { InMemoryObjectStore } from '$lib/ports/object-store-test-support';
import {
	buildCompletionManifest,
	canonicalManifestJson,
	CompletionArtifactIntegrityError,
	type BuildCompletionManifestInput
} from './completion-manifest';
import { COMPLETION_PDF_MANIFEST_SCHEMA } from './completion-pdf';
import { ExecutedPdfIntegrityError } from './executed-pdf';
import {
	attestExecutedAgreementSources,
	type AssembleExecutedAgreementInput
} from './executed-pdf-assembly';
import {
	issuePdfSealAuthorization,
	type TrustedPdfSealCompletion
} from '$lib/application/pdf-seals/pdf-seal-authorization-issuer';
import type { CompletionEvidenceAuditEvent } from '$lib/ports/completion-artifact-store';

const ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000201';
const COMMIT_SHA: string = '0123456789abcdef0123456789abcdef01234567';
const ARCHIVE_SHA: string = 'a'.repeat(64);
const DOC_SHA: string = 'c'.repeat(64);
const DOC_ID: string = '01950000-0000-7000-8000-000000000001';
const CC_ID: string = '01930000-0000-7000-8000-000000000001';
const SIGNER_ID: string = '01930000-0000-7000-8000-000000000002';
const FIELD_ID: string = '01940000-0000-7000-8000-000000000001';
const AGENT_ID: string = '01920000-0000-7000-8000-000000000099';
const READY_EVENT_ID: string = '01960000-0000-7000-8000-000000000210';
const FIELDS_EVENT_ID: string = '01960000-0000-7000-8000-000000000211';
const REOPEN_EVENT_ID: string = '01960000-0000-7000-8000-000000000212';
const ISSUE_EVENT_ID: string = '01960000-0000-7000-8000-000000000203';
const COMPLETED_EVENT_ID: string = '01960000-0000-7000-8000-000000000204';

const PDF_DOCUMENT_SET: DocumentSetManifest = {
	schema: 'signkit-document-set-v1',
	documents: [
		{
			id: DOC_ID,
			position: 0,
			kind: 'pdf',
			title: 'Certificate.pdf',
			sha256: DOC_SHA,
			byteSize: 1024,
			pageCount: 1,
			pageWidth: 595.28,
			pageHeight: 841.89
		}
	]
};

interface ChainedEventSpec {
	id: string;
	eventType: string;
	actorType: 'user' | 'agent' | 'recipient' | 'system';
	actorId: string;
	occurredAt: string;
	payload: Record<string, unknown>;
}

async function buildChain(
	specs: readonly ChainedEventSpec[]
): Promise<CompletionEvidenceAuditEvent[]> {
	const events: CompletionEvidenceAuditEvent[] = [];
	let previousHash: string | null = null;
	for (let index: number = 0; index < specs.length; index += 1) {
		const spec: ChainedEventSpec = specs[index];
		const sequence: number = index + 1;
		const eventHash: string = await hashAuditEventV3(
			{
				sequence,
				eventType: spec.eventType,
				actorType: spec.actorType,
				actorId: spec.actorId,
				occurredAt: spec.occurredAt,
				payload: spec.payload,
				previousHash
			},
			{ envelopeId: ENVELOPE_ID }
		);
		events.push({
			id: spec.id,
			sequence,
			eventType: spec.eventType,
			actorType: spec.actorType,
			actorId: spec.actorId,
			payloadJson: JSON.stringify(spec.payload),
			previousHash,
			eventHash,
			occurredAt: spec.occurredAt,
			hashVersion: 3
		});
		previousHash = eventHash;
	}
	return events;
}

async function buildIssuedChain(
	options: {
		ccRecipients?: readonly { id: string; role: 'cc'; routingOrder: 1 }[];
		completedActorType?: 'user' | 'agent' | 'recipient';
		completedActorId?: string;
		completedOccurredAt?: string;
		preIssueEvents?: readonly ChainedEventSpec[];
	} = {}
): Promise<{ events: CompletionEvidenceAuditEvent[]; docSetHash: string }> {
	const docSetHash: string = await documentSetHash(PDF_DOCUMENT_SET);
	const ccRecipients = options.ccRecipients ?? [];
	const t1: string = '2026-12-31T00:00:00.000Z';
	const t2: string = '2026-12-31T00:01:00.000Z';
	const t3: string = '2026-12-31T00:02:00.000Z';

	const specs: ChainedEventSpec[] = [
		{
			id: '01960000-0000-7000-8000-000000000201',
			eventType: 'envelope.created',
			actorType: 'agent',
			actorId: AGENT_ID,
			occurredAt: t1,
			payload: { title: 'Certificate' }
		},
		{
			id: '01960000-0000-7000-8000-000000000202',
			eventType: 'draft.revision_created',
			actorType: 'agent',
			actorId: AGENT_ID,
			occurredAt: t2,
			payload: { commitSha: COMMIT_SHA, generation: 1 }
		},
		...(options.preIssueEvents ?? []),
		{
			id: ISSUE_EVENT_ID,
			eventType: 'envelope.issued',
			actorType: 'agent',
			actorId: AGENT_ID,
			occurredAt: t3,
			payload: {
				commitSha: COMMIT_SHA,
				generation: 1,
				recipients: ccRecipients,
				documentSetHash: docSetHash,
				documentCount: 1,
				documents: [{ id: DOC_ID, sha256: DOC_SHA, byteSize: 1024, pageCount: 1 }]
			}
		},
		{
			id: COMPLETED_EVENT_ID,
			eventType: 'envelope.completed',
			actorType: options.completedActorType ?? 'agent',
			actorId: options.completedActorId ?? AGENT_ID,
			occurredAt: options.completedOccurredAt ?? t3,
			payload: {
				completedAt: options.completedOccurredAt ?? t3,
				issueAuditEventId: ISSUE_EVENT_ID,
				sentCommitSha: COMMIT_SHA
			}
		}
	];
	return { events: await buildChain(specs), docSetHash };
}

function issuedManifestInput(
	auditEvents: readonly CompletionEvidenceAuditEvent[],
	docSetHash: string,
	options: {
		recipients?: BuildCompletionManifestInput['recipients'];
		fieldGeneration?: number;
	} = {}
): BuildCompletionManifestInput {
	return {
		envelopeId: ENVELOPE_ID,
		title: 'Certificate',
		sentCommitSha: COMMIT_SHA,
		draftArchiveSha256: ARCHIVE_SHA,
		fieldGeneration: options.fieldGeneration ?? 0,
		documentSetHash: docSetHash,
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
		recipients: options.recipients ?? [],
		fields: [],
		auditEvents
	};
}

function executedAgreementInput(
	auditEvents: readonly CompletionEvidenceAuditEvent[],
	docSetHash: string,
	fieldGeneration: number = 0
): AssembleExecutedAgreementInput {
	return {
		objects: new InMemoryObjectStore(),
		envelopeId: ENVELOPE_ID,
		sentCommitSha: COMMIT_SHA,
		documentSet: PDF_DOCUMENT_SET,
		sentDocumentSet: {
			envelopeId: ENVELOPE_ID,
			commitSha: COMMIT_SHA,
			documentSetHash: docSetHash,
			documentCount: 1,
			createdAt: '2026-12-31T00:02:00.000Z',
			documents: [
				{
					envelopeId: ENVELOPE_ID,
					commitSha: COMMIT_SHA,
					documentId: DOC_ID,
					position: 0,
					kind: 'pdf',
					title: 'Certificate.pdf',
					objectKey: sentPdfObjectKey(ENVELOPE_ID, DOC_SHA),
					sha256: DOC_SHA,
					byteSize: 1024,
					pageCount: 1,
					pageWidth: 595.28,
					pageHeight: 841.89,
					createdAt: '2026-12-31T00:02:00.000Z'
				}
			]
		},
		auditEvents,
		fieldGeneration,
		fields: [],
		fieldGeometry: [],
		appendixPdfBytes: new Uint8Array()
	};
}

describe('one-way issued completion evidence and PAdES authorization', () => {
	it('builds a valid completion manifest and attests executed PDF sources for 0-recipient and CC-only issued envelopes', async () => {
		const { events: zeroEvents, docSetHash } = await buildIssuedChain();
		const zeroManifest = await buildCompletionManifest(issuedManifestInput(zeroEvents, docSetHash));
		expect(zeroManifest.recipients).toEqual([]);
		expect(zeroManifest.fields).toEqual([]);
		expect(zeroManifest.documentSetHash).toBe(docSetHash);
		expect(zeroManifest.signingInstructions).toBeUndefined();
		await expect(
			attestExecutedAgreementSources(executedAgreementInput(zeroEvents, docSetHash))
		).resolves.toBeUndefined();

		const { events: ccEvents } = await buildIssuedChain({
			ccRecipients: [{ id: CC_ID, role: 'cc', routingOrder: 1 }]
		});
		const ccManifest = await buildCompletionManifest(
			issuedManifestInput(ccEvents, docSetHash, {
				recipients: [
					{
						id: CC_ID,
						role: 'cc',
						routingOrder: 1,
						status: 'pending',
						decisionEventId: null,
						decisionOccurredAt: null
					}
				]
			})
		);
		expect(ccManifest.recipients).toHaveLength(1);
		expect(ccManifest.recipients[0].role).toBe('cc');
	});

	it('accepts draft -> ready -> fields_placed -> reopen -> issue with realistic fieldGeneration 2, and draft -> ready -> reopen -> revision 2 -> issue', async () => {
		const { events, docSetHash } = await buildIssuedChain({
			preIssueEvents: [
				{
					id: READY_EVENT_ID,
					eventType: 'envelope.ready',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:10.000Z',
					payload: {
						commitSha: COMMIT_SHA,
						generation: 1,
						recipients: [{ id: SIGNER_ID, role: 'signer', routingOrder: 1 }]
					}
				},
				{
					id: FIELDS_EVENT_ID,
					eventType: 'envelope.fields_placed',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:20.000Z',
					payload: {
						commitSha: COMMIT_SHA,
						generation: 1,
						fieldGeneration: 1,
						fields: [
							{
								id: FIELD_ID,
								recipientId: SIGNER_ID,
								documentId: DOC_ID,
								documentPath: null,
								fieldType: 'signature',
								required: true,
								position: 0,
								geometry: { page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.05 }
							}
						]
					}
				},
				{
					id: REOPEN_EVENT_ID,
					eventType: 'envelope.reopened',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:30.000Z',
					payload: {
						readyAuditEventId: READY_EVENT_ID,
						commitSha: COMMIT_SHA,
						generation: 1,
						fieldGeneration: 2
					}
				}
			]
		});

		const manifest = await buildCompletionManifest(
			issuedManifestInput(events, docSetHash, { fieldGeneration: 2 })
		);
		expect(manifest.fields).toEqual([]);
		await expect(
			attestExecutedAgreementSources(executedAgreementInput(events, docSetHash, 2))
		).resolves.toBeUndefined();

		// Reopen then commit revision 2 before issuing revision 2
		const commitSha2: string = 'fedcba9876543210fedcba9876543210fedcba98';
		const rev2Events = await buildChain([
			{
				id: '01960000-0000-7000-8000-000000000601',
				eventType: 'envelope.created',
				actorType: 'agent',
				actorId: AGENT_ID,
				occurredAt: '2026-12-31T00:00:00.000Z',
				payload: { title: 'Certificate' }
			},
			{
				id: '01960000-0000-7000-8000-000000000602',
				eventType: 'draft.revision_created',
				actorType: 'agent',
				actorId: AGENT_ID,
				occurredAt: '2026-12-31T00:01:00.000Z',
				payload: { commitSha: COMMIT_SHA, generation: 1 }
			},
			{
				id: READY_EVENT_ID,
				eventType: 'envelope.ready',
				actorType: 'agent',
				actorId: AGENT_ID,
				occurredAt: '2026-12-31T00:01:10.000Z',
				payload: {
					commitSha: COMMIT_SHA,
					generation: 1,
					recipients: [{ id: SIGNER_ID, role: 'signer', routingOrder: 1 }]
				}
			},
			{
				id: REOPEN_EVENT_ID,
				eventType: 'envelope.reopened',
				actorType: 'agent',
				actorId: AGENT_ID,
				occurredAt: '2026-12-31T00:01:20.000Z',
				payload: {
					readyAuditEventId: READY_EVENT_ID,
					commitSha: COMMIT_SHA,
					generation: 1,
					fieldGeneration: 1
				}
			},
			{
				id: '01960000-0000-7000-8000-000000000605',
				eventType: 'draft.revision_created',
				actorType: 'agent',
				actorId: AGENT_ID,
				occurredAt: '2026-12-31T00:01:30.000Z',
				payload: { commitSha: commitSha2, generation: 2 }
			},
			{
				id: ISSUE_EVENT_ID,
				eventType: 'envelope.issued',
				actorType: 'agent',
				actorId: AGENT_ID,
				occurredAt: '2026-12-31T00:02:00.000Z',
				payload: {
					commitSha: commitSha2,
					generation: 2,
					recipients: [],
					documentSetHash: docSetHash,
					documentCount: 1,
					documents: [{ id: DOC_ID, sha256: DOC_SHA, byteSize: 1024, pageCount: 1 }]
				}
			},
			{
				id: COMPLETED_EVENT_ID,
				eventType: 'envelope.completed',
				actorType: 'agent',
				actorId: AGENT_ID,
				occurredAt: '2026-12-31T00:02:00.000Z',
				payload: {
					completedAt: '2026-12-31T00:02:00.000Z',
					issueAuditEventId: ISSUE_EVENT_ID,
					sentCommitSha: commitSha2
				}
			}
		]);
		const rev2ManifestInput: BuildCompletionManifestInput = {
			...issuedManifestInput(rev2Events, docSetHash, { fieldGeneration: 1 }),
			sentCommitSha: commitSha2
		};
		await expect(buildCompletionManifest(rev2ManifestInput)).resolves.toBeDefined();
		const rev2Exec = executedAgreementInput(rev2Events, docSetHash, 1);
		rev2Exec.sentCommitSha = commitSha2;
		rev2Exec.sentDocumentSet = {
			...rev2Exec.sentDocumentSet,
			commitSha: commitSha2,
			documents: rev2Exec.sentDocumentSet.documents.map((doc) => ({
				...doc,
				commitSha: commitSha2
			}))
		};
		await expect(attestExecutedAgreementSources(rev2Exec)).resolves.toBeUndefined();
	});

	it('requires explicit policy opt-in (allowOneWayIssuance) for PAdES B-T instance sealing', async () => {
		const { events, docSetHash } = await buildIssuedChain();
		const input = issuedManifestInput(events, docSetHash);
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

		const sealRequest = {
			envelopeId: ENVELOPE_ID,
			operationId: '01970000-0000-7000-8000-000000000001',
			requestedProfile: 'pades-b-t' as const,
			sourceSha256: pdfSha256,
			sourceByteSize: 4096,
			signerCertificateSha256: certSha256,
			sealPolicyId: 'policy-1',
			validationPolicyId: 'val-policy-1',
			tsaPolicyId: 'tsa-policy-1',
			tsaTrustBundleSha256: tsaSha256
		};
		const basePolicy = {
			requestedProfile: 'pades-b-t' as const,
			signerCertificateSha256: certSha256,
			sealPolicyId: 'policy-1',
			validationPolicyId: 'val-policy-1',
			tsaPolicyId: 'tsa-policy-1',
			tsaTrustBundleSha256: tsaSha256
		};

		// Default policy fails closed for one-way issued envelopes.
		const denied = await issuePdfSealAuthorization(sealRequest, {
			identity: { issuer: 'https://issuer.example.com', audience: 'https://signkit.example.com' },
			policy: basePolicy,
			readTrustedCompletion: async () => snapshot,
			sign: async () => new Uint8Array(64).fill(7),
			now: () => new Date('2026-12-31T00:05:00.000Z')
		});
		expect(denied).toBeNull();

		// Explicit opt-in authorizes sealing.
		const token = await issuePdfSealAuthorization(sealRequest, {
			identity: { issuer: 'https://issuer.example.com', audience: 'https://signkit.example.com' },
			policy: { ...basePolicy, allowOneWayIssuance: true },
			readTrustedCompletion: async () => snapshot,
			sign: async () => new Uint8Array(64).fill(7),
			now: () => new Date('2026-12-31T00:05:00.000Z')
		});
		expect(token).not.toBeNull();
	});

	it('fails closed on un-reopened ready, disallowed pre-issue events, duplicate or completed CC rows, and forged standard completion', async () => {
		// 1. Un-reopened envelope.ready before envelope.issued
		const unReopened = await buildIssuedChain({
			preIssueEvents: [
				{
					id: READY_EVENT_ID,
					eventType: 'envelope.ready',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:10.000Z',
					payload: {
						commitSha: COMMIT_SHA,
						generation: 1,
						recipients: [{ id: SIGNER_ID, role: 'signer', routingOrder: 1 }]
					}
				}
			]
		});
		await expect(
			buildCompletionManifest(issuedManifestInput(unReopened.events, unReopened.docSetHash))
		).rejects.toThrow(CompletionArtifactIntegrityError);
		await expect(
			attestExecutedAgreementSources(
				executedAgreementInput(unReopened.events, unReopened.docSetHash)
			)
		).rejects.toThrow(ExecutedPdfIntegrityError);

		// 2. Disallowed pre-issue event (envelope.voided)
		const voidedBeforeIssue = await buildIssuedChain({
			preIssueEvents: [
				{
					id: '01960000-0000-7000-8000-000000000250',
					eventType: 'envelope.voided',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:30.000Z',
					payload: { priorStatus: 'draft', generation: 1 }
				}
			]
		});
		await expect(
			buildCompletionManifest(
				issuedManifestInput(voidedBeforeIssue.events, voidedBeforeIssue.docSetHash)
			)
		).rejects.toThrow(CompletionArtifactIntegrityError);
		await expect(
			attestExecutedAgreementSources(
				executedAgreementInput(voidedBeforeIssue.events, voidedBeforeIssue.docSetHash)
			)
		).rejects.toThrow(ExecutedPdfIntegrityError);

		// 3. Duplicate recipient.id and completed status on CC recipient row
		const duplicateCc = await buildIssuedChain({
			ccRecipients: [
				{ id: CC_ID, role: 'cc', routingOrder: 1 },
				{ id: CC_ID, role: 'cc', routingOrder: 1 }
			]
		});
		await expect(
			buildCompletionManifest(
				issuedManifestInput(duplicateCc.events, duplicateCc.docSetHash, {
					recipients: [
						{
							id: CC_ID,
							role: 'cc',
							routingOrder: 1,
							status: 'pending',
							decisionEventId: null,
							decisionOccurredAt: null
						},
						{
							id: CC_ID,
							role: 'cc',
							routingOrder: 1,
							status: 'pending',
							decisionEventId: null,
							decisionOccurredAt: null
						}
					]
				})
			)
		).rejects.toThrow(CompletionArtifactIntegrityError);

		const singleCc = await buildIssuedChain({
			ccRecipients: [{ id: CC_ID, role: 'cc', routingOrder: 1 }]
		});
		await expect(
			buildCompletionManifest(
				issuedManifestInput(singleCc.events, singleCc.docSetHash, {
					recipients: [
						{
							id: CC_ID,
							role: 'cc',
							routingOrder: 1,
							status: 'completed',
							decisionEventId: null,
							decisionOccurredAt: null
						}
					]
				})
			)
		).rejects.toThrow(CompletionArtifactIntegrityError);

		// 4. Standard envelope.sent followed by operator-anchored envelope.completed
		const docSetHash: string = await documentSetHash(PDF_DOCUMENT_SET);
		const forgedStandard = await buildChain([
			{
				id: '01960000-0000-7000-8000-000000000301',
				eventType: 'envelope.created',
				actorType: 'user',
				actorId: 'attacker',
				occurredAt: '2026-12-31T00:00:00.000Z',
				payload: { title: 'Forged' }
			},
			{
				id: '01960000-0000-7000-8000-000000000302',
				eventType: 'envelope.ready',
				actorType: 'user',
				actorId: 'attacker',
				occurredAt: '2026-12-31T00:00:10.000Z',
				payload: {
					commitSha: COMMIT_SHA,
					generation: 1,
					recipients: [{ id: SIGNER_ID, role: 'signer', routingOrder: 1 }]
				}
			},
			{
				id: '01960000-0000-7000-8000-000000000303',
				eventType: 'envelope.sent',
				actorType: 'user',
				actorId: 'attacker',
				occurredAt: '2026-12-31T00:00:20.000Z',
				payload: {
					commitSha: COMMIT_SHA,
					generation: 1,
					documentSetHash: docSetHash,
					documentCount: 1,
					documents: [{ id: DOC_ID, sha256: DOC_SHA, byteSize: 1024, pageCount: 1 }]
				}
			},
			{
				id: '01960000-0000-7000-8000-000000000304',
				eventType: 'envelope.completed',
				actorType: 'user',
				actorId: 'attacker',
				occurredAt: '2026-12-31T00:00:30.000Z',
				payload: { completedAt: '2026-12-31T00:00:30.000Z' }
			}
		]);
		await expect(
			buildCompletionManifest(
				issuedManifestInput(forgedStandard, docSetHash, {
					recipients: [
						{
							id: SIGNER_ID,
							role: 'signer',
							routingOrder: 1,
							status: 'completed',
							decisionEventId: null,
							decisionOccurredAt: null
						}
					]
				})
			)
		).rejects.toThrow(CompletionArtifactIntegrityError);
		await expect(
			attestExecutedAgreementSources(executedAgreementInput(forgedStandard, docSetHash))
		).rejects.toThrow(CompletionArtifactIntegrityError);
	});

	it('fails closed when envelope.completed actor or timestamp differs from envelope.issued', async () => {
		const differentActor = await buildIssuedChain({ completedActorId: 'other-actor' });
		await expect(
			buildCompletionManifest(issuedManifestInput(differentActor.events, differentActor.docSetHash))
		).rejects.toThrow(CompletionArtifactIntegrityError);

		const differentTimestamp = await buildIssuedChain({
			completedOccurredAt: '2026-12-31T00:03:00.000Z'
		});
		await expect(
			buildCompletionManifest(
				issuedManifestInput(differentTimestamp.events, differentTimestamp.docSetHash)
			)
		).rejects.toThrow(CompletionArtifactIntegrityError);
		await expect(
			attestExecutedAgreementSources(
				executedAgreementInput(differentTimestamp.events, differentTimestamp.docSetHash)
			)
		).rejects.toThrow(CompletionArtifactIntegrityError);
	});

	it('fails closed on duplicate envelope.created, tampered reopen commitSha, consecutive reopens, revision while ready, and non-cc issued recipients', async () => {
		// Duplicate envelope.created
		const dupCreated = await buildIssuedChain({
			preIssueEvents: [
				{
					id: '01960000-0000-7000-8000-000000000701',
					eventType: 'envelope.created',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:05.000Z',
					payload: { title: 'Duplicate' }
				}
			]
		});
		await expect(
			buildCompletionManifest(issuedManifestInput(dupCreated.events, dupCreated.docSetHash))
		).rejects.toThrow(CompletionArtifactIntegrityError);
		await expect(
			attestExecutedAgreementSources(
				executedAgreementInput(dupCreated.events, dupCreated.docSetHash)
			)
		).rejects.toThrow(ExecutedPdfIntegrityError);

		// Tampered reopen commitSha rejected by buildCompletionManifest as well as executed-pdf-assembly
		const badReopenCommit = await buildIssuedChain({
			preIssueEvents: [
				{
					id: READY_EVENT_ID,
					eventType: 'envelope.ready',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:10.000Z',
					payload: { commitSha: COMMIT_SHA, generation: 1, recipients: [] }
				},
				{
					id: REOPEN_EVENT_ID,
					eventType: 'envelope.reopened',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:20.000Z',
					payload: {
						readyAuditEventId: READY_EVENT_ID,
						commitSha: '9'.repeat(40),
						generation: 1,
						fieldGeneration: 1
					}
				}
			]
		});
		await expect(
			buildCompletionManifest(
				issuedManifestInput(badReopenCommit.events, badReopenCommit.docSetHash, {
					fieldGeneration: 1
				})
			)
		).rejects.toThrow(CompletionArtifactIntegrityError);

		// Consecutive envelope.reopened rejected
		const consecutiveReopen = await buildIssuedChain({
			preIssueEvents: [
				{
					id: READY_EVENT_ID,
					eventType: 'envelope.ready',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:10.000Z',
					payload: { commitSha: COMMIT_SHA, generation: 1, recipients: [] }
				},
				{
					id: REOPEN_EVENT_ID,
					eventType: 'envelope.reopened',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:20.000Z',
					payload: {
						readyAuditEventId: READY_EVENT_ID,
						commitSha: COMMIT_SHA,
						generation: 1,
						fieldGeneration: 1
					}
				},
				{
					id: '01960000-0000-7000-8000-000000000702',
					eventType: 'envelope.reopened',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:25.000Z',
					payload: {
						readyAuditEventId: READY_EVENT_ID,
						commitSha: COMMIT_SHA,
						generation: 1,
						fieldGeneration: 2
					}
				}
			]
		});
		await expect(
			buildCompletionManifest(
				issuedManifestInput(consecutiveReopen.events, consecutiveReopen.docSetHash, {
					fieldGeneration: 2
				})
			)
		).rejects.toThrow(CompletionArtifactIntegrityError);

		// draft.revision_created while ready rejected
		const revWhileReady = await buildIssuedChain({
			preIssueEvents: [
				{
					id: READY_EVENT_ID,
					eventType: 'envelope.ready',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:10.000Z',
					payload: { commitSha: COMMIT_SHA, generation: 1, recipients: [] }
				},
				{
					id: '01960000-0000-7000-8000-000000000703',
					eventType: 'draft.revision_created',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:15.000Z',
					payload: { commitSha: COMMIT_SHA, generation: 2 }
				},
				{
					id: REOPEN_EVENT_ID,
					eventType: 'envelope.reopened',
					actorType: 'agent',
					actorId: AGENT_ID,
					occurredAt: '2026-12-31T00:01:20.000Z',
					payload: {
						readyAuditEventId: READY_EVENT_ID,
						commitSha: COMMIT_SHA,
						generation: 1,
						fieldGeneration: 1
					}
				}
			]
		});
		await expect(
			buildCompletionManifest(
				issuedManifestInput(revWhileReady.events, revWhileReady.docSetHash, { fieldGeneration: 1 })
			)
		).rejects.toThrow(CompletionArtifactIntegrityError);

		// Non-cc recipient in envelope.issued rejected directly by attestExecutedAgreementSources
		const badRecipient = await buildIssuedChain({
			ccRecipients: [{ id: SIGNER_ID, role: 'signer' as unknown as 'cc', routingOrder: 1 }]
		});
		await expect(
			attestExecutedAgreementSources(
				executedAgreementInput(badRecipient.events, badRecipient.docSetHash)
			)
		).rejects.toThrow(ExecutedPdfIntegrityError);
	});

	it('parses SEAL_ALLOW_ONE_WAY_ISSUANCE fail-closed in the Cloudflare authority issuer', () => {
		expect(parseAllowOneWayIssuance(undefined)).toBe(false);
		expect(parseAllowOneWayIssuance('false')).toBe(false);
		expect(parseAllowOneWayIssuance('true')).toBe(true);
		expect(parseAllowOneWayIssuance('yes')).toBeNull();
		expect(parseAllowOneWayIssuance('1')).toBeNull();
		expect(parseAllowOneWayIssuance('')).toBeNull();
	});
});
