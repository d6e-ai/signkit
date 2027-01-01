use serde::de::{self, Deserializer, MapAccess, Visitor};
use serde::ser::{SerializeMap, Serializer};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;

/// Current version of the CLI output envelope.
pub const CURRENT_SCHEMA_VERSION: &str = "1";

/// Validates that a string is a canonical lowercase RFC 9562 UUIDv7.
///
/// Must match `^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`.
pub fn is_valid_uuid_v7(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    if bytes[8] != b'-' || bytes[13] != b'-' || bytes[18] != b'-' || bytes[23] != b'-' {
        return false;
    }
    // Version 7: character at index 14 must be '7'
    if bytes[14] != b'7' {
        return false;
    }
    // Variant 1: character at index 19 must be '8', '9', 'a', or 'b'
    if !matches!(bytes[19], b'8' | b'9' | b'a' | b'b') {
        return false;
    }

    for (i, &b) in bytes.iter().enumerate() {
        if i == 8 || i == 13 || i == 18 || i == 23 {
            continue;
        }
        if !b.is_ascii_digit() && !(b'a'..=b'f').contains(&b) {
            return false;
        }
    }
    true
}

/// Versioned CLI output envelope wrapping successful command responses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CliEnvelope<T> {
    pub version: String,
    pub data: T,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

impl<T> CliEnvelope<T> {
    pub fn new(data: T) -> Self {
        Self {
            version: CURRENT_SCHEMA_VERSION.to_string(),
            data,
            extra: BTreeMap::new(),
        }
    }
}

/// Default problem type per RFC 9457 Section 3.1:
/// "When this member is not present, its value is assumed to be 'about:blank'".
fn default_problem_type() -> String {
    "about:blank".to_string()
}

/// RFC 9457 Problem Details for HTTP APIs.
/// Preserves partial problem documents and unknown extension fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProblemDetail {
    #[serde(default = "default_problem_type")]
    pub r#type: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub status: u16,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub instance: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub errors: Option<Vec<ProblemValidationError>>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProblemValidationError {
    pub path: String,
    pub message: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Profile details in system capabilities.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfileDetails {
    pub database: String,
    pub objects: String,
    pub status: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Supported deployment profiles in system capabilities.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SupportedProfiles {
    pub node: ProfileDetails,
    pub cloudflare: ProfileDetails,
    pub vercel: ProfileDetails,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftHistoryCapability {
    pub format: String,
    pub archive: String,
    #[serde(rename = "trackedFiles")]
    pub tracked_files: Vec<String>,
    #[serde(rename = "commitEndpoint")]
    pub commit_endpoint: String,
    pub concurrency: String,
    pub idempotency: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadinessCapability {
    pub endpoint: String,
    pub recipients: String,
    #[serde(rename = "actionableRoles")]
    pub actionable_roles: Vec<String>,
    #[serde(rename = "observerRoles")]
    pub observer_roles: Vec<String>,
    #[serde(rename = "preSendOnlyRoles")]
    pub pre_send_only_roles: Vec<String>,
    pub concurrency: String,
    pub idempotency: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendingCapability {
    pub endpoint: String,
    pub concurrency: String,
    pub delivery: String,
    pub idempotency: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IssuingCapability {
    pub endpoint: String,
    pub recipients: String,
    pub concurrency: String,
    pub idempotency: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoidingCapability {
    pub endpoint: String,
    pub authentication: String,
    pub concurrency: String,
    #[serde(rename = "terminalCleanup")]
    pub terminal_cleanup: String,
    pub idempotency: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeliveryTransports {
    pub cloudflare: String,
    pub node: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeliveryCapability {
    #[serde(rename = "statusEndpoint")]
    pub status_endpoint: String,
    #[serde(rename = "workerEndpoint")]
    pub worker_endpoint: String,
    #[serde(rename = "workerAuthentication")]
    pub worker_authentication: String,
    pub semantics: String,
    pub transports: DeliveryTransports,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalDeclineReceiptCapability {
    #[serde(rename = "browserSession")]
    pub browser_session: String,
    pub revalidation: String,
    #[serde(rename = "retentionDays")]
    pub retention_days: u32,
    #[serde(rename = "documentAccess")]
    pub document_access: bool,
    pub mutations: bool,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientAccessCapability {
    pub endpoint: String,
    #[serde(rename = "documentsEndpoint")]
    pub documents_endpoint: String,
    #[serde(rename = "viewedEndpoint")]
    pub viewed_endpoint: String,
    #[serde(rename = "declineEndpoint")]
    pub decline_endpoint: String,
    #[serde(rename = "approveEndpoint")]
    pub approve_endpoint: String,
    #[serde(rename = "signEndpoint")]
    pub sign_endpoint: String,
    #[serde(rename = "linkExchange")]
    pub link_exchange: String,
    #[serde(rename = "webSurface")]
    pub web_surface: String,
    pub authentication: String,
    #[serde(rename = "browserSession")]
    pub browser_session: String,
    #[serde(rename = "terminalDeclineReceipt")]
    pub terminal_decline_receipt: TerminalDeclineReceiptCapability,
    pub mutations: String,
    pub roles: Vec<String>,
    pub states: Vec<String>,
    pub cache: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletionArtifactCapability {
    #[serde(rename = "statusEndpoint")]
    pub status_endpoint: String,
    #[serde(rename = "workerEndpoint")]
    pub worker_endpoint: String,
    #[serde(rename = "workerAuthentication")]
    pub worker_authentication: String,
    pub authentication: String,
    pub discovery: String,
    #[serde(rename = "manifestSchema")]
    pub manifest_schema: String,
    pub artifacts: Vec<String>,
    #[serde(rename = "auditVerification")]
    pub audit_verification: String,
    #[serde(rename = "ccDelivery")]
    pub cc_delivery: String,
    #[serde(rename = "publicArtifactGrants")]
    pub public_artifact_grants: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletionDeliveryCapability {
    #[serde(rename = "workerEndpoint")]
    pub worker_endpoint: String,
    #[serde(rename = "workerAuthentication")]
    pub worker_authentication: String,
    pub semantics: String,
    pub transports: DeliveryTransports,
    pub roles: Vec<String>,
    pub prerequisite: String,
    #[serde(rename = "tokenFormat")]
    pub token_format: String,
    #[serde(rename = "grantRetentionDays")]
    pub grant_retention_days: u32,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicCompletionArtifactCapability {
    #[serde(rename = "apiEndpoint")]
    pub api_endpoint: String,
    #[serde(rename = "linkEndpoint")]
    pub link_endpoint: String,
    pub authentication: String,
    pub formats: Vec<String>,
    #[serde(rename = "tokenPrefix")]
    pub token_prefix: String,
    pub cookies: bool,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiKeyRateLimits {
    pub durable: bool,
    #[serde(rename = "windowSeconds")]
    pub window_seconds: u32,
    #[serde(rename = "maxRequests")]
    pub max_requests: u32,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiKeyActor {
    #[serde(rename = "type")]
    pub actor_type: String,
    pub id: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiKeyAuthenticationCapability {
    pub scheme: String,
    #[serde(rename = "tokenPrefix")]
    pub token_prefix: String,
    pub authority: String,
    #[serde(rename = "effectiveAuthority")]
    pub effective_authority: String,
    #[serde(rename = "enabledScopes")]
    pub enabled_scopes: Vec<String>,
    #[serde(rename = "readEndpoints")]
    pub read_endpoints: Vec<String>,
    #[serde(rename = "writeEndpoints")]
    pub write_endpoints: BTreeMap<String, Vec<String>>,
    pub mutations: bool,
    #[serde(rename = "cookieComposition")]
    pub cookie_composition: bool,
    pub caching: String,
    #[serde(rename = "lastUsedTracking")]
    pub last_used_tracking: bool,
    #[serde(rename = "rateLimits")]
    pub rate_limits: ApiKeyRateLimits,
    pub actor: ApiKeyActor,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutomationCapability {
    #[serde(rename = "idempotencyKeys")]
    pub idempotency_keys: bool,
    #[serde(rename = "actorProvenance")]
    pub actor_provenance: bool,
    pub webhooks: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload for `GET /api/v1/system/capabilities`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilitiesResponse {
    pub name: String,
    #[serde(rename = "apiVersion")]
    pub api_version: String,
    pub runtime: String,
    #[serde(rename = "supportedProfiles")]
    pub supported_profiles: SupportedProfiles,
    #[serde(rename = "draftHistory")]
    pub draft_history: DraftHistoryCapability,
    pub readiness: ReadinessCapability,
    pub sending: SendingCapability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issuing: Option<IssuingCapability>,
    pub voiding: VoidingCapability,
    pub delivery: DeliveryCapability,
    #[serde(rename = "recipientAccess")]
    pub recipient_access: RecipientAccessCapability,
    #[serde(rename = "completionArtifact")]
    pub completion_artifact: CompletionArtifactCapability,
    #[serde(rename = "completionDelivery")]
    pub completion_delivery: CompletionDeliveryCapability,
    #[serde(rename = "publicCompletionArtifact")]
    pub public_completion_artifact: PublicCompletionArtifactCapability,
    #[serde(rename = "apiKeyAuthentication")]
    pub api_key_authentication: ApiKeyAuthenticationCapability,
    pub automation: AutomationCapability,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Status of an envelope. Extensible to support future enum variants.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnvelopeStatus {
    Draft,
    Ready,
    Sent,
    InProgress,
    Completed,
    Declined,
    Expired,
    Voided,
    Other(String),
}

impl EnvelopeStatus {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Draft => "draft",
            Self::Ready => "ready",
            Self::Sent => "sent",
            Self::InProgress => "in_progress",
            Self::Completed => "completed",
            Self::Declined => "declined",
            Self::Expired => "expired",
            Self::Voided => "voided",
            Self::Other(s) => s.as_str(),
        }
    }
}

impl Serialize for EnvelopeStatus {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for EnvelopeStatus {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let s = String::deserialize(deserializer)?;
        Ok(match s.as_str() {
            "draft" => Self::Draft,
            "ready" => Self::Ready,
            "sent" => Self::Sent,
            "in_progress" => Self::InProgress,
            "completed" => Self::Completed,
            "declined" => Self::Declined,
            "expired" => Self::Expired,
            "voided" => Self::Voided,
            _ => Self::Other(s),
        })
    }
}

/// Envelope entity returned by the API. Preserves unknown extension fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Envelope {
    pub id: String,
    #[serde(default, rename = "createdByUserId")]
    pub created_by_user_id: Option<String>,
    pub title: String,
    pub status: EnvelopeStatus,
    #[serde(rename = "repositoryGeneration")]
    pub repository_generation: u64,
    #[serde(rename = "repositoryHead")]
    pub repository_head: Option<String>,
    #[serde(rename = "repositoryArchiveSha256")]
    pub repository_archive_sha256: Option<String>,
    #[serde(rename = "sentCommitSha")]
    pub sent_commit_sha: Option<String>,
    #[serde(rename = "fieldGeneration")]
    pub field_generation: u64,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Envelope list page from `GET /api/v1/envelopes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvelopeListPage {
    pub items: Vec<Envelope>,
    #[serde(rename = "nextCursor")]
    pub next_cursor: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `GET /api/v1/envelopes/{envelopeId}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvelopeGetResponse {
    pub envelope: Envelope,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// A document tracked within the draft workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftDocument {
    pub path: String,
    pub content: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Draft workspace snapshot from `GET /api/v1/envelopes/{envelopeId}/draft`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftWorkspaceSnapshot {
    pub generation: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: Option<String>,
    #[serde(rename = "archiveSha256")]
    pub archive_sha256: Option<String>,
    pub documents: Vec<DraftDocument>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Individual recipient delivery status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicDeliveryStatus {
    #[serde(rename = "recipientId")]
    pub recipient_id: String,
    #[serde(rename = "recipientRole")]
    pub recipient_role: String,
    #[serde(rename = "routingOrder")]
    pub routing_order: u32,
    pub status: String,
    pub attempts: u32,
    #[serde(rename = "availableAt")]
    pub available_at: Option<String>,
    #[serde(rename = "deliveredAt")]
    pub delivered_at: Option<String>,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "errorCode")]
    pub error_code: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Overall delivery status for an envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicEnvelopeDeliveryStatus {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    #[serde(rename = "envelopeStatus")]
    pub envelope_status: EnvelopeStatus,
    pub deliveries: Vec<PublicDeliveryStatus>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `GET /api/v1/envelopes/{envelopeId}/deliveries`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeliveryStatusResponse {
    pub delivery: PublicEnvelopeDeliveryStatus,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Completion artifact status. Extensible for unknown variants and unknown fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PublicCompletionArtifactStatus {
    NotCompleted {
        envelope_id: String,
        extra: BTreeMap<String, serde_json::Value>,
    },
    Pending {
        envelope_id: String,
        attempts: u32,
        extra: BTreeMap<String, serde_json::Value>,
    },
    Processing {
        envelope_id: String,
        attempts: u32,
        extra: BTreeMap<String, serde_json::Value>,
    },
    Failed {
        envelope_id: String,
        attempts: u32,
        error_code: Option<String>,
        available_at: Option<String>,
        extra: BTreeMap<String, serde_json::Value>,
    },
    Published {
        envelope_id: String,
        published_at: String,
        manifest_sha256: String,
        json_sha256: String,
        markdown_sha256: String,
        extra: BTreeMap<String, serde_json::Value>,
    },
    Other {
        status: String,
        extra: BTreeMap<String, serde_json::Value>,
    },
}

impl Serialize for PublicCompletionArtifactStatus {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::NotCompleted { envelope_id, extra } => {
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "not_completed")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                for (k, v) in extra {
                    if k != "status" && k != "envelopeId" {
                        map.serialize_entry(k, v)?;
                    }
                }
                map.end()
            }
            Self::Pending {
                envelope_id,
                attempts,
                extra,
            } => {
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "pending")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                map.serialize_entry("attempts", attempts)?;
                for (k, v) in extra {
                    if k != "status" && k != "envelopeId" && k != "attempts" {
                        map.serialize_entry(k, v)?;
                    }
                }
                map.end()
            }
            Self::Processing {
                envelope_id,
                attempts,
                extra,
            } => {
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "processing")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                map.serialize_entry("attempts", attempts)?;
                for (k, v) in extra {
                    if k != "status" && k != "envelopeId" && k != "attempts" {
                        map.serialize_entry(k, v)?;
                    }
                }
                map.end()
            }
            Self::Failed {
                envelope_id,
                attempts,
                error_code,
                available_at,
                extra,
            } => {
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "failed")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                map.serialize_entry("attempts", attempts)?;
                if let Some(ec) = error_code {
                    map.serialize_entry("errorCode", ec)?;
                }
                if let Some(aa) = available_at {
                    map.serialize_entry("availableAt", aa)?;
                }
                for (k, v) in extra {
                    if k != "status"
                        && k != "envelopeId"
                        && k != "attempts"
                        && k != "errorCode"
                        && k != "availableAt"
                    {
                        map.serialize_entry(k, v)?;
                    }
                }
                map.end()
            }
            Self::Published {
                envelope_id,
                published_at,
                manifest_sha256,
                json_sha256,
                markdown_sha256,
                extra,
            } => {
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "published")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                map.serialize_entry("publishedAt", published_at)?;
                map.serialize_entry("manifestSha256", manifest_sha256)?;
                map.serialize_entry("jsonSha256", json_sha256)?;
                map.serialize_entry("markdownSha256", markdown_sha256)?;
                for (k, v) in extra {
                    if k != "status"
                        && k != "envelopeId"
                        && k != "publishedAt"
                        && k != "manifestSha256"
                        && k != "jsonSha256"
                        && k != "markdownSha256"
                    {
                        map.serialize_entry(k, v)?;
                    }
                }
                map.end()
            }
            Self::Other { status, extra } => {
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", status)?;
                for (k, v) in extra {
                    if k != "status" {
                        map.serialize_entry(k, v)?;
                    }
                }
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for PublicCompletionArtifactStatus {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ArtifactVisitor;

        impl<'de> Visitor<'de> for ArtifactVisitor {
            type Value = PublicCompletionArtifactStatus;

            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("a completion artifact status object with status field")
            }

            fn visit_map<M>(self, mut access: M) -> Result<Self::Value, M::Error>
            where
                M: MapAccess<'de>,
            {
                let mut raw_map = BTreeMap::<String, serde_json::Value>::new();
                while let Some((k, v)) = access.next_entry::<String, serde_json::Value>()? {
                    raw_map.insert(k, v);
                }

                let status_val = raw_map
                    .remove("status")
                    .ok_or_else(|| de::Error::missing_field("status"))?;
                let status_str = status_val
                    .as_str()
                    .ok_or_else(|| de::Error::custom("status must be a string"))?;

                match status_str {
                    "not_completed" => {
                        let envelope_id = raw_map
                            .remove("envelopeId")
                            .and_then(|v| v.as_str().map(String::from))
                            .ok_or_else(|| de::Error::missing_field("envelopeId"))?;
                        Ok(PublicCompletionArtifactStatus::NotCompleted {
                            envelope_id,
                            extra: raw_map,
                        })
                    }
                    "pending" => {
                        let envelope_id = raw_map
                            .remove("envelopeId")
                            .and_then(|v| v.as_str().map(String::from))
                            .ok_or_else(|| de::Error::missing_field("envelopeId"))?;
                        let attempts = raw_map
                            .remove("attempts")
                            .and_then(|v| v.as_u64())
                            .map(|u| u as u32)
                            .unwrap_or(0);
                        Ok(PublicCompletionArtifactStatus::Pending {
                            envelope_id,
                            attempts,
                            extra: raw_map,
                        })
                    }
                    "processing" => {
                        let envelope_id = raw_map
                            .remove("envelopeId")
                            .and_then(|v| v.as_str().map(String::from))
                            .ok_or_else(|| de::Error::missing_field("envelopeId"))?;
                        let attempts = raw_map
                            .remove("attempts")
                            .and_then(|v| v.as_u64())
                            .map(|u| u as u32)
                            .unwrap_or(0);
                        Ok(PublicCompletionArtifactStatus::Processing {
                            envelope_id,
                            attempts,
                            extra: raw_map,
                        })
                    }
                    "failed" => {
                        let envelope_id = raw_map
                            .remove("envelopeId")
                            .and_then(|v| v.as_str().map(String::from))
                            .ok_or_else(|| de::Error::missing_field("envelopeId"))?;
                        let attempts = raw_map
                            .remove("attempts")
                            .and_then(|v| v.as_u64())
                            .map(|u| u as u32)
                            .unwrap_or(0);
                        let error_code = raw_map
                            .remove("errorCode")
                            .and_then(|v| v.as_str().map(String::from));
                        let available_at = raw_map
                            .remove("availableAt")
                            .and_then(|v| v.as_str().map(String::from));
                        Ok(PublicCompletionArtifactStatus::Failed {
                            envelope_id,
                            attempts,
                            error_code,
                            available_at,
                            extra: raw_map,
                        })
                    }
                    "published" => {
                        let envelope_id = raw_map
                            .remove("envelopeId")
                            .and_then(|v| v.as_str().map(String::from))
                            .ok_or_else(|| de::Error::missing_field("envelopeId"))?;
                        let published_at = raw_map
                            .remove("publishedAt")
                            .and_then(|v| v.as_str().map(String::from))
                            .ok_or_else(|| de::Error::missing_field("publishedAt"))?;
                        let manifest_sha256 = raw_map
                            .remove("manifestSha256")
                            .and_then(|v| v.as_str().map(String::from))
                            .ok_or_else(|| de::Error::missing_field("manifestSha256"))?;
                        let json_sha256 = raw_map
                            .remove("jsonSha256")
                            .and_then(|v| v.as_str().map(String::from))
                            .ok_or_else(|| de::Error::missing_field("jsonSha256"))?;
                        let markdown_sha256 = raw_map
                            .remove("markdownSha256")
                            .and_then(|v| v.as_str().map(String::from))
                            .ok_or_else(|| de::Error::missing_field("markdownSha256"))?;
                        Ok(PublicCompletionArtifactStatus::Published {
                            envelope_id,
                            published_at,
                            manifest_sha256,
                            json_sha256,
                            markdown_sha256,
                            extra: raw_map,
                        })
                    }
                    other => Ok(PublicCompletionArtifactStatus::Other {
                        status: other.to_string(),
                        extra: raw_map,
                    }),
                }
            }
        }

        deserializer.deserialize_map(ArtifactVisitor)
    }
}

/// Response payload from `GET /api/v1/envelopes/{envelopeId}/completion-artifact`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletionArtifactResponse {
    #[serde(rename = "completionArtifact")]
    pub completion_artifact: PublicCompletionArtifactStatus,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvelopeCreateRequest {
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvelopeCreateResponse {
    pub envelope: Envelope,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftEdit {
    pub path: String,
    pub content: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftCommitProvenance {
    #[serde(rename = "automationRunId", skip_serializing_if = "Option::is_none")]
    pub automation_run_id: Option<String>,
    #[serde(rename = "externalId", skip_serializing_if = "Option::is_none")]
    pub external_id: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftCommitRequest {
    #[serde(rename = "expectedGeneration")]
    pub expected_generation: u64,
    pub message: String,
    pub edits: Vec<DraftEdit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provenance: Option<DraftCommitProvenance>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftRevision {
    pub generation: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: String,
    #[serde(rename = "archiveSha256")]
    pub archive_sha256: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftCommitResponse {
    pub revision: DraftRevision,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocumentOrderRequest {
    #[serde(rename = "expectedGeneration")]
    pub expected_generation: u64,
    #[serde(rename = "documentIds")]
    pub document_ids: Vec<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Receipt written to stdout when DOCX export lands on a regular file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocxExportReceipt {
    pub path: String,
    pub bytes: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: Option<String>,
}

/// Receipt written to stdout when evidence or PDF download lands on a regular file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactDownloadReceipt {
    pub path: String,
    pub bytes: u64,
    pub format: String,
    #[serde(rename = "contentType")]
    pub content_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadyRecipient {
    pub email: String,
    pub name: String,
    pub role: String,
    pub locale: String,
    #[serde(rename = "routingOrder")]
    pub routing_order: u32,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadyEnvelopeRequest {
    #[serde(rename = "expectedGeneration")]
    pub expected_generation: u64,
    pub recipients: Vec<ReadyRecipient>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishedReadyEnvelope {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    pub status: EnvelopeStatus,
    pub generation: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "auditEventId")]
    pub audit_event_id: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadyEnvelopeResponse {
    pub ready: PublishedReadyEnvelope,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FieldGeometry {
    pub page: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FieldPlacement {
    #[serde(rename = "recipientId")]
    pub recipient_id: String,
    #[serde(rename = "documentId")]
    pub document_id: String,
    #[serde(rename = "fieldType")]
    pub field_type: String,
    pub label: String,
    pub required: bool,
    pub position: u32,
    pub geometry: FieldGeometry,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlaceFieldsRequest {
    #[serde(rename = "expectedGeneration")]
    pub expected_generation: u64,
    #[serde(rename = "expectedFieldGeneration")]
    pub expected_field_generation: u64,
    pub fields: Vec<FieldPlacement>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishedFieldPlacement {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    pub generation: u64,
    #[serde(rename = "fieldGeneration")]
    pub field_generation: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "auditEventId")]
    pub audit_event_id: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlaceFieldsResponse {
    pub fields: PublishedFieldPlacement,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendEnvelopeRequest {
    #[serde(rename = "expectedGeneration")]
    pub expected_generation: u64,
    #[serde(rename = "expectedReadyAuditEventId")]
    pub expected_ready_audit_event_id: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishedSentEnvelope {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    pub status: EnvelopeStatus,
    pub generation: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: String,
    #[serde(rename = "readyAuditEventId")]
    pub ready_audit_event_id: String,
    #[serde(rename = "queuedDeliveryCount")]
    pub queued_delivery_count: u32,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "auditEventId")]
    pub audit_event_id: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendEnvelopeResponse {
    pub sent: PublishedSentEnvelope,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Optional CC recipient entry in `POST /api/v1/envelopes/{envelopeId}/issue`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IssueRecipient {
    pub email: String,
    pub name: String,
    pub role: String,
    pub locale: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Request body for `POST /api/v1/envelopes/{envelopeId}/issue`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IssueEnvelopeRequest {
    #[serde(rename = "expectedGeneration")]
    pub expected_generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipients: Option<Vec<IssueRecipient>>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Operator-safe recipient projection returned in `POST /api/v1/envelopes/{envelopeId}/issue`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IssuedRecipient {
    pub id: String,
    #[serde(
        default,
        rename = "envelopeId",
        skip_serializing_if = "Option::is_none"
    )]
    pub envelope_id: Option<String>,
    pub email: String,
    pub name: String,
    pub role: String,
    pub locale: String,
    #[serde(rename = "routingOrder")]
    pub routing_order: u32,
    pub status: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Issued envelope receipt returned under `issued` by `POST /api/v1/envelopes/{envelopeId}/issue`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishedIssuedEnvelope {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    pub status: EnvelopeStatus,
    pub generation: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: String,
    #[serde(rename = "documentSetHash")]
    pub document_set_hash: String,
    pub recipients: Vec<IssuedRecipient>,
    #[serde(rename = "completedAt")]
    pub completed_at: String,
    #[serde(rename = "issueAuditEventId")]
    pub issue_audit_event_id: String,
    #[serde(rename = "completedAuditEventId")]
    pub completed_audit_event_id: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `POST /api/v1/envelopes/{envelopeId}/issue`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IssueEnvelopeResponse {
    pub issued: PublishedIssuedEnvelope,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoidEnvelopeRequest {
    #[serde(rename = "expectedStatus")]
    pub expected_status: EnvelopeStatus,
    #[serde(rename = "expectedGeneration")]
    pub expected_generation: u64,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishedVoidedEnvelope {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    pub status: EnvelopeStatus,
    #[serde(rename = "previousStatus")]
    pub previous_status: EnvelopeStatus,
    pub generation: u64,
    #[serde(rename = "voidedAt")]
    pub voided_at: String,
    #[serde(rename = "revokedCapabilityCount")]
    pub revoked_capability_count: u32,
    #[serde(rename = "auditEventId")]
    pub audit_event_id: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoidEnvelopeResponse {
    pub voided: PublishedVoidedEnvelope,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Request body for `POST /api/v1/envelopes/{envelopeId}/pdf-seal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RequestPdfSealBody {
    #[serde(rename = "requestedProfile")]
    pub requested_profile: String,
}

/// PDF seal job accepted (or replayed) by `POST /api/v1/envelopes/{envelopeId}/pdf-seal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestedPdfSeal {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    #[serde(rename = "jobId")]
    pub job_id: String,
    #[serde(rename = "requestedProfile")]
    pub requested_profile: String,
    #[serde(rename = "requestedAt")]
    pub requested_at: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `POST /api/v1/envelopes/{envelopeId}/pdf-seal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PdfSealRequestResponse {
    #[serde(rename = "pdfSeal")]
    pub pdf_seal: RequestedPdfSeal,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// PDF seal status. Extensible for unknown future status variants.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PublicPdfSealStatus {
    Disabled {
        envelope_id: String,
        extra: BTreeMap<String, serde_json::Value>,
    },
    NotRequested {
        envelope_id: String,
        extra: BTreeMap<String, serde_json::Value>,
    },
    Pending {
        envelope_id: String,
        requested_profile: String,
        attempts: u32,
        requested_at: String,
        extra: BTreeMap<String, serde_json::Value>,
    },
    Processing {
        envelope_id: String,
        requested_profile: String,
        attempts: u32,
        requested_at: String,
        extra: BTreeMap<String, serde_json::Value>,
    },
    Failed {
        envelope_id: String,
        requested_profile: String,
        attempts: u32,
        retryable: bool,
        error_code: String,
        requested_at: String,
        extra: BTreeMap<String, serde_json::Value>,
    },
    Published {
        envelope_id: String,
        requested_profile: String,
        achieved_profile: String,
        signer_certificate_sha256: String,
        sealed_sha256: String,
        sealed_byte_size: u64,
        validation_report_sha256: String,
        validated_at: String,
        published_at: String,
        extra: BTreeMap<String, serde_json::Value>,
    },
    Other {
        status: String,
        extra: BTreeMap<String, serde_json::Value>,
    },
}

impl Serialize for PublicPdfSealStatus {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        fn extra_entries<'a>(
            extra: &'a BTreeMap<String, serde_json::Value>,
            known: &'a [&'static str],
        ) -> impl Iterator<Item = (&'a String, &'a serde_json::Value)> {
            extra
                .iter()
                .filter(move |(k, _)| !known.contains(&k.as_str()))
        }

        match self {
            Self::Disabled { envelope_id, extra } => {
                let known = ["status", "envelopeId"];
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "disabled")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                for (k, v) in extra_entries(extra, &known) {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
            Self::NotRequested { envelope_id, extra } => {
                let known = ["status", "envelopeId"];
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "not_requested")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                for (k, v) in extra_entries(extra, &known) {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
            Self::Pending {
                envelope_id,
                requested_profile,
                attempts,
                requested_at,
                extra,
            } => {
                let known = [
                    "status",
                    "envelopeId",
                    "requestedProfile",
                    "attempts",
                    "requestedAt",
                ];
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "pending")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                map.serialize_entry("requestedProfile", requested_profile)?;
                map.serialize_entry("attempts", attempts)?;
                map.serialize_entry("requestedAt", requested_at)?;
                for (k, v) in extra_entries(extra, &known) {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
            Self::Processing {
                envelope_id,
                requested_profile,
                attempts,
                requested_at,
                extra,
            } => {
                let known = [
                    "status",
                    "envelopeId",
                    "requestedProfile",
                    "attempts",
                    "requestedAt",
                ];
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "processing")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                map.serialize_entry("requestedProfile", requested_profile)?;
                map.serialize_entry("attempts", attempts)?;
                map.serialize_entry("requestedAt", requested_at)?;
                for (k, v) in extra_entries(extra, &known) {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
            Self::Failed {
                envelope_id,
                requested_profile,
                attempts,
                retryable,
                error_code,
                requested_at,
                extra,
            } => {
                let known = [
                    "status",
                    "envelopeId",
                    "requestedProfile",
                    "attempts",
                    "retryable",
                    "errorCode",
                    "requestedAt",
                ];
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "failed")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                map.serialize_entry("requestedProfile", requested_profile)?;
                map.serialize_entry("attempts", attempts)?;
                map.serialize_entry("retryable", retryable)?;
                map.serialize_entry("errorCode", error_code)?;
                map.serialize_entry("requestedAt", requested_at)?;
                for (k, v) in extra_entries(extra, &known) {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
            Self::Published {
                envelope_id,
                requested_profile,
                achieved_profile,
                signer_certificate_sha256,
                sealed_sha256,
                sealed_byte_size,
                validation_report_sha256,
                validated_at,
                published_at,
                extra,
            } => {
                let known = [
                    "status",
                    "envelopeId",
                    "requestedProfile",
                    "achievedProfile",
                    "signerCertificateSha256",
                    "sealedSha256",
                    "sealedByteSize",
                    "validationReportSha256",
                    "validatedAt",
                    "publishedAt",
                ];
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", "published")?;
                map.serialize_entry("envelopeId", envelope_id)?;
                map.serialize_entry("requestedProfile", requested_profile)?;
                map.serialize_entry("achievedProfile", achieved_profile)?;
                map.serialize_entry("signerCertificateSha256", signer_certificate_sha256)?;
                map.serialize_entry("sealedSha256", sealed_sha256)?;
                map.serialize_entry("sealedByteSize", sealed_byte_size)?;
                map.serialize_entry("validationReportSha256", validation_report_sha256)?;
                map.serialize_entry("validatedAt", validated_at)?;
                map.serialize_entry("publishedAt", published_at)?;
                for (k, v) in extra_entries(extra, &known) {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
            Self::Other { status, extra } => {
                let known = ["status"];
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("status", status)?;
                for (k, v) in extra_entries(extra, &known) {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for PublicPdfSealStatus {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct PdfSealStatusVisitor;

        impl<'de> Visitor<'de> for PdfSealStatusVisitor {
            type Value = PublicPdfSealStatus;

            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("a PDF seal status object with a status field")
            }

            fn visit_map<M>(self, mut access: M) -> Result<Self::Value, M::Error>
            where
                M: MapAccess<'de>,
            {
                let mut raw_map = BTreeMap::<String, serde_json::Value>::new();
                while let Some((k, v)) = access.next_entry::<String, serde_json::Value>()? {
                    raw_map.insert(k, v);
                }

                let status_val = raw_map
                    .remove("status")
                    .ok_or_else(|| de::Error::missing_field("status"))?;
                let status_str = status_val
                    .as_str()
                    .ok_or_else(|| de::Error::custom("status must be a string"))?;

                fn require_str(
                    raw_map: &mut BTreeMap<String, serde_json::Value>,
                    key: &str,
                ) -> Result<String, String> {
                    raw_map
                        .remove(key)
                        .and_then(|v| v.as_str().map(String::from))
                        .ok_or_else(|| key.to_string())
                }

                match status_str {
                    "disabled" => {
                        let envelope_id = require_str(&mut raw_map, "envelopeId")
                            .map_err(|_| de::Error::missing_field("envelopeId"))?;
                        Ok(PublicPdfSealStatus::Disabled {
                            envelope_id,
                            extra: raw_map,
                        })
                    }
                    "not_requested" => {
                        let envelope_id = require_str(&mut raw_map, "envelopeId")
                            .map_err(|_| de::Error::missing_field("envelopeId"))?;
                        Ok(PublicPdfSealStatus::NotRequested {
                            envelope_id,
                            extra: raw_map,
                        })
                    }
                    "pending" | "processing" => {
                        let envelope_id = require_str(&mut raw_map, "envelopeId")
                            .map_err(|_| de::Error::missing_field("envelopeId"))?;
                        let requested_profile = require_str(&mut raw_map, "requestedProfile")
                            .map_err(|_| de::Error::missing_field("requestedProfile"))?;
                        let attempts = raw_map
                            .remove("attempts")
                            .and_then(|v| v.as_u64())
                            .map(|u| u as u32)
                            .ok_or_else(|| de::Error::missing_field("attempts"))?;
                        let requested_at = require_str(&mut raw_map, "requestedAt")
                            .map_err(|_| de::Error::missing_field("requestedAt"))?;
                        if status_str == "pending" {
                            Ok(PublicPdfSealStatus::Pending {
                                envelope_id,
                                requested_profile,
                                attempts,
                                requested_at,
                                extra: raw_map,
                            })
                        } else {
                            Ok(PublicPdfSealStatus::Processing {
                                envelope_id,
                                requested_profile,
                                attempts,
                                requested_at,
                                extra: raw_map,
                            })
                        }
                    }
                    "failed" => {
                        let envelope_id = require_str(&mut raw_map, "envelopeId")
                            .map_err(|_| de::Error::missing_field("envelopeId"))?;
                        let requested_profile = require_str(&mut raw_map, "requestedProfile")
                            .map_err(|_| de::Error::missing_field("requestedProfile"))?;
                        let attempts = raw_map
                            .remove("attempts")
                            .and_then(|v| v.as_u64())
                            .map(|u| u as u32)
                            .ok_or_else(|| de::Error::missing_field("attempts"))?;
                        let retryable = raw_map
                            .remove("retryable")
                            .and_then(|v| v.as_bool())
                            .ok_or_else(|| de::Error::missing_field("retryable"))?;
                        let error_code = require_str(&mut raw_map, "errorCode")
                            .map_err(|_| de::Error::missing_field("errorCode"))?;
                        let requested_at = require_str(&mut raw_map, "requestedAt")
                            .map_err(|_| de::Error::missing_field("requestedAt"))?;
                        Ok(PublicPdfSealStatus::Failed {
                            envelope_id,
                            requested_profile,
                            attempts,
                            retryable,
                            error_code,
                            requested_at,
                            extra: raw_map,
                        })
                    }
                    "published" => {
                        let envelope_id = require_str(&mut raw_map, "envelopeId")
                            .map_err(|_| de::Error::missing_field("envelopeId"))?;
                        let requested_profile = require_str(&mut raw_map, "requestedProfile")
                            .map_err(|_| de::Error::missing_field("requestedProfile"))?;
                        let achieved_profile = require_str(&mut raw_map, "achievedProfile")
                            .map_err(|_| de::Error::missing_field("achievedProfile"))?;
                        let signer_certificate_sha256 =
                            require_str(&mut raw_map, "signerCertificateSha256")
                                .map_err(|_| de::Error::missing_field("signerCertificateSha256"))?;
                        let sealed_sha256 = require_str(&mut raw_map, "sealedSha256")
                            .map_err(|_| de::Error::missing_field("sealedSha256"))?;
                        let sealed_byte_size = raw_map
                            .remove("sealedByteSize")
                            .and_then(|v| v.as_u64())
                            .ok_or_else(|| de::Error::missing_field("sealedByteSize"))?;
                        let validation_report_sha256 =
                            require_str(&mut raw_map, "validationReportSha256")
                                .map_err(|_| de::Error::missing_field("validationReportSha256"))?;
                        let validated_at = require_str(&mut raw_map, "validatedAt")
                            .map_err(|_| de::Error::missing_field("validatedAt"))?;
                        let published_at = require_str(&mut raw_map, "publishedAt")
                            .map_err(|_| de::Error::missing_field("publishedAt"))?;
                        Ok(PublicPdfSealStatus::Published {
                            envelope_id,
                            requested_profile,
                            achieved_profile,
                            signer_certificate_sha256,
                            sealed_sha256,
                            sealed_byte_size,
                            validation_report_sha256,
                            validated_at,
                            published_at,
                            extra: raw_map,
                        })
                    }
                    other => Ok(PublicPdfSealStatus::Other {
                        status: other.to_string(),
                        extra: raw_map,
                    }),
                }
            }
        }

        deserializer.deserialize_map(PdfSealStatusVisitor)
    }
}

/// Response payload from `GET /api/v1/envelopes/{envelopeId}/pdf-seal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PdfSealStatusResponse {
    #[serde(rename = "pdfSeal")]
    pub pdf_seal: PublicPdfSealStatus,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// OpenAPI 3.1 specification document representation returned by `GET /api/v1/openapi.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiDocument {
    pub openapi: String,
    pub info: OpenApiInfo,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub servers: Vec<OpenApiServer>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<OpenApiTag>,
    #[serde(default)]
    pub paths: BTreeMap<String, serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub components: Option<OpenApiComponents>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiInfo {
    pub title: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiServer {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiTag {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiComponents {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub schemas: BTreeMap<String, serde_json::Value>,
    #[serde(
        rename = "securitySchemes",
        default,
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub security_schemes: BTreeMap<String, serde_json::Value>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Stable receipt returned when inputs are safely validated locally via `--validate-only`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValidationReceipt {
    pub valid: bool,
    pub command: String,
    #[serde(rename = "envelopeId", skip_serializing_if = "Option::is_none")]
    pub envelope_id: Option<String>,
    #[serde(rename = "expectedGeneration", skip_serializing_if = "Option::is_none")]
    pub expected_generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// A single revision history entry within a `DraftRevisionHistoryPage`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftRevisionMetadata {
    pub generation: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: String,
    pub timestamp: String,
    pub message: String,
    #[serde(rename = "actorType")]
    pub actor_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provenance: Option<DraftCommitProvenance>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `GET /api/v1/envelopes/{envelopeId}/revisions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftRevisionHistoryPage {
    pub revisions: Vec<DraftRevisionMetadata>,
    pub truncated: bool,
    #[serde(rename = "nextCursor")]
    pub next_cursor: Option<u64>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `GET /api/v1/envelopes/{envelopeId}/revisions/{revisionRef}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftExactRevision {
    pub generation: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: String,
    #[serde(rename = "archiveSha256")]
    pub archive_sha256: String,
    pub timestamp: String,
    pub message: String,
    #[serde(rename = "actorType")]
    pub actor_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provenance: Option<DraftCommitProvenance>,
    /// The single selected document, present only when the `path` query was specified.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub document: Option<DraftDocument>,
    pub documents: Vec<DraftDocument>,
    #[serde(rename = "documentSet")]
    pub document_set: Option<serde_json::Value>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Per-document title diff within a `DocumentChange`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocumentTitleDiff {
    pub current: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous: Option<String>,
    pub changed: bool,
}

/// Per-document position diff within a `DocumentChange`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocumentPositionDiff {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous: Option<u32>,
    pub changed: bool,
}

/// Per-document content diff within a `DocumentChange`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocumentContentDiff {
    pub changed: bool,
    #[serde(rename = "previousSha256", skip_serializing_if = "Option::is_none")]
    pub previous_sha256: Option<String>,
    #[serde(rename = "currentSha256", skip_serializing_if = "Option::is_none")]
    pub current_sha256: Option<String>,
    #[serde(rename = "unifiedDiff", skip_serializing_if = "Option::is_none")]
    pub unified_diff: Option<String>,
    pub additions: u32,
    pub deletions: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

/// PDF-specific details within a `DocumentChange`, present only for PDF documents.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocumentPdfDetailsDiff {
    #[serde(rename = "previousByteSize", skip_serializing_if = "Option::is_none")]
    pub previous_byte_size: Option<u64>,
    #[serde(rename = "currentByteSize", skip_serializing_if = "Option::is_none")]
    pub current_byte_size: Option<u64>,
    #[serde(rename = "previousPageCount", skip_serializing_if = "Option::is_none")]
    pub previous_page_count: Option<u32>,
    #[serde(rename = "currentPageCount", skip_serializing_if = "Option::is_none")]
    pub current_page_count: Option<u32>,
    #[serde(rename = "previousPageWidth", skip_serializing_if = "Option::is_none")]
    pub previous_page_width: Option<f64>,
    #[serde(rename = "currentPageWidth", skip_serializing_if = "Option::is_none")]
    pub current_page_width: Option<f64>,
    #[serde(rename = "previousPageHeight", skip_serializing_if = "Option::is_none")]
    pub previous_page_height: Option<f64>,
    #[serde(rename = "currentPageHeight", skip_serializing_if = "Option::is_none")]
    pub current_page_height: Option<f64>,
}

/// One document's change entry within a `RevisionDiffResponse`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocumentChange {
    #[serde(rename = "documentId")]
    pub document_id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(rename = "previousPath", skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    #[serde(rename = "pathChanged")]
    pub path_changed: bool,
    #[serde(rename = "changeType")]
    pub change_type: String,
    pub addition: bool,
    pub removal: bool,
    #[serde(rename = "titleChanged")]
    pub title_changed: bool,
    #[serde(rename = "orderChanged")]
    pub order_changed: bool,
    #[serde(rename = "contentChanged")]
    pub content_changed: bool,
    pub title: DocumentTitleDiff,
    pub position: DocumentPositionDiff,
    pub content: DocumentContentDiff,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf: Option<DocumentPdfDetailsDiff>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Aggregate counts within a `RevisionDiffResponse`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevisionDiffSummary {
    #[serde(rename = "documentsAdded")]
    pub documents_added: u32,
    #[serde(rename = "documentsRemoved")]
    pub documents_removed: u32,
    #[serde(rename = "documentsModified")]
    pub documents_modified: u32,
    #[serde(rename = "documentsReordered")]
    pub documents_reordered: u32,
    #[serde(rename = "titlesChanged")]
    pub titles_changed: u32,
    #[serde(rename = "totalChanges")]
    pub total_changes: u32,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Base revision locator within a `RevisionDiffResponse`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevisionDiffBase {
    pub generation: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Head revision locator within a `RevisionDiffResponse`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevisionDiffHead {
    pub generation: u64,
    #[serde(rename = "commitSha")]
    pub commit_sha: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// JSON response payload from `GET /api/v1/envelopes/{envelopeId}/revisions/diff` (format=json).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RevisionDiffResponse {
    pub schema: String,
    pub base: RevisionDiffBase,
    pub head: RevisionDiffHead,
    pub summary: RevisionDiffSummary,
    pub changes: Vec<DocumentChange>,
    #[serde(rename = "unifiedText")]
    pub unified_text: String,
    pub truncated: bool,
    #[serde(
        rename = "truncationReason",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub truncation_reason: Option<String>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Public recipient signing context, shared shape for both the standalone
/// context response and the `access` field of the documents response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientContext {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    #[serde(rename = "recipientId")]
    pub recipient_id: String,
    #[serde(rename = "recipientName")]
    pub recipient_name: String,
    pub role: String,
    pub locale: String,
    #[serde(rename = "recipientStatus")]
    pub recipient_status: String,
    #[serde(rename = "envelopeTitle")]
    pub envelope_title: String,
    #[serde(rename = "envelopeStatus")]
    pub envelope_status: EnvelopeStatus,
    #[serde(rename = "expiresAt")]
    pub expires_at: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `GET /api/v1/recipient/context`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientContextResponse {
    pub access: RecipientContext,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// One sent document within a `RecipientDocumentsResponse`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecipientSentDocument {
    #[serde(rename = "documentId")]
    pub document_id: String,
    pub position: u32,
    pub title: String,
    pub kind: String,
    #[serde(rename = "pageCount")]
    pub page_count: u32,
    #[serde(rename = "pageWidth")]
    pub page_width: f64,
    #[serde(rename = "pageHeight")]
    pub page_height: f64,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// A field the recipient must complete, positioned on one sent document.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecipientPlacedField {
    pub id: String,
    #[serde(rename = "documentId")]
    pub document_id: Option<String>,
    #[serde(rename = "fieldType")]
    pub field_type: String,
    pub label: String,
    pub required: bool,
    pub geometry: FieldGeometry,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `GET /api/v1/recipient/documents`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecipientDocumentsResponse {
    pub access: RecipientContext,
    pub documents: Vec<RecipientSentDocument>,
    pub source: String,
    pub fields: Vec<RecipientPlacedField>,
    #[serde(rename = "fieldGeneration")]
    pub field_generation: u64,
    /// Optional signing instruction bound to the sent event. Absent for legacy
    /// envelopes. `statement` is the exact server-provided text to present.
    #[serde(
        rename = "signingInstruction",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub signing_instruction: Option<RecipientSigningInstruction>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Server-provided signing instruction in `GET /api/v1/recipient/documents`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientSigningInstruction {
    pub version: u64,
    pub locale: String,
    #[serde(rename = "sentEventHash")]
    pub sent_event_hash: String,
    pub statement: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Request body shared by `POST /api/v1/recipient/viewed|approve|decline`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientSimpleActionRequest {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    #[serde(rename = "recipientId")]
    pub recipient_id: String,
}

/// Result entity shared by the `viewed`, `approved`, and `declined` response wrappers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientActionResult {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    #[serde(rename = "recipientId")]
    pub recipient_id: String,
    #[serde(rename = "recipientStatus")]
    pub recipient_status: String,
    #[serde(rename = "envelopeStatus")]
    pub envelope_status: EnvelopeStatus,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `POST /api/v1/recipient/viewed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientViewedResponse {
    pub viewed: RecipientActionResult,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `POST /api/v1/recipient/approve`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientApproveResponse {
    pub approved: RecipientActionResult,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Response payload from `POST /api/v1/recipient/decline`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientDeclineResponse {
    pub declined: RecipientActionResult,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// A single field value submitted with a `POST /api/v1/recipient/sign` command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RecipientFieldValue {
    Text(String),
    Bool(bool),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecipientSignFieldValue {
    #[serde(rename = "fieldId")]
    pub field_id: String,
    pub value: RecipientFieldValue,
}

/// Request body for `POST /api/v1/recipient/sign`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecipientSignRequest {
    #[serde(rename = "envelopeId")]
    pub envelope_id: String,
    #[serde(rename = "recipientId")]
    pub recipient_id: String,
    #[serde(rename = "expectedFieldGeneration")]
    pub expected_field_generation: u64,
    pub values: Vec<RecipientSignFieldValue>,
    /// Binding to the signing instruction the recipient was shown; omitted for
    /// legacy envelopes.
    #[serde(
        rename = "signingInstruction",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub signing_instruction: Option<RecipientSigningInstructionRequest>,
}

/// Request-side signing instruction binding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecipientSigningInstructionRequest {
    pub version: u8,
    pub locale: String,
    #[serde(rename = "sentEventHash")]
    pub sent_event_hash: String,
}

/// Response payload from `POST /api/v1/recipient/sign`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipientSignResponse {
    pub signed: RecipientActionResult,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_uuid_v7_validation() {
        assert!(is_valid_uuid_v7("0191b26f-4000-7000-8000-000000000001"));
        assert!(is_valid_uuid_v7("0191b26f-4000-7abc-9fff-000000000002"));
        assert!(is_valid_uuid_v7("0191b26f-4000-7123-afff-000000000003"));
        assert!(is_valid_uuid_v7("0191b26f-4000-7456-bfff-000000000004"));

        // Uppercase rejected (must be canonical lowercase)
        assert!(!is_valid_uuid_v7("0191B26F-4000-7000-8000-000000000001"));
        // Version 4 rejected (must be version 7)
        assert!(!is_valid_uuid_v7("0191b26f-4000-4000-8000-000000000001"));
        // Invalid variant bits (must be 8, 9, a, b)
        assert!(!is_valid_uuid_v7("0191b26f-4000-7000-c000-000000000001"));
        // Invalid lengths or characters
        assert!(!is_valid_uuid_v7("0191b26f"));
        assert!(!is_valid_uuid_v7("0191b26f-4000-7000-8000-00000000000z"));
    }

    #[test]
    fn test_envelope_status_future_variant_round_trip() {
        // Known variant
        let status: EnvelopeStatus = serde_json::from_str("\"in_progress\"").unwrap();
        assert_eq!(status, EnvelopeStatus::InProgress);
        assert_eq!(serde_json::to_string(&status).unwrap(), "\"in_progress\"");

        // Future/unknown variant
        let future_status: EnvelopeStatus = serde_json::from_str("\"reconciling\"").unwrap();
        assert_eq!(
            future_status,
            EnvelopeStatus::Other("reconciling".to_string())
        );
        assert_eq!(
            serde_json::to_string(&future_status).unwrap(),
            "\"reconciling\""
        );
    }

    #[test]
    fn test_public_envelope_does_not_require_object_keys() {
        let raw = r#"{
            "id": "0191b26f-4000-7000-8000-000000000001",
            "createdByUserId": "user_test",
            "title": "Test Envelope",
            "status": "draft",
            "repositoryGeneration": 1,
            "repositoryHead": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "repositoryArchiveSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "sentCommitSha": null,
            "fieldGeneration": 0,
            "createdAt": "2026-09-13T10:00:00Z",
            "updatedAt": "2026-09-13T10:05:00Z"
        }"#;
        let envelope: Envelope = serde_json::from_str(raw).unwrap();
        assert!(envelope.repository_head.is_some());
        assert!(envelope.repository_archive_sha256.is_some());
        assert!(!envelope.extra.contains_key("repositoryArchiveKey"));
        let serialized = serde_json::to_string(&envelope).unwrap();
        assert!(!serialized.contains("repositoryArchiveKey"));
    }

    #[test]
    fn test_envelope_preserves_unknown_fields_round_trip() {
        let raw = r#"{
            "id": "0191b26f-4000-7000-8000-000000000001",
            "createdByUserId": "user_test",
            "title": "Test Envelope",
            "status": "draft",
            "repositoryGeneration": 1,
            "repositoryHead": null,
            "repositoryArchiveSha256": null,
            "sentCommitSha": null,
            "fieldGeneration": 0,
            "createdAt": "2026-09-13T10:00:00Z",
            "updatedAt": "2026-09-13T10:05:00Z",
            "unknownFutureField": "future_value",
            "nestedObject": { "key": 42 }
        }"#;

        let envelope: Envelope = serde_json::from_str(raw).unwrap();
        assert_eq!(envelope.id, "0191b26f-4000-7000-8000-000000000001");
        assert_eq!(
            envelope.extra.get("unknownFutureField"),
            Some(&serde_json::json!("future_value"))
        );

        let serialized = serde_json::to_string(&envelope).unwrap();
        let re_deserialized: Envelope = serde_json::from_str(&serialized).unwrap();
        assert_eq!(envelope, re_deserialized);
    }

    #[test]
    fn test_completion_artifact_preserves_unknown_status_and_fields() {
        // 1. Not completed variant
        let not_completed_json = r#"{
            "envelopeId": "0191b26f-4000-7000-8000-000000000001",
            "status": "not_completed",
            "extraMeta": "preserved"
        }"#;
        let nc: PublicCompletionArtifactStatus = serde_json::from_str(not_completed_json).unwrap();
        match &nc {
            PublicCompletionArtifactStatus::NotCompleted { envelope_id, extra } => {
                assert_eq!(envelope_id, "0191b26f-4000-7000-8000-000000000001");
                assert_eq!(
                    extra.get("extraMeta"),
                    Some(&serde_json::json!("preserved"))
                );
            }
            _ => panic!("Expected NotCompleted"),
        }
        let nc_re = serde_json::to_string(&nc).unwrap();
        let nc_back: PublicCompletionArtifactStatus = serde_json::from_str(&nc_re).unwrap();
        assert_eq!(nc, nc_back);

        // 2. Future unknown status variant
        let future_json = r#"{
            "status": "reconciling",
            "envelopeId": "0191b26f-4000-7000-8000-000000000001",
            "stage": 2
        }"#;
        let future: PublicCompletionArtifactStatus = serde_json::from_str(future_json).unwrap();
        match &future {
            PublicCompletionArtifactStatus::Other { status, extra } => {
                assert_eq!(status, "reconciling");
                assert_eq!(extra.get("stage"), Some(&serde_json::json!(2)));
            }
            _ => panic!("Expected Other"),
        }
        let future_re = serde_json::to_string(&future).unwrap();
        let future_back: PublicCompletionArtifactStatus = serde_json::from_str(&future_re).unwrap();
        assert_eq!(future, future_back);
    }

    #[test]
    fn test_pdf_seal_status_preserves_all_variants_and_unknown_status() {
        let disabled: PublicPdfSealStatus = serde_json::from_str(
            r#"{"status":"disabled","envelopeId":"0191b26f-4000-7000-8000-000000000001"}"#,
        )
        .unwrap();
        assert!(matches!(disabled, PublicPdfSealStatus::Disabled { .. }));
        let disabled_re = serde_json::to_string(&disabled).unwrap();
        assert_eq!(
            serde_json::from_str::<PublicPdfSealStatus>(&disabled_re).unwrap(),
            disabled
        );

        let published_json = format!(
            r#"{{
                "status": "published",
                "envelopeId": "0191b26f-4000-7000-8000-000000000001",
                "requestedProfile": "pades-b-b",
                "achievedProfile": "pades-b-b",
                "signerCertificateSha256": "{sha}",
                "sealedSha256": "{sha}",
                "sealedByteSize": 4096,
                "validationReportSha256": "{sha}",
                "validatedAt": "2026-09-13T10:05:00Z",
                "publishedAt": "2026-09-13T10:06:00Z",
                "futureField": "preserved"
            }}"#,
            sha = "a".repeat(64)
        );
        let published: PublicPdfSealStatus = serde_json::from_str(&published_json).unwrap();
        match &published {
            PublicPdfSealStatus::Published {
                sealed_byte_size,
                extra,
                ..
            } => {
                assert_eq!(*sealed_byte_size, 4096);
                assert_eq!(
                    extra.get("futureField"),
                    Some(&serde_json::json!("preserved"))
                );
            }
            _ => panic!("Expected Published"),
        }
        let published_re = serde_json::to_string(&published).unwrap();
        assert_eq!(
            serde_json::from_str::<PublicPdfSealStatus>(&published_re).unwrap(),
            published
        );

        // Future/unknown status variant round-trips via Other.
        let future_json = r#"{"status":"reconciling","envelopeId":"0191b26f-4000-7000-8000-000000000001","stage":2}"#;
        let future: PublicPdfSealStatus = serde_json::from_str(future_json).unwrap();
        match &future {
            PublicPdfSealStatus::Other { status, extra } => {
                assert_eq!(status, "reconciling");
                assert_eq!(extra.get("stage"), Some(&serde_json::json!(2)));
            }
            _ => panic!("Expected Other"),
        }
        let future_re = serde_json::to_string(&future).unwrap();
        assert_eq!(
            serde_json::from_str::<PublicPdfSealStatus>(&future_re).unwrap(),
            future
        );
    }

    #[test]
    fn test_partial_rfc9457_problem_json_preserves_type_and_fields() {
        // Partial problem with custom type and status, missing title/detail/instance
        let partial_json = r#"{
            "type": "urn:signkit:problem:custom-reason",
            "status": 422,
            "customExtension": "custom_data"
        }"#;

        let problem: ProblemDetail = serde_json::from_str(partial_json).unwrap();
        assert_eq!(problem.r#type, "urn:signkit:problem:custom-reason");
        assert_eq!(problem.status, 422);
        assert_eq!(
            problem.extra.get("customExtension"),
            Some(&serde_json::json!("custom_data"))
        );

        let round_trip = serde_json::to_string(&problem).unwrap();
        let re_parsed: ProblemDetail = serde_json::from_str(&round_trip).unwrap();
        assert_eq!(problem, re_parsed);

        // Partial problem without type defaults to about:blank
        let no_type_json = r#"{
            "status": 404,
            "detail": "Envelope not found"
        }"#;
        let problem_no_type: ProblemDetail = serde_json::from_str(no_type_json).unwrap();
        assert_eq!(problem_no_type.r#type, "about:blank");
        assert_eq!(problem_no_type.detail, "Envelope not found");
    }

    #[test]
    fn test_issue_envelope_request_and_response_round_trip() {
        let request: IssueEnvelopeRequest = IssueEnvelopeRequest {
            expected_generation: 2,
            recipients: None,
            extra: BTreeMap::new(),
        };
        let request_json: String = serde_json::to_string(&request).unwrap();
        assert_eq!(request_json, r#"{"expectedGeneration":2}"#);

        let response_raw: &str = r#"{
            "issued": {
                "envelopeId": "0191b26f-4000-7000-8000-000000000001",
                "status": "completed",
                "generation": 2,
                "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "documentSetHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "recipients": [
                    {
                        "id": "0191b26f-4000-7000-8000-000000000010",
                        "envelopeId": "0191b26f-4000-7000-8000-000000000001",
                        "email": "cc@example.com",
                        "name": "Copy Recipient",
                        "role": "cc",
                        "locale": "ja",
                        "routingOrder": 1,
                        "status": "pending",
                        "futureRecipientField": true
                    }
                ],
                "completedAt": "2026-12-31T10:00:00.000Z",
                "issueAuditEventId": "0191b26f-4000-7000-8000-000000000020",
                "completedAuditEventId": "0191b26f-4000-7000-8000-000000000021",
                "futureIssuedField": "preserved"
            },
            "futureEnvelopeField": 7
        }"#;
        let parsed: IssueEnvelopeResponse =
            serde_json::from_str::<IssueEnvelopeResponse>(response_raw).unwrap();
        assert_eq!(parsed.issued.status, EnvelopeStatus::Completed);
        assert_eq!(parsed.issued.generation, 2);
        assert_eq!(parsed.issued.recipients.len(), 1);
        assert_eq!(parsed.issued.recipients[0].role, "cc");
        assert_eq!(
            parsed.issued.extra.get("futureIssuedField"),
            Some(&serde_json::json!("preserved"))
        );
        assert_eq!(
            parsed.extra.get("futureEnvelopeField"),
            Some(&serde_json::json!(7))
        );

        let re_encoded: String = serde_json::to_string(&parsed).unwrap();
        let reparsed: IssueEnvelopeResponse =
            serde_json::from_str::<IssueEnvelopeResponse>(&re_encoded).unwrap();
        assert_eq!(parsed, reparsed);
    }
}
