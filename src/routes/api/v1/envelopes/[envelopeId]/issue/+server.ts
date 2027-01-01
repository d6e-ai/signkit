import { resolveEnvelopeIssueApplication } from '$lib/application/envelopes/issue-runtime';
import { createEnvelopeIssueHandler } from '$lib/http/envelope-issue';

export const POST = createEnvelopeIssueHandler(resolveEnvelopeIssueApplication);
