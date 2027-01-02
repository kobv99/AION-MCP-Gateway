using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Lnwjud.UpdateWorker;

/// <summary>
/// Explicit, receipt-bound translation between the V3 data-schema namespace and the
/// application's ordered SQLite migration registry.
/// </summary>
internal sealed record AionV3ApplicationSchemaMappingV1(
    int Version,
    int V3FromDataSchema,
    int V3ToDataSchema,
    string ApplicationFromMigrationId,
    string ApplicationToMigrationId,
    string ApplicationMigrationRegistrySha256,
    string RuntimeBuildIdentitySha256,
    string Strategy)
{
    internal JsonObject Encode() => new()
    {
        ["applicationFromMigrationId"] = ApplicationFromMigrationId,
        ["applicationMigrationRegistrySha256"] = ApplicationMigrationRegistrySha256,
        ["applicationToMigrationId"] = ApplicationToMigrationId,
        ["runtimeBuildIdentitySha256"] = RuntimeBuildIdentitySha256,
        ["strategy"] = Strategy,
        ["v3FromDataSchema"] = V3FromDataSchema,
        ["v3ToDataSchema"] = V3ToDataSchema,
        ["version"] = Version,
    };

    internal string Digest => Convert.ToHexString(SHA256.HashData(Wire.Encode(Encode()))).ToLowerInvariant();
    internal int ApplicationFromSchema => ParseMigrationId(ApplicationFromMigrationId);
    internal int ApplicationToSchema => ParseMigrationId(ApplicationToMigrationId);

    internal void Validate()
    {
        if (Version != 1 || V3FromDataSchema < 1 || V3ToDataSchema <= V3FromDataSchema
            || !Wire.Digest(ApplicationMigrationRegistrySha256) || !Wire.Digest(RuntimeBuildIdentitySha256)
            || Strategy != "dual-read-then-commit" || ApplicationFromSchema < 1
            || ApplicationToSchema < ApplicationFromSchema)
            throw new Refusal("AION_UPDATE_MIGRATION_SCHEMA_MAPPING_INVALID");
    }

    private static int ParseMigrationId(string value)
    {
        if (value.Length is < 5 or > 128 || value[3] != '_'
            || !value.AsSpan(0, 3).ToString().All(char.IsAsciiDigit)
            || !value.AsSpan(4).ToString().All(character => char.IsAsciiLetterLower(character) || character == '_')
            || !int.TryParse(value.AsSpan(0, 3), System.Globalization.NumberStyles.None,
                System.Globalization.CultureInfo.InvariantCulture, out var version) || version < 1)
            throw new Refusal("AION_UPDATE_MIGRATION_SCHEMA_MAPPING_INVALID");
        return version;
    }
}

internal sealed record AionV3StorageMigrationExecutionRequest(
    string TransactionId,
    string RequestId,
    string CallerSid,
    string ReceiptBindingSha256,
    string ReceiptEnvelopeSha256,
    string AuthorityIdentitySha256,
    string ReleaseIdentitySha256,
    string SourceCommit,
    string PackageSha256,
    ulong PackageSizeBytes,
    string RuntimeBuildIdentitySha256,
    string MigrationContractSha256,
    AionV3ApplicationSchemaMappingV1 SchemaMapping,
    int FromDataSchema,
    int ToDataSchema,
    string PreviousDataGenerationId,
    string PreviousDataGenerationManifestSha256,
    string CandidateDataGenerationId,
    string CandidateDataGenerationManifestSha256,
    string ExecutionAttemptId,
    string OwnerAttemptId);

internal sealed record AionV3StorageMigrationResult(
    string ExecutorIdentity,
    string ExecutionAttemptId,
    string OwnerAttemptId,
    int OwnerProcessId,
    string ApplicationMigrationRegistrySha256,
    string SchemaMappingSha256,
    int ApplicationFromSchema,
    int ApplicationToSchema,
    string TransactionId,
    string RequestId,
    string CallerSid,
    string ReceiptSha256,
    string AuthorityIdentitySha256,
    string ReleaseIdentitySha256,
    string SourceCommit,
    string PackageSha256,
    ulong PackageSizeBytes,
    string RuntimeBuildIdentitySha256,
    string MigrationContractSha256,
    string PreviousDataGenerationId,
    string CandidateDataGenerationId,
    int FromDataSchema,
    int ToDataSchema,
    int ObservedSourceDataSchema,
    string DatabaseFilename,
    string DatabaseSha256,
    ulong DatabaseSizeBytes,
    string IntegrityCheck,
    string ManifestSha256,
    string NativeExecutionAttemptId,
    string NativeOwnerAttemptId);

/// <summary>
/// Typed adapter boundary. Production remains fail-closed until an installed, provenance-verified,
/// least-privileged executor is available. Component tests inject a fixed Node worker implementation.
/// </summary>
internal sealed record AionV3StorageMigrationCapabilities(
    string ExecutorIdentity,
    string ApplicationMigrationRegistrySha256,
    IReadOnlyList<string> ApplicationMigrationIds);

internal interface IAionV3StorageMigrationExecutionBoundary
{
    AionV3StorageMigrationCapabilities Capabilities();
    AionV3StorageMigrationResult Execute(AionV3StorageMigrationExecutionRequest request);
    AionV3StorageMigrationResult Reconcile(AionV3StorageMigrationExecutionRequest request);
}

internal sealed class AionV3UnavailableStorageMigrationBoundary : IAionV3StorageMigrationExecutionBoundary
{
    internal static readonly AionV3UnavailableStorageMigrationBoundary Instance = new();

    public AionV3StorageMigrationCapabilities Capabilities()
        => throw new Refusal("AION_UPDATE_MIGRATION_EXECUTOR_UNAVAILABLE");

    public AionV3StorageMigrationResult Execute(AionV3StorageMigrationExecutionRequest request)
        => throw new Refusal("AION_UPDATE_MIGRATION_EXECUTOR_UNAVAILABLE");

    public AionV3StorageMigrationResult Reconcile(AionV3StorageMigrationExecutionRequest request)
        => throw new Refusal("AION_UPDATE_MIGRATION_EXECUTOR_UNAVAILABLE");
}

internal sealed record AionV3MigrationJournalState(
    string State,
    string TransactionId,
    string RequestId,
    string ReceiptBindingSha256,
    string CallerSid,
    string ReceiptEnvelopeSha256,
    string AuthorityIdentitySha256,
    string ReleaseIdentitySha256,
    string SourceCommit,
    string PackageSha256,
    ulong PackageSizeBytes,
    string RuntimeBuildIdentitySha256,
    string ExecutionAttemptId,
    string OwnerAttemptId,
    string ExecutorIdentity,
    string SchemaMappingSha256,
    string ApplicationMigrationRegistrySha256,
    int V3FromDataSchema,
    int V3ToDataSchema,
    int ApplicationFromSchema,
    int ApplicationToSchema,
    string PreviousDataGenerationId,
    string PreviousDataGenerationManifestSha256,
    string CandidateDataGenerationId,
    string InitialCandidateDataGenerationManifestSha256,
    string CandidateDataGenerationManifestSha256,
    string? ResultDatabaseSha256,
    ulong? ResultDatabaseSizeBytes,
    string? ResultManifestSha256)
{
    internal static AionV3MigrationJournalState Intent(AionV3StorageMigrationExecutionRequest request,
        string executorIdentity)
        => new("intent", request.TransactionId, request.RequestId, request.ReceiptBindingSha256, request.CallerSid,
            request.ReceiptEnvelopeSha256, request.AuthorityIdentitySha256, request.ReleaseIdentitySha256, request.SourceCommit,
            request.PackageSha256, request.PackageSizeBytes, request.RuntimeBuildIdentitySha256,
            request.ExecutionAttemptId, request.OwnerAttemptId, executorIdentity, request.SchemaMapping.Digest,
            request.SchemaMapping.ApplicationMigrationRegistrySha256,
            request.FromDataSchema, request.ToDataSchema, request.SchemaMapping.ApplicationFromSchema,
            request.SchemaMapping.ApplicationToSchema, request.PreviousDataGenerationId,
            request.PreviousDataGenerationManifestSha256, request.CandidateDataGenerationId,
            request.CandidateDataGenerationManifestSha256, request.CandidateDataGenerationManifestSha256,
            null, null, null);

    internal JsonObject Encode() => new()
    {
        ["applicationFromSchema"] = ApplicationFromSchema,
        ["applicationMigrationRegistrySha256"] = ApplicationMigrationRegistrySha256,
        ["applicationToSchema"] = ApplicationToSchema,
        ["candidateDataGenerationId"] = CandidateDataGenerationId,
        ["candidateDataGenerationManifestSha256"] = CandidateDataGenerationManifestSha256,
        ["initialCandidateDataGenerationManifestSha256"] = InitialCandidateDataGenerationManifestSha256,
        ["executionAttemptId"] = ExecutionAttemptId,
        ["executorIdentity"] = ExecutorIdentity,
        ["ownerAttemptId"] = OwnerAttemptId,
        ["previousDataGenerationId"] = PreviousDataGenerationId,
        ["previousDataGenerationManifestSha256"] = PreviousDataGenerationManifestSha256,
        ["resultDatabaseSha256"] = ResultDatabaseSha256,
        ["resultDatabaseSizeBytes"] = ResultDatabaseSizeBytes is null ? null : Wire.Decimal(ResultDatabaseSizeBytes.Value),
        ["resultManifestSha256"] = ResultManifestSha256,
        ["schemaMappingSha256"] = SchemaMappingSha256,
        ["state"] = State,
        ["transactionId"] = TransactionId,
        ["requestId"] = RequestId,
        ["receiptBindingSha256"] = ReceiptBindingSha256,
        ["callerSid"] = CallerSid,
        ["receiptEnvelopeSha256"] = ReceiptEnvelopeSha256,
        ["authorityIdentitySha256"] = AuthorityIdentitySha256,
        ["releaseIdentitySha256"] = ReleaseIdentitySha256,
        ["sourceCommit"] = SourceCommit,
        ["packageSha256"] = PackageSha256,
        ["packageSizeBytes"] = Wire.Decimal(PackageSizeBytes),
        ["runtimeBuildIdentitySha256"] = RuntimeBuildIdentitySha256,
        ["v3FromDataSchema"] = V3FromDataSchema,
        ["v3ToDataSchema"] = V3ToDataSchema,
    };

    internal static AionV3MigrationJournalState Decode(JsonObject value)
    {
        Wire.Fields(value, "applicationFromSchema", "applicationMigrationRegistrySha256", "applicationToSchema",
            "authorityIdentitySha256", "callerSid", "candidateDataGenerationId", "candidateDataGenerationManifestSha256",
            "initialCandidateDataGenerationManifestSha256", "executionAttemptId", "executorIdentity",
            "ownerAttemptId", "previousDataGenerationId", "previousDataGenerationManifestSha256", "resultDatabaseSha256",
            "resultDatabaseSizeBytes", "resultManifestSha256", "schemaMappingSha256", "state", "transactionId", "requestId",
            "receiptBindingSha256", "receiptEnvelopeSha256", "releaseIdentitySha256", "sourceCommit", "packageSha256",
            "packageSizeBytes", "runtimeBuildIdentitySha256", "v3FromDataSchema", "v3ToDataSchema");
        ulong? size = value["resultDatabaseSizeBytes"] is null ? null : Wire.Decimal(Wire.Text(value, "resultDatabaseSizeBytes"));
        var result = new AionV3MigrationJournalState(Wire.Text(value, "state"), Wire.Text(value, "transactionId"),
            Wire.Text(value, "requestId"), Wire.Text(value, "receiptBindingSha256"), Wire.Text(value, "callerSid"),
            Wire.Text(value, "receiptEnvelopeSha256"), Wire.Text(value, "authorityIdentitySha256"),
            Wire.Text(value, "releaseIdentitySha256"), Wire.Text(value, "sourceCommit"), Wire.Text(value, "packageSha256"),
            Wire.Decimal(Wire.Text(value, "packageSizeBytes")), Wire.Text(value, "runtimeBuildIdentitySha256"),
            Wire.Text(value, "executionAttemptId"), Wire.Text(value, "ownerAttemptId"), Wire.Text(value, "executorIdentity"),
            Wire.Text(value, "schemaMappingSha256"),
            Wire.Text(value, "applicationMigrationRegistrySha256"), Wire.Integer(value, "v3FromDataSchema"),
            Wire.Integer(value, "v3ToDataSchema"), Wire.Integer(value, "applicationFromSchema"),
            Wire.Integer(value, "applicationToSchema"), Wire.Text(value, "previousDataGenerationId"),
            Wire.Text(value, "previousDataGenerationManifestSha256"), Wire.Text(value, "candidateDataGenerationId"),
            Wire.Text(value, "initialCandidateDataGenerationManifestSha256"), Wire.Text(value, "candidateDataGenerationManifestSha256"),
            value["resultDatabaseSha256"] is null ? null : Wire.Text(value, "resultDatabaseSha256"), size,
            value["resultManifestSha256"] is null ? null : Wire.Text(value, "resultManifestSha256"));
        result.Validate();
        return result;
    }

    internal AionV3MigrationJournalState Complete(AionV3StorageMigrationResult result)
    {
        Validate();
        if (State != "intent" || result.NativeExecutionAttemptId != ExecutionAttemptId
            || result.NativeOwnerAttemptId != OwnerAttemptId || result.TransactionId != TransactionId
            || result.RequestId != RequestId || result.CallerSid != CallerSid || result.ReceiptSha256 != ReceiptEnvelopeSha256
            || result.AuthorityIdentitySha256 != AuthorityIdentitySha256 || result.ReleaseIdentitySha256 != ReleaseIdentitySha256
            || result.SourceCommit != SourceCommit || result.PackageSha256 != PackageSha256
            || result.PackageSizeBytes != PackageSizeBytes || result.RuntimeBuildIdentitySha256 != RuntimeBuildIdentitySha256
            || result.MigrationContractSha256 != SchemaMappingSha256 || result.SchemaMappingSha256 != SchemaMappingSha256
            || result.ApplicationMigrationRegistrySha256 != ApplicationMigrationRegistrySha256
            || result.CandidateDataGenerationId != CandidateDataGenerationId
            || !Wire.Digest(result.DatabaseSha256) || result.DatabaseSizeBytes == 0 || !Wire.Digest(result.ManifestSha256))
            throw new Refusal("AION_UPDATE_MIGRATION_RESULT_BINDING_MISMATCH");
        var next = this with
        {
            State = "complete",
            CandidateDataGenerationManifestSha256 = result.ManifestSha256,
            ResultDatabaseSha256 = result.DatabaseSha256,
            ResultDatabaseSizeBytes = result.DatabaseSizeBytes,
            ResultManifestSha256 = result.ManifestSha256,
        };
        next.Validate();
        return next;
    }

    internal void Validate()
    {
        if (State is not ("intent" or "complete")
            || !CanonicalGuid(ExecutionAttemptId) || !CanonicalGuid(OwnerAttemptId)
            || ExecutorIdentity.Length is < 1 or > 512 || ExecutorIdentity.Any(char.IsControl)
            || !Wire.Digest(SchemaMappingSha256) || !Wire.Digest(ApplicationMigrationRegistrySha256)
            || V3FromDataSchema < 1 || V3ToDataSchema <= V3FromDataSchema
            || ApplicationFromSchema < 1 || ApplicationToSchema < ApplicationFromSchema
            || !CanonicalGuid(PreviousDataGenerationId) || !Wire.Digest(PreviousDataGenerationManifestSha256)
            || !CanonicalGuid(CandidateDataGenerationId) || CandidateDataGenerationId == PreviousDataGenerationId
            || !CanonicalGuid(TransactionId) || !Wire.Identifier(RequestId) || !Wire.Digest(ReceiptBindingSha256)
            || !AionV3ReceiptReplayJournal.ValidCallerSid(CallerSid) || !Wire.Digest(ReceiptEnvelopeSha256)
            || !Wire.Digest(AuthorityIdentitySha256) || !Wire.Digest(ReleaseIdentitySha256)
            || !System.Text.RegularExpressions.Regex.IsMatch(SourceCommit, "^[a-f0-9]{40}$")
            || !Wire.Digest(PackageSha256) || PackageSizeBytes is 0 or > 2_147_483_648
            || !Wire.Digest(RuntimeBuildIdentitySha256) || !Wire.Digest(InitialCandidateDataGenerationManifestSha256)
            || State == "intent" && (CandidateDataGenerationManifestSha256 != InitialCandidateDataGenerationManifestSha256
                || ResultDatabaseSha256 is not null || ResultDatabaseSizeBytes is not null || ResultManifestSha256 is not null)
            || State == "complete" && (!Wire.Digest(CandidateDataGenerationManifestSha256)
                || !Wire.Digest(ResultDatabaseSha256 ?? "") || ResultDatabaseSizeBytes is null or 0
                || !Wire.Digest(ResultManifestSha256 ?? "")
                || CandidateDataGenerationManifestSha256 != ResultManifestSha256))
            throw new Refusal("AION_UPDATE_MIGRATION_JOURNAL_INVALID");
    }

    internal void ValidateAgainst(UpdateTransactionJournal transaction)
    {
        Validate();
        if (transaction.TransactionId != TransactionId || transaction.RequestId != RequestId
            || transaction.V3ReceiptBindingSha256 != ReceiptBindingSha256
            || transaction.AuthenticatedCallerSid != CallerSid || transaction.ReleaseEnvelopeDigest != ReceiptEnvelopeSha256
            || transaction.CandidateSlotDigest != RuntimeBuildIdentitySha256
            || transaction.V3ReceiptBindingSha256 is null || transaction.V3MigrationContractSha256 != SchemaMappingSha256
            || transaction.V3MigrationRequired is false || transaction.CandidateDataSchema != V3ToDataSchema
            || transaction.PreviousDataGeneration.Id != PreviousDataGenerationId
            || transaction.PreviousDataGeneration.ManifestDigest != PreviousDataGenerationManifestSha256
            || transaction.CandidateDataGeneration.Id != CandidateDataGenerationId
            || transaction.CandidateDataGeneration.ManifestDigest != CandidateDataGenerationManifestSha256)
            throw new Refusal("UPDATE_TRANSACTION_BINDING_MISMATCH");
    }

    private static bool CanonicalGuid(string value)
        => Guid.TryParseExact(value, "D", out var parsed) && parsed != Guid.Empty && parsed.ToString("D") == value;
}
