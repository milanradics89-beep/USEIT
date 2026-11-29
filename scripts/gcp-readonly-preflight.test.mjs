import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = readFileSync(new URL('./gcp-readonly-preflight.sh', import.meta.url), 'utf8');
const scriptPath = fileURLToPath(new URL('./gcp-readonly-preflight.sh', import.meta.url));
const releaseRunbook = readFileSync(new URL('../docs/RELEASE_RUNBOOK.md', import.meta.url), 'utf8');

function runWithFakeGcloud(projectId) {
  const temp = mkdtempSync(join(tmpdir(), 'useit-gcp-preflight-'));
  try {
    const callLog = join(temp, 'gcloud-calls.log');
    const fakeGcloud = join(temp, 'gcloud');
    writeFileSync(fakeGcloud, String.raw`#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_GCLOUD_CALL_LOG"
if [ "$1" = "auth" ] && [ "$2" = "list" ]; then
  printf 'ci@example.test\n'
fi
exit 0
`);
    chmodSync(fakeGcloud, 0o755);
    const env = {
      ...process.env,
      PATH: `${temp}${delimiter}${process.env.PATH ?? ''}`,
      FAKE_GCLOUD_CALL_LOG: callLog,
      USEIT_GCP_REGION: '',
    };
    if (projectId === undefined) {
      delete env.USEIT_GCP_PROJECT_ID;
    } else {
      env.USEIT_GCP_PROJECT_ID = projectId;
    }
    const result = spawnSync('/bin/bash', [scriptPath], {
      encoding: 'utf8',
      env,
    });
    const calls = existsSync(callLog)
      ? readFileSync(callLog, 'utf8').split(/\r?\n/).filter(Boolean)
      : [];
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls, error: result.error };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

describe('USEIT GCP read-only preflight', () => {
  it('keeps the owner-specified label separate from an authorized project ID', () => {
    expect(script).toContain('readonly OWNER_PROJECT_LABEL="useit"');
    expect(script).toContain('readonly PROJECT_ID="${USEIT_GCP_PROJECT_ID:-}"');
    expect(script).not.toContain('OWNER_PROJECT_ID=');
    expect(script).not.toContain('useit-platform-2026');
    expect(script).not.toContain('fresh-weft-447913-u6');
  });

  it('rejects every value before gcloud while the exact project ID is unresolved', () => {
    const ownerGuard = script.indexOf('if [[ "$PROJECT_ID" != "$OWNER_PROJECT_LABEL" ]]');
    const syntaxGuard = script.indexOf('if [[ ! "$PROJECT_ID" =~');
    const gcloudAvailabilityCheck = script.indexOf('command -v gcloud');
    expect(ownerGuard).toBeGreaterThan(-1);
    expect(ownerGuard).toBeLessThan(syntaxGuard);
    expect(syntaxGuard).toBeLessThan(gcloudAvailabilityCheck);
    expect(script).toContain("Only the owner-specified label 'useit' is permitted.");
    expect(script).toContain("The owner-specified label 'useit' is not a valid Google Cloud project ID");
    expect(script).toContain('No gcloud command was executed.');
  });

  it.each(['', 'not-the-approved-project', 'useit', 'useit-platform-2026', 'fresh-weft-447913-u6', 'owner-approved-123456'])(
    'rejects value "%s" before executing any gcloud command',
    (projectId) => {
      const result = runWithFakeGcloud(projectId);
      expect(result.status).toBe(2);
      expect(result.error).toBeUndefined();
      expect(result.calls).toEqual([]);
      expect(result.stderr).toContain('No gcloud command was executed.');
    },
  );

  it('rejects a missing project ID before executing any gcloud command', () => {
    const result = runWithFakeGcloud(undefined);
    expect(result.status).toBe(2);
    expect(result.error).toBeUndefined();
    expect(result.calls).toEqual([]);
    expect(result.stderr).toContain('No gcloud command was executed.');
  });

  it('rejects the five-character owner label under Google Cloud project-ID syntax', () => {
    const syntax = /^([a-z][a-z0-9-]{4,28}[a-z0-9])$/;
    expect(syntax.test('useit')).toBe(false);
    expect(script).toContain("The owner-specified label 'useit' is not a valid Google Cloud project ID; IDs must be 6 to 30 lowercase letters, digits or hyphens.");
    const syntaxGuard = script.indexOf('if [[ ! "$PROJECT_ID" =~');
    expect(syntaxGuard).toBeLessThan(script.indexOf('command -v gcloud'));
  });

  it('does not discover projects by display name or substitute another project', () => {
    expect(script).not.toContain('gcloud projects list');
    expect(script).not.toContain('OWNER_PROJECT_NAME');
    expect(script).not.toContain('PROJECT_NAME=');
    expect(script).not.toContain('gcloud projects describe "$PROJECT_ID" --format=\'value(name)\'');
  });

  it('supports the macOS system Bash 3.2 without Bash-4-only array helpers', () => {
    expect(script).toContain('ACTIVE_ACCOUNTS=()');
    expect(script).toContain('while IFS= read -r account; do');
    expect(script).not.toContain('mapfile');
    expect(script).not.toContain('readarray');
  });

  it('contains the approved read-only inventory commands without reading secret values', () => {
    for (const command of [
      'gcloud billing projects describe',
      'gcloud services list --enabled',
      'gcloud firestore databases list',
      'gcloud secrets list',
      'gcloud iam workload-identity-pools list',
      'gcloud artifacts repositories list',
      'gcloud logging sinks list',
      'gcloud monitoring channels list',
      'gcloud run services list',
    ]) {
      expect(script).toContain(command);
    }
    expect(script).toContain('Secret Manager secret names only');
    expect(script).not.toContain('gcloud secrets versions access');
  });

  it('contains no provisioning, billing, IAM mutation or deployment command', () => {
    for (const forbidden of [
      'gcloud projects create',
      'gcloud services enable',
      'gcloud firestore databases create',
      'gcloud secrets create',
      'gcloud secrets versions add',
      'gcloud iam service-accounts create',
      'gcloud projects add-iam-policy-binding',
      'gcloud run deploy',
      'gcloud billing budgets create',
      'terraform apply',
      'terraform destroy',
    ]) {
      expect(script).not.toContain(forbidden);
    }
  });

  it('does not invent a region and reports billing eligibility as a manual check', () => {
    expect(script).toContain('USEIT_GCP_REGION');
    expect(script).toContain('Choose and approve a region');
    expect(script).toContain('Current credit balance, expiry, and eligible SKUs are not established');
  });
});


describe('USEIT production runbook deployment-mode requirements', () => {
  const production = releaseRunbook.slice(
    releaseRunbook.indexOf('## 2. Production backend configuration'),
    releaseRunbook.indexOf('## 3. Mobile release configuration'),
  );

  it('documents daily AI budget requirements by deployment and rate-limit mode', () => {
    const budgetLines = production
      .split('\n')
      .filter((line) => line.includes('USEIT_AI_DAILY_UNITS'));
    const cloudRunLine = budgetLines.find((line) => line.includes('On Cloud Run'));
    const redisLine = budgetLines.find((line) => line.includes('USEIT_RATE_LIMIT_MODE=redis'));
    const firestoreLine = budgetLines.find((line) => line.includes('USEIT_RATE_LIMIT_MODE=firestore'));

    expect(cloudRunLine).toBeTruthy();
    expect(cloudRunLine).toContain('owner-approved integer');
    expect(redisLine).toContain('Outside Cloud Run');
    expect(redisLine).toContain('unset');
    expect(firestoreLine).toContain('Outside Cloud Run');
    expect(firestoreLine).toContain('owner-approved integer');
    expect(firestoreLine).toContain('leaving it unset disables that cap');
    expect(budgetLines.join('\n')).not.toMatch(/^\s*-\s*`USEIT_AI_DAILY_UNITS`/m);
  });

  it('documents Firestore credentials and trimmed project fallback only for Firestore idempotency', () => {
    const firestoreLines = production
      .split('\n')
      .filter((line) => /USEIT_IDEMPOTENCY_SECRET|USEIT_FIRESTORE_PROJECT_ID|GOOGLE_CLOUD_PROJECT/.test(line));
    const secretLine = firestoreLines.find((line) => line.includes('USEIT_IDEMPOTENCY_SECRET'));
    const projectLine = firestoreLines.find((line) => line.includes('USEIT_FIRESTORE_PROJECT_ID'));

    expect(secretLine).toContain('USEIT_IDEMPOTENCY_MODE=firestore');
    expect(projectLine).toContain('USEIT_IDEMPOTENCY_MODE=firestore');
    expect(projectLine).toContain('GOOGLE_CLOUD_PROJECT');
    expect(projectLine).toContain('unset, empty, or whitespace-only');
    expect(projectLine).toContain('trimmed explicit value');
    expect(projectLine).toContain('five characters');
    expect(projectLine).toContain('not a valid project ID');
    expect(firestoreLines.join('\n')).not.toMatch(/^\s*-\s*`USEIT_IDEMPOTENCY_SECRET`/m);
    expect(firestoreLines.join('\n')).not.toMatch(/^\s*-\s*`USEIT_FIRESTORE_PROJECT_ID`/m);
  });
});
