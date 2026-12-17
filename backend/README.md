# USEIT Intelligence API

Minimal production-oriented vision service for the mobile app.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:bef4a908374f87b694a32f7a06a520be69b60f38e4dd685dcd13dd1aab08f048 -->

## Run locally

From the repository root, use Python 3.12 and Node 22. Run `bash setup.sh`, activate `backend/.venv`, then:

```bash
export USEIT_ENV=development
# Configure OPENAI_API_KEY in your local environment before using real analysis.
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 --no-access-log
```

The default vision model is `gpt-4.1`; set `USEIT_VISION_MODEL` to override it. Liveness: `GET /health`. Dependency readiness: `GET /ready`.

For a client on the same machine, set `EXPO_PUBLIC_USEIT_API_URL=https://YOUR-APPROVED-API-HOST` to the reachable HTTPS API; do not embed provider credentials in the client. See [the release register](../docs/RELEASE-REGISTER.md) for durable state, verification and deployment settings.

<!-- /coderabbit-ai-generated:v1 -->

## Vision endpoints

- **Consumer endpoint:** `POST /v1/useit/analyze` returns the unified USEIT contract; the scene analysis is nested under `scene` alongside intent and pipeline metadata. This is the endpoint the mobile app should use.
- **Raw vision endpoint:** `POST /v1/analyze` returns the scene analysis directly, without the unified USEIT wrapper. Use it only for clients that explicitly expect the raw scene contract.

The API key stays server-side. The mobile app only receives structured scene analysis.

## Outbound product-page networking

Product-page requests use a DNS-pinned HTTPX/httpcore transport. If the deployment network
uses DNS64/NAT64 with a network-specific RFC 6052 translator prefix, configure every
translator prefix in `USEIT_NAT64_PREFIXES` as a comma-separated CIDR. Supported prefix
lengths are `/32`, `/40`, `/48`, `/56`, `/64`, and `/96`; the well-known
`64:ff9b::/96` prefix is checked automatically. Private, reserved, or otherwise
non-global embedded IPv4 destinations are rejected before TCP connection and again
during connected-peer validation. Malformed, non-global, unsupported, or invalid
`/96` prefix configuration fails closed for IPv6 destinations.

Every network-specific translator prefix used by production egress must be listed.
Do not enable DNS64/NAT64 for product-page egress until this setting has been verified
against the deployment's actual translator configuration.


## Container image

Build the backend image from the repository root so Docker can copy the complete
`backend` Python package:

```bash
docker build --pull --file backend/Dockerfile --tag useit-backend:local .
```

The image runs Uvicorn on the Cloud Run-provided `PORT` (default `8080`) as a
non-root user. The root `.dockerignore` excludes common secret-bearing patterns,
including environment files, credential/secret directories, JSON credential files,
private keys, certificates, token/credential text files, and local database files.
These exclusions are a defence-in-depth filter, not a guarantee that arbitrary
secret files are detected. **Never place runtime credentials anywhere inside the
Docker build context or repository.** Supply them at runtime through the approved
secret manager; inspect the build context before any local image is shared.

A GitHub Actions workflow builds the image on pull requests and mainline changes
that affect the backend/container definition. It builds only and does not publish
to Artifact Registry or authenticate to Google Cloud.

## Cloud Run deployment gate

A successful container build is not deployment acceptance. The current production
backend still requires shared TLS Redis for distributed rate limiting and may use
Redis for one-time attestation challenges; personal memory currently uses encrypted
SQLite. These process/local-disk and shared-state dependencies must be migrated
and validated against the approved Firestore design before a stateless multi-instance
Cloud Run deployment. Do not set production to memory rate limiting, use local SQLite
as persistent storage, add Memorystore, or silently bypass production security checks.

The owner-directed target label is `useit`; it is not a valid Google Cloud
project ID because it is only five characters (Google Cloud project IDs must be
6–30 characters). The exact existing project ID and project number remain
unverified. Do not treat this label as a selectable project ID, substitute a
remembered ID, create a project, change IAM or billing, enable paid services,
or deploy. Verify the actual project ID read-only with the owner before any
staging operation. Staging deployment also remains gated on Firestore adapter
tests, least-privilege deployment IAM/WIF verification, billing/region/cost
approval, and a reviewed Cloud Run configuration.
