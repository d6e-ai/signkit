import { env } from '$env/dynamic/private';
import { D1CompletionPdfEvidenceStore } from '$lib/adapters/db/d1-completion-pdf-evidence-store';
import { D1EnvelopeIssueStore } from '$lib/adapters/db/d1-envelope-issue-store';
import { R2ObjectStore } from '$lib/adapters/object/r2';
import { IsomorphicGitDraftRepository } from '$lib/history/isomorphic-git-repository';
import {
	SentDocumentPdfService,
	type SentDocumentPdfPort
} from '$lib/application/documents/sent-document-pdf';
import type { CompletionPdfEvidenceStore } from '$lib/ports/completion-pdf-evidence-store';
import { EnvelopeIssueApplication, type EnvelopeIssueApplicationPort } from './issue';

export interface EnvelopeIssueRuntimeContext {
	locals: App.Locals;
	platform?: Readonly<App.Platform>;
}

export async function resolveEnvelopeIssueApplication(
	context: EnvelopeIssueRuntimeContext
): Promise<EnvelopeIssueApplicationPort | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		const bucket: R2Bucket | undefined = context.platform.env.OBJECTS;
		if (database === undefined || bucket === undefined) return null;
		const documentPdf: SentDocumentPdfPort = new SentDocumentPdfService(
			new R2ObjectStore(bucket),
			new IsomorphicGitDraftRepository(),
			new D1CompletionPdfEvidenceStore(database)
		);
		return new EnvelopeIssueApplication(new D1EnvelopeIssueStore(database), documentPdf);
	}
	const databaseUrl: string | undefined = env.DATABASE_URL;
	if (databaseUrl !== undefined && databaseUrl.trim().length > 0) {
		const { resolveS3ObjectStore } = await import('$lib/application/drafts/runtime-s3');
		const { resolvePostgresEnvelopeIssueApplication } = await import('./runtime-postgres');
		const objects = resolveS3ObjectStore({
			databaseUrl,
			endpoint: env.S3_ENDPOINT,
			region: env.S3_REGION,
			bucket: env.S3_BUCKET,
			accessKeyId: env.S3_ACCESS_KEY_ID,
			secretAccessKey: env.S3_SECRET_ACCESS_KEY,
			forcePathStyle: env.S3_FORCE_PATH_STYLE
		});
		return resolvePostgresEnvelopeIssueApplication(
			databaseUrl,
			(fieldPlacements: CompletionPdfEvidenceStore): SentDocumentPdfPort =>
				new SentDocumentPdfService(objects, new IsomorphicGitDraftRepository(), fieldPlacements)
		);
	}
	return null;
}
