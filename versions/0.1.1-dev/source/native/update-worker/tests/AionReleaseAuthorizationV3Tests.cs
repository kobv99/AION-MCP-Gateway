using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Lnwjud.UpdateWorker;

internal static class AionReleaseAuthorizationV3Tests
{
    private sealed class TestOnlyKeyResolver(string keyId, byte[] spki) : IAionV3SigningKeyResolver
    {
        public AionV3TrustedSigningKey? Resolve(string requestedKeyId) => requestedKeyId == keyId
            ? new(keyId, AionReleaseAuthorizationV3.Algorithm, spki, false, true) : null;
    }

    private static int assertions;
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
        using var signer = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var spki = signer.ExportSubjectPublicKeyInfo();
        const string keyId = "test-only-aion-v3";
        var resolver = new TestOnlyKeyResolver(keyId, spki);
        var artifact = Encoding.UTF8.GetBytes("synthetic AION package fixture");
        var payload = Payload(keyId, spki, artifact);
        var envelope = Sign(payload, signer);
        var valid = AionReleaseAuthorizationV3.Verify(envelope, resolver, 1_798_011_900);
        Check(valid.Repository == AionReleaseAuthorizationV3.Repository && valid.ReleaseId == "aion-0.1.2-dev"
            && valid.Tag == "v0.1.2-dev" && valid.Version == "0.1.2-dev" && valid.SourceCommit == new string('a', 40),
            "valid signed receipt binds exact AION repository and release source identity");
        Check(valid.Artifact.Sha256 == Convert.ToHexString(SHA256.HashData(artifact)).ToLowerInvariant()
            && valid.WorkerProtocol == 1 && valid.ServiceProtocol == 3 && valid.KeyId == keyId,
            "valid signed receipt binds artifact, worker, service and test signing key identity");
        valid.VerifyArtifact(artifact);
        Check(valid.ReleaseIdentitySha256.Length == 64 && valid.EnvelopeSha256.Length == 64,
            "release identity and envelope receipt digests are materialized");

        var badSignature = (JsonObject)JsonNode.Parse(Wire.Utf8.GetString(envelope))!;
        var signature = Convert.FromBase64String(badSignature["signature"]!.GetValue<string>());
        signature[0] ^= 1;
        badSignature["signature"] = Convert.ToBase64String(signature);
        Refuses("AION_RELEASE_SIGNATURE_INVALID", () => AionReleaseAuthorizationV3.Verify(Wire.Encode(badSignature), resolver, 1_798_011_900));

        var wrongRepository = (JsonObject)payload.DeepClone();
        wrongRepository["repository"] = "https://github.com/engasnm111/lnwjud";
        Refuses("AION_RELEASE_REPOSITORY_MISMATCH", () => AionReleaseAuthorizationV3.Verify(Sign(wrongRepository, signer), resolver, 1_798_011_900));

        valid.VerifyArtifact(artifact);
        Refuses("AION_RELEASE_ARTIFACT_SIZE_MISMATCH", () => valid.VerifyArtifact(Encoding.UTF8.GetBytes("wrong bytes")));
        var wrongArtifact = artifact.ToArray(); wrongArtifact[0] ^= 1;
        Refuses("AION_RELEASE_ARTIFACT_DIGEST_MISMATCH", () => valid.VerifyArtifact(wrongArtifact));

        var unsupported = (JsonObject)payload.DeepClone();
        unsupported["protocol"] = "aion-mcp-gateway.release-authorization.v2";
        Refuses("AION_RELEASE_AUTHORIZATION_SCHEMA_UNSUPPORTED", () => AionReleaseAuthorizationV3.Verify(Sign(unsupported, signer), resolver, 1_798_011_900));
        var wrongEnvelopeProtocol = (JsonObject)JsonNode.Parse(Wire.Utf8.GetString(envelope))!;
        wrongEnvelopeProtocol["protocol"] = 2;
        Refuses("AION_RELEASE_AUTHORIZATION_SCHEMA_UNSUPPORTED", () => AionReleaseAuthorizationV3.Verify(Wire.Encode(wrongEnvelopeProtocol), resolver, 1_798_011_900));

        var protocolMismatch = (JsonObject)payload.DeepClone();
        protocolMismatch["workerProtocol"] = 2;
        Refuses("AION_RELEASE_PROTOCOL_MISMATCH", () => AionReleaseAuthorizationV3.Verify(Sign(protocolMismatch, signer), resolver, 1_798_011_900));

        Refuses("AION_RELEASE_REPLAY", () => AionReleaseAuthorizationV3.Verify(envelope, resolver, 1_798_011_900,
            new("0.1.1-dev", 2, new HashSet<string>(StringComparer.Ordinal))));
        Refuses("AION_RELEASE_DOWNGRADE", () => AionReleaseAuthorizationV3.Verify(envelope, resolver, 1_798_011_900,
            new("0.2.0", 1, new HashSet<string>(StringComparer.Ordinal))));

        var legacyClient = AionClientMigrationContract.Evaluate(new("0.1.1.0", 1, 3, 2, 1), valid);
        Check(legacyClient.Disposition == AionClientMigrationDisposition.ManualBootstrapRequired
            && legacyClient.Reason == "AION_CLIENT_MANUAL_BOOTSTRAP_REQUIRED",
            "installed 0.1.1.0 V2 client is routed to manual bootstrap for V3 authorization");
        var migratedClient = AionClientMigrationContract.Evaluate(new("0.1.2-dev", 1, 3, 3, 2), valid);
        Check(migratedClient.Disposition == AionClientMigrationDisposition.Compatible,
            "V3 client with target worker, service and data schema is compatible");
        var wrongProtocolClient = AionClientMigrationContract.Evaluate(new("0.1.2-dev", 4, 3, 3, 2), valid);
        Check(wrongProtocolClient.Disposition == AionClientMigrationDisposition.Incompatible
            && wrongProtocolClient.Reason == "AION_CLIENT_PROTOCOL_UNSUPPORTED",
            "client with unsupported worker protocol fails closed");
        var wrongDataSchemaClient = AionClientMigrationContract.Evaluate(new("0.1.2-dev", 1, 3, 3, 1), valid);
        Check(wrongDataSchemaClient.Disposition == AionClientMigrationDisposition.Incompatible,
            "client on an unknown data schema fails closed");

        Console.WriteLine($"AION_RELEASE_AUTHORIZATION_V3_ASSERTIONS_PASSED={assertions}");
        return assertions;
    }

    private static JsonObject Payload(string keyId, byte[] spki, byte[] artifact)
    {
        var digest = Convert.ToHexString(SHA256.HashData(artifact)).ToLowerInvariant();
        return new JsonObject
        {
            ["protocol"] = AionReleaseAuthorizationV3.PayloadProtocol,
            ["repository"] = AionReleaseAuthorizationV3.Repository,
            ["release"] = new JsonObject { ["releaseId"] = "aion-0.1.2-dev", ["tag"] = "v0.1.2-dev", ["version"] = "0.1.2-dev", ["sequence"] = "2" },
            ["sourceCommit"] = new string('a', 40),
            ["artifact"] = new JsonObject { ["name"] = "AION-MCP-Gateway-Setup-0.1.2-dev.exe", ["sha256"] = digest, ["sizeBytes"] = artifact.Length.ToString(System.Globalization.CultureInfo.InvariantCulture) },
            ["workerProtocol"] = 1,
            ["serviceProtocol"] = 3,
            ["clientCompatibility"] = new JsonObject { ["minimumClientVersion"] = "0.1.1-0", ["maximumClientVersion"] = "0.2.0", ["minimumWorkerProtocol"] = 1,
                ["maximumWorkerProtocol"] = 1, ["minimumServiceProtocol"] = 3, ["maximumServiceProtocol"] = 3, ["authorizationProtocol"] = 3 },
            ["migrationCompatibility"] = new JsonObject { ["fromAuthorizationProtocol"] = 2, ["toAuthorizationProtocol"] = 3, ["fromWorkerProtocol"] = 1,
                ["toWorkerProtocol"] = 1, ["fromServiceProtocol"] = 3, ["toServiceProtocol"] = 3, ["fromDataSchema"] = 1, ["toDataSchema"] = 2,
                ["contractSha256"] = new string('b', 64), ["strategy"] = "manual-bootstrap" },
            ["signingKeyIdentity"] = new JsonObject { ["keyId"] = keyId, ["algorithm"] = AionReleaseAuthorizationV3.Algorithm,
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
        domain.CopyTo(signed, 0); payloadBytes.CopyTo(signed, domain.Length);
        var signature = signer.SignData(signed, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        return Wire.Encode(new JsonObject { ["protocol"] = 3, ["keyId"] = "test-only-aion-v3",
            ["payload"] = Convert.ToBase64String(payloadBytes), ["signature"] = Convert.ToBase64String(signature) });
    }
}
