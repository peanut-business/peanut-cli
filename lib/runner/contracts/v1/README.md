# Peanut development Runner R0 contract · 2.1-r0.6

Revision r0.6 binds each newly authorized development source apply to a unique
execution_id (exec_ followed by 32 lowercase hex digits). The device advertises
dev_execution_batches and the pinned native preflight reports execution_batches
true before admission. Recovery and terminal ACKs preserve the original execution
identity. Missing fields remain readable for historical tasks; no new apply
may fall back to the legacy protocol. A new signed preflight and authorization
are required after recovery. A lost authorization result freezes the workspace;
it is never replayed automatically. Deploy the accepting center before the
new Runner; the selected official template must itself support the batch contract.

Revision r0.5 adds optional resolution choices to the existing development
preflight task. The device must advertise dev_preflight_resolve in addition
to dev_preflight. The center binds the exact original completed task, signed
blocked report, plan digest and the complete conflict set; the local Runner
rechecks its saved report and invokes the existing native resolver. A new
conflict-free signed report is required before any source apply. This creates
no additional source write permission or runtime adoption authority.

Revision r0.4 adds development source apply/recovery tasks. A separate local
`--dev-local-write` opt-in (in addition to `--dev-local`) is required. Apply
binds an exact completed conflict-free preflight task and native plan digest;
recovery binds the original apply task and its durable native recovery proof.
Tasks and receipts are scoped to the current installation and binding revision.
Unknown outcomes freeze further source writes. A native source receipt does not
prove dependency, database or runtime adoption. R5 remains unchanged. Deploy the
accepting center and its task-kind widening migration before enabling the CLI.

Revision r0.3 adds the opt-in development preflight task. It uses the existing
signed poll and acknowledgement protocol, and records the existing R4 report
ID. Admission requires a fresh clean dev worktree, exact approved stable
version, pinned source HEAD, an explicit local scope and runtime opt-in,
and matching local R4 trust. This is preflight only; R5 is unchanged.
Deploy the accepting center before adopting the new CLI.

Revision r0.2 adds optional `git.dirty_file_count`: the number of changed
paths reported by the admitted native Git probe, including individual
untracked paths. It excludes ignored files and submodule-internal changes,
and is null if unverified. Omitted counts from older runners remain valid.
Deploy the accepting center before enabling new observations from the CLI.
The field conveys no filesystem paths and grants no maintenance authority.

Status: frozen interface and offline conformance fixtures, not a deployed endpoint.
Protocol: peanut-development/runner/v1. Single CLI package; no PSM, AI, WebCodex,
center source checkout, device inbound port or production credentials are required.
runner.schema.json defines closed payload and envelope types; api-contract.json maps
the exact paths to the definitions and the phase which may implement them. The
observation schema is #/definitions/observation (dev.observation.v1).
The CLI contract directory is the public source of truth. The center keeps an
identical versioned mirror. Change the revision and both copies together; fixture
tests compare the shared bytes. Test vectors contain only synthetic public keys
and signatures; they are not valid grants or credentials.

## 1. Transport and trust

P0 is L0 only: outbound standard HTTPS, normal certificate and hostname validation.
The user confirms the configured center origin and tenant locally. No mTLS, offline
root chain or KMS is a prerequisite. Never disable TLS, trust arbitrary redirects,
accept browser cookies, or reuse the production operations protocol. The center has
a protected ordinary Ed25519 signing key; the runner generates its own Ed25519 key
locally using native crypto. No private key, code, raw credential, environment file
or raw request body is logged. The center trusts the device only after enrollment;
an enrollment response's center public key is trusted on the explicitly verified
HTTPS origin, checked against its own key_id and pinned locally. Subsequent
responses use this pinned key. Center signing key change requires authenticated
local re-pair/re-pinning, not silent acceptance of a key in a later message.
Use independent keys per tenant profile and device installation.

## 2. Canonical wire and signatures

UTF-8 JSON, max 1,048,576 bytes including signature. Use a constrained interoperable
RFC 8785/JCS subset: object property names ASCII [A-Za-z_][A-Za-z0-9_]*, sorted
lexicographically; JSON primitives, arrays, objects, valid Unicode scalar strings,
integers only in [-9007199254740991,9007199254740991]. No float, NaN, Infinity,
unpaired surrogate, duplicate property, BOM, unknown field, query or fragment.
Maximum JSON nesting 64. Strings use JSON escaping, literal Unicode and slash;
no whitespace outside strings. On receipt decode strict UTF-8, parse, canonicalize,
and require exact canonical wire bytes (including wrapper). Duplicate keys or
noncanonical numbers/escapes cannot survive the round-trip equality check. Schema
and route payload must BOTH validate; use the exact definition selected by route.
The signed bytes are canonical UTF-8 of message (NOT the wrapper). Signature:
Ed25519 detached signature, raw 64-byte base64url without padding; public key raw
32-byte base64url without padding; key_id = lower hex SHA-256(raw public key).
Reject noncanonical base64url (decode and re-encode), wrong length/key/direction.
Use Node crypto.sign/verify and PHP sodium_crypto_sign_verify_detached. No custom
cryptographic primitives. The tests' tiny schema checker supports only this
contract's declared subset; production will use the framework's admitted validator.

Requests: POST only, exact /runner-api/v1/{enroll,heartbeat,poll,observations,task-ack}.
No query, fragment, encoded path alias or method override. audience is exact
configured HTTPS origin (lowercase ASCII DNS name, omit default :443; explicit
non-default port), checked against trusted ingress origin and locally configured
value, never client-controlled forwarded headers. tenant_id is canonical decimal
string, never cast loosely; runner_id and installation_epoch identify a credential,
not authorization by themselves. key_id is lookup hint. Only the successfully
verified stored credential establishes tenant/runner/epoch. Verify signature and
key binding, current credential state, actual method/path/audience, time (inclusive
300 seconds before/after server clock), then tenant claim and tenant Host mapping.
A Host mapped to a tenant MUST match the authenticated tenant; if host is not an
explicitly registered neutral runner ingress or the resolved tenant Host, reject.
Cross-tenant 403 (or uniformly 404 where object existence is concealed); no
fallback to default tenant. Reject revoked/unknown credentials or invalid
signatures with generic 401. Do not mount this on BaseAdminController, a member
session or cookies. Route-specific validated input is passed to tenant-scoped code.

Responses: signed message binds the original request's path, method, audience,
tenant_id, runner_id, installation_epoch, request_id, request_nonce and
request_sha256 (SHA-256 of canonical request message) plus actual HTTP status,
issued_at and payload. Key id is the pinned CENTER public key fingerprint.
Validate the same 300-second clock window, actual status and all bindings before
using response. Enroll response echoes null runner_id/epoch 0 from the request
and returns assigned identity in its payload. Verify the initial center key
through validated TLS and confirm key_id/signature before pinning. Authenticated
errors are signed with the same envelope; pre-auth generic errors may be unsigned
over HTTPS and never authorize work, update facts or close a task. No raw request
or arbitrary server error text in responses; use closed error codes/correlation ID.

## 3. Enrollment, revoke and replay

Tenant admin issues a one-use random >=128-bit code (expires in 600 s, hashed
at rest, bound to tenant, grant id, purpose and issuing user; show once; limit
attempts). Runner signs enroll using its newly generated public key proof of
possession: runner_id=null, installation_epoch=0, signed expected tenant_id,
public_key and key_id agree. Server derives tenant from the stored grant after
code and proof verification, not body/Host; signed tenant and Host must agree.
Atomically consume grant and create device identity. For identical request_id,
same grant and key and same semantic body within validity, return same identity
even with fresh nonce/time. Different key/body/intent after consumption returns
409; expired unused or replayed grant returns 410. Grant and device writes are
one transaction. Never create additional devices on retry. Pair grants/keys
are never returned in device-list data. Revoke invalidates polling, heartbeat,
observation, ack immediately at center; locally stop new work on 401/403.
Re-pair authorized by tenant admin increments installation_epoch for that device,
or creates a deliberately new device with new identity; no implicit transfer.
Old generation cannot update current state. All local state outside project roots:
directory 0700, sensitive files 0600 (or OS equivalents); private key not exported.

Nonce: cryptographically random 128 bits, lowercase hex. In same authenticated
tenant/device/epoch scope keep nonce digest until issued_at+300 s (minimum full
accepted time window, up to 600 s from reception); atomically reject same nonce
with a different signed message. An exact replay within window may return the
same semantic result, no new side effect. Request_id is the idempotency key;
semantic intent digest covers message excluding nonce and issued_at. A new nonce
with same request_id/intent may return persisted receipt; a changed intent under
same ID returns 409. Fresh timestamp/nonce on transport retry, same request_id
and semantic payload. Never infer success from timeout. Durable enrollment,
observations and task state use atomic scoped unique constraints and original
receipt; nonce storage must be shared/atomic with bounded retention. Do not
rely on process-local cache in a multi-worker server. Before Step 1 choose existing
native atomic cache/ledger or necessary minimal supporting storage; four core
tables are not a reason to omit durable enrollment/replay guarantees.
Poll retries may return the same unexpired task, never produce extra task.
Rate limits and bounded response bodies apply independently from auth.

## 4. Discovery, task and binding

Heartbeat advertises native tool versions, supported L0 capability set and
locally confirmed discovery scope descriptors (scopes: optional; omitted means
unchanged; initial confirmation sends [] or actual approved IDs). Descriptors
contain opaque IDs/labels only. Discovery can enumerate only locally allowed
scope_ids; no arbitrary path or command from server. A candidate_id and root_id
are issued by the same device/epoch and bound to a locally approved real path,
file identity and scope; verify at binding and again during each action. Tenant
admin confirms product/Edition and purpose, one primary per (tenant,product,device).
Default reference is separately optional per product. The server never sends a
filesystem path to grant access. Rebind increments binding_revision, verifies new
local authorization and disables old tasks. observe_only cannot be lifted for
center itself or its shared resources. P0 never modifies any target, even if not
observe_only. Device capabilities are not permission grants.

POST refresh uses expected_revision and request_id, 202 with original task_id.
Merge duplicate pending refreshes of same binding/revision; keep tenant object
authorization and origin audit. Device poll returns discover/refresh tasks,
explicitly opted-in development source tasks, and the preflight task with a fixed stable ref and
source HEAD. All tasks have bounded expiration and scope references.
Claim/ack accepted is not success. Discovery success is discovery_complete ack
with scoped candidates; refresh success only by authenticated observation tied
to same task/binding/revision/epoch and nonexpired accepted task; partial coverage
marks partial, actual failures mark failed/unknown. Timeout after claim is unknown,
not a successful or new execution. Poll duplicates dedupe locally by task_id;
ack/observation processed atomically, late final receipts may be retained as
history without rewriting a newer result. Offline periodic collection may only
use still-valid local policy; on loss of center connection stop new cycles,
retain existing evidence, reconnect and reconcile. L0 safe retries may be
rescheduled explicitly; writes never queue offline.

## 5. Observations, sequencing, and isolation

Allocate persistent capture_seq atomically at START of each collection within
(binding_id,installation_epoch,binding_revision), positive safe integer, never
reuse. Only the authenticated runner with that binding/revision may report.
Dedup observation_id plus canonical payload digest within tenant/binding scope;
same observation id different intent conflicts. Server transaction compares seq
to current highwater, updates only on strictly larger seq, allows gaps, no hash
chain, no previous_event_digest, no waiting for missing sequence. Same recorded
seq+same digest is duplicate; same seq+different digest is QUARANTINED and audited.
Old seq lower than current can be delayed transport: retain bounded history or
return historical (no current update), not rollback merely because a lower
packet arrived. Confirmed LOCAL rollback is distinct: signed heartbeat counter
proof answers a fresh server-issued, bound, expiring, one-use challenge containing
the current accepted floor at issuance. Check active epoch/revision and proof's
allocated_highwater against that fixed floor (not a later arrival); if below,
quarantine/audit. Stale/unknown/mismatched challenge has no power to quarantine
or update. The highwater proof is read from durable local counter, not echoing
server minimum. Counter missing/reset after local state loss triggers explicit
re-pair/rebind rather than auto reset. Quarantine stops current updates and
new tasks, keeps prior evidence; authenticated authorized rebind or re-pair
with higher revision/epoch restores after local consent. Preserve old evidence.
The sequence receipt index must retain enough digest/tombstone history over
the accepted replay/retention horizon to detect same-sequence conflicts.
No exactly-once transport claim.

Observed_at is UTC epoch seconds from actual capture, not server receipt time.
Future beyond 300 s rejected, stale facts remain stale regardless of receipt.
A partial facts object omits unmeasured groups; an unknown group records failure,
never substitutes zeros or deletes other groups. Latest raw observation is
immutable. Project current per-group evidence for new seq only, keep each group's
source observation id, capture seq/time and status, don't synthesize a new signed
snapshot. Record last attempt vs last successful evidence. Observed list means
complete for that group; if truncated/unreadable mark unknown, do not infer
absence. Validate uniqueness of module keys, frontend client, service endpoint IDs;
observed frontend lock requires kind and SHA, unavailable entries null. For a
noncanonical source_type payload_sha256 is null; compare only canonical payload
to index payload, not archive SHA. For manifest source known only claim evidenced
fields. Source identity mismatch not a valid version observation. Runtime
installation is ALWAYS unverified in P0. No comparison field; no frontend lock
tree parsing; lockfile SHA only. Keep paths, secrets and actual runtime credentials
local. Service identity/port/dir match is not loaded version/installation proof.
Non-APP components use a distinct binding, kind=component, nullable Edition and
scaffold version. Compare versions/digests centrally against a single approved
baseline_revision with source tag/commit/index digest; no implicit downgrade.

## 6. Center registration, isolation, gates

All new primary, unique and foreign keys begin tenant_id; enforce same-tenant
relationships in SQL and in service authorization. Four core logical records:
runners, workspace_bindings, workspace_observations_current, refresh_tasks.
Use native transaction/unique constraints for current projection and task/receipt
dedupe; define additional minimal durable replay/grant/digest retention support
or reuse proven facilities before network activation. Baseline revision records
are a Step 2 concern. No direct DB connection by runner or to other APP databases.
Admin endpoints use real tenant login, RBAC, object scope, existing response
envelope; device endpoints have independent stateless auth. Lists bounded and
paginated. The old observation table stays compatible and no new path overwrites
it. Old sources are explicitly historical per switched binding. M0-M4 migrate
in place; M5 retire old producer later, never depend on it for the new path.

Step 0: offline contract fixtures only. Step 1: device/pair/heartbeat/revoke
after explicit approval. Step 2: baseline, binding, discovery/refresh and sequence
storage. Step 3: summary/detail, four to-dos, existing-data compatibility and
actual cross-host acceptance. First remote write R5 requires independent P1
security gate (mTLS, offline root and managed signing-key decision), valid native
plan binding/recovery, explicitly trusted root with ignored .peanut/upgrades/,
non-self scaffold SOURCE adoption only. Module remote writes prohibited until
native persist/plan_sha256/recovery contract exists. P0/P1 planning are not
approval for production. Production protocol untouched.
