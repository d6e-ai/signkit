mod common;

use clap::Parser;
use signkit_cli::args::Cli;
use signkit_cli::error::ExitCode;
use signkit_cli::run_cli;
use signkit_cli::validation::{
    parse_cc_recipient_spec, validate_issue_payload, EXAMPLE_ISSUE_JSON,
};
use std::io::Write;
use tempfile::NamedTempFile;
use wiremock::matchers::{body_json, header, header_exists, method, path};
use wiremock::{Mock, ResponseTemplate};

fn issued_response_json(recipients_json: &str) -> String {
    format!(
        r#"{{
            "issued": {{
                "envelopeId": "{}",
                "status": "completed",
                "generation": 1,
                "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "documentSetHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "recipients": {recipients_json},
                "completedAt": "2026-12-31T10:00:00.000Z",
                "issueAuditEventId": "0191b26f-4000-7000-8000-000000000010",
                "completedAuditEventId": "0191b26f-4000-7000-8000-000000000011"
            }}
        }}"#,
        common::TEST_ENVELOPE_ID
    )
}

#[tokio::test]
async fn test_issue_zero_recipients_via_expected_generation_flag() {
    let mock_server: wiremock::MockServer = common::start_mock_server().await;

    Mock::given(method("POST"))
        .and(path(format!(
            "/api/v1/envelopes/{}/issue",
            common::TEST_ENVELOPE_ID
        )))
        .and(header(
            "authorization",
            format!("Bearer {}", common::TEST_API_KEY).as_str(),
        ))
        .and(header("content-type", "application/json"))
        .and(header("idempotency-key", "issue-zero-1"))
        .and(body_json(serde_json::json!({ "expectedGeneration": 1 })))
        .respond_with(
            ResponseTemplate::new(200).set_body_raw(issued_response_json("[]"), "application/json"),
        )
        .mount(&mock_server)
        .await;

    let _env: common::EnvScope =
        common::EnvScope::new(&[("SIGNKIT_API_KEY", Some(common::TEST_API_KEY))]).await;
    let cli: Cli = Cli::parse_from([
        "signkit",
        "--base-url",
        &mock_server.uri(),
        "envelopes",
        "issue",
        common::TEST_ENVELOPE_ID,
        "--expected-generation",
        "1",
        "--idempotency-key",
        "issue-zero-1",
    ]);
    assert_eq!(run_cli(cli).await, ExitCode::Success);
    assert_eq!(mock_server.received_requests().await.unwrap().len(), 1);
}

#[tokio::test]
async fn test_issue_auto_generates_idempotency_key_when_omitted() {
    let mock_server: wiremock::MockServer = common::start_mock_server().await;

    Mock::given(method("POST"))
        .and(path(format!(
            "/api/v1/envelopes/{}/issue",
            common::TEST_ENVELOPE_ID
        )))
        .and(header_exists("idempotency-key"))
        .respond_with(
            ResponseTemplate::new(200).set_body_raw(issued_response_json("[]"), "application/json"),
        )
        .mount(&mock_server)
        .await;

    let _env: common::EnvScope =
        common::EnvScope::new(&[("SIGNKIT_API_KEY", Some(common::TEST_API_KEY))]).await;
    let cli: Cli = Cli::parse_from([
        "signkit",
        "--base-url",
        &mock_server.uri(),
        "envelopes",
        "issue",
        common::TEST_ENVELOPE_ID,
        "--expected-generation",
        "1",
    ]);
    assert_eq!(run_cli(cli).await, ExitCode::Success);

    let requests: Vec<wiremock::Request> = mock_server.received_requests().await.unwrap();
    assert_eq!(requests.len(), 1);
    let key: &str = requests[0]
        .headers
        .get(wiremock::http::HeaderName::from_static("idempotency-key"))
        .unwrap()
        .to_str()
        .unwrap();
    assert_eq!(key.len(), 64);
    assert!(key
        .bytes()
        .all(|b: u8| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
}

#[tokio::test]
async fn test_issue_with_repeatable_cc_flags_key_value_and_json() {
    let mock_server: wiremock::MockServer = common::start_mock_server().await;

    let expected_body: serde_json::Value = serde_json::json!({
        "expectedGeneration": 1,
        "recipients": [
            {
                "email": "alice@example.com",
                "name": "Alice Tanaka",
                "role": "cc",
                "locale": "ja"
            },
            {
                "email": "bob@example.com",
                "name": "Acme, Inc.",
                "role": "cc",
                "locale": "en"
            }
        ]
    });

    let response_recipients: &str = r#"[
        {
            "id": "0191b26f-4000-7000-8000-000000000020",
            "envelopeId": "0191b26f-4000-7000-8000-000000000001",
            "email": "alice@example.com",
            "name": "Alice Tanaka",
            "role": "cc",
            "locale": "ja",
            "routingOrder": 1,
            "status": "pending"
        },
        {
            "id": "0191b26f-4000-7000-8000-000000000021",
            "envelopeId": "0191b26f-4000-7000-8000-000000000001",
            "email": "bob@example.com",
            "name": "Acme, Inc.",
            "role": "cc",
            "locale": "en",
            "routingOrder": 1,
            "status": "pending"
        }
    ]"#;

    Mock::given(method("POST"))
        .and(path(format!(
            "/api/v1/envelopes/{}/issue",
            common::TEST_ENVELOPE_ID
        )))
        .and(header("idempotency-key", "issue-cc-1"))
        .and(body_json(expected_body))
        .respond_with(ResponseTemplate::new(200).set_body_raw(
            issued_response_json(response_recipients),
            "application/json",
        ))
        .mount(&mock_server)
        .await;

    let _env: common::EnvScope =
        common::EnvScope::new(&[("SIGNKIT_API_KEY", Some(common::TEST_API_KEY))]).await;
    let cli: Cli = Cli::parse_from([
        "signkit",
        "--base-url",
        &mock_server.uri(),
        "envelopes",
        "issue",
        common::TEST_ENVELOPE_ID,
        "--expected-generation",
        "1",
        "--cc",
        "email=alice@example.com,name=Alice Tanaka,locale=ja",
        "--cc",
        r#"{"email":"bob@example.com","name":"Acme, Inc."}"#,
        "--idempotency-key",
        "issue-cc-1",
    ]);
    assert_eq!(run_cli(cli).await, ExitCode::Success);
    assert_eq!(mock_server.received_requests().await.unwrap().len(), 1);
}

#[tokio::test]
async fn test_issue_from_file_with_expected_generation_overlay() {
    let mock_server: wiremock::MockServer = common::start_mock_server().await;

    let mut file: NamedTempFile = NamedTempFile::new().unwrap();
    write!(
        file,
        r#"{{
            "expectedGeneration": 1,
            "recipients": [
                {{
                    "email": "cc@example.com",
                    "name": "Copy User",
                    "role": "cc",
                    "locale": "en"
                }}
            ]
        }}"#
    )
    .unwrap();

    Mock::given(method("POST"))
        .and(path(format!(
            "/api/v1/envelopes/{}/issue",
            common::TEST_ENVELOPE_ID
        )))
        .and(header("idempotency-key", "issue-file-1"))
        .and(body_json(serde_json::json!({
            "expectedGeneration": 3,
            "recipients": [
                {
                    "email": "cc@example.com",
                    "name": "Copy User",
                    "role": "cc",
                    "locale": "en"
                }
            ]
        })))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("idempotency-replayed", "true")
                .set_body_raw(issued_response_json("[]"), "application/json"),
        )
        .mount(&mock_server)
        .await;

    let _env: common::EnvScope =
        common::EnvScope::new(&[("SIGNKIT_API_KEY", Some(common::TEST_API_KEY))]).await;
    let cli: Cli = Cli::parse_from([
        "signkit",
        "--base-url",
        &mock_server.uri(),
        "envelopes",
        "issue",
        common::TEST_ENVELOPE_ID,
        "--file",
        file.path().to_str().unwrap(),
        "--expected-generation",
        "3",
        "--idempotency-key",
        "issue-file-1",
    ]);
    assert_eq!(run_cli(cli).await, ExitCode::Success);
    assert_eq!(mock_server.received_requests().await.unwrap().len(), 1);
}

#[tokio::test]
async fn test_issue_rfc9457_errors_map_to_expected_exit_codes() {
    let mock_server: wiremock::MockServer = common::start_mock_server().await;

    let cases: [(&str, u16, &str, ExitCode); 4] = [
        (
            "issue-conflict",
            409,
            "urn:signkit:problem:envelope-fields-present",
            ExitCode::ConflictError,
        ),
        (
            "issue-not-found",
            404,
            "urn:signkit:problem:envelope-not-found",
            ExitCode::NotFoundError,
        ),
        (
            "issue-forbidden",
            403,
            "urn:signkit:problem:insufficient-scope",
            ExitCode::ForbiddenError,
        ),
        (
            "issue-budget",
            400,
            "urn:signkit:problem:send-completion-budget-exceeded",
            ExitCode::ValidationError,
        ),
    ];

    for (key, status, problem_type, expected_exit) in cases {
        let problem_body: String = format!(
            r#"{{
                "type": "{problem_type}",
                "title": "Issue failed",
                "status": {status},
                "detail": "Simulated server problem",
                "instance": "/api/v1/envelopes/{}/issue"
            }}"#,
            common::TEST_ENVELOPE_ID
        );

        Mock::given(method("POST"))
            .and(path(format!(
                "/api/v1/envelopes/{}/issue",
                common::TEST_ENVELOPE_ID
            )))
            .and(header("idempotency-key", key))
            .respond_with(
                ResponseTemplate::new(status)
                    .set_body_raw(problem_body, "application/problem+json"),
            )
            .mount(&mock_server)
            .await;

        let _env: common::EnvScope =
            common::EnvScope::new(&[("SIGNKIT_API_KEY", Some(common::TEST_API_KEY))]).await;
        let cli: Cli = Cli::parse_from([
            "signkit",
            "--base-url",
            &mock_server.uri(),
            "envelopes",
            "issue",
            common::TEST_ENVELOPE_ID,
            "--expected-generation",
            "1",
            "--idempotency-key",
            key,
        ]);
        assert_eq!(
            run_cli(cli).await,
            expected_exit,
            "Failed mapping HTTP {status} ({problem_type})"
        );
    }
}

#[tokio::test]
async fn test_issue_offline_validation_and_example_without_credentials() {
    let _env: common::EnvScope =
        common::EnvScope::new(&[("SIGNKIT_BASE_URL", None), ("SIGNKIT_API_KEY", None)]).await;

    let cli_example: Cli = Cli::parse_from(["signkit", "envelopes", "issue", "--example"]);
    assert_eq!(run_cli(cli_example).await, ExitCode::Success);

    let cli_flag_val: Cli = Cli::parse_from([
        "signkit",
        "envelopes",
        "issue",
        "--validate-only",
        "--expected-generation",
        "1",
        "--cc",
        "email=recipient@example.com,name=Recipient Name,locale=ja",
    ]);
    assert_eq!(run_cli(cli_flag_val).await, ExitCode::Success);

    let cli_zero_val: Cli = Cli::parse_from([
        "signkit",
        "envelopes",
        "issue",
        "--validate-only",
        "--expected-generation",
        "1",
    ]);
    assert_eq!(run_cli(cli_zero_val).await, ExitCode::Success);
}

#[tokio::test]
async fn test_issue_rejects_invalid_inputs_before_network() {
    let mock_server: wiremock::MockServer = common::start_mock_server().await;
    let _env: common::EnvScope =
        common::EnvScope::new(&[("SIGNKIT_API_KEY", Some(common::TEST_API_KEY))]).await;

    // 1. expectedGeneration = 0 rejected
    let cli_gen0: Cli = Cli::parse_from([
        "signkit",
        "--base-url",
        &mock_server.uri(),
        "envelopes",
        "issue",
        common::TEST_ENVELOPE_ID,
        "--expected-generation",
        "0",
    ]);
    assert_eq!(run_cli(cli_gen0).await, ExitCode::UsageError);

    // 2. Non-cc role rejected
    let cli_signer: Cli = Cli::parse_from([
        "signkit",
        "--base-url",
        &mock_server.uri(),
        "envelopes",
        "issue",
        common::TEST_ENVELOPE_ID,
        "--expected-generation",
        "1",
        "--cc",
        "email=signer@example.com,name=Signer,role=signer,locale=en",
    ]);
    assert_eq!(run_cli(cli_signer).await, ExitCode::UsageError);

    // 3. Duplicate email rejected (case-insensitive)
    let cli_dup: Cli = Cli::parse_from([
        "signkit",
        "--base-url",
        &mock_server.uri(),
        "envelopes",
        "issue",
        common::TEST_ENVELOPE_ID,
        "--expected-generation",
        "1",
        "--cc",
        "email=Copy@Example.com,name=One,locale=en",
        "--cc",
        "email=copy@example.com,name=Two,locale=ja",
    ]);
    assert_eq!(run_cli(cli_dup).await, ExitCode::UsageError);

    // 4. --file and --cc together rejected
    let mut file: NamedTempFile = NamedTempFile::new().unwrap();
    write!(file, r#"{{"expectedGeneration":1}}"#).unwrap();
    let cli_both: Cli = Cli::parse_from([
        "signkit",
        "--base-url",
        &mock_server.uri(),
        "envelopes",
        "issue",
        common::TEST_ENVELOPE_ID,
        "--file",
        file.path().to_str().unwrap(),
        "--cc",
        "email=cc@example.com,name=Copy,locale=en",
    ]);
    assert_eq!(run_cli(cli_both).await, ExitCode::UsageError);

    // 5. Missing envelope ID without --validate-only / --example
    let cli_no_id: Cli = Cli::parse_from([
        "signkit",
        "--base-url",
        &mock_server.uri(),
        "envelopes",
        "issue",
        "--expected-generation",
        "1",
    ]);
    assert_eq!(run_cli(cli_no_id).await, ExitCode::UsageError);

    // 6. --api-key-stdin conflict with stdin JSON
    let cli_stdin_conflict: Cli = Cli::parse_from([
        "signkit",
        "--base-url",
        &mock_server.uri(),
        "--api-key-stdin",
        "envelopes",
        "issue",
        common::TEST_ENVELOPE_ID,
        "--file",
        "-",
    ]);
    assert_eq!(run_cli(cli_stdin_conflict).await, ExitCode::UsageError);

    assert_eq!(
        mock_server.received_requests().await.unwrap().len(),
        0,
        "No network request should be issued when local validation fails"
    );
}

#[test]
fn test_validate_issue_payload_rules_and_example_validity() {
    // Canonical example must validate cleanly.
    let example_val: serde_json::Value = serde_json::from_str(EXAMPLE_ISSUE_JSON).unwrap();
    let example_obj: &serde_json::Map<String, serde_json::Value> = example_val.as_object().unwrap();
    assert!(validate_issue_payload(example_obj, Some(common::TEST_ENVELOPE_ID)).is_ok());

    // Omitting recipients is valid.
    let no_recipients: serde_json::Value = serde_json::json!({ "expectedGeneration": 1 });
    assert!(validate_issue_payload(no_recipients.as_object().unwrap(), None).is_ok());

    // Empty recipients array is valid.
    let empty_recipients: serde_json::Value =
        serde_json::json!({ "expectedGeneration": 1, "recipients": [] });
    assert!(validate_issue_payload(empty_recipients.as_object().unwrap(), None).is_ok());

    // Null recipients is invalid.
    let null_recipients: serde_json::Value =
        serde_json::json!({ "expectedGeneration": 1, "recipients": null });
    assert!(validate_issue_payload(null_recipients.as_object().unwrap(), None).is_err());

    // routingOrder is rejected by strict schema.
    let with_routing_order: serde_json::Value = serde_json::json!({
        "expectedGeneration": 1,
        "recipients": [{
            "email": "cc@example.com",
            "name": "Copy",
            "role": "cc",
            "locale": "en",
            "routingOrder": 1
        }]
    });
    assert!(validate_issue_payload(with_routing_order.as_object().unwrap(), None).is_err());

    // More than 50 recipients is rejected.
    let too_many_recipients: Vec<serde_json::Value> = (0..51)
        .map(|i: usize| {
            serde_json::json!({
                "email": format!("cc{i}@example.com"),
                "name": format!("Copy {i}"),
                "role": "cc",
                "locale": "en"
            })
        })
        .collect::<Vec<serde_json::Value>>();
    let over_limit: serde_json::Value = serde_json::json!({
        "expectedGeneration": 1,
        "recipients": too_many_recipients
    });
    assert!(validate_issue_payload(over_limit.as_object().unwrap(), None).is_err());

    // parse_cc_recipient_spec rejects malformed segments and duplicate keys.
    assert!(parse_cc_recipient_spec("", 0).is_err());
    assert!(parse_cc_recipient_spec("email=a@example.com,name=Acme, Inc.", 0).is_err());
    assert!(parse_cc_recipient_spec("email=a@example.com,email=b@example.com,name=A", 0).is_err());
    assert!(parse_cc_recipient_spec("[]", 0).is_err());
}

#[tokio::test]
async fn test_issue_subprocess_deterministic_json_output_and_stdin_pipe() {
    let mock_server: wiremock::MockServer = common::start_mock_server().await;

    Mock::given(method("POST"))
        .and(path(format!(
            "/api/v1/envelopes/{}/issue",
            common::TEST_ENVELOPE_ID
        )))
        .and(header("idempotency-key", "subproc-issue-1"))
        .and(body_json(serde_json::json!({ "expectedGeneration": 1 })))
        .respond_with(
            ResponseTemplate::new(200).set_body_raw(issued_response_json("[]"), "application/json"),
        )
        .mount(&mock_server)
        .await;

    // 1. Versioned envelope stdout output
    let output: std::process::Output = assert_cmd::cargo::cargo_bin_cmd!("signkit")
        .env("SIGNKIT_API_KEY", common::TEST_API_KEY)
        .args([
            "--base-url",
            &mock_server.uri(),
            "envelopes",
            "issue",
            common::TEST_ENVELOPE_ID,
            "--expected-generation",
            "1",
            "--idempotency-key",
            "subproc-issue-1",
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(0));
    let stdout_json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(stdout_json["version"], "1");
    assert_eq!(stdout_json["data"]["issued"]["status"], "completed");
    assert_eq!(
        stdout_json["data"]["issued"]["envelopeId"],
        common::TEST_ENVELOPE_ID
    );
    assert!(output.stderr.is_empty());

    // 2. --raw stdout output
    let raw_output: std::process::Output = assert_cmd::cargo::cargo_bin_cmd!("signkit")
        .env("SIGNKIT_API_KEY", common::TEST_API_KEY)
        .args([
            "--base-url",
            &mock_server.uri(),
            "--raw",
            "envelopes",
            "issue",
            common::TEST_ENVELOPE_ID,
            "--expected-generation",
            "1",
            "--idempotency-key",
            "subproc-issue-1",
        ])
        .output()
        .unwrap();
    assert_eq!(raw_output.status.code(), Some(0));
    let raw_json: serde_json::Value = serde_json::from_slice(&raw_output.stdout).unwrap();
    assert!(raw_json.get("version").is_none());
    assert_eq!(raw_json["issued"]["status"], "completed");

    // 3. Stdin pipe: --example piped into --validate-only (no --file, no credentials)
    let pipe_output: std::process::Output = assert_cmd::cargo::cargo_bin_cmd!("signkit")
        .env_remove("SIGNKIT_BASE_URL")
        .env_remove("SIGNKIT_API_KEY")
        .args(["envelopes", "issue", "--validate-only"])
        .write_stdin(EXAMPLE_ISSUE_JSON)
        .output()
        .unwrap();
    assert_eq!(pipe_output.status.code(), Some(0));
    let pipe_json: serde_json::Value = serde_json::from_slice(&pipe_output.stdout).unwrap();
    assert_eq!(pipe_json["version"], "1");
    assert_eq!(pipe_json["data"]["valid"], true);
    assert_eq!(pipe_json["data"]["command"], "issue");

    // 4. Local validation failure emits RFC 9457 ProblemDetail on stderr with exit code 2
    let err_output: std::process::Output = assert_cmd::cargo::cargo_bin_cmd!("signkit")
        .env_remove("SIGNKIT_BASE_URL")
        .env_remove("SIGNKIT_API_KEY")
        .args([
            "envelopes",
            "issue",
            "--validate-only",
            "--expected-generation",
            "1",
            "--cc",
            "email=signer@example.com,name=Bad Role,role=signer,locale=en",
        ])
        .output()
        .unwrap();
    assert_eq!(err_output.status.code(), Some(2));
    assert!(err_output.stdout.is_empty());
    let problem_json: serde_json::Value = serde_json::from_slice(&err_output.stderr).unwrap();
    assert_eq!(problem_json["type"], "urn:signkit:cli:problem:usage-error");
    assert_eq!(problem_json["status"], 400);
    assert_eq!(problem_json["errors"][0]["path"], "recipients[0].role");
}
