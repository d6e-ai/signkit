import { gzipSync } from 'fflate';
import type { FieldType, RecipientRole, RecipientStatus } from '$lib/domain/envelope';
import { isActionableRecipientRole } from '$lib/domain/envelope';
import {
	dateOptionsProperties,
	formatSigningDate,
	placementDateOptionsMatch,
	type DateFieldOptions
} from '$lib/domain/signing-date';
import {
	CompletionArtifactBoundExceededError,
	CompletionArtifactIntegrityError,
	MAX_COMPLETION_AUDIT_VERIFY_EVENTS,
	type CompletionEvidenceAuditEvent,
	type CompletionEvidenceField,
	type CompletionEvidenceRecipient
} from '$lib/ports/completion-artifact-store';
import {
	verifyCompletionAuditChain,
	type CompletionAuditChainVerification
} from './audit-event-integrity';
import {
	verifySigningInstructionEvidence,
	type CompletionSigningInstructionEvidence
} from './signing-instruction-evidence';

export type {
	CompletionSigningInstructionEvidence,
	SigningInstructionEvidenceParty
} from './signing-instruction-evidence';

export {
	CompletionArtifactBoundExceededError,
	CompletionArtifactIntegrityError
} from '$lib/ports/completion-artifact-store';

export const COMPLETION_MANIFEST_SCHEMA: string = 'signkit-completion-manifest-v1';
export const MAX_AUDIT_VERIFY_EVENTS: number = MAX_COMPLETION_AUDIT_VERIFY_EVENTS;
/** Matches the repository's own `MAX_FILES` contract (src/lib/history/isomorphic-git-repository.ts). */
export const MAX_MANIFEST_DOCUMENT_COUNT: number = 5_000;
export const MAX_MANIFEST_RECIPIENT_COUNT: number = 50;
export const MAX_MANIFEST_FIELD_COUNT: number = 50;
export const MAX_MANIFEST_SOURCE_BYTES: number = 2 * 1024 * 1024;
export const MAX_MANIFEST_GZIP_BYTES: number = 2 * 1024 * 1024;

const SHA256_PATTERN: RegExp = /^[a-f0-9]{64}$/;
const GIT_SHA_PATTERN: RegExp = /^[a-f0-9]{40}$/;
const PUBLISHED_EVENT_TYPE: string = 'envelope.completion_artifact_published';
const READY_EVENT_TYPE: string = 'envelope.ready';
const REOPENED_EVENT_TYPE: string = 'envelope.reopened';
const SENT_EVENT_TYPE: string = 'envelope.sent';
const ISSUED_EVENT_TYPE: string = 'envelope.issued';
const SIGNED_EVENT_TYPE: string = 'recipient.signed';
const PLACED_EVENT_TYPE: string = 'envelope.fields_placed';
const APPROVED_EVENT_TYPE: string = 'recipient.approved';
const CREATED_EVENT_TYPE: string = 'envelope.created';
const DRAFT_REVISION_CREATED_EVENT_TYPE: string = 'draft.revision_created';
const ALLOWED_PRE_ISSUE_EVENT_TYPES: ReadonlySet<string> = new Set([
	CREATED_EVENT_TYPE,
	DRAFT_REVISION_CREATED_EVENT_TYPE,
	READY_EVENT_TYPE,
	PLACED_EVENT_TYPE,
	REOPENED_EVENT_TYPE
]);

export interface CompletionManifestDocument {
	path?: string;
	sha256: string;
	id?: string;
	kind?: 'markdown' | 'pdf';
	position?: number;
	title?: string;
	byteSize?: number;
	pageCount?: number;
}

export interface CompletionManifestRecipient {
	id: string;
	role: RecipientRole;
	routingOrder: number;
	status: RecipientStatus;
	decisionEventId: string | null;
	decisionAt: string | null;
}

/**
 * `dateMode`/`dateTimeZone` appear only on automatic signing dates, so every
 * legacy/manual field serializes (and every legacy manifest parses) exactly as
 * before.
 */
export interface CompletionManifestField extends DateFieldOptions {
	id: string;
	fieldType: FieldType;
	valueSha256: string;
}

/** Re-derived by {@link verifyCompletionAuditChain}; see its docstring for exactly what is and is not guaranteed. */
export type CompletionManifestAuditProof = CompletionAuditChainVerification;

export interface CompletionManifestV1 {
	schema: typeof COMPLETION_MANIFEST_SCHEMA;
	envelopeId: string;
	title: string;
	sentCommitSha: string;
	draftArchiveSha256: string;
	fieldGeneration: number;
	completedAt: string;
	documentSetHash?: string;
	documents: readonly CompletionManifestDocument[];
	recipients: readonly CompletionManifestRecipient[];
	fields: readonly CompletionManifestField[];
	auditProof: CompletionManifestAuditProof;
	/** Only on manifests of sends marked with `signingInstructionVersion`; legacy bytes never include it. */
	signingInstructions?: CompletionSigningInstructionEvidence;
}

export interface BuildCompletionManifestInput {
	envelopeId: string;
	title: string;
	sentCommitSha: string;
	draftArchiveSha256: string;
	fieldGeneration: number;
	documentSetHash?: string;
	documents: readonly CompletionManifestDocument[];
	recipients: readonly CompletionEvidenceRecipient[];
	fields: readonly CompletionEvidenceField[];
	auditEvents: readonly CompletionEvidenceAuditEvent[];
}

interface SignedFieldDeclaration {
	id: string;
	fieldType: string;
	valueSha256: string;
}

/**
 * Build the canonical v1 manifest from pinned Git documents plus SQL
 * evidence. Every collection is deterministically sorted, the audit chain is
 * fully hash-verified, and the field/recipient evidence is cross-checked
 * against that verified chain before any bytes are produced, so a manifest
 * never claims more integrity than what was actually checked.
 */
export async function buildCompletionManifest(
	input: BuildCompletionManifestInput
): Promise<CompletionManifestV1> {
	if (!GIT_SHA_PATTERN.test(input.sentCommitSha)) {
		throw new CompletionArtifactIntegrityError('Completion evidence has an invalid Git commit SHA');
	}
	if (!SHA256_PATTERN.test(input.draftArchiveSha256)) {
		throw new CompletionArtifactIntegrityError(
			'Completion evidence has an invalid archive SHA-256'
		);
	}
	if (input.documents.length === 0) {
		throw new CompletionArtifactIntegrityError('Completion evidence has an invalid document count');
	}
	if (input.documents.length > MAX_MANIFEST_DOCUMENT_COUNT) {
		throw new CompletionArtifactBoundExceededError(
			`Completion evidence exceeds the ${MAX_MANIFEST_DOCUMENT_COUNT}-document bound`
		);
	}
	if (input.recipients.length > MAX_MANIFEST_RECIPIENT_COUNT) {
		throw new CompletionArtifactBoundExceededError(
			`Completion evidence exceeds the ${MAX_MANIFEST_RECIPIENT_COUNT}-recipient bound`
		);
	}
	if (input.fields.length > MAX_MANIFEST_FIELD_COUNT) {
		throw new CompletionArtifactBoundExceededError(
			`Completion evidence exceeds the ${MAX_MANIFEST_FIELD_COUNT}-field bound`
		);
	}

	const { proof: auditProof, payloadsByEventId } = await verifyCompletionAuditChain(
		input.auditEvents,
		{ envelopeId: input.envelopeId },
		MAX_AUDIT_VERIFY_EVENTS
	);
	const issuedEvents: readonly CompletionEvidenceAuditEvent[] = input.auditEvents.filter(
		(event: CompletionEvidenceAuditEvent): boolean => event.eventType === ISSUED_EVENT_TYPE
	);
	if (issuedEvents.length > 1) {
		throw new CompletionArtifactIntegrityError(
			'Completion evidence has more than one envelope.issued event'
		);
	}
	const issuedEvent: CompletionEvidenceAuditEvent | undefined = issuedEvents[0];
	const anchor: CompletionEvidenceAuditEvent = input.auditEvents[input.auditEvents.length - 1];

	if (issuedEvent !== undefined) {
		verifyIssuedCompletionEvidence({
			issuedEvent,
			anchor,
			auditEvents: input.auditEvents,
			payloadsByEventId,
			sentCommitSha: input.sentCommitSha,
			fieldGeneration: input.fieldGeneration,
			documentSetHash: input.documentSetHash,
			documents: input.documents,
			recipients: input.recipients,
			fields: input.fields
		});
	} else {
		if (input.recipients.length === 0) {
			throw new CompletionArtifactIntegrityError(
				'Completion evidence has an invalid recipient count'
			);
		}
		if (anchor.actorType !== 'recipient') {
			throw new CompletionArtifactIntegrityError(
				'Completion anchor actor must be recipient on signing flows'
			);
		}
		verifyFieldsMatchSignedAuditTrail(input.auditEvents, payloadsByEventId, input.fields);
		verifyAutomaticSigningDates(input.auditEvents, payloadsByEventId, input.fields);
		verifyRecipientRosterMatchesReadyEvent(input.auditEvents, payloadsByEventId, input.recipients);
		verifyRecipientDecisionsMatchAuditTrail(input.auditEvents, input.recipients);
	}

	const signingInstructions: CompletionSigningInstructionEvidence | null =
		await verifySigningInstructionEvidence({
			auditEvents: input.auditEvents,
			payloadsByEventId,
			sentCommitSha: input.sentCommitSha,
			fieldGeneration: input.fieldGeneration,
			fields: input.fields,
			recipients: input.recipients
		});

	const attestedDocumentSetHash: string | null =
		issuedEvent !== undefined
			? attestedIssuedDocumentSetHash(issuedEvent, payloadsByEventId)
			: attestedSentDocumentSetHash(input.auditEvents, payloadsByEventId);
	if (input.documentSetHash !== undefined) {
		if (attestedDocumentSetHash !== input.documentSetHash) {
			throw new CompletionArtifactIntegrityError(
				issuedEvent !== undefined
					? 'Completion document set hash does not match the verified envelope.issued payload'
					: 'Completion document set hash does not match the verified envelope.sent payload'
			);
		}
	} else if (attestedDocumentSetHash !== null) {
		throw new CompletionArtifactIntegrityError(
			issuedEvent !== undefined
				? 'Verified envelope.issued payload attests a document set hash the pinned revision does not bind'
				: 'Verified envelope.sent payload attests a document set hash the pinned revision does not bind'
		);
	}

	if (input.documentSetHash !== undefined && !SHA256_PATTERN.test(input.documentSetHash)) {
		throw new CompletionArtifactIntegrityError('Completion document set hash is invalid');
	}

	const documents: CompletionManifestDocument[] = input.documents
		.map((document: CompletionManifestDocument): CompletionManifestDocument => {
			if (!SHA256_PATTERN.test(document.sha256)) {
				throw new CompletionArtifactIntegrityError('Completion document has an invalid SHA-256');
			}
			return canonicalCompletionDocument(document);
		})
		.sort((left, right): number => compareCompletionDocuments(left, right));
	const recipients: CompletionManifestRecipient[] = input.recipients
		.map((recipient: CompletionEvidenceRecipient): CompletionManifestRecipient => ({
			id: recipient.id,
			role: recipient.role,
			routingOrder: recipient.routingOrder,
			status: recipient.status,
			decisionEventId: recipient.decisionEventId,
			decisionAt: recipient.decisionOccurredAt
		}))
		.sort((left, right): number => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
	const fields: CompletionManifestField[] = input.fields
		.map((field: CompletionEvidenceField): CompletionManifestField => ({
			id: field.id,
			fieldType: field.fieldType,
			valueSha256: field.valueSha256,
			...dateOptionsProperties(field)
		}))
		.sort((left, right): number => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

	return {
		schema: COMPLETION_MANIFEST_SCHEMA,
		envelopeId: input.envelopeId,
		title: input.title,
		sentCommitSha: input.sentCommitSha,
		draftArchiveSha256: input.draftArchiveSha256,
		fieldGeneration: input.fieldGeneration,
		completedAt: anchor.occurredAt,
		...(input.documentSetHash === undefined ? {} : { documentSetHash: input.documentSetHash }),
		documents,
		recipients,
		fields,
		auditProof,
		...(signingInstructions === null ? {} : { signingInstructions })
	};
}

function canonicalCompletionDocument(
	document: CompletionManifestDocument
): CompletionManifestDocument {
	const canonical: CompletionManifestDocument =
		document.path === undefined
			? { sha256: document.sha256 }
			: { path: document.path, sha256: document.sha256 };
	if (document.id !== undefined) canonical.id = document.id;
	if (document.kind !== undefined) canonical.kind = document.kind;
	if (document.position !== undefined) canonical.position = document.position;
	if (document.title !== undefined) canonical.title = document.title;
	if (document.byteSize !== undefined) canonical.byteSize = document.byteSize;
	if (document.pageCount !== undefined) canonical.pageCount = document.pageCount;
	return canonical;
}

function compareCompletionDocuments(
	left: CompletionManifestDocument,
	right: CompletionManifestDocument
): number {
	if (left.position !== undefined && right.position !== undefined) {
		return left.position - right.position;
	}
	const leftPath: string = left.path ?? '';
	const rightPath: string = right.path ?? '';
	return leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0;
}

function attestedIssuedDocumentSetHash(
	issuedEvent: CompletionEvidenceAuditEvent,
	payloadsByEventId: ReadonlyMap<string, unknown>
): string {
	const payload: unknown = payloadsByEventId.get(issuedEvent.id);
	if (typeof payload !== 'object' || payload === null) {
		throw new CompletionArtifactIntegrityError('Verified envelope.issued payload is missing');
	}
	const hash: unknown = (payload as Record<string, unknown>).documentSetHash;
	if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) {
		throw new CompletionArtifactIntegrityError(
			'Verified envelope.issued documentSetHash is invalid'
		);
	}
	return hash;
}

function verifyIssuedCompletionEvidence(input: {
	issuedEvent: CompletionEvidenceAuditEvent;
	anchor: CompletionEvidenceAuditEvent;
	auditEvents: readonly CompletionEvidenceAuditEvent[];
	payloadsByEventId: ReadonlyMap<string, unknown>;
	sentCommitSha: string;
	fieldGeneration: number;
	documentSetHash: string | undefined;
	documents: readonly CompletionManifestDocument[];
	recipients: readonly CompletionEvidenceRecipient[];
	fields: readonly CompletionEvidenceField[];
}): void {
	const { issuedEvent, anchor } = input;
	if (
		issuedEvent.sequence !== anchor.sequence - 1 ||
		anchor.previousHash !== issuedEvent.eventHash ||
		issuedEvent.occurredAt !== anchor.occurredAt
	) {
		throw new CompletionArtifactIntegrityError(
			'One-way completion anchor must immediately follow envelope.issued'
		);
	}
	if (issuedEvent.actorType !== 'user' && issuedEvent.actorType !== 'agent') {
		throw new CompletionArtifactIntegrityError(
			'envelope.issued actor must be an authenticated operator'
		);
	}
	if (anchor.actorType !== issuedEvent.actorType || anchor.actorId !== issuedEvent.actorId) {
		throw new CompletionArtifactIntegrityError(
			'One-way completion anchor actor must match envelope.issued'
		);
	}
	if (input.fields.length !== 0) {
		throw new CompletionArtifactIntegrityError(
			'One-way issued envelope must not carry signed field values'
		);
	}
	if (input.documentSetHash === undefined) {
		throw new CompletionArtifactIntegrityError(
			'One-way issued envelope requires a pinned document set hash'
		);
	}
	if (input.auditEvents[0]?.eventType !== CREATED_EVENT_TYPE) {
		throw new CompletionArtifactIntegrityError(
			'One-way issued envelope audit chain must start with envelope.created'
		);
	}

	let latestReady: CompletionEvidenceAuditEvent | null = null;
	let latestPlaced: CompletionEvidenceAuditEvent | null = null;
	let latestReopen: CompletionEvidenceAuditEvent | null = null;
	for (const event of input.auditEvents) {
		if (event.id === issuedEvent.id || event.id === anchor.id) continue;
		if (event.sequence >= issuedEvent.sequence) {
			throw new CompletionArtifactIntegrityError('Unexpected event recorded after envelope.issued');
		}
		if (!ALLOWED_PRE_ISSUE_EVENT_TYPES.has(event.eventType)) {
			throw new CompletionArtifactIntegrityError(
				'One-way issued envelope contains a disallowed audit event'
			);
		}
		if (event.eventType === READY_EVENT_TYPE) latestReady = event;
		if (event.eventType === PLACED_EVENT_TYPE) latestPlaced = event;
		if (event.eventType === REOPENED_EVENT_TYPE) latestReopen = event;
	}

	if (latestReopen === null) {
		if (latestReady !== null || latestPlaced !== null || input.fieldGeneration !== 0) {
			throw new CompletionArtifactIntegrityError(
				'One-way issued envelope has un-reopened ready/field state'
			);
		}
	} else {
		if (
			(latestReady !== null && latestReady.sequence > latestReopen.sequence) ||
			(latestPlaced !== null && latestPlaced.sequence > latestReopen.sequence)
		) {
			throw new CompletionArtifactIntegrityError(
				'One-way issued envelope has ready/field activity after its latest reopen'
			);
		}
		const reopenPayload: unknown = input.payloadsByEventId.get(latestReopen.id);
		if (
			typeof reopenPayload !== 'object' ||
			reopenPayload === null ||
			Array.isArray(reopenPayload)
		) {
			throw new CompletionArtifactIntegrityError('Verified envelope.reopened payload is missing');
		}
		const reopenRecord = reopenPayload as Record<string, unknown>;
		if (
			typeof reopenRecord.readyAuditEventId !== 'string' ||
			latestReady === null ||
			reopenRecord.readyAuditEventId !== latestReady.id ||
			!Number.isSafeInteger(reopenRecord.fieldGeneration) ||
			(reopenRecord.fieldGeneration as number) < 1 ||
			reopenRecord.fieldGeneration !== input.fieldGeneration
		) {
			throw new CompletionArtifactIntegrityError(
				'One-way issued envelope fieldGeneration does not match its verified reopen clear'
			);
		}
	}

	const issuedPayload: unknown = input.payloadsByEventId.get(issuedEvent.id);
	if (typeof issuedPayload !== 'object' || issuedPayload === null || Array.isArray(issuedPayload)) {
		throw new CompletionArtifactIntegrityError('Verified envelope.issued payload is missing');
	}
	const issuedRecord = issuedPayload as Record<string, unknown>;
	if (issuedRecord.commitSha !== input.sentCommitSha) {
		throw new CompletionArtifactIntegrityError(
			'Verified envelope.issued commit does not match sentCommitSha'
		);
	}
	if (
		!Array.isArray(issuedRecord.documents) ||
		issuedRecord.documentCount !== input.documents.length ||
		issuedRecord.documents.length !== input.documents.length
	) {
		throw new CompletionArtifactIntegrityError(
			'Verified envelope.issued documents do not match completion documents'
		);
	}
	const docsById = new Map<string, CompletionManifestDocument>();
	for (const doc of input.documents) {
		if (doc.id !== undefined) docsById.set(doc.id, doc);
	}
	const seenDocIds: Set<string> = new Set();
	for (const candidate of issuedRecord.documents as unknown[]) {
		if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
			throw new CompletionArtifactIntegrityError(
				'Verified envelope.issued document entry is invalid'
			);
		}
		const entry = candidate as Record<string, unknown>;
		if (
			typeof entry.id !== 'string' ||
			seenDocIds.has(entry.id) ||
			typeof entry.sha256 !== 'string' ||
			!SHA256_PATTERN.test(entry.sha256) ||
			typeof entry.byteSize !== 'number' ||
			!Number.isSafeInteger(entry.byteSize) ||
			entry.byteSize < 1 ||
			typeof entry.pageCount !== 'number' ||
			!Number.isSafeInteger(entry.pageCount) ||
			entry.pageCount < 1
		) {
			throw new CompletionArtifactIntegrityError(
				'Verified envelope.issued document entry is invalid'
			);
		}
		const matched = docsById.get(entry.id);
		if (matched === undefined) {
			throw new CompletionArtifactIntegrityError(
				'Verified envelope.issued document id is missing from completion documents'
			);
		}
		if (
			matched.kind === 'pdf' &&
			(matched.sha256 !== entry.sha256 ||
				matched.byteSize !== entry.byteSize ||
				matched.pageCount !== entry.pageCount)
		) {
			throw new CompletionArtifactIntegrityError(
				'Verified envelope.issued PDF document metadata does not match completion evidence'
			);
		}
		seenDocIds.add(entry.id);
	}

	const anchorPayload: unknown = input.payloadsByEventId.get(anchor.id);
	if (typeof anchorPayload !== 'object' || anchorPayload === null || Array.isArray(anchorPayload)) {
		throw new CompletionArtifactIntegrityError('Verified envelope.completed payload is missing');
	}
	const anchorRecord = anchorPayload as Record<string, unknown>;
	if (
		anchorRecord.issueAuditEventId !== issuedEvent.id ||
		anchorRecord.sentCommitSha !== input.sentCommitSha ||
		anchorRecord.completedAt !== anchor.occurredAt
	) {
		throw new CompletionArtifactIntegrityError(
			'One-way envelope.completed payload does not match its envelope.issued anchor'
		);
	}

	const declared: readonly ReadyRecipientDeclaration[] =
		extractReadyRecipientDeclarations(issuedPayload);
	const declaredById = new Map<string, ReadyRecipientDeclaration>();
	for (const entry of declared) {
		if (entry.role !== 'cc' || entry.routingOrder !== 1) {
			throw new CompletionArtifactIntegrityError(
				'One-way envelope.issued declares a non-cc recipient'
			);
		}
		if (declaredById.has(entry.id)) {
			throw new CompletionArtifactIntegrityError(
				'envelope.issued audit trail declares the same recipient more than once'
			);
		}
		declaredById.set(entry.id, entry);
	}
	if (declaredById.size !== input.recipients.length) {
		throw new CompletionArtifactIntegrityError(
			'Recipient evidence does not match the envelope.issued audit trail'
		);
	}
	const seenRecipientIds: Set<string> = new Set();
	for (const recipient of input.recipients) {
		const entry: ReadyRecipientDeclaration | undefined = declaredById.get(recipient.id);
		if (
			seenRecipientIds.has(recipient.id) ||
			entry === undefined ||
			recipient.role !== 'cc' ||
			recipient.routingOrder !== 1 ||
			recipient.status !== 'pending' ||
			recipient.decisionEventId !== null ||
			recipient.decisionOccurredAt !== null
		) {
			throw new CompletionArtifactIntegrityError(
				'Recipient evidence does not match the envelope.issued audit trail'
			);
		}
		seenRecipientIds.add(recipient.id);
	}
}

function attestedSentDocumentSetHash(
	auditEvents: readonly CompletionEvidenceAuditEvent[],
	payloadsByEventId: ReadonlyMap<string, unknown>
): string | null {
	const sentEvents: CompletionEvidenceAuditEvent[] = auditEvents.filter(
		(event: CompletionEvidenceAuditEvent): boolean => event.eventType === SENT_EVENT_TYPE
	);
	if (sentEvents.length === 0) return null;
	if (sentEvents.length !== 1) {
		throw new CompletionArtifactIntegrityError(
			'Completion evidence has more than one envelope.sent event'
		);
	}
	const payload: unknown = payloadsByEventId.get(sentEvents[0].id);
	if (typeof payload !== 'object' || payload === null) {
		throw new CompletionArtifactIntegrityError('Verified envelope.sent payload is missing');
	}
	const hash: unknown = (payload as Record<string, unknown>).documentSetHash;
	if (hash === undefined) return null;
	if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) {
		throw new CompletionArtifactIntegrityError('Verified envelope.sent documentSetHash is invalid');
	}
	return hash;
}

/**
 * The `field_value` table is not itself part of the hashed audit chain, so a
 * row inserted, deleted, or substituted after signing would otherwise slip
 * past chain verification undetected. This requires the complete field set to
 * equal — exactly, not just a superset or subset — the union of `payload.fields`
 * declared across every verified `recipient.signed` event.
 */
function verifyFieldsMatchSignedAuditTrail(
	auditEvents: readonly CompletionEvidenceAuditEvent[],
	payloadsByEventId: ReadonlyMap<string, unknown>,
	fields: readonly CompletionEvidenceField[]
): void {
	const declaredById = new Map<string, SignedFieldDeclaration>();
	for (const event of auditEvents) {
		if (event.eventType !== SIGNED_EVENT_TYPE) continue;
		const payload: unknown = payloadsByEventId.get(event.id);
		for (const declared of extractSignedFieldDeclarations(payload)) {
			if (declaredById.has(declared.id)) {
				throw new CompletionArtifactIntegrityError(
					'Completion audit trail declares the same field more than once'
				);
			}
			declaredById.set(declared.id, declared);
		}
	}
	if (declaredById.size !== fields.length) {
		throw new CompletionArtifactIntegrityError(
			'Field evidence does not match the signed audit trail'
		);
	}
	for (const field of fields) {
		const declared: SignedFieldDeclaration | undefined = declaredById.get(field.id);
		if (
			declared === undefined ||
			declared.fieldType !== field.fieldType ||
			declared.valueSha256 !== field.valueSha256
		) {
			throw new CompletionArtifactIntegrityError(
				'Field evidence does not match the signed audit trail'
			);
		}
	}
}

/**
 * Automatic signing dates are server-owned evidence, so completion proves them
 * twice: the frozen zone must match the hash-chained `envelope.fields_placed`
 * payload, and each persisted value must equal the date of the verified
 * `recipient.signed` instant that stored it in that zone. A legacy field set
 * (no automatic dates) passes through untouched.
 */
function verifyAutomaticSigningDates(
	auditEvents: readonly CompletionEvidenceAuditEvent[],
	payloadsByEventId: ReadonlyMap<string, unknown>,
	fields: readonly CompletionEvidenceField[]
): void {
	const automatic: readonly CompletionEvidenceField[] = fields.filter(
		(field: CompletionEvidenceField): boolean => field.dateMode !== undefined
	);
	if (automatic.length === 0) return;
	const placement: CompletionEvidenceAuditEvent | undefined = auditEvents
		.filter((event: CompletionEvidenceAuditEvent): boolean => event.eventType === PLACED_EVENT_TYPE)
		.reduce<CompletionEvidenceAuditEvent | undefined>(
			(latest, event) =>
				latest === undefined || event.sequence > latest.sequence ? event : latest,
			undefined
		);
	const placedPayload: unknown =
		placement === undefined ? undefined : payloadsByEventId.get(placement.id);
	if (
		placement === undefined ||
		typeof placedPayload !== 'object' ||
		placedPayload === null ||
		!placementDateOptionsMatch(
			JSON.stringify(placedPayload),
			fields.map((field: CompletionEvidenceField) => ({
				id: field.id,
				...dateOptionsProperties(field)
			}))
		)
	) {
		throw new CompletionArtifactIntegrityError(
			'Automatic signing date options do not match the attested field placement'
		);
	}
	const signedAtByFieldId: Map<string, string> = new Map();
	for (const event of auditEvents) {
		if (event.eventType !== SIGNED_EVENT_TYPE) continue;
		for (const declared of extractSignedFieldDeclarations(payloadsByEventId.get(event.id))) {
			signedAtByFieldId.set(declared.id, event.occurredAt);
		}
	}
	for (const field of automatic) {
		const signedAt: string | undefined = signedAtByFieldId.get(field.id);
		let expected: string | null = null;
		if (signedAt !== undefined && field.dateTimeZone !== undefined) {
			try {
				expected = JSON.stringify(formatSigningDate(signedAt, field.dateTimeZone));
			} catch {
				expected = null;
			}
		}
		if (expected === null || field.fieldType !== 'date' || field.valueJson !== expected) {
			throw new CompletionArtifactIntegrityError(
				'Automatic signing date does not match its verified signing instant'
			);
		}
	}
}

function extractSignedFieldDeclarations(payload: unknown): readonly SignedFieldDeclaration[] {
	if (
		typeof payload !== 'object' ||
		payload === null ||
		!Array.isArray((payload as Record<string, unknown>).fields)
	) {
		throw new CompletionArtifactIntegrityError(
			'Signed audit event payload is missing its field declarations'
		);
	}
	const declared: SignedFieldDeclaration[] = [];
	for (const candidate of (payload as { fields: readonly unknown[] }).fields) {
		if (
			typeof candidate !== 'object' ||
			candidate === null ||
			typeof (candidate as Record<string, unknown>).id !== 'string' ||
			typeof (candidate as Record<string, unknown>).fieldType !== 'string' ||
			typeof (candidate as Record<string, unknown>).valueSha256 !== 'string' ||
			!SHA256_PATTERN.test((candidate as Record<string, unknown>).valueSha256 as string)
		) {
			throw new CompletionArtifactIntegrityError(
				'Signed audit event payload has a malformed field declaration'
			);
		}
		declared.push(candidate as SignedFieldDeclaration);
	}
	return declared;
}

interface ReadyRecipientDeclaration {
	id: string;
	role: string;
	routingOrder: number;
}

/**
 * The `recipient` table is not itself part of the hashed audit chain, so a
 * row inserted, deleted, or given a substituted role/routing order would
 * otherwise slip past chain verification undetected. This requires the
 * complete recipient set to equal — exactly — the `payload.recipients`
 * declared by the latest `envelope.ready` event before send. Reopen and
 * re-ready may append earlier ready events; the send payload's
 * `readyAuditEventId` must name that latest ready event, and no
 * `envelope.reopened` may follow it before send. A historical send payload
 * without `readyAuditEventId` is accepted only in the pre-reopen shape —
 * exactly one `envelope.ready` and no `envelope.reopened` — where that sole
 * ready event is the only anchor the send could have pinned.
 */
function verifyRecipientRosterMatchesReadyEvent(
	auditEvents: readonly CompletionEvidenceAuditEvent[],
	payloadsByEventId: ReadonlyMap<string, unknown>,
	recipients: readonly CompletionEvidenceRecipient[]
): void {
	const readyEvents: readonly CompletionEvidenceAuditEvent[] = auditEvents.filter(
		(event: CompletionEvidenceAuditEvent): boolean => event.eventType === READY_EVENT_TYPE
	);
	if (readyEvents.length < 1) {
		throw new CompletionArtifactIntegrityError(
			'Completion audit trail must contain an envelope.ready event'
		);
	}
	const latestReady: CompletionEvidenceAuditEvent = readyEvents.reduce(
		(
			current: CompletionEvidenceAuditEvent,
			candidate: CompletionEvidenceAuditEvent
		): CompletionEvidenceAuditEvent => (candidate.sequence > current.sequence ? candidate : current)
	);
	const sentEvents: readonly CompletionEvidenceAuditEvent[] = auditEvents.filter(
		(event: CompletionEvidenceAuditEvent): boolean => event.eventType === SENT_EVENT_TYPE
	);
	if (sentEvents.length > 1) {
		throw new CompletionArtifactIntegrityError(
			'Completion evidence has more than one envelope.sent event'
		);
	}
	const sentEvent: CompletionEvidenceAuditEvent | undefined = sentEvents[0];
	if (sentEvent !== undefined) {
		if (latestReady.sequence >= sentEvent.sequence) {
			throw new CompletionArtifactIntegrityError(
				'Latest envelope.ready event is not an earlier send anchor'
			);
		}
		if (
			auditEvents.some(
				(event: CompletionEvidenceAuditEvent): boolean =>
					(event.eventType === READY_EVENT_TYPE || event.eventType === REOPENED_EVENT_TYPE) &&
					event.sequence > latestReady.sequence &&
					event.sequence < sentEvent.sequence
			)
		) {
			throw new CompletionArtifactIntegrityError(
				'Latest envelope.ready event was superseded before send'
			);
		}
		const sentPayload: unknown = payloadsByEventId.get(sentEvent.id);
		if (typeof sentPayload !== 'object' || sentPayload === null || Array.isArray(sentPayload)) {
			throw new CompletionArtifactIntegrityError(
				'envelope.sent audit trail does not anchor the latest envelope.ready event'
			);
		}
		const anchoredReadyId: unknown = (sentPayload as Record<string, unknown>).readyAuditEventId;
		if (anchoredReadyId === undefined) {
			if (
				readyEvents.length !== 1 ||
				auditEvents.some(
					(event: CompletionEvidenceAuditEvent): boolean => event.eventType === REOPENED_EVENT_TYPE
				)
			) {
				throw new CompletionArtifactIntegrityError(
					'envelope.sent audit trail does not name the envelope.ready event it anchors'
				);
			}
		} else if (anchoredReadyId !== latestReady.id) {
			throw new CompletionArtifactIntegrityError(
				'envelope.sent audit trail does not anchor the latest envelope.ready event'
			);
		}
	} else if (readyEvents.length !== 1) {
		throw new CompletionArtifactIntegrityError(
			'Completion audit trail must contain exactly one envelope.ready event'
		);
	}
	const declared: readonly ReadyRecipientDeclaration[] = extractReadyRecipientDeclarations(
		payloadsByEventId.get(latestReady.id)
	);
	const declaredById = new Map<string, ReadyRecipientDeclaration>();
	for (const entry of declared) {
		if (declaredById.has(entry.id)) {
			throw new CompletionArtifactIntegrityError(
				'envelope.ready audit trail declares the same recipient more than once'
			);
		}
		declaredById.set(entry.id, entry);
	}
	if (declaredById.size !== recipients.length) {
		throw new CompletionArtifactIntegrityError(
			'Recipient evidence does not match the envelope.ready audit trail'
		);
	}
	for (const recipient of recipients) {
		const entry: ReadyRecipientDeclaration | undefined = declaredById.get(recipient.id);
		if (
			entry === undefined ||
			entry.role !== recipient.role ||
			entry.routingOrder !== recipient.routingOrder
		) {
			throw new CompletionArtifactIntegrityError(
				'Recipient evidence does not match the envelope.ready audit trail'
			);
		}
	}
}

function extractReadyRecipientDeclarations(payload: unknown): readonly ReadyRecipientDeclaration[] {
	if (
		typeof payload !== 'object' ||
		payload === null ||
		!Array.isArray((payload as Record<string, unknown>).recipients)
	) {
		throw new CompletionArtifactIntegrityError(
			'envelope.ready audit event payload is missing its recipient declarations'
		);
	}
	const declared: ReadyRecipientDeclaration[] = [];
	for (const candidate of (payload as { recipients: readonly unknown[] }).recipients) {
		if (
			typeof candidate !== 'object' ||
			candidate === null ||
			typeof (candidate as Record<string, unknown>).id !== 'string' ||
			typeof (candidate as Record<string, unknown>).role !== 'string' ||
			typeof (candidate as Record<string, unknown>).routingOrder !== 'number'
		) {
			throw new CompletionArtifactIntegrityError(
				'envelope.ready audit event payload has a malformed recipient declaration'
			);
		}
		declared.push(candidate as ReadyRecipientDeclaration);
	}
	return declared;
}

/**
 * `recipient.decisionEventId`/`decisionOccurredAt` come from a SQL lookup
 * that is not itself part of the hashed chain. Rather than trust that lookup,
 * this requires it to point at an event that the chain verification actually
 * verified, with a matching actor and timestamp, of the type appropriate to
 * that recipient's own role: a signer's decision must be `recipient.signed`,
 * an approver's must be `recipient.approved` — one cannot stand in for the
 * other. Because this manifest is only ever built for an envelope that has
 * reached `completed`, every actionable (signer/approver) recipient is
 * required by that same completion invariant to already have `status:
 * 'completed'` and a matching decision; CC/observer/prefill recipients are
 * never actionable and must have no decision at all.
 */
function verifyRecipientDecisionsMatchAuditTrail(
	auditEvents: readonly CompletionEvidenceAuditEvent[],
	recipients: readonly CompletionEvidenceRecipient[]
): void {
	const eventsById = new Map<string, CompletionEvidenceAuditEvent>(
		auditEvents.map((event: CompletionEvidenceAuditEvent) => [event.id, event] as const)
	);
	for (const recipient of recipients) {
		if (!isActionableRecipientRole(recipient.role)) {
			if (recipient.decisionEventId !== null || recipient.decisionOccurredAt !== null) {
				throw new CompletionArtifactIntegrityError(
					'Non-actionable recipient has a signed or approved decision'
				);
			}
			continue;
		}
		const expectedEventType: string =
			recipient.role === 'signer' ? SIGNED_EVENT_TYPE : APPROVED_EVENT_TYPE;
		if (
			recipient.status !== 'completed' ||
			recipient.decisionEventId === null ||
			recipient.decisionOccurredAt === null
		) {
			throw new CompletionArtifactIntegrityError(
				'Actionable recipient in a completed envelope is missing a completed decision'
			);
		}
		const event: CompletionEvidenceAuditEvent | undefined = eventsById.get(
			recipient.decisionEventId
		);
		if (
			event === undefined ||
			event.eventType !== expectedEventType ||
			event.actorId !== recipient.id ||
			event.occurredAt !== recipient.decisionOccurredAt
		) {
			throw new CompletionArtifactIntegrityError(
				'Recipient decision does not match the verified audit trail'
			);
		}
	}
}

/** Deterministic fixed-key JSON: identical evidence always serializes identically. */
export function canonicalManifestJson(manifest: CompletionManifestV1): string {
	const json: string = JSON.stringify(manifest);
	assertBoundedSourceBytes(json, 'Completion manifest JSON');
	return json;
}

export function renderCompletionMarkdown(manifest: CompletionManifestV1): string {
	const lines: string[] = [
		`# Completion evidence — ${manifest.envelopeId}`,
		'',
		`- Title: ${escapeMarkdownCell(manifest.title)}`,
		`- Sent commit: ${manifest.sentCommitSha}`,
		`- Draft archive SHA-256: ${manifest.draftArchiveSha256}`,
		`- Field generation: ${manifest.fieldGeneration}`,
		`- Completed at: ${manifest.completedAt}`,
		...(manifest.documentSetHash === undefined
			? []
			: [`- Document set hash: ${manifest.documentSetHash}`]),
		'',
		'## Documents',
		'',
		...(manifest.documents.some((document) => document.kind !== undefined)
			? [
					'| ID | Kind | Position | Title | Path | SHA-256 | Pages | Bytes |',
					'| --- | --- | --- | --- | --- | --- | --- | --- |'
				]
			: ['| Path | SHA-256 |', '| --- | --- |'])
	];
	for (const document of manifest.documents) {
		if (document.kind !== undefined) {
			lines.push(
				`| ${escapeMarkdownCell(document.id ?? '')} | ${escapeMarkdownCell(document.kind)} | ${document.position ?? ''} | ${escapeMarkdownCell(document.title ?? '')} | ${escapeMarkdownCell(document.path ?? '')} | ${escapeMarkdownCell(document.sha256)} | ${document.pageCount ?? ''} | ${document.byteSize ?? ''} |`
			);
			continue;
		}
		lines.push(
			`| ${escapeMarkdownCell(document.path ?? '')} | ${escapeMarkdownCell(document.sha256)} |`
		);
	}
	lines.push(
		'',
		'## Recipients',
		'',
		'| ID | Role | Routing order | Status | Decision event | Decision at |',
		'| --- | --- | --- | --- | --- | --- |'
	);
	for (const recipient of manifest.recipients) {
		const decisionEventId: string =
			recipient.decisionEventId === null ? '-' : escapeMarkdownCell(recipient.decisionEventId);
		const decisionAt: string =
			recipient.decisionAt === null ? '-' : escapeMarkdownCell(recipient.decisionAt);
		lines.push(
			`| ${escapeMarkdownCell(recipient.id)} | ${escapeMarkdownCell(recipient.role)} | ${recipient.routingOrder} | ${escapeMarkdownCell(recipient.status)} | ${decisionEventId} | ${decisionAt} |`
		);
	}
	lines.push('', '## Fields', '', '| ID | Type | Value SHA-256 |', '| --- | --- | --- |');
	for (const field of manifest.fields) {
		lines.push(
			`| ${escapeMarkdownCell(field.id)} | ${escapeMarkdownCell(field.fieldType)} | ${escapeMarkdownCell(field.valueSha256)} |`
		);
	}
	lines.push(
		'',
		'## Audit proof',
		'',
		`- Anchor event type: ${escapeMarkdownCell(manifest.auditProof.anchorEventType)}`,
		`- Anchor event ID: ${escapeMarkdownCell(manifest.auditProof.anchorEventId)}`,
		`- Head sequence: ${manifest.auditProof.headSequence}`,
		`- Verified event count: ${manifest.auditProof.verifiedEventCount}`,
		'- Hash chain: every stored event hash was independently re-derived from its recorded fields, and the chain was verified end-to-end through the envelope.completed anchor. This is not a tamper-proof guarantee — a whole-chain database rewrite that recomputes every hash consistently would pass this check. Detecting that requires an external signed/published anchor, which is out of scope for this artifact.',
		''
	);
	if (manifest.signingInstructions !== undefined) {
		const evidence: CompletionSigningInstructionEvidence = manifest.signingInstructions;
		lines.push(
			'## Signing instructions',
			'',
			`- Send event hash: ${escapeMarkdownCell(evidence.sentEventHash)}`,
			`- Sent PDF SHA-256 (in order): ${evidence.sentPdfSha256.map(escapeMarkdownCell).join(', ')}`,
			'',
			'| Recipient | Locale | Instruction text SHA-256 | Field generation | Signed at |',
			'| --- | --- | --- | --- | --- |'
		);
		for (const party of evidence.parties) {
			lines.push(
				`| ${escapeMarkdownCell(party.recipientId)} | ${party.signingInstruction.locale} | ${escapeMarkdownCell(party.signingInstruction.textSha256)} | ${party.signingInstruction.fieldGeneration} | ${escapeMarkdownCell(party.signedAt)} |`
			);
		}
		lines.push('');
	}
	const markdown: string = lines.join('\n');
	assertBoundedSourceBytes(markdown, 'Completion manifest Markdown');
	return markdown;
}

/** Deterministic gzip matching the existing draft-archive fflate convention: level 9, mtime 0. */
export function gzipCompletionArtifact(source: string): Uint8Array {
	const encoded: Uint8Array = new TextEncoder().encode(source);
	assertBoundedBytes(encoded, MAX_MANIFEST_SOURCE_BYTES, 'Completion artifact source');
	const gzipped: Uint8Array = gzipSync(encoded, { level: 9, mtime: 0 });
	assertBoundedBytes(gzipped, MAX_MANIFEST_GZIP_BYTES, 'Completion artifact gzip output');
	return gzipped;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digestInput: Uint8Array<ArrayBuffer> =
		bytes.buffer instanceof ArrayBuffer
			? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
			: Uint8Array.from(bytes);
	const digest: ArrayBuffer = await crypto.subtle.digest('SHA-256', digestInput);
	return Array.from(new Uint8Array(digest), (byte: number): string =>
		byte.toString(16).padStart(2, '0')
	).join('');
}

export async function sha256TextHex(value: string): Promise<string> {
	return sha256Hex(new TextEncoder().encode(value));
}

function assertBoundedSourceBytes(value: string, label: string): void {
	assertBoundedBytes(new TextEncoder().encode(value), MAX_MANIFEST_SOURCE_BYTES, label);
}

function assertBoundedBytes(bytes: Uint8Array, maximumBytes: number, label: string): void {
	if (bytes.byteLength > maximumBytes) {
		throw new CompletionArtifactBoundExceededError(`${label} exceeds the size limit`);
	}
}

function escapeMarkdownCell(value: string): string {
	return value.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replaceAll('\n', ' ');
}

export const COMPLETION_ARTIFACT_PUBLISHED_EVENT_TYPE: string = PUBLISHED_EVENT_TYPE;
