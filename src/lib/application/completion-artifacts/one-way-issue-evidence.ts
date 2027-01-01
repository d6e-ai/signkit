import {
	CompletionArtifactIntegrityError,
	type CompletionEvidenceAuditEvent
} from '$lib/ports/completion-artifact-store';

export interface OneWayIssuedRecipientDeclaration {
	id: string;
	role: 'cc';
	routingOrder: 1;
}

export interface VerifiedOneWayIssueAudit {
	issuedEvent: CompletionEvidenceAuditEvent;
	completedEvent: CompletionEvidenceAuditEvent;
	issuedPayload: Record<string, unknown>;
	completedPayload: Record<string, unknown>;
	declaredRecipients: readonly OneWayIssuedRecipientDeclaration[];
	generation: number;
}

const MAX_ONE_WAY_RECIPIENTS: number = 50;

/**
 * Verifies the complete audit history of a one-way issued envelope using an
 * explicit sequential state machine (`draft` <-> `ready`), ensuring both
 * `buildCompletionManifest` and `attestExecutedAgreementSources` enforce the
 * exact same invariants without drift.
 */
export function verifyOneWayIssuedAuditHistory(input: {
	auditEvents: readonly CompletionEvidenceAuditEvent[];
	payloadsByEventId: ReadonlyMap<string, unknown>;
	sentCommitSha: string;
	fieldGeneration: number;
}): VerifiedOneWayIssueAudit {
	const { auditEvents, payloadsByEventId, sentCommitSha, fieldGeneration } = input;
	if (auditEvents.length < 4) {
		throw new CompletionArtifactIntegrityError(
			'One-way issued envelope requires creation, draft revision, issue, and completion events'
		);
	}
	if (auditEvents[0]?.eventType !== 'envelope.created') {
		throw new CompletionArtifactIntegrityError(
			'One-way issued envelope audit chain must start with envelope.created'
		);
	}

	const issuedEvent: CompletionEvidenceAuditEvent = auditEvents[auditEvents.length - 2];
	const completedEvent: CompletionEvidenceAuditEvent = auditEvents[auditEvents.length - 1];
	if (
		issuedEvent.eventType !== 'envelope.issued' ||
		completedEvent.eventType !== 'envelope.completed' ||
		issuedEvent.sequence !== completedEvent.sequence - 1 ||
		completedEvent.previousHash !== issuedEvent.eventHash ||
		issuedEvent.occurredAt !== completedEvent.occurredAt ||
		(issuedEvent.actorType !== 'user' && issuedEvent.actorType !== 'agent') ||
		completedEvent.actorType !== issuedEvent.actorType ||
		completedEvent.actorId !== issuedEvent.actorId
	) {
		throw new CompletionArtifactIntegrityError(
			'One-way completion anchor does not match its immediately preceding envelope.issued event'
		);
	}

	let state: 'draft' | 'ready' = 'draft';
	let latestRevision: { commitSha: string; generation: number } | null = null;
	let activeReady: { id: string; commitSha: string; generation: number } | null = null;
	let expectedFieldGeneration: number = 0;

	for (let index: number = 1; index < auditEvents.length - 2; index += 1) {
		const event: CompletionEvidenceAuditEvent = auditEvents[index];
		const payload: Record<string, unknown> = requireRecord(
			payloadsByEventId.get(event.id),
			`Verified ${event.eventType} payload is missing`
		);

		switch (event.eventType) {
			case 'draft.revision_created': {
				if (state !== 'draft') {
					throw new CompletionArtifactIntegrityError(
						'One-way issued envelope recorded a draft revision while not in draft state'
					);
				}
				const commitSha: unknown = payload.commitSha;
				const generation: unknown = payload.generation;
				const nextExpectedGeneration: number = (latestRevision?.generation ?? 0) + 1;
				if (
					typeof commitSha !== 'string' ||
					commitSha.length === 0 ||
					typeof generation !== 'number' ||
					!Number.isSafeInteger(generation) ||
					generation !== nextExpectedGeneration
				) {
					throw new CompletionArtifactIntegrityError(
						'One-way issued envelope draft revision payload is invalid'
					);
				}
				latestRevision = { commitSha, generation };
				break;
			}
			case 'envelope.ready': {
				if (state !== 'draft' || latestRevision === null) {
					throw new CompletionArtifactIntegrityError(
						'One-way issued envelope recorded envelope.ready from an invalid state'
					);
				}
				if (
					payload.commitSha !== latestRevision.commitSha ||
					payload.generation !== latestRevision.generation
				) {
					throw new CompletionArtifactIntegrityError(
						'One-way issued envelope ready event does not match the current draft revision'
					);
				}
				activeReady = {
					id: event.id,
					commitSha: latestRevision.commitSha,
					generation: latestRevision.generation
				};
				state = 'ready';
				break;
			}
			case 'envelope.fields_placed': {
				if (state !== 'ready' || activeReady === null) {
					throw new CompletionArtifactIntegrityError(
						'One-way issued envelope recorded field placements outside ready state'
					);
				}
				if (
					payload.commitSha !== activeReady.commitSha ||
					payload.fieldGeneration !== expectedFieldGeneration + 1
				) {
					throw new CompletionArtifactIntegrityError(
						'One-way issued envelope field placement payload does not match ready state'
					);
				}
				expectedFieldGeneration += 1;
				break;
			}
			case 'envelope.reopened': {
				if (state !== 'ready' || activeReady === null) {
					throw new CompletionArtifactIntegrityError(
						'One-way issued envelope recorded envelope.reopened outside ready state'
					);
				}
				if (
					payload.readyAuditEventId !== activeReady.id ||
					payload.commitSha !== activeReady.commitSha ||
					payload.generation !== activeReady.generation ||
					payload.fieldGeneration !== expectedFieldGeneration + 1
				) {
					throw new CompletionArtifactIntegrityError(
						'One-way issued envelope reopen payload does not match its active ready anchor'
					);
				}
				expectedFieldGeneration += 1;
				activeReady = null;
				state = 'draft';
				break;
			}
			default:
				throw new CompletionArtifactIntegrityError(
					'One-way issued envelope contains a disallowed audit event'
				);
		}
	}

	if (state !== 'draft' || activeReady !== null) {
		throw new CompletionArtifactIntegrityError(
			'One-way issued envelope has un-reopened ready state'
		);
	}
	if (latestRevision === null) {
		throw new CompletionArtifactIntegrityError(
			'One-way issued envelope is missing an attested draft revision'
		);
	}
	if (fieldGeneration !== expectedFieldGeneration) {
		throw new CompletionArtifactIntegrityError(
			'One-way issued envelope fieldGeneration does not match its verified audit history'
		);
	}

	const issuedPayload: Record<string, unknown> = requireRecord(
		payloadsByEventId.get(issuedEvent.id),
		'Verified envelope.issued payload is missing'
	);
	if (
		issuedPayload.commitSha !== sentCommitSha ||
		issuedPayload.commitSha !== latestRevision.commitSha ||
		issuedPayload.generation !== latestRevision.generation
	) {
		throw new CompletionArtifactIntegrityError(
			'Verified envelope.issued revision does not match the attested draft head'
		);
	}

	const completedPayload: Record<string, unknown> = requireRecord(
		payloadsByEventId.get(completedEvent.id),
		'Verified envelope.completed payload is missing'
	);
	if (
		completedPayload.issueAuditEventId !== issuedEvent.id ||
		completedPayload.sentCommitSha !== sentCommitSha ||
		completedPayload.completedAt !== completedEvent.occurredAt
	) {
		throw new CompletionArtifactIntegrityError(
			'One-way envelope.completed payload does not match its envelope.issued anchor'
		);
	}

	const declaredRecipients: readonly OneWayIssuedRecipientDeclaration[] =
		parseOneWayIssuedRecipients(issuedPayload.recipients);

	return {
		issuedEvent,
		completedEvent,
		issuedPayload,
		completedPayload,
		declaredRecipients,
		generation: latestRevision.generation
	};
}

function parseOneWayIssuedRecipients(value: unknown): readonly OneWayIssuedRecipientDeclaration[] {
	if (!Array.isArray(value) || value.length > MAX_ONE_WAY_RECIPIENTS) {
		throw new CompletionArtifactIntegrityError(
			'Verified envelope.issued recipients list is invalid'
		);
	}
	const seenIds: Set<string> = new Set();
	const declared: OneWayIssuedRecipientDeclaration[] = [];
	for (const entry of value) {
		const record: Record<string, unknown> = requireRecord(
			entry,
			'Verified envelope.issued recipient declaration is invalid'
		);
		if (
			Object.keys(record).length !== 3 ||
			typeof record.id !== 'string' ||
			record.id.length === 0 ||
			seenIds.has(record.id) ||
			record.role !== 'cc' ||
			record.routingOrder !== 1
		) {
			throw new CompletionArtifactIntegrityError(
				'One-way envelope.issued declares an invalid or duplicate recipient'
			);
		}
		seenIds.add(record.id);
		declared.push({ id: record.id, role: 'cc', routingOrder: 1 });
	}
	return declared;
}

function requireRecord(value: unknown, message: string): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new CompletionArtifactIntegrityError(message);
	}
	return value as Record<string, unknown>;
}
