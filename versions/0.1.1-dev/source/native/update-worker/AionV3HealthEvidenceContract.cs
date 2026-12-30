using System.Text.Json.Nodes;

namespace Lnwjud.UpdateWorker;

internal sealed record AionV3HealthExpectation(string TransactionId, string CandidateDigest, string RuntimeIdentity,
    string RuntimeVersion, string ActiveSlot, string DataGenerationId, int DataSchema,
    string SettingsDigest, string PermissionProfileDigest, bool FullBypassExpected);

internal sealed record AionV3HealthObservation(string TransactionId, string CandidateDigest, string RuntimeIdentity,
    string RuntimeVersion, string ActiveSlot, string DataGenerationId, int DataSchema,
    string SettingsDigest, string PermissionProfileDigest, bool FullBypassEnabled,
    bool McpInitialized, bool StorageIntegrity, bool DatabaseSchemaCompatible, bool WorkspaceAccess,
    bool SettingsPreserved, bool PermissionProfilePreserved, bool FullBypassPreserved,
    bool NativeWorkerCompatible, string EvidenceSource);

internal sealed record AionV3HealthEvaluation(bool EvidenceComplete, bool OperationallyQualified,
    IReadOnlyList<string> FailedChecks, string QualificationReason);

internal sealed record AionV3HealthWitnessEnvelope(string WitnessKeyId, string EvidenceSha256,
    byte[] CanonicalObservation, byte[] Signature, AionV3HealthObservation Observation);

internal interface IAionV3HealthEvidenceSource
{
    AionV3HealthWitnessEnvelope Collect(AionV3HealthExpectation expected);
}

internal interface IAionV3HealthWitnessVerifier
{
    bool Verify(string witnessKeyId, ReadOnlySpan<byte> canonicalObservation, ReadOnlySpan<byte> signature);
}

/// <summary>
/// Separates expected state from observations. A matching synthetic or in-process observation
/// never becomes operational health acceptance without an independent native witness contract.
/// </summary>
internal static class AionV3HealthEvidenceContract
{
    internal static AionV3HealthEvaluation CollectAndEvaluate(AionV3HealthExpectation expected,
        IAionV3HealthEvidenceSource source, IAionV3HealthWitnessVerifier verifier)
    {
        ArgumentNullException.ThrowIfNull(source);
        ArgumentNullException.ThrowIfNull(verifier);
        var witness = source.Collect(expected);
        ArgumentNullException.ThrowIfNull(witness);
        ArgumentNullException.ThrowIfNull(witness.CanonicalObservation);
        ArgumentNullException.ThrowIfNull(witness.Signature);
        ArgumentNullException.ThrowIfNull(witness.Observation);
        if (!Wire.Identifier(witness.WitnessKeyId) || witness.Signature.Length != 64
            || !Wire.Digest(witness.EvidenceSha256))
            throw new Refusal("AION_HEALTH_WITNESS_INVALID");
        var canonical = EncodeObservation(witness.Observation);
        if (!canonical.AsSpan().SequenceEqual(witness.CanonicalObservation)
            || ReleaseTrustPolicy.Hash(canonical) != witness.EvidenceSha256)
            throw new Refusal("AION_HEALTH_WITNESS_PAYLOAD_MISMATCH");
        if (!verifier.Verify(witness.WitnessKeyId, canonical, witness.Signature))
            throw new Refusal("AION_HEALTH_WITNESS_UNTRUSTED");
        return Evaluate(expected, witness.Observation);
    }

    internal static AionV3HealthEvaluation Evaluate(AionV3HealthExpectation expected, AionV3HealthObservation observed)
    {
        ArgumentNullException.ThrowIfNull(expected);
        ArgumentNullException.ThrowIfNull(observed);
        ValidateExpectation(expected);
        if (observed.TransactionId != expected.TransactionId || observed.CandidateDigest != expected.CandidateDigest
            || observed.RuntimeIdentity != expected.RuntimeIdentity)
            throw new Refusal("AION_HEALTH_EVIDENCE_IDENTITY_MISMATCH");
        if (observed.DataGenerationId != expected.DataGenerationId)
            throw new Refusal("AION_HEALTH_DATA_GENERATION_MISMATCH");
        if (observed.ActiveSlot != expected.ActiveSlot)
            throw new Refusal("AION_HEALTH_ACTIVE_SLOT_MISMATCH");
        if (observed.RuntimeVersion != expected.RuntimeVersion || observed.DataSchema != expected.DataSchema)
            throw new Refusal("AION_HEALTH_RUNTIME_COMPATIBILITY_MISMATCH");
        if (observed.SettingsDigest != expected.SettingsDigest || observed.PermissionProfileDigest != expected.PermissionProfileDigest
            || observed.FullBypassEnabled != expected.FullBypassExpected)
            throw new Refusal("AION_HEALTH_PRESERVATION_MISMATCH");

        var failed = new List<string>();
        if (!observed.McpInitialized) failed.Add("mcpInitialization");
        if (!observed.StorageIntegrity) failed.Add("storageIntegrity");
        if (!observed.DatabaseSchemaCompatible) failed.Add("databaseSchemaCompatibility");
        if (!observed.WorkspaceAccess) failed.Add("workspaceAccess");
        if (!observed.SettingsPreserved) failed.Add("settingsPreservation");
        if (!observed.PermissionProfilePreserved) failed.Add("permissionProfilePreservation");
        if (!observed.FullBypassPreserved) failed.Add("fullBypassPreservation");
        if (!observed.NativeWorkerCompatible) failed.Add("nativeWorkerCompatibility");

        return new(failed.Count == 0, false, failed.AsReadOnly(),
            "AION_HEALTH_INDEPENDENT_RUNTIME_WITNESS_REQUIRED");
    }

    private static void ValidateExpectation(AionV3HealthExpectation value)
    {
        if (!Guid.TryParseExact(value.TransactionId, "D", out var transaction) || transaction == Guid.Empty
            || transaction.ToString("D") != value.TransactionId || !Wire.Digest(value.CandidateDigest)
            || !Wire.Digest(value.RuntimeIdentity) || value.ActiveSlot is not ("A" or "B")
            || !Guid.TryParseExact(value.DataGenerationId, "D", out var generation) || generation == Guid.Empty
            || generation.ToString("D") != value.DataGenerationId || value.DataSchema < 1
            || !Wire.Digest(value.SettingsDigest) || !Wire.Digest(value.PermissionProfileDigest))
            throw new Refusal("AION_HEALTH_EXPECTATION_INVALID");
        _ = AionSemVersion.Parse(value.RuntimeVersion);
    }

    internal static byte[] EncodeObservation(AionV3HealthObservation value) => Wire.Encode(new JsonObject
    {
        ["transactionId"] = value.TransactionId,
        ["candidateDigest"] = value.CandidateDigest,
        ["runtimeIdentity"] = value.RuntimeIdentity,
        ["runtimeVersion"] = value.RuntimeVersion,
        ["activeSlot"] = value.ActiveSlot,
        ["dataGenerationId"] = value.DataGenerationId,
        ["dataSchema"] = value.DataSchema,
        ["settingsDigest"] = value.SettingsDigest,
        ["permissionProfileDigest"] = value.PermissionProfileDigest,
        ["fullBypassEnabled"] = value.FullBypassEnabled,
        ["mcpInitialized"] = value.McpInitialized,
        ["storageIntegrity"] = value.StorageIntegrity,
        ["databaseSchemaCompatible"] = value.DatabaseSchemaCompatible,
        ["workspaceAccess"] = value.WorkspaceAccess,
        ["settingsPreserved"] = value.SettingsPreserved,
        ["permissionProfilePreserved"] = value.PermissionProfilePreserved,
        ["fullBypassPreserved"] = value.FullBypassPreserved,
        ["nativeWorkerCompatible"] = value.NativeWorkerCompatible,
        ["evidenceSource"] = value.EvidenceSource,
    });
}
