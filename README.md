# Somiti Management API — Phase A and B

This is a separate Node.js API. Flutter clients must call this API; MongoDB
credentials and Firebase Admin credentials must never be embedded in Flutter.
The API currently serves `members`, `savingsAccounts`, `savingsTransactions`,
`devices`, loans, installment schedules, an append-only loan payment ledger,
and audit records. It does not modify Flutter, migration code, Firestore, or
existing records.

## Local setup

1. Use Node.js 22 or newer.
2. From this directory, install dependencies:

   ```powershell
   npm install
   ```

3. Copy `.env.example` to `.env` and fill in the values locally. `.env` and
   `secrets/` are ignored by Git. Never paste secrets into source code or chat.
4. Put a Firebase Admin service-account JSON in `secrets/` and set
   `GOOGLE_APPLICATION_CREDENTIALS` to its path. For a deployed Google Cloud
   service, use its service identity / Application Default Credentials instead.
5. Set `MONGODB_URI` to an Atlas connection string and `MONGODB_DB` to the
   intended database. Atlas must have a replica-set deployment for MongoDB
   transactions. Configure Atlas Network Access narrowly; do not allow
   `0.0.0.0/0`.
6. Set `MIN_APP_VERSION` to the oldest app release allowed to write. Generate
   `DEVICE_ID_HMAC_SECRET` locally with
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   and keep the result only in the ignored `.env` or your deployment secret
   manager.
7. Start the server:

   ```powershell
   npm run dev
   ```

   `/health` is process liveness; `/ready` is HTTP 200 only after MongoDB is
   connected.

## Firebase access claims

Protected API calls require `Authorization: Bearer <Firebase ID token>`.
After Firebase Admin verifies the token (including revocation), the API
requires server-issued custom claims:

```json
{
  "societyCode": "PAH",
  "role": "collection_officer",
  "branchUuids": ["<branch UUID>"],
  "branchCodes": { "<branch UUID>": "BR1" }
}
```

Only a trusted admin process using Firebase Admin SDK may assign these claims.
The app's local role, society, and branch values are not authorization
evidence. `branchCodes` must map each authorized branch UUID to a stable,
server-issued code of 1–8 uppercase letters or digits. Supported API roles are
`system_admin`, `super_admin`, `admin`, `manager`, `collection_officer`, and
`accountant`; route-specific access is narrower.

## Device registration and write protection

Every write request (including device registration) requires `X-App-Version`.
Versions below `MIN_APP_VERSION` are rejected with HTTP 426. Every write other
than initial registration also requires `X-Device-Code`; the API checks the
registered device, Firebase UID, society, active/revoked status, and branch
scope on every request.

Register with `POST /v1/devices/register` and `{ "branchUuid": "...",
"stableDeviceId": "..." }`. The server HMACs the stable identity with
`DEVICE_ID_HMAC_SECRET`, assigns a society-unique code such as `D027`, and
returns the existing code when the same Firebase UID and stable identity
register again. The raw identity is never stored. A revoked identity stays
revoked; the API does not provide an un-revoke endpoint. Registering a
different stable identity creates a new code, while the revoked code remains
blocked.

The backend cannot itself discover a hardware identity or guarantee it
survives reinstall. The future Flutter client must provide a stable,
privacy-safe device identity that it can recover after reinstall; until that
client work is separately approved and implemented, this behavior is available
at the API boundary only.

Administrators can list devices with `GET /v1/devices` and revoke a device with
`POST /v1/devices/:deviceCode/revoke`. A revoked device receives HTTP 403 for
all later writes. An administrator must use their own active registered device
to revoke another device.

## Number allocation

`POST /v1/numbers/next` accepts `{ "entityType": "receipt|account|loan",
"count": 1 }`; `count` may be 1–1000 to reserve a range before field work
offline. The response includes the reserved number(s), formatted
`BR1-D027-000125`. The sequence is atomic and shared by receipts, accounts,
and loans allocated by that device. Each reservation is branch-scoped,
record-type-scoped, globally unique within its society, and can be consumed
only once. Any active device in the same branch may upload a queued record,
while the number retains the code of the device that allocated it. Existing
numbers are not rewritten.

## Money, loans, and offline retries

Money fields use integer paisa in JSON and BSON Int64 (`BigInt`) in MongoDB.
`POST /v1/savings-transactions` requires an `Idempotency-Key` UUID, a
phone-generated transaction UUID, `amountPaise`, and a reserved receipt
number. The API records the authenticated `X-Device-Code`; client-supplied
device IDs are not trusted. The transaction append and account's derived
`balancePaise` projection update happen inside one MongoDB transaction. The
original transaction is not updated or deleted.

Members/accounts use the phone-generated UUID as MongoDB `_id`; replaying an
identical create returns the existing record. Reusing the UUID with different
content returns HTTP 409. Updates require `expectedVersion`; delete endpoints
set `deletedAt` rather than removing records.

Loan creation accepts a client UUID, a reserved loan number, principal and
total amounts in paise, and 1–600 installments whose sum exactly matches the
total. Loan payments append to `loanPaymentLedger`; installments and loan
balance projections update in the same MongoDB transaction. A matching
`AuditLog` entry is inserted in that transaction too, so no partial payment is
committed if any step fails. Payments are append-only; corrections use a
reversal endpoint that appends a reversal row and audit entry rather than
editing or deleting the original payment.

`POST /v1/loan-payments/batch` accepts at most 50 payment records and processes
the whole batch in one transaction. Each payment needs `uuid`, `operationId`,
`loanUuid`, `installmentUuid`, `amountPaise`, `receiptNumber`, and
`clientOccurredAt`; its UUID operation ID is safe to replay. Reversal requests
to `POST /v1/loan-payments/:uuid/reverse` need a new ledger `uuid`, a reserved
`receiptNumber`, and a reason. A unique society/operation index prevents
duplicate entries across concurrent devices.

## Routes

- `GET/POST /v1/members`; `GET/PATCH/DELETE /v1/members/:uuid`
- `GET/POST /v1/savings-accounts`; `GET/PATCH/DELETE /v1/savings-accounts/:uuid`
- `GET/POST /v1/savings-transactions`
- `POST /v1/devices/register`; `GET /v1/devices`; `POST /v1/devices/:deviceCode/revoke`
- `POST /v1/numbers/next`
- `GET /v1/loans`; `POST /v1/loans`; `GET /v1/loans/:uuid/installments`
- `GET /v1/loans/:uuid/ledger`
- `POST /v1/loans/:uuid/payments`
- `POST /v1/loan-payments/batch`
- `POST /v1/loan-payments/:uuid/reverse`
- `GET /v1/changes?since=<ISO timestamp or cursor>&limit=100`

The changes feed is ordered and keyset-paginated (`limit` 1–200). Continue
with the returned opaque `cursor` while `hasMore` is true; timestamp cursors
remain accepted for the initial request. Normalized imports assign timestamps
so legacy rows are included. For an already-imported database, first preview
missing timestamps with `npm run backfill:normalized-timestamps`, then apply
the metadata-only backfill with `npm run backfill:normalized-timestamps:apply`.

Authenticated requests are rate limited to 120 per Firebase UID per minute by
default; `API_RATE_LIMIT_PER_MINUTE` changes the limit. The limit is stored in
MongoDB so it is shared by API instances. JSON bodies are capped at 256 KB.

## Verify

```powershell
npm test
npm run check
Invoke-WebRequest http://localhost:3000/health
Invoke-WebRequest http://localhost:3000/ready
```

The unit tests do not need a database. The replica-set integration tests are
skipped unless `MONGODB_TEST_URI` is set to a test-only replica set or Atlas
database; they cover concurrent cross-device retries, device reinstallation,
number allocation, revocation, and rollback after an injected mid-transaction
failure, plus changes-feed pagination across tied timestamps. Use an isolated
test database because the suite creates collections, indexes, and test records,
then drops its generated test database.

In PowerShell, set `MONGODB_TEST_URI` to a test-only replica-set connection
string in the current terminal before running `npm test`. Do not use a
production database or put the URI in source control.

The API needs a replica-set deployment for transactions. A real `/ready` check
also needs local `.env`, Firebase Admin credentials, Atlas access, an Atlas
database user, and an allowed source IP. No credentials or live database
connection are included here.
