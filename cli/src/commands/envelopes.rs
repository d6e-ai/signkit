use crate::args::{
    EnvelopeCommitArgs, EnvelopeCreateArgs, EnvelopeDocumentOrderArgs, EnvelopeEvidenceArgs,
    EnvelopeExportDocxArgs, EnvelopeFieldsArgs, EnvelopeIdArg, EnvelopeImportDocxArgs,
    EnvelopeIssueArgs, EnvelopeListArgs, EnvelopePdfArgs, EnvelopePdfSealDownloadArgs,
    EnvelopePdfSealRequestArgs, EnvelopeReadyArgs, EnvelopeRevisionArgs, EnvelopeRevisionDiffArgs,
    EnvelopeRevisionsArgs, EnvelopeSendArgs, EnvelopeUploadPdfArgs, EnvelopeVoidArgs,
    EnvelopesSubcommand, EvidenceFormat, RevisionDiffFormatArg,
};
use crate::client::{BinaryGetSpec, SignKitClient};
use crate::error::CliError;
use crate::io::{
    overlay_string, overlay_u64, read_docx_bytes, read_json_object, read_json_value,
    read_pdf_bytes, resolve_idempotency_key, write_output_bytes,
};
use crate::output::print_success;
use crate::types::{
    is_valid_uuid_v7, ArtifactDownloadReceipt, CompletionArtifactResponse, DeliveryStatusResponse,
    DocumentOrderRequest, DocxExportReceipt, DraftCommitRequest, DraftCommitResponse,
    DraftExactRevision, DraftRevisionHistoryPage, DraftWorkspaceSnapshot, EnvelopeCreateRequest,
    EnvelopeCreateResponse, EnvelopeGetResponse, EnvelopeListPage, IssueEnvelopeRequest,
    IssueEnvelopeResponse, PdfSealRequestResponse, PdfSealStatusResponse, PlaceFieldsRequest,
    PlaceFieldsResponse, ReadyEnvelopeRequest, ReadyEnvelopeResponse, RequestPdfSealBody,
    RevisionDiffResponse, SendEnvelopeRequest, SendEnvelopeResponse, VoidEnvelopeRequest,
    VoidEnvelopeResponse,
};

pub fn is_offline(subcommand: &EnvelopesSubcommand) -> bool {
    match subcommand {
        EnvelopesSubcommand::Commit(args) => args.example || args.validate_only,
        EnvelopesSubcommand::Ready(args) => args.example || args.validate_only,
        EnvelopesSubcommand::Fields(args) => args.example || args.validate_only,
        EnvelopesSubcommand::Send(args) => args.example || args.validate_only,
        EnvelopesSubcommand::Issue(args) => args.example || args.validate_only,
        EnvelopesSubcommand::Void(args) => args.example || args.validate_only,
        _ => false,
    }
}

pub fn execute_offline(
    subcommand: &EnvelopesSubcommand,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    match subcommand {
        EnvelopesSubcommand::Commit(args) => {
            if args.example {
                crate::validation::print_example(
                    crate::validation::EXAMPLE_COMMIT_JSON,
                    raw,
                    pretty,
                )?;
                return Ok(());
            }
            if args.validate_only {
                let mut object = read_json_object(&args.file)?;
                overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
                let receipt = crate::validation::validate_commit_payload(
                    &object,
                    args.envelope_id.as_deref(),
                )?;
                print_success(&receipt, raw, pretty)?;
                return Ok(());
            }
        }
        EnvelopesSubcommand::Ready(args) => {
            if args.example {
                crate::validation::print_example(
                    crate::validation::EXAMPLE_READY_JSON,
                    raw,
                    pretty,
                )?;
                return Ok(());
            }
            if args.validate_only {
                let mut object = read_json_object(&args.file)?;
                overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
                let receipt = crate::validation::validate_ready_payload(
                    &object,
                    args.envelope_id.as_deref(),
                )?;
                print_success(&receipt, raw, pretty)?;
                return Ok(());
            }
        }
        EnvelopesSubcommand::Fields(args) => {
            if args.example {
                crate::validation::print_example(
                    crate::validation::EXAMPLE_FIELDS_JSON,
                    raw,
                    pretty,
                )?;
                return Ok(());
            }
            if args.validate_only {
                let mut object = read_json_object(&args.file)?;
                overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
                overlay_u64(
                    &mut object,
                    "expectedFieldGeneration",
                    args.expected_field_generation,
                );
                let receipt = crate::validation::validate_fields_payload(
                    &object,
                    args.envelope_id.as_deref(),
                )?;
                print_success(&receipt, raw, pretty)?;
                return Ok(());
            }
        }
        EnvelopesSubcommand::Send(args) => {
            if args.example {
                crate::validation::print_example(
                    crate::validation::EXAMPLE_SEND_JSON,
                    raw,
                    pretty,
                )?;
                return Ok(());
            }
            if args.validate_only {
                let mut object = read_json_object(&args.file)?;
                overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
                overlay_string(
                    &mut object,
                    "expectedReadyAuditEventId",
                    args.expected_ready_audit_event_id.as_deref(),
                );
                let receipt =
                    crate::validation::validate_send_payload(&object, args.envelope_id.as_deref())?;
                print_success(&receipt, raw, pretty)?;
                return Ok(());
            }
        }
        EnvelopesSubcommand::Issue(args) => {
            if args.example {
                crate::validation::print_example(
                    crate::validation::EXAMPLE_ISSUE_JSON,
                    raw,
                    pretty,
                )?;
                return Ok(());
            }
            if args.validate_only {
                let object: serde_json::Map<String, serde_json::Value> =
                    build_issue_payload_object(args)?;
                let receipt: crate::types::ValidationReceipt =
                    crate::validation::validate_issue_payload(
                        &object,
                        args.envelope_id.as_deref(),
                    )?;
                print_success(&receipt, raw, pretty)?;
                return Ok(());
            }
        }
        EnvelopesSubcommand::Void(args) => {
            if args.example {
                crate::validation::print_example(
                    crate::validation::EXAMPLE_VOID_JSON,
                    raw,
                    pretty,
                )?;
                return Ok(());
            }
            if args.validate_only {
                let mut object = read_json_object(&args.file)?;
                overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
                overlay_string(
                    &mut object,
                    "expectedStatus",
                    args.expected_status.as_deref(),
                );
                let receipt =
                    crate::validation::validate_void_payload(&object, args.envelope_id.as_deref())?;
                print_success(&receipt, raw, pretty)?;
                return Ok(());
            }
        }
        _ => {}
    }
    Ok(())
}

pub async fn execute(
    client: &SignKitClient,
    subcommand: EnvelopesSubcommand,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    if is_offline(&subcommand) {
        return execute_offline(&subcommand, raw, pretty);
    }
    match subcommand {
        EnvelopesSubcommand::List(args) => list_envelopes(client, args, raw, pretty).await,
        EnvelopesSubcommand::Get(args) => get_envelope(client, args, raw, pretty).await,
        EnvelopesSubcommand::Draft(args) => get_draft(client, args, raw, pretty).await,
        EnvelopesSubcommand::Deliveries(args) => get_deliveries(client, args, raw, pretty).await,
        EnvelopesSubcommand::Create(args) => create_envelope(client, args, raw, pretty).await,
        EnvelopesSubcommand::Commit(args) => commit_draft(client, args, raw, pretty).await,
        EnvelopesSubcommand::Ready(args) => ready_envelope(client, args, raw, pretty).await,
        EnvelopesSubcommand::Fields(args) => place_fields(client, args, raw, pretty).await,
        EnvelopesSubcommand::Send(args) => send_envelope(client, args, raw, pretty).await,
        EnvelopesSubcommand::Issue(args) => issue_envelope(client, args, raw, pretty).await,
        EnvelopesSubcommand::Void(args) => void_envelope(client, args, raw, pretty).await,
        EnvelopesSubcommand::ImportDocx(args) => import_docx(client, args, raw, pretty).await,
        EnvelopesSubcommand::UploadPdf(args) => upload_pdf(client, args, raw, pretty).await,
        EnvelopesSubcommand::DocumentOrder(args) => document_order(client, args, raw, pretty).await,
        EnvelopesSubcommand::ExportDocx(args) => export_docx(client, args, raw, pretty).await,
        EnvelopesSubcommand::CompletionArtifact(args) => {
            get_completion_artifact(client, args, raw, pretty).await
        }
        EnvelopesSubcommand::Evidence(args) => download_evidence(client, args, raw, pretty).await,
        EnvelopesSubcommand::Pdf(args) => download_pdf(client, args, raw, pretty).await,
        EnvelopesSubcommand::PdfSealRequest(args) => {
            request_pdf_seal(client, args, raw, pretty).await
        }
        EnvelopesSubcommand::PdfSealStatus(args) => {
            get_pdf_seal_status(client, args, raw, pretty).await
        }
        EnvelopesSubcommand::PdfSealDownload(args) => {
            download_pdf_seal(client, args, raw, pretty).await
        }
        EnvelopesSubcommand::Revisions(args) => list_revisions(client, args, raw, pretty).await,
        EnvelopesSubcommand::Revision(args) => get_revision(client, args, raw, pretty).await,
        EnvelopesSubcommand::RevisionDiff(args) => diff_revisions(client, args, raw, pretty).await,
    }
}

async fn list_envelopes(
    client: &SignKitClient,
    args: EnvelopeListArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    let limit = args.limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(CliError::usage(format!(
            "Limit must be between 1 and 100, received {limit}."
        )));
    }

    if let Some(ref cursor) = args.cursor {
        if !is_valid_uuid_v7(cursor) {
            return Err(CliError::usage(format!(
                "Invalid pagination cursor '{cursor}'. Cursors must be canonical lowercase RFC 9562 UUIDv7."
            )));
        }
    }

    let limit_str = limit.to_string();
    let mut query_params: Vec<(&str, &str)> = vec![("limit", &limit_str)];
    if let Some(ref cursor) = args.cursor {
        query_params.push(("cursor", cursor.as_str()));
    }

    let page: EnvelopeListPage = client.get("/api/v1/envelopes", &query_params, true).await?;

    print_success(&page, raw, pretty)?;
    Ok(())
}

async fn get_envelope(
    client: &SignKitClient,
    args: EnvelopeIdArg,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    let path = format!("/api/v1/envelopes/{}", args.envelope_id);
    let resp: EnvelopeGetResponse = client.get(&path, &[], true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

async fn get_draft(
    client: &SignKitClient,
    args: EnvelopeIdArg,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    let path = format!("/api/v1/envelopes/{}/draft", args.envelope_id);
    let snapshot: DraftWorkspaceSnapshot = client.get(&path, &[], true).await?;
    print_success(&snapshot, raw, pretty)?;
    Ok(())
}

async fn get_deliveries(
    client: &SignKitClient,
    args: EnvelopeIdArg,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    let path = format!("/api/v1/envelopes/{}/deliveries", args.envelope_id);
    let resp: DeliveryStatusResponse = client.get(&path, &[], true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

async fn get_completion_artifact(
    client: &SignKitClient,
    args: EnvelopeIdArg,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    let path = format!("/api/v1/envelopes/{}/completion-artifact", args.envelope_id);
    let resp: CompletionArtifactResponse = client.get(&path, &[], true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

async fn create_envelope(
    client: &SignKitClient,
    args: EnvelopeCreateArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    let request = match (args.title.as_deref(), args.file.as_deref()) {
        (Some(title), None) => {
            let trimmed = title.trim();
            if trimmed.is_empty() || trimmed.len() > 200 {
                return Err(CliError::usage(
                    "Envelope title must contain 1-200 characters.",
                ));
            }
            EnvelopeCreateRequest {
                title: trimmed.to_string(),
            }
        }
        (None, Some(path)) => {
            let value = read_json_value(path)?;
            serde_json::from_value(value).map_err(|err| {
                CliError::usage(format!("Create JSON did not match {{ title }}: {err}"))
            })?
        }
        (None, None) => {
            return Err(CliError::usage(
                "Provide --title or --file PATH (use '-' for stdin).",
            ));
        }
        (Some(_), Some(_)) => {
            return Err(CliError::usage("Use either --title or --file, not both."));
        }
    };
    let idempotency_key = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let resp: EnvelopeCreateResponse = client
        .post("/api/v1/envelopes", &request, &idempotency_key, true)
        .await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

async fn commit_draft(
    client: &SignKitClient,
    args: EnvelopeCommitArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    let envelope_id = match args.envelope_id.as_deref() {
        Some(id) => id,
        None => {
            return Err(CliError::usage(
                "Envelope ID is required. Specify ENVELOPE_ID as a positional argument.",
            ));
        }
    };
    validate_envelope_id(envelope_id)?;
    let mut object = read_json_object(&args.file)?;
    overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
    let _receipt = crate::validation::validate_commit_payload(&object, Some(envelope_id))?;
    let request: DraftCommitRequest = serde_json::from_value(serde_json::Value::Object(object))
        .map_err(|err| {
            CliError::usage(format!(
                "Commit JSON did not match the required schema: {err}"
            ))
        })?;
    let idempotency_key = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let path = format!("/api/v1/envelopes/{envelope_id}/draft/commits");
    let resp: DraftCommitResponse = client.post(&path, &request, &idempotency_key, true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

async fn ready_envelope(
    client: &SignKitClient,
    args: EnvelopeReadyArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    let envelope_id = match args.envelope_id.as_deref() {
        Some(id) => id,
        None => {
            return Err(CliError::usage(
                "Envelope ID is required. Specify ENVELOPE_ID as a positional argument.",
            ));
        }
    };
    validate_envelope_id(envelope_id)?;
    let mut object = read_json_object(&args.file)?;
    overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
    let _receipt = crate::validation::validate_ready_payload(&object, Some(envelope_id))?;
    let request: ReadyEnvelopeRequest = serde_json::from_value(serde_json::Value::Object(object))
        .map_err(|err| {
        CliError::usage(format!(
            "Ready JSON did not match the required schema: {err}"
        ))
    })?;
    let idempotency_key = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let path = format!("/api/v1/envelopes/{envelope_id}/ready");
    let resp: ReadyEnvelopeResponse = client.post(&path, &request, &idempotency_key, true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

async fn place_fields(
    client: &SignKitClient,
    args: EnvelopeFieldsArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    let envelope_id = match args.envelope_id.as_deref() {
        Some(id) => id,
        None => {
            return Err(CliError::usage(
                "Envelope ID is required. Specify ENVELOPE_ID as a positional argument.",
            ));
        }
    };
    validate_envelope_id(envelope_id)?;
    let mut object = read_json_object(&args.file)?;
    overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
    overlay_u64(
        &mut object,
        "expectedFieldGeneration",
        args.expected_field_generation,
    );
    let _receipt = crate::validation::validate_fields_payload(&object, Some(envelope_id))?;
    let request: PlaceFieldsRequest = serde_json::from_value(serde_json::Value::Object(object))
        .map_err(|err| {
            CliError::usage(format!(
                "Fields JSON did not match the required schema: {err}"
            ))
        })?;
    let idempotency_key = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let path = format!("/api/v1/envelopes/{envelope_id}/fields");
    let resp: PlaceFieldsResponse = client.post(&path, &request, &idempotency_key, true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

async fn send_envelope(
    client: &SignKitClient,
    args: EnvelopeSendArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    let envelope_id = match args.envelope_id.as_deref() {
        Some(id) => id,
        None => {
            return Err(CliError::usage(
                "Envelope ID is required. Specify ENVELOPE_ID as a positional argument.",
            ));
        }
    };
    validate_envelope_id(envelope_id)?;
    let mut object = read_json_object(&args.file)?;
    overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
    overlay_string(
        &mut object,
        "expectedReadyAuditEventId",
        args.expected_ready_audit_event_id.as_deref(),
    );
    let _receipt = crate::validation::validate_send_payload(&object, Some(envelope_id))?;
    let request: SendEnvelopeRequest = serde_json::from_value(serde_json::Value::Object(object))
        .map_err(|err| {
            CliError::usage(format!(
                "Send JSON did not match the required schema: {err}"
            ))
        })?;
    let idempotency_key = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let path = format!("/api/v1/envelopes/{envelope_id}/send");
    let resp: SendEnvelopeResponse = client.post(&path, &request, &idempotency_key, true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

fn build_issue_payload_object(
    args: &EnvelopeIssueArgs,
) -> Result<serde_json::Map<String, serde_json::Value>, CliError> {
    if args.file.is_some() && !args.cc.is_empty() {
        return Err(CliError::usage("Use either --file or --cc, not both."));
    }
    if let Some(ref file_path) = args.file {
        let mut object: serde_json::Map<String, serde_json::Value> = read_json_object(file_path)?;
        overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
        return Ok(object);
    }
    if args.expected_generation.is_some() || !args.cc.is_empty() {
        let mut object: serde_json::Map<String, serde_json::Value> = serde_json::Map::new();
        overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
        if !args.cc.is_empty() {
            let mut recipients: Vec<serde_json::Value> = Vec::with_capacity(args.cc.len());
            for (index, spec) in args.cc.iter().enumerate() {
                let recipient: serde_json::Value =
                    crate::validation::parse_cc_recipient_spec(spec, index)?;
                recipients.push(recipient);
            }
            object.insert(
                "recipients".to_string(),
                serde_json::Value::Array(recipients),
            );
        }
        return Ok(object);
    }
    read_json_object("-")
}

async fn issue_envelope(
    client: &SignKitClient,
    args: EnvelopeIssueArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    let envelope_id: &str = match args.envelope_id.as_deref() {
        Some(id) => id,
        None => {
            return Err(CliError::usage(
                "Envelope ID is required. Specify ENVELOPE_ID as a positional argument.",
            ));
        }
    };
    validate_envelope_id(envelope_id)?;
    let object: serde_json::Map<String, serde_json::Value> = build_issue_payload_object(&args)?;
    let _receipt: crate::types::ValidationReceipt =
        crate::validation::validate_issue_payload(&object, Some(envelope_id))?;
    let request: IssueEnvelopeRequest = serde_json::from_value::<IssueEnvelopeRequest>(
        serde_json::Value::Object(object),
    )
    .map_err(|err: serde_json::Error| {
        CliError::usage(format!(
            "Issue JSON did not match the required schema: {err}"
        ))
    })?;
    let idempotency_key: String = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let path: String = format!("/api/v1/envelopes/{envelope_id}/issue");
    let resp: IssueEnvelopeResponse = client.post(&path, &request, &idempotency_key, true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

async fn void_envelope(
    client: &SignKitClient,
    args: EnvelopeVoidArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    let envelope_id = match args.envelope_id.as_deref() {
        Some(id) => id,
        None => {
            return Err(CliError::usage(
                "Envelope ID is required. Specify ENVELOPE_ID as a positional argument.",
            ));
        }
    };
    validate_envelope_id(envelope_id)?;
    let mut object = read_json_object(&args.file)?;
    overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
    overlay_string(
        &mut object,
        "expectedStatus",
        args.expected_status.as_deref(),
    );
    let _receipt = crate::validation::validate_void_payload(&object, Some(envelope_id))?;
    let request: VoidEnvelopeRequest = serde_json::from_value(serde_json::Value::Object(object))
        .map_err(|err| {
            CliError::usage(format!(
                "Void JSON did not match the required schema: {err}"
            ))
        })?;
    let idempotency_key = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let path = format!("/api/v1/envelopes/{envelope_id}/void");
    let resp: VoidEnvelopeResponse = client.post(&path, &request, &idempotency_key, true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

const DOCX_CONTENT_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MAX_DRAFT_GENERATION: u64 = 2_147_483_647;

fn validate_markdown_path(path: &str) -> Result<(), CliError> {
    if path.contains("..")
        || path.len() > 240
        || !path.starts_with("documents/")
        || !path.ends_with(".md")
    {
        return Err(CliError::usage(
            "target-path must be a Markdown file directly under documents/ (for example documents/agreement.md).",
        ));
    }
    let rest = &path["documents/".len()..path.len() - ".md".len()];
    if rest.is_empty() {
        return Err(CliError::usage(
            "target-path must be a Markdown file directly under documents/ (for example documents/agreement.md).",
        ));
    }
    let bytes = rest.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(CliError::usage(
            "target-path must be a Markdown file directly under documents/ (for example documents/agreement.md).",
        ));
    }
    if !rest
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
    {
        return Err(CliError::usage(
            "target-path must be a Markdown file directly under documents/ (for example documents/agreement.md).",
        ));
    }
    Ok(())
}

async fn import_docx(
    client: &SignKitClient,
    args: EnvelopeImportDocxArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    validate_markdown_path(&args.target_path)?;
    if args.expected_generation >= MAX_DRAFT_GENERATION {
        return Err(CliError::usage(
            "expected-generation must be an integer between 0 and 2147483646.",
        ));
    }
    let docx_bytes = read_docx_bytes(&args.file)?;
    let idempotency_key = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let generation = args.expected_generation.to_string();
    let path = format!("/api/v1/envelopes/{}/draft/docx", args.envelope_id);
    let query = [
        ("targetPath", args.target_path.as_str()),
        ("expectedGeneration", generation.as_str()),
    ];
    let resp: DraftCommitResponse = client
        .post_bytes(
            &path,
            &query,
            docx_bytes,
            DOCX_CONTENT_TYPE,
            &idempotency_key,
        )
        .await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

const PDF_CONTENT_TYPE: &str = "application/pdf";

async fn upload_pdf(
    client: &SignKitClient,
    args: EnvelopeUploadPdfArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    if args.expected_generation >= MAX_DRAFT_GENERATION {
        return Err(CliError::usage(
            "expected-generation must be an integer between 0 and 2147483646.",
        ));
    }
    if let Some(position) = args.position {
        if position > 19 {
            return Err(CliError::usage(
                "position must be an integer between 0 and 19.",
            ));
        }
    }
    let title = args.title.map(|value| value.trim().to_string());
    if let Some(ref value) = title {
        if value.is_empty()
            || value.encode_utf16().count() > 200
            || value
                .chars()
                .any(|character: char| character <= '\u{001f}' || character == '\u{007f}')
        {
            return Err(CliError::usage(
                "title must contain 1-200 characters and no control characters.",
            ));
        }
    }
    let pdf_bytes = read_pdf_bytes(&args.file)?;
    let idempotency_key = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let generation = args.expected_generation.to_string();
    let position_string = args.position.map(|position| position.to_string());
    let mut query: Vec<(&str, &str)> = vec![("expectedGeneration", generation.as_str())];
    if let Some(ref value) = title {
        query.push(("title", value.as_str()));
    }
    if let Some(ref value) = position_string {
        query.push(("position", value.as_str()));
    }
    let path = format!("/api/v1/envelopes/{}/documents/pdf", args.envelope_id);
    let response: DraftCommitResponse = client
        .post_bytes(&path, &query, pdf_bytes, PDF_CONTENT_TYPE, &idempotency_key)
        .await?;
    print_success(&response, raw, pretty)?;
    Ok(())
}

async fn document_order(
    client: &SignKitClient,
    args: EnvelopeDocumentOrderArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    let mut object = read_json_object(&args.file)?;
    overlay_u64(&mut object, "expectedGeneration", args.expected_generation);
    let request: DocumentOrderRequest = serde_json::from_value(serde_json::Value::Object(object))
        .map_err(|err| {
        CliError::usage(format!(
            "Document-order JSON did not match the required schema: {err}"
        ))
    })?;
    if request.expected_generation >= MAX_DRAFT_GENERATION {
        return Err(CliError::usage(
            "expectedGeneration must be an integer between 0 and 2147483646.",
        ));
    }
    if request.document_ids.is_empty() || request.document_ids.len() > 20 {
        return Err(CliError::usage(
            "documentIds must contain between 1 and 20 document IDs.",
        ));
    }
    for document_id in &request.document_ids {
        if !is_valid_uuid_v7(document_id) {
            return Err(CliError::usage(
                "documentIds must contain canonical lowercase RFC 9562 UUIDv7 values.",
            ));
        }
    }
    let unique_document_ids: std::collections::BTreeSet<&str> = request
        .document_ids
        .iter()
        .map(String::as_str)
        .collect::<std::collections::BTreeSet<&str>>();
    if unique_document_ids.len() != request.document_ids.len() {
        return Err(CliError::usage("documentIds must contain unique values."));
    }
    let idempotency_key = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let path = format!("/api/v1/envelopes/{}/documents/order", args.envelope_id);
    let response: DraftCommitResponse =
        client.post(&path, &request, &idempotency_key, true).await?;
    print_success(&response, raw, pretty)?;
    Ok(())
}

async fn export_docx(
    client: &SignKitClient,
    args: EnvelopeExportDocxArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    if args.output.is_empty() {
        return Err(CliError::usage(
            "Provide --output PATH (use '-' to write DOCX bytes to stdout).",
        ));
    }
    let path = format!("/api/v1/envelopes/{}/docx", args.envelope_id);
    let resp = client
        .get_bytes(&path, &[], true, BinaryGetSpec::DOCX)
        .await?;
    write_output_bytes(&args.output, &resp.bytes)?;
    if args.output != "-" {
        let receipt = DocxExportReceipt {
            path: args.output,
            bytes: resp.bytes.len() as u64,
            commit_sha: resp.commit_sha,
        };
        print_success(&receipt, raw, pretty)?;
    }
    Ok(())
}

async fn download_evidence(
    client: &SignKitClient,
    args: EnvelopeEvidenceArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    if args.output.is_empty() {
        return Err(CliError::usage(
            "Provide --output PATH (use '-' to write evidence bytes to stdout).",
        ));
    }
    let format: &'static str = args.format.as_str();
    let spec: BinaryGetSpec = match args.format {
        EvidenceFormat::Json => BinaryGetSpec::EVIDENCE_JSON,
        EvidenceFormat::Markdown => BinaryGetSpec::EVIDENCE_MARKDOWN,
    };
    let path = format!("/api/v1/envelopes/{}/evidence", args.envelope_id);
    let resp = client
        .get_bytes(&path, &[("format", format)], true, spec)
        .await?;
    write_output_bytes(&args.output, &resp.bytes)?;
    if args.output != "-" {
        let receipt = ArtifactDownloadReceipt {
            path: args.output,
            bytes: resp.bytes.len() as u64,
            format: format.to_string(),
            content_type: resp.content_type,
        };
        print_success(&receipt, raw, pretty)?;
    }
    Ok(())
}

async fn download_pdf(
    client: &SignKitClient,
    args: EnvelopePdfArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    if args.output.is_empty() {
        return Err(CliError::usage(
            "Provide --output PATH (use '-' to write PDF bytes to stdout).",
        ));
    }
    let path = format!("/api/v1/envelopes/{}/pdf", args.envelope_id);
    let resp = client
        .get_bytes(&path, &[], true, BinaryGetSpec::PDF)
        .await?;
    write_output_bytes(&args.output, &resp.bytes)?;
    if args.output != "-" {
        let receipt = ArtifactDownloadReceipt {
            path: args.output,
            bytes: resp.bytes.len() as u64,
            format: "pdf".to_string(),
            content_type: resp.content_type,
        };
        print_success(&receipt, raw, pretty)?;
    }
    Ok(())
}

async fn request_pdf_seal(
    client: &SignKitClient,
    args: EnvelopePdfSealRequestArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    let request = RequestPdfSealBody {
        requested_profile: args.profile.as_str().to_string(),
    };
    let idempotency_key = resolve_idempotency_key(args.idempotency_key.as_deref())?;
    let path = format!("/api/v1/envelopes/{}/pdf-seal", args.envelope_id);
    let resp: PdfSealRequestResponse = client.post(&path, &request, &idempotency_key, true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

async fn get_pdf_seal_status(
    client: &SignKitClient,
    args: EnvelopeIdArg,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    let path = format!("/api/v1/envelopes/{}/pdf-seal", args.envelope_id);
    let resp: PdfSealStatusResponse = client.get(&path, &[], true).await?;
    print_success(&resp, raw, pretty)?;
    Ok(())
}

async fn download_pdf_seal(
    client: &SignKitClient,
    args: EnvelopePdfSealDownloadArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    if args.output.is_empty() || args.output == "-" {
        return Err(CliError::usage(
            "Provide a regular file path with --output; sealed agreement bytes are never written to stdout.",
        ));
    }
    let path = format!("/api/v1/envelopes/{}/pdf-seal/pdf", args.envelope_id);
    let resp = client
        .get_bytes(&path, &[], true, BinaryGetSpec::SEALED_PDF)
        .await?;
    write_output_bytes(&args.output, &resp.bytes)?;
    let receipt = ArtifactDownloadReceipt {
        path: args.output,
        bytes: resp.bytes.len() as u64,
        format: "pdf".to_string(),
        content_type: resp.content_type,
    };
    print_success(&receipt, raw, pretty)?;
    Ok(())
}

/// Validates that an envelope ID is a canonical lowercase RFC 9562 UUIDv7.
fn validate_envelope_id(id: &str) -> Result<(), CliError> {
    if !is_valid_uuid_v7(id) {
        return Err(CliError::usage(format!(
            "Invalid envelope ID '{id}'. Envelope IDs must be canonical lowercase RFC 9562 UUIDv7."
        )));
    }
    Ok(())
}

/// Validates that a revision reference is an integer generation or a
/// 40-character hexadecimal Git commit SHA, matching the server's schema.
fn validate_revision_ref(revision_ref: &str) -> Result<(), CliError> {
    let is_commit_sha =
        revision_ref.len() == 40 && revision_ref.bytes().all(|b| b.is_ascii_hexdigit());
    let is_generation = !is_commit_sha
        && !revision_ref.is_empty()
        && revision_ref.len() <= 10
        && revision_ref.bytes().all(|b| b.is_ascii_digit())
        && revision_ref
            .parse::<u64>()
            .is_ok_and(|generation| generation <= 2_147_483_647);
    if !is_generation && !is_commit_sha {
        return Err(CliError::usage(format!(
            "Invalid revision reference '{revision_ref}'. Must be an integer generation or a 40-character hexadecimal commit SHA."
        )));
    }
    Ok(())
}

async fn list_revisions(
    client: &SignKitClient,
    args: EnvelopeRevisionsArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;

    let limit = args.limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(CliError::usage(format!(
            "Limit must be between 1 and 100, received {limit}."
        )));
    }

    let limit_str = limit.to_string();
    let mut query_params: Vec<(&str, &str)> = vec![("limit", &limit_str)];
    let cursor_str = args.cursor.map(|c| c.to_string());
    if let Some(ref cursor) = cursor_str {
        query_params.push(("cursor", cursor.as_str()));
    }

    let path = format!("/api/v1/envelopes/{}/revisions", args.envelope_id);
    let page: DraftRevisionHistoryPage = client.get(&path, &query_params, true).await?;
    print_success(&page, raw, pretty)?;
    Ok(())
}

async fn get_revision(
    client: &SignKitClient,
    args: EnvelopeRevisionArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    validate_revision_ref(&args.revision_ref)?;
    if let Some(ref path) = args.path {
        if path.trim().is_empty() || path.encode_utf16().count() > 240 {
            return Err(CliError::usage(
                "--path must contain 1-240 characters when provided.",
            ));
        }
    }

    let path = format!(
        "/api/v1/envelopes/{}/revisions/{}",
        args.envelope_id, args.revision_ref
    );
    let mut query_params: Vec<(&str, &str)> = Vec::new();
    if let Some(ref document_path) = args.path {
        query_params.push(("path", document_path.as_str()));
    }

    let revision: DraftExactRevision = client.get(&path, &query_params, true).await?;
    print_success(&revision, raw, pretty)?;
    Ok(())
}

async fn diff_revisions(
    client: &SignKitClient,
    args: EnvelopeRevisionDiffArgs,
    raw: bool,
    pretty: bool,
) -> Result<(), CliError> {
    validate_envelope_id(&args.envelope_id)?;
    if let Some(ref base) = args.base {
        validate_revision_ref(base)?;
    }
    if let Some(ref head) = args.head {
        validate_revision_ref(head)?;
    }

    let format_str = args.format.as_str();
    let include_unified_str = args.include_unified.unwrap_or(true).to_string();
    let mut query_params: Vec<(&str, &str)> = vec![
        ("format", format_str),
        ("includeUnified", include_unified_str.as_str()),
    ];
    if let Some(ref base) = args.base {
        query_params.push(("base", base.as_str()));
    }
    if let Some(ref head) = args.head {
        query_params.push(("head", head.as_str()));
    }

    let path = format!("/api/v1/envelopes/{}/revisions/diff", args.envelope_id);

    // The server ignores content negotiation and always returns `text/plain`
    // once `format` is `text` or `unified`, regardless of the Accept header.
    if matches!(
        args.format,
        RevisionDiffFormatArg::Text | RevisionDiffFormatArg::Unified
    ) {
        let resp = client
            .get_bytes(
                &path,
                &query_params,
                true,
                BinaryGetSpec::REVISION_DIFF_TEXT,
            )
            .await?;
        let text = String::from_utf8(resp.bytes).map_err(|err| {
            CliError::usage(format!("Server returned non-UTF-8 diff text: {err}"))
        })?;
        print!("{text}");
        return Ok(());
    }

    let diff: RevisionDiffResponse = client.get(&path, &query_params, true).await?;
    print_success(&diff, raw, pretty)?;
    Ok(())
}
