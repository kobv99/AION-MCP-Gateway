using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Lnwjud.UpdateWorker;

internal static class AionV3ServiceAdmissionTests
{
    private const ulong Now = 1_798_011_900;
    private const string KeyId = "candidate-test-only-v3";
    private static int assertions;

    private sealed class TestOnlyResolver(string keyId, byte[] spki) : IAionV3SigningKeyResolver
    {
        internal int ResolveCount { get; private set; }
        public AionV3TrustedSigningKey? Resolve(string requestedKeyId)
        {
            ResolveCount++;
            return requestedKeyId == keyId
                ? new(keyId, AionReleaseAuthorizationV3.Algorithm, spki.ToArray(), false, true)
                : null;
        }
    }

    private sealed class EmptyResolver : IAionV3SigningKeyResolver
    {
        public AionV3TrustedSigningKey? Resolve(string keyId) => null;
    }

    private sealed class TestHealthEvidenceSource(AionV3HealthWitnessEnvelope envelope) : IAionV3HealthEvidenceSource
    {
        public AionV3HealthWitnessEnvelope Collect(AionV3HealthExpectation expected) => envelope;
    }

    private sealed class TestHealthWitnessVerifier(string keyId, byte[] spki) : IAionV3HealthWitnessVerifier
    {
        public bool Verify(string witnessKeyId, ReadOnlySpan<byte> canonicalObservation, ReadOnlySpan<byte> signature)
        {
            if (witnessKeyId != keyId) return false;
            using var verifier = ECDsa.Create();
            verifier.ImportSubjectPublicKeyInfo(spki, out var consumed);
            return consumed == spki.Length && verifier.VerifyData(canonicalObservation, signature,
                HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        }
    }

    private static void Check(bool value, string message)
    {
        assertions++;
        if (!value) throw new Exception(message);
    }

    private static void Refuses(string reason, Action action)
    {
        try { action(); }
        catch (Refusal error) { Check(error.Reason == reason, $"expected {reason}, got {error.Reason}"); return; }
        throw new Exception("expected refusal " + reason);
    }

    internal static int Run()
    {
        assertions = 0;
        Check(AionUpdateAuthorityContract.BridgeProtocol == 1, "Native Worker bridge contract is explicitly versioned");
        using var signer = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var spki = signer.ExportSubjectPublicKeyInfo();
        var resolver = new TestOnlyResolver(KeyId, spki);
        var artifact = Encoding.UTF8.GetBytes("synthetic V3 package artifact fixture");
        var payload = Payload(spki, artifact);
        var envelope = Sign(payload, signer);
        var baseline = new AionReleaseBaselineV3("0.1.1-dev", 1, new HashSet<string>(StringComparer.Ordinal));
        var installed = new AionInstalledClientV3("0.1.2-dev", 1, 3, 3, 2);
        var replay = new AionV3ReceiptReplayGuard();

        var admitted = Admit(envelope, artifact, resolver, baseline, installed, "11111111-1111-4111-8111-111111111111", "request-v3-01", replay);
        Check(admitted.Negotiation.SchemaSupported && admitted.Negotiation.ReceiptVerified
            && admitted.Negotiation.AuthorityTrusted && admitted.Negotiation.TransactionAdmitted,
            "valid V3 receipt is admitted by the existing service admission contract with an injected ephemeral authority");
        Check(!admitted.Negotiation.ExecutionAvailable && !admitted.Negotiation.OperationallyQualified
            && !AionV3ServiceAdmission.ProductionExecutionGateEnabled,
            "a valid component admission cannot open production execution or operational qualification");
        Check(admitted.Binding.TransactionId == "11111111-1111-4111-8111-111111111111"
            && admitted.Binding.RequestId == "request-v3-01" && admitted.Binding.ArtifactSha256 == admitted.Receipt.Artifact.Sha256
            && admitted.Binding.ReceiptEnvelopeSha256 == admitted.Receipt.EnvelopeSha256
            && admitted.Binding.BindingSha256.Length == 64,
            "receipt, artifact, request and transaction identities share one deterministic binding digest");
        PackageDirectoryContract(envelope, artifact, admitted.Receipt);
        var ledgerBytes = AionV3ReceiptReplayJournal.Encode(new string('9', 64), [admitted.Binding]);
        var decodedLedger = AionV3ReceiptReplayJournal.Decode(ledgerBytes, new string('9', 64));
        var restoredReplay = new AionV3ReceiptReplayGuard();
        restoredReplay.Restore(decodedLedger);
        Refuses("AION_RELEASE_RECEIPT_REPLAY", () => Admit(envelope, artifact, resolver, baseline, installed,
            "12121212-1212-4212-8212-121212121212", "request-after-restart", restoredReplay));
        Check(decodedLedger.Count == 1 && decodedLedger[0].BindingSha256 == admitted.Binding.BindingSha256,
            "canonical durable receipt ledger restores replay decisions across a service process restart");

        var badSignature = (JsonObject)JsonNode.Parse(Wire.Utf8.GetString(envelope))!;
        var signature = Convert.FromBase64String(badSignature["signature"]!.GetValue<string>());
        signature[0] ^= 1;
        badSignature["signature"] = Convert.ToBase64String(signature);
        Refuses("AION_RELEASE_SIGNATURE_INVALID", () => Admit(Wire.Encode(badSignature), artifact, resolver, baseline, installed,
            "22222222-2222-4222-8222-222222222222", "request-bad-signature", new()));

        var wrongRepository = (JsonObject)payload.DeepClone();
        wrongRepository["repository"] = "https://github.com/engasnm111/lnwjud";
        Refuses("AION_RELEASE_REPOSITORY_MISMATCH", () => Admit(Sign(wrongRepository, signer), artifact, resolver, baseline, installed,
            "33333333-3333-4333-8333-333333333333", "request-wrong-repository", new()));

        var wrongDigestBytes = artifact.ToArray();
        wrongDigestBytes[0] ^= 1;
        Refuses("AION_RELEASE_ARTIFACT_DIGEST_MISMATCH", () => Admit(envelope, wrongDigestBytes, resolver, baseline, installed,
            "44444444-4444-4444-8444-444444444444", "request-wrong-digest", new()));
        Refuses("AION_RELEASE_ARTIFACT_SIZE_MISMATCH", () => Admit(envelope, artifact[..^1], resolver, baseline, installed,
            "55555555-5555-4555-8555-555555555555", "request-wrong-size", new()));
        Refuses("AION_RELEASE_KEY_UNTRUSTED", () => Admit(envelope, artifact, new EmptyResolver(), baseline, installed,
            "66666666-6666-4666-8666-666666666666", "request-unknown-authority", new()));

        var productionPolicy = ReleaseTrustPolicy.Embedded();
        var productionResolver = new AionV3PolicySigningKeyResolver(productionPolicy);
        var productionNegotiation = AionV3ServiceAdmission.Negotiate(productionPolicy);
        Check(!productionResolver.HasEnrolledAionAuthority && productionResolver.Resolve(KeyId) is null
            && !productionNegotiation.AuthorityTrusted && !productionNegotiation.ReceiptVerified
            && !productionNegotiation.TransactionAdmitted && !productionNegotiation.ExecutionAvailable,
            "empty production AION authority refuses the test key and leaves all production gates closed");
        Check(resolver.ResolveCount > 0 && productionResolver.Resolve(KeyId) is null,
            "the ephemeral test resolver is injected only into the test admission call");

        var oldClient = new AionInstalledClientV3("0.1.1.0", 1, 3, 2, 1);
        Refuses("AION_CLIENT_MANUAL_BOOTSTRAP_REQUIRED", () => Admit(envelope, artifact, resolver, baseline, oldClient,
            "77777777-7777-4777-8777-777777777777", "request-v2-client", new()));
        var unsupportedProtocol = (JsonObject)payload.DeepClone();
        unsupportedProtocol["serviceProtocol"] = 2;
        Refuses("AION_RELEASE_PROTOCOL_MISMATCH", () => Admit(Sign(unsupportedProtocol, signer), artifact, resolver, baseline, installed,
            "88888888-8888-4888-8888-888888888888", "request-protocol-mismatch", new()));

        var replayGuard = new AionV3ReceiptReplayGuard();
        _ = Admit(envelope, artifact, resolver, baseline, installed,
            "99999999-9999-4999-8999-999999999999", "request-replay-original", replayGuard);
        Refuses("AION_RELEASE_RECEIPT_REPLAY", () => Admit(envelope, artifact, resolver, baseline, installed,
            "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "request-replay-again", replayGuard));
        Refuses("AION_UPDATE_DUPLICATE_REQUEST_CONFLICT", () => Admit(Sign(Payload(spki, artifact, "aion-0.1.3-dev", 3), signer),
            artifact, resolver, baseline, installed, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "request-replay-original", replayGuard));

        HealthEvidence();
        Console.WriteLine($"AION_V3_SERVICE_ADMISSION_ASSERTIONS_PASSED={assertions}");
        return assertions;
    }

    private static void PackageDirectoryContract(byte[] envelope, byte[] artifact, AionReleaseReceiptV3 receipt)
    {
        var root = Path.Combine(Path.GetTempPath(), "aion-v3-package-contract-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            File.WriteAllBytes(Path.Combine(root, AionV3ServiceAdmission.ReceiptFileName), envelope);
            File.WriteAllBytes(Path.Combine(root, receipt.Artifact.Name), artifact);
            using (var files = new EnrollmentPackageFiles(root))
            {
                AionV3ServiceAdmission.VerifyTransactionalPackage(files, receipt, 2_147_483_648);
                Check(true, "service package contract verifies the exact receipt and update ZIP inventory");
            }

            File.WriteAllText(Path.Combine(root, "unexpected.txt"), "synthetic unexpected package file");
            using (var files = new EnrollmentPackageFiles(root))
                Refuses("ENROLLMENT_PACKAGE_INVENTORY_MISMATCH",
                    () => AionV3ServiceAdmission.VerifyTransactionalPackage(files, receipt, 2_147_483_648));
            File.Delete(Path.Combine(root, "unexpected.txt"));

            File.Delete(Path.Combine(root, receipt.Artifact.Name));
            using (var files = new EnrollmentPackageFiles(root))
                Refuses("ENROLLMENT_PACKAGE_INVENTORY_MISMATCH",
                    () => AionV3ServiceAdmission.VerifyTransactionalPackage(files, receipt, 2_147_483_648));

            var installerReceipt = receipt with { Artifact = receipt.Artifact with
                { Name = "AION-MCP-Gateway-Setup-0.1.2-dev.exe" } };
            using (var files = new EnrollmentPackageFiles(root))
                Refuses("AION_UPDATE_TRANSACTIONAL_PACKAGE_REQUIRED",
                    () => AionV3ServiceAdmission.VerifyTransactionalPackage(files, installerReceipt, 2_147_483_648));
        }
        finally { Directory.Delete(root, true); }
    }

    private static AionV3AdmittedReceipt Admit(byte[] envelope, byte[] artifact, IAionV3SigningKeyResolver resolver,
        AionReleaseBaselineV3 baseline, AionInstalledClientV3 installed, string transactionId, string requestId,
        AionV3ReceiptReplayGuard replay)
        => AionV3ServiceAdmission.Admit(envelope, receipt => receipt.VerifyArtifact(artifact), resolver, Now,
            baseline, installed, transactionId, requestId, replay);

    private static void HealthEvidence()
    {
        const string transaction = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
        const string generation = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
        var expected = new AionV3HealthExpectation(transaction, new string('a', 64), new string('b', 64),
            "0.1.2-dev", "B", generation, 2, new string('c', 64), new string('d', 64), true);
        var observed = new AionV3HealthObservation(transaction, expected.CandidateDigest, expected.RuntimeIdentity,
            expected.RuntimeVersion, expected.ActiveSlot, generation, 2, expected.SettingsDigest,
            expected.PermissionProfileDigest, true, true, true, true, true, true, true, true, true,
            "synthetic-test-fixture");
        var result = AionV3HealthEvidenceContract.Evaluate(expected, observed);
        Check(result.EvidenceComplete && !result.OperationallyQualified
            && result.QualificationReason == "AION_HEALTH_INDEPENDENT_RUNTIME_WITNESS_REQUIRED",
            "complete synthetic health observations remain distinct from operational health acceptance");
        using var witnessSigner = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var canonical = AionV3HealthEvidenceContract.EncodeObservation(observed);
        var witnessSignature = witnessSigner.SignData(canonical, HashAlgorithmName.SHA256,
            DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        var witness = new AionV3HealthWitnessEnvelope("candidate-test-health", ReleaseTrustPolicy.Hash(canonical),
            canonical, witnessSignature, observed);
        var collected = AionV3HealthEvidenceContract.CollectAndEvaluate(expected,
            new TestHealthEvidenceSource(witness), new TestHealthWitnessVerifier("candidate-test-health",
                witnessSigner.ExportSubjectPublicKeyInfo()));
        Check(collected.EvidenceComplete && !collected.OperationallyQualified,
            "verified synthetic independent-witness evidence remains non-operational");
        var invalidSignature = witness with { Signature = witnessSignature.Select((value, index) => index == 0 ? (byte)(value ^ 1) : value).ToArray() };
        Refuses("AION_HEALTH_WITNESS_UNTRUSTED", () => AionV3HealthEvidenceContract.CollectAndEvaluate(expected,
            new TestHealthEvidenceSource(invalidSignature), new TestHealthWitnessVerifier("candidate-test-health",
                witnessSigner.ExportSubjectPublicKeyInfo())));
        Refuses("AION_HEALTH_WITNESS_PAYLOAD_MISMATCH", () => AionV3HealthEvidenceContract.CollectAndEvaluate(expected,
            new TestHealthEvidenceSource(witness with { Observation = observed with { FullBypassEnabled = false } }),
            new TestHealthWitnessVerifier("candidate-test-health", witnessSigner.ExportSubjectPublicKeyInfo())));
        Refuses("AION_HEALTH_EVIDENCE_IDENTITY_MISMATCH", () => AionV3HealthEvidenceContract.Evaluate(expected,
            observed with { RuntimeIdentity = new string('e', 64) }));
        Refuses("AION_HEALTH_DATA_GENERATION_MISMATCH", () => AionV3HealthEvidenceContract.Evaluate(expected,
            observed with { DataGenerationId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" }));
        var incomplete = AionV3HealthEvidenceContract.Evaluate(expected, observed with { McpInitialized = false, StorageIntegrity = false });
        Check(!incomplete.EvidenceComplete && incomplete.FailedChecks.Contains("mcpInitialization")
            && incomplete.FailedChecks.Contains("storageIntegrity"),
            "independent health contract reports concrete failed evidence fields");
    }

    private static JsonObject Payload(byte[] spki, byte[] artifact, string releaseId = "aion-0.1.2-dev", ulong sequence = 2)
    {
        var digest = Convert.ToHexString(SHA256.HashData(artifact)).ToLowerInvariant();
        return new JsonObject
        {
            ["protocol"] = AionReleaseAuthorizationV3.PayloadProtocol,
            ["repository"] = AionReleaseAuthorizationV3.Repository,
            ["release"] = new JsonObject { ["releaseId"] = releaseId, ["tag"] = "v" + releaseId[5..],
                ["version"] = releaseId[5..], ["sequence"] = sequence.ToString(System.Globalization.CultureInfo.InvariantCulture) },
            ["sourceCommit"] = new string('a', 40),
            ["artifact"] = new JsonObject { ["name"] = $"AION-MCP-Gateway-Update-{releaseId[5..]}-win32-x64.zip", ["sha256"] = digest,
                ["sizeBytes"] = artifact.Length.ToString(System.Globalization.CultureInfo.InvariantCulture) },
            ["workerProtocol"] = 1,
            ["serviceProtocol"] = 3,
            ["clientCompatibility"] = new JsonObject { ["minimumClientVersion"] = "0.1.1-0", ["maximumClientVersion"] = "0.2.0",
                ["minimumWorkerProtocol"] = 1, ["maximumWorkerProtocol"] = 1, ["minimumServiceProtocol"] = 3,
                ["maximumServiceProtocol"] = 3, ["authorizationProtocol"] = 3 },
            ["migrationCompatibility"] = new JsonObject { ["fromAuthorizationProtocol"] = 2, ["toAuthorizationProtocol"] = 3,
                ["fromWorkerProtocol"] = 1, ["toWorkerProtocol"] = 1, ["fromServiceProtocol"] = 3, ["toServiceProtocol"] = 3,
                ["fromDataSchema"] = 1, ["toDataSchema"] = 2, ["contractSha256"] = new string('b', 64),
                ["strategy"] = "manual-bootstrap" },
            ["signingKeyIdentity"] = new JsonObject { ["keyId"] = KeyId, ["algorithm"] = AionReleaseAuthorizationV3.Algorithm,
                ["spkiSha256"] = Convert.ToHexString(SHA256.HashData(spki)).ToLowerInvariant() },
            ["issuedAt"] = "1798011826",
            ["expiresAt"] = "1798012826",
        };
    }

    private static byte[] Sign(JsonObject payload, ECDsa signer)
    {
        var payloadBytes = Wire.Encode(payload);
        var domain = Encoding.ASCII.GetBytes("aion-mcp-gateway.release-authorization.v3\0");
        var signed = new byte[domain.Length + payloadBytes.Length];
        domain.CopyTo(signed, 0);
        payloadBytes.CopyTo(signed, domain.Length);
        var signature = signer.SignData(signed, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        return Wire.Encode(new JsonObject { ["protocol"] = 3, ["keyId"] = KeyId,
            ["payload"] = Convert.ToBase64String(payloadBytes), ["signature"] = Convert.ToBase64String(signature) });
    }
}
