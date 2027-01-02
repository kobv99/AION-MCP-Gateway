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
    int WorkerProtocol, int ServiceProtocol, int AuthorizationProtocol, string MigrationContractSha256, string BindingSha256,
    string? CallerSid = null, string? AuthorityKeyId = null, string? AuthoritySpkiSha256 = null,
    ulong ArtifactSizeBytes = 0, string? InstalledRuntimeBuildIdentity = null);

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

    internal AionV3TransactionReceiptBinding? FindRequest(string requestId, string callerSid)
    {
        if (!Wire.Identifier(requestId) || !AionV3ReceiptReplayJournal.ValidCallerSid(callerSid))
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_INVALID");
        lock (gate)
        {
            if (!byRequest.TryGetValue(requestId, out var transactionId)) return null;
            if (!byTransaction.TryGetValue(transactionId, out var receiptDigest)
                || !byReceipt.TryGetValue(receiptDigest, out var binding))
                throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
            if (binding.CallerSid != callerSid) throw new Refusal("AION_UPDATE_CALLER_IDENTITY_MISMATCH");
            return binding;
        }
    }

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

    internal AionV3TransactionReceiptBinding Bind(AionReleaseReceiptV3 receipt, string transactionId, string requestId,
        string callerSid, string installedRuntimeBuildIdentity)
    {
        ArgumentNullException.ThrowIfNull(receipt);
        if (!CanonicalGuid(transactionId) || !Wire.Identifier(requestId) || !AionV3ReceiptReplayJournal.ValidCallerSid(callerSid))
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_INVALID");
        if (receipt.Artifact.SizeBytes == 0 || !Wire.Digest(installedRuntimeBuildIdentity))
            throw new Refusal("AION_UPDATE_RUNTIME_BUILD_IDENTITY_INVALID");
        var receiptDigest = receipt.EnvelopeSha256;
        if (!Wire.Digest(receiptDigest) || !Wire.Digest(receipt.ReleaseIdentitySha256) || !Wire.Digest(receipt.Artifact.Sha256))
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_INVALID");

        lock (gate)
        {
            if (byReceipt.TryGetValue(receiptDigest, out var existingReceipt))
            {
                if (existingReceipt.TransactionId == transactionId && existingReceipt.RequestId == requestId
                    && existingReceipt.CallerSid is not null && existingReceipt.CallerSid == callerSid)
                {
                    if (existingReceipt.ArtifactSizeBytes != receipt.Artifact.SizeBytes
                        || !StringComparer.Ordinal.Equals(existingReceipt.InstalledRuntimeBuildIdentity,
                            installedRuntimeBuildIdentity))
                        throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_CONFLICT");
                    return existingReceipt;
                }
                if (existingReceipt.TransactionId == transactionId && existingReceipt.RequestId == requestId
                    && existingReceipt.CallerSid is null) throw new Refusal("AION_RELEASE_REPLAY_LEDGER_IDENTITY_INCOMPLETE");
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
                receipt.ServiceProtocol, AionReleaseAuthorizationV3.Protocol, receipt.MigrationCompatibility.ContractSha256,
                callerSid, receipt.KeyId, receipt.SigningKeySpkiSha256, receipt.Artifact.SizeBytes,
                installedRuntimeBuildIdentity);
            var binding = new AionV3TransactionReceiptBinding(transactionId, requestId, receiptDigest,
                receipt.ReleaseIdentitySha256, receipt.Artifact.Sha256, receipt.SourceCommit, receipt.WorkerProtocol,
                receipt.ServiceProtocol, AionReleaseAuthorizationV3.Protocol, receipt.MigrationCompatibility.ContractSha256,
                ReleaseTrustPolicy.Hash(Wire.Encode(bindingPayload)), callerSid, receipt.KeyId, receipt.SigningKeySpkiSha256,
                receipt.Artifact.SizeBytes, installedRuntimeBuildIdentity);
            persist?.Invoke(binding);
            byReceipt.Add(receiptDigest, binding);
            byRequest.Add(requestId, transactionId);
            byTransaction.Add(transactionId, receiptDigest);
            return binding;
        }
    }

    internal void RequireBound(AionV3TransactionReceiptBinding binding)
    {
        ArgumentNullException.ThrowIfNull(binding);
        AionV3ReceiptReplayJournal.ValidateBinding(binding);
        lock (gate)
        {
            if (!byReceipt.TryGetValue(binding.ReceiptEnvelopeSha256, out var receipt)
                || !byRequest.TryGetValue(binding.RequestId, out var transactionId)
                || !byTransaction.TryGetValue(binding.TransactionId, out var receiptDigest)
                || transactionId != binding.TransactionId || receiptDigest != binding.ReceiptEnvelopeSha256
                || receipt != binding)
                throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");
        }
    }

    internal AionV3TransactionReceiptBinding RequireBound(string transactionId, string requestId, string callerSid,
        string bindingSha256)
    {
        if (!Wire.Digest(bindingSha256)) throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");
        var binding = FindRequest(requestId, callerSid)
            ?? throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");
        if (binding.TransactionId != transactionId || binding.BindingSha256 != bindingSha256)
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");
        RequireBound(binding);
        return binding;
    }

    private static bool CanonicalGuid(string value) => Guid.TryParseExact(value, "D", out var parsed)
        && parsed != Guid.Empty && StringComparer.Ordinal.Equals(parsed.ToString("D"), value);
}

internal static class AionV3ReceiptReplayJournal
{
    internal const int MaximumEntries = 256;

    internal static byte[] Encode(string installationId, IEnumerable<AionV3TransactionReceiptBinding> values)
        => EncodeSchema(installationId, values, 3);

    private static byte[] EncodeSchema(string installationId, IEnumerable<AionV3TransactionReceiptBinding> values, int schema)
    {
        if (!Wire.Digest(installationId)) throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        var entries = values.OrderBy(value => value.ReceiptEnvelopeSha256, StringComparer.Ordinal).ToArray();
        if (entries.Length > MaximumEntries) throw new Refusal("AION_RELEASE_REPLAY_LEDGER_FULL");
        foreach (var entry in entries) ValidateBinding(entry);
        if (schema == 1 && entries.Any(entry => entry.CallerSid is not null))
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        if (entries.Select(entry => entry.ReceiptEnvelopeSha256).Distinct(StringComparer.Ordinal).Count() != entries.Length
            || entries.Select(entry => entry.RequestId).Distinct(StringComparer.Ordinal).Count() != entries.Length
            || entries.Select(entry => entry.TransactionId).Distinct(StringComparer.Ordinal).Count() != entries.Length)
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        return Wire.Encode(new JsonObject
        {
            ["schema"] = schema,
            ["installationId"] = installationId,
            ["bindings"] = new JsonArray(entries.Select(EncodeBinding).Cast<JsonNode>().ToArray()),
        });
    }

    internal static IReadOnlyList<AionV3TransactionReceiptBinding> Decode(ReadOnlySpan<byte> bytes, string installationId)
    {
        var value = Wire.Object(bytes.ToArray());
        Wire.Fields(value, "schema", "installationId", "bindings");
        var schema = Wire.Integer(value, "schema");
        if (schema is not (1 or 2 or 3) || Wire.Text(value, "installationId") != installationId
            || value["bindings"] is not JsonArray bindings || bindings.Count > MaximumEntries)
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        var result = bindings.Select(item => DecodeBinding(item as JsonObject
            ?? throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID"), schema)).ToArray();
        if (!bytes.SequenceEqual(EncodeSchema(installationId, result, schema)))
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_NONCANONICAL");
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

    internal static JsonObject BindingPayload(string transactionId, string requestId, string receiptEnvelopeSha256,
        string releaseIdentitySha256, string artifactSha256, string sourceCommit, int workerProtocol,
        int serviceProtocol, int authorizationProtocol, string migrationContractSha256, string callerSid,
        string authorityKeyId, string authoritySpkiSha256)
    {
        var value = BindingPayload(transactionId, requestId, receiptEnvelopeSha256, releaseIdentitySha256,
            artifactSha256, sourceCommit, workerProtocol, serviceProtocol, authorizationProtocol, migrationContractSha256);
        value["callerSid"] = callerSid;
        value["authorityKeyId"] = authorityKeyId;
        value["authoritySpkiSha256"] = authoritySpkiSha256;
        return value;
    }

    internal static JsonObject BindingPayload(string transactionId, string requestId, string receiptEnvelopeSha256,
        string releaseIdentitySha256, string artifactSha256, string sourceCommit, int workerProtocol,
        int serviceProtocol, int authorizationProtocol, string migrationContractSha256, string callerSid,
        string authorityKeyId, string authoritySpkiSha256, ulong artifactSizeBytes,
        string installedRuntimeBuildIdentity)
    {
        var value = BindingPayload(transactionId, requestId, receiptEnvelopeSha256, releaseIdentitySha256,
            artifactSha256, sourceCommit, workerProtocol, serviceProtocol, authorizationProtocol,
            migrationContractSha256, callerSid, authorityKeyId, authoritySpkiSha256);
        value["schema"] = 2;
        value["artifactSizeBytes"] = Wire.Decimal(artifactSizeBytes);
        value["installedRuntimeBuildIdentity"] = installedRuntimeBuildIdentity;
        return value;
    }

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
        var legacy = value.CallerSid is null && value.AuthorityKeyId is null && value.AuthoritySpkiSha256 is null;
        if (!legacy && (value.CallerSid is null || !ValidCallerSid(value.CallerSid)
            || value.AuthorityKeyId is null || !ValidAuthorityKeyId(value.AuthorityKeyId)
            || value.AuthoritySpkiSha256 is null || !Wire.Digest(value.AuthoritySpkiSha256)))
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        var hasRuntimeBinding = value.ArtifactSizeBytes != 0 || value.InstalledRuntimeBuildIdentity is not null;
        if (hasRuntimeBinding && (legacy || value.ArtifactSizeBytes == 0 || value.InstalledRuntimeBuildIdentity is null
            || !Wire.Digest(value.InstalledRuntimeBuildIdentity)))
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        var payload = hasRuntimeBinding
            ? BindingPayload(value.TransactionId, value.RequestId, value.ReceiptEnvelopeSha256, value.ReleaseIdentitySha256,
                value.ArtifactSha256, value.SourceCommit, value.WorkerProtocol, value.ServiceProtocol,
                value.AuthorizationProtocol, value.MigrationContractSha256, value.CallerSid!, value.AuthorityKeyId!,
                value.AuthoritySpkiSha256!, value.ArtifactSizeBytes, value.InstalledRuntimeBuildIdentity!)
            : legacy
                ? BindingPayload(value.TransactionId, value.RequestId, value.ReceiptEnvelopeSha256, value.ReleaseIdentitySha256,
                    value.ArtifactSha256, value.SourceCommit, value.WorkerProtocol, value.ServiceProtocol,
                    value.AuthorizationProtocol, value.MigrationContractSha256)
                : BindingPayload(value.TransactionId, value.RequestId, value.ReceiptEnvelopeSha256, value.ReleaseIdentitySha256,
                    value.ArtifactSha256, value.SourceCommit, value.WorkerProtocol, value.ServiceProtocol,
                    value.AuthorizationProtocol, value.MigrationContractSha256, value.CallerSid!, value.AuthorityKeyId!,
                    value.AuthoritySpkiSha256!);
        var expected = ReleaseTrustPolicy.Hash(Wire.Encode(payload));
        if (expected != value.BindingSha256) throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
    }

    internal static bool ValidCallerSid(string value)
    {
        var parts = value.Split('-');
        if (parts.Length < 4 || parts[0] != "S" || parts[1] != "1"
            || !CanonicalUnsigned(parts[2], 281_474_976_710_655UL)) return false;
        return parts.Skip(3).All(part => CanonicalUnsigned(part, uint.MaxValue));
    }

    private static bool ValidAuthorityKeyId(string value) => value.Length is >= 1 and <= 64
        && value.All(character => char.IsAsciiLetterOrDigit(character) || character is '.' or '_' or '-');

    private static bool CanonicalUnsigned(string value, ulong maximum) => value.Length is >= 1 and <= 20
        && (value == "0" || value[0] is >= '1' and <= '9')
        && value.All(character => character is >= '0' and <= '9')
        && ulong.TryParse(value, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var parsed)
        && parsed <= maximum;

    private static JsonObject EncodeBinding(AionV3TransactionReceiptBinding value)
    {
        var result = new JsonObject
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
        if (value.CallerSid is not null)
        {
            result["callerSid"] = value.CallerSid;
            result["authorityKeyId"] = value.AuthorityKeyId;
            result["authoritySpkiSha256"] = value.AuthoritySpkiSha256;
        }
        if (value.ArtifactSizeBytes != 0)
        {
            result["artifactSizeBytes"] = Wire.Decimal(value.ArtifactSizeBytes);
            result["installedRuntimeBuildIdentity"] = value.InstalledRuntimeBuildIdentity;
        }
        return result;
    }

    private static AionV3TransactionReceiptBinding DecodeBinding(JsonObject value, int schema)
    {
        var fields = new[] { "transactionId", "requestId", "receiptEnvelopeSha256", "releaseIdentitySha256", "artifactSha256",
            "sourceCommit", "workerProtocol", "serviceProtocol", "authorizationProtocol", "migrationContractSha256", "bindingSha256" };
        var hasCallerBinding = value.ContainsKey("callerSid") || value.ContainsKey("authorityKeyId")
            || value.ContainsKey("authoritySpkiSha256");
        var hasRuntimeBinding = value.ContainsKey("artifactSizeBytes") || value.ContainsKey("installedRuntimeBuildIdentity");
        var expectedFields = hasCallerBinding ? [.. fields, "callerSid", "authorityKeyId", "authoritySpkiSha256"] : fields;
        if (schema == 3 && hasRuntimeBinding) expectedFields = [.. expectedFields, "artifactSizeBytes", "installedRuntimeBuildIdentity"];
        if (schema != 3 && hasRuntimeBinding) throw new Refusal("AION_RELEASE_REPLAY_LEDGER_INVALID");
        Wire.Fields(value, expectedFields);
        var result = new AionV3TransactionReceiptBinding(Wire.Text(value, "transactionId"), Wire.Text(value, "requestId"),
            Wire.Text(value, "receiptEnvelopeSha256"), Wire.Text(value, "releaseIdentitySha256"), Wire.Text(value, "artifactSha256"),
            Wire.Text(value, "sourceCommit"), Wire.Integer(value, "workerProtocol"), Wire.Integer(value, "serviceProtocol"),
            Wire.Integer(value, "authorizationProtocol"), Wire.Text(value, "migrationContractSha256"), Wire.Text(value, "bindingSha256"),
            hasCallerBinding ? Wire.Text(value, "callerSid") : null,
            hasCallerBinding ? Wire.Text(value, "authorityKeyId") : null,
            hasCallerBinding ? Wire.Text(value, "authoritySpkiSha256") : null,
            hasRuntimeBinding ? Wire.Decimal(Wire.Text(value, "artifactSizeBytes")) : 0,
            hasRuntimeBinding ? Wire.Text(value, "installedRuntimeBuildIdentity") : null);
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
        string callerSid, string transactionId, string requestId, AionV3ReceiptReplayGuard replayGuard)
    {
        ArgumentNullException.ThrowIfNull(verifyArtifact);
        ArgumentNullException.ThrowIfNull(trust);
        ArgumentNullException.ThrowIfNull(baseline);
        ArgumentNullException.ThrowIfNull(installedClient);
        ArgumentNullException.ThrowIfNull(replayGuard);
        if (!AionV3ReceiptReplayJournal.ValidCallerSid(callerSid)) throw new Refusal("AION_UPDATE_CALLER_IDENTITY_INVALID");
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

        var runtimeBuildIdentity = installedClient.RuntimeBuildIdentity
            ?? throw new Refusal("AION_UPDATE_RUNTIME_BUILD_IDENTITY_INVALID");
        var binding = replayGuard.Bind(receipt, transactionId, requestId, callerSid, runtimeBuildIdentity);
        return new(receipt, binding, migration,
            new(true, true, true, true, ProductionExecutionGateEnabled, false,
                ProductionExecutionGateEnabled ? "AION_UPDATE_EXECUTION_AVAILABLE" : "AION_UPDATE_PRODUCTION_EXECUTION_GATE_CLOSED"));
    }
}
