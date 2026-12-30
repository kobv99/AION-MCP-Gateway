using System.Text.Json.Nodes;

namespace Lnwjud.UpdateWorker;

internal sealed class AionV3PolicySigningKeyResolver(ReleaseTrustPolicy policy) : IAionV3SigningKeyResolver
{
    internal bool HasEnrolledAionAuthority => policy.Configured
        && policy.Sources.Any(source => StringComparer.Ordinal.Equals(source.Repository, AionReleaseAuthorizationV3.Repository))
        && policy.Roots.Any(root => !root.Revoked && root.Roles.Contains("release"));

    public AionV3TrustedSigningKey? Resolve(string keyId)
    {
        if (!HasEnrolledAionAuthority) return null;
        var root = policy.Roots.SingleOrDefault(value => StringComparer.Ordinal.Equals(value.KeyId, keyId));
        if (root is null) return null;
        return new(root.KeyId, AionReleaseAuthorizationV3.Algorithm, root.Spki.ToArray(), root.Revoked,
            policy.Sources.Any(source => StringComparer.Ordinal.Equals(source.Repository, AionReleaseAuthorizationV3.Repository)),
            root.NotBefore, root.ExpiresAt);
    }
}

internal sealed record AionV3ServiceNegotiation(bool SchemaSupported, bool ReceiptVerified, bool AuthorityTrusted,
    bool TransactionAdmitted, bool ExecutionAvailable, bool OperationallyQualified, string Reason)
{
    internal JsonObject Encode() => new()
    {
        ["schemaSupported"] = SchemaSupported,
        ["receiptVerified"] = ReceiptVerified,
        ["authorityTrusted"] = AuthorityTrusted,
        ["transactionAdmitted"] = TransactionAdmitted,
        ["executionAvailable"] = ExecutionAvailable,
        ["operationallyQualified"] = OperationallyQualified,
    };
}

internal sealed record AionV3TransactionReceiptBinding(string TransactionId, string RequestId,
    string ReceiptEnvelopeSha256, string ReleaseIdentitySha256, string ArtifactSha256, string SourceCommit,
    int WorkerProtocol, int ServiceProtocol, int AuthorizationProtocol, string MigrationContractSha256, string BindingSha256);

internal sealed record AionV3AdmittedReceipt(AionReleaseReceiptV3 Receipt, AionV3TransactionReceiptBinding Binding,
    AionClientMigrationResult Migration, AionV3ServiceNegotiation Negotiation);

/// <summary>
/// The existing service owns transaction state. This guard adds receipt-to-transaction identity
/// binding without introducing a second transaction engine. Durable operational recovery remains gated.
/// </summary>
internal sealed class AionV3ReceiptReplayGuard
{
    private readonly object gate = new();
    private readonly Action<AionV3TransactionReceiptBinding>? persist;
    private readonly Dictionary<string, AionV3TransactionReceiptBinding> byReceipt = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> byRequest = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> byTransaction = new(StringComparer.Ordinal);

    internal AionV3ReceiptReplayGuard(Action<AionV3TransactionReceiptBinding>? persist = null) => this.persist = persist;

    internal void Restore(IEnumerable<AionV3TransactionReceiptBinding> prior)
    {
        ArgumentNullException.ThrowIfNull(prior);
        lock (gate)
        {
            if (byReceipt.Count != 0 || byRequest.Count != 0 || byTransaction.Count != 0)
                throw new Refusal("AION_RELEASE_REPLAY_LEDGER_ALREADY_INITIALIZED");
            foreach (var binding in prior)
            {
                AionV3ReceiptReplayJournal.ValidateBinding(binding);
                if (byReceipt.ContainsKey(binding.ReceiptEnvelopeSha256) || byRequest.ContainsKey(binding.RequestId)
                    || byTransaction.ContainsKey(binding.TransactionId))
                    throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
                byReceipt.Add(binding.ReceiptEnvelopeSha256, binding);
                byRequest.Add(binding.RequestId, binding.TransactionId);
                byTransaction.Add(binding.TransactionId, binding.ReceiptEnvelopeSha256);
            }
        }
    }

    internal AionV3TransactionReceiptBinding Bind(AionReleaseReceiptV3 receipt, string transactionId, string requestId)
    {
        ArgumentNullException.ThrowIfNull(receipt);
        if (!CanonicalGuid(transactionId) || !Wire.Identifier(requestId)) throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_INVALID");
        var receiptDigest = receipt.EnvelopeSha256;
        if (!Wire.Digest(receiptDigest) || !Wire.Digest(receipt.ReleaseIdentitySha256) || !Wire.Digest(receipt.Artifact.Sha256))
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_INVALID");

        lock (gate)
        {
            if (byReceipt.TryGetValue(receiptDigest, out var existingReceipt))
            {
                if (existingReceipt.TransactionId == transactionId && existingReceipt.RequestId == requestId) return existingReceipt;
                throw new Refusal("AION_RELEASE_RECEIPT_REPLAY");
            }
            if (byRequest.TryGetValue(requestId, out var priorTransaction))
            {
                if (priorTransaction != transactionId) throw new Refusal("AION_UPDATE_DUPLICATE_REQUEST_CONFLICT");
                throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_CONFLICT");
            }
            if (byTransaction.TryGetValue(transactionId, out var priorReceipt) && priorReceipt != receiptDigest)
                throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_CONFLICT");

            var bindingPayload = AionV3ReceiptReplayJournal.BindingPayload(transactionId, requestId, receiptDigest,
                receipt.ReleaseIdentitySha256, receipt.Artifact.Sha256, receipt.SourceCommit, receipt.WorkerProtocol,
                receipt.ServiceProtocol, AionReleaseAuthorizationV3.Protocol, receipt.MigrationCompatibility.ContractSha256);
            var binding = new AionV3TransactionReceiptBinding(transactionId, requestId, receiptDigest,
                receipt.ReleaseIdentitySha256, receipt.Artifact.Sha256, receipt.SourceCommit, receipt.WorkerProtocol,
                receipt.ServiceProtocol, AionReleaseAuthorizationV3.Protocol, receipt.MigrationCompatibility.ContractSha256,
                ReleaseTrustPolicy.Hash(Wire.Encode(bindingPayload)));
            persist?.Invoke(binding);
            byReceipt.Add(receiptDigest, binding);
            byRequest.Add(requestId, transactionId);
            byTransaction.Add(transactionId, receiptDigest);
            return binding;
        }
    }

    private static bool CanonicalGuid(string value) => Guid.TryParseExact(value, "D", out var parsed)
        && parsed != Guid.Empty && StringComparer.Ordinal.Equals(parsed.ToString("D"), value);
}

internal static class AionV3ReceiptReplayJournal
{
    internal const int MaximumEntries = 256;

    internal static byte[] Encode(string installationId, IEnumerable<AionV3TransactionReceiptBinding> values)
    {
        if (!Wire.Digest(installationId)) throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        var entries = values.OrderBy(value => value.ReceiptEnvelopeSha256, StringComparer.Ordinal).ToArray();
        if (entries.Length > MaximumEntries) throw new Refusal("AION_RELEASE_REPLAY_LEDGER_FULL");
        foreach (var entry in entries) ValidateBinding(entry);
        if (entries.Select(entry => entry.ReceiptEnvelopeSha256).Distinct(StringComparer.Ordinal).Count() != entries.Length
            || entries.Select(entry => entry.RequestId).Distinct(StringComparer.Ordinal).Count() != entries.Length
            || entries.Select(entry => entry.TransactionId).Distinct(StringComparer.Ordinal).Count() != entries.Length)
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        return Wire.Encode(new JsonObject
        {
            ["schema"] = 1,
            ["installationId"] = installationId,
            ["bindings"] = new JsonArray(entries.Select(EncodeBinding).Cast<JsonNode>().ToArray()),
        });
    }

    internal static IReadOnlyList<AionV3TransactionReceiptBinding> Decode(ReadOnlySpan<byte> bytes, string installationId)
    {
        var value = Wire.Object(bytes.ToArray());
        Wire.Fields(value, "schema", "installationId", "bindings");
        if (Wire.Integer(value, "schema") != 1 || Wire.Text(value, "installationId") != installationId
            || value["bindings"] is not JsonArray bindings || bindings.Count > MaximumEntries)
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        var result = bindings.Select(item => DecodeBinding(item as JsonObject
            ?? throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID"))).ToArray();
        if (!bytes.SequenceEqual(Encode(installationId, result))) throw new Refusal("AION_RELEASE_REPLAY_LEDGER_NONCANONICAL");
        return result;
    }

    internal static JsonObject BindingPayload(string transactionId, string requestId, string receiptEnvelopeSha256,
        string releaseIdentitySha256, string artifactSha256, string sourceCommit, int workerProtocol,
        int serviceProtocol, int authorizationProtocol, string migrationContractSha256) => new()
    {
        ["schema"] = 1,
        ["transactionId"] = transactionId,
        ["requestId"] = requestId,
        ["receiptEnvelopeSha256"] = receiptEnvelopeSha256,
        ["releaseIdentitySha256"] = releaseIdentitySha256,
        ["artifactSha256"] = artifactSha256,
        ["sourceCommit"] = sourceCommit,
        ["workerProtocol"] = workerProtocol,
        ["serviceProtocol"] = serviceProtocol,
        ["authorizationProtocol"] = authorizationProtocol,
        ["migrationContractSha256"] = migrationContractSha256,
    };

    internal static void ValidateBinding(AionV3TransactionReceiptBinding value)
    {
        if (!Guid.TryParseExact(value.TransactionId, "D", out var transaction) || transaction == Guid.Empty
            || transaction.ToString("D") != value.TransactionId || !Wire.Identifier(value.RequestId)
            || !Wire.Digest(value.ReceiptEnvelopeSha256) || !Wire.Digest(value.ReleaseIdentitySha256)
            || !Wire.Digest(value.ArtifactSha256) || value.SourceCommit.Length != 40
            || value.SourceCommit.Any(character => character is not (>= '0' and <= '9' or >= 'a' and <= 'f'))
            || value.WorkerProtocol < 1 || value.ServiceProtocol < 1 || value.AuthorizationProtocol != AionReleaseAuthorizationV3.Protocol
            || !Wire.Digest(value.MigrationContractSha256) || !Wire.Digest(value.BindingSha256))
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        var expected = ReleaseTrustPolicy.Hash(Wire.Encode(BindingPayload(value.TransactionId, value.RequestId,
            value.ReceiptEnvelopeSha256, value.ReleaseIdentitySha256, value.ArtifactSha256, value.SourceCommit,
            value.WorkerProtocol, value.ServiceProtocol, value.AuthorizationProtocol, value.MigrationContractSha256)));
        if (expected != value.BindingSha256) throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
    }

    private static JsonObject EncodeBinding(AionV3TransactionReceiptBinding value) => new()
    {
        ["transactionId"] = value.TransactionId,
        ["requestId"] = value.RequestId,
        ["receiptEnvelopeSha256"] = value.ReceiptEnvelopeSha256,
        ["releaseIdentitySha256"] = value.ReleaseIdentitySha256,
        ["artifactSha256"] = value.ArtifactSha256,
        ["sourceCommit"] = value.SourceCommit,
        ["workerProtocol"] = value.WorkerProtocol,
        ["serviceProtocol"] = value.ServiceProtocol,
        ["authorizationProtocol"] = value.AuthorizationProtocol,
        ["migrationContractSha256"] = value.MigrationContractSha256,
        ["bindingSha256"] = value.BindingSha256,
    };

    private static AionV3TransactionReceiptBinding DecodeBinding(JsonObject value)
    {
        Wire.Fields(value, "transactionId", "requestId", "receiptEnvelopeSha256", "releaseIdentitySha256", "artifactSha256",
            "sourceCommit", "workerProtocol", "serviceProtocol", "authorizationProtocol", "migrationContractSha256", "bindingSha256");
        var result = new AionV3TransactionReceiptBinding(Wire.Text(value, "transactionId"), Wire.Text(value, "requestId"),
            Wire.Text(value, "receiptEnvelopeSha256"), Wire.Text(value, "releaseIdentitySha256"), Wire.Text(value, "artifactSha256"),
            Wire.Text(value, "sourceCommit"), Wire.Integer(value, "workerProtocol"), Wire.Integer(value, "serviceProtocol"),
            Wire.Integer(value, "authorizationProtocol"), Wire.Text(value, "migrationContractSha256"), Wire.Text(value, "bindingSha256"));
        ValidateBinding(result);
        return result;
    }
}

internal static class AionV3ServiceAdmission
{
    internal const string ReceiptFileName = "AION-RELEASE-V3.json";
    internal const bool ProductionExecutionGateEnabled = false;

    internal static void VerifyTransactionalPackage(EnrollmentPackageFiles files, AionReleaseReceiptV3 receipt,
        ulong maximumArtifactBytes)
    {
        ArgumentNullException.ThrowIfNull(files);
        ArgumentNullException.ThrowIfNull(receipt);
        var expectedName = $"AION-MCP-Gateway-Update-{receipt.Version}-win32-x64.zip";
        if (!StringComparer.Ordinal.Equals(receipt.Artifact.Name, expectedName))
            throw new Refusal("AION_UPDATE_TRANSACTIONAL_PACKAGE_REQUIRED");
        files.RequireExactFiles(ReceiptFileName, expectedName);
        files.Verify(expectedName, new ReleaseArtifact(expectedName, receipt.Artifact.Sha256, receipt.Artifact.SizeBytes),
            maximumArtifactBytes);
    }

    internal static AionV3ServiceNegotiation Negotiate(ReleaseTrustPolicy policy)
    {
        var schemaReason = AionReleaseAuthorizationV3.SchemaUnavailableReason();
        var resolver = new AionV3PolicySigningKeyResolver(policy);
        var authorityTrusted = resolver.HasEnrolledAionAuthority;
        var reason = schemaReason ?? (authorityTrusted ? "AION_RELEASE_RECEIPT_REQUIRED" : "AION_RELEASE_SOURCE_AUTHORITY_UNENROLLED");
        return new(schemaReason is null, false, authorityTrusted, false, false, false, reason);
    }

    internal static AionV3AdmittedReceipt Admit(ReadOnlySpan<byte> envelope,
        Action<AionReleaseReceiptV3> verifyArtifact, IAionV3SigningKeyResolver trust, ulong now,
        AionReleaseBaselineV3 baseline, AionInstalledClientV3 installedClient,
        string transactionId, string requestId, AionV3ReceiptReplayGuard replayGuard)
    {
        ArgumentNullException.ThrowIfNull(verifyArtifact);
        ArgumentNullException.ThrowIfNull(trust);
        ArgumentNullException.ThrowIfNull(baseline);
        ArgumentNullException.ThrowIfNull(installedClient);
        ArgumentNullException.ThrowIfNull(replayGuard);
        if (AionReleaseAuthorizationV3.SchemaUnavailableReason() is { } schemaReason) throw new Refusal(schemaReason);

        var receipt = AionReleaseAuthorizationV3.Verify(envelope, trust, now, baseline);
        if (receipt.Repository != AionReleaseAuthorizationV3.Repository)
            throw new Refusal("AION_RELEASE_REPOSITORY_MISMATCH");
        if (!StringComparer.Ordinal.Equals(receipt.Artifact.Name,
            $"AION-MCP-Gateway-Update-{receipt.Version}-win32-x64.zip"))
            throw new Refusal("AION_UPDATE_TRANSACTIONAL_PACKAGE_REQUIRED");
        verifyArtifact(receipt);

        var migration = AionClientMigrationContract.Evaluate(installedClient, receipt);
        if (migration.Disposition == AionClientMigrationDisposition.ManualBootstrapRequired)
            throw new Refusal(migration.Reason);
        if (migration.Disposition != AionClientMigrationDisposition.Compatible)
            throw new Refusal(migration.Reason);

        var binding = replayGuard.Bind(receipt, transactionId, requestId);
        return new(receipt, binding, migration,
            new(true, true, true, true, ProductionExecutionGateEnabled, false,
                ProductionExecutionGateEnabled ? "AION_UPDATE_EXECUTION_AVAILABLE" : "AION_UPDATE_PRODUCTION_EXECUTION_GATE_CLOSED"));
    }
}
