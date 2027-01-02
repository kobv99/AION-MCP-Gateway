using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Lnwjud.UpdateWorker;

internal sealed record AionV3TrustedSigningKey(string KeyId, string Algorithm, byte[] SubjectPublicKeyInfo,
    bool Revoked, bool AionRepositoryAuthorized, ulong NotBefore = 0, ulong ExpiresAt = 253_402_300_799);

internal interface IAionV3SigningKeyResolver
{
    AionV3TrustedSigningKey? Resolve(string keyId);
}

internal sealed record AionReleaseArtifactV3(string Name, string Sha256, ulong SizeBytes);
internal sealed record AionClientCompatibilityV3(string MinimumClientVersion, string MaximumClientVersion,
    int MinimumWorkerProtocol, int MaximumWorkerProtocol, int MinimumServiceProtocol, int MaximumServiceProtocol,
    int AuthorizationProtocol);
internal sealed record AionMigrationCompatibilityV3(int FromAuthorizationProtocol, int ToAuthorizationProtocol,
    int FromWorkerProtocol, int ToWorkerProtocol, int FromServiceProtocol, int ToServiceProtocol,
    int FromDataSchema, int ToDataSchema, string ContractSha256, string Strategy);
internal sealed record AionReleaseBaselineV3(string Version, ulong HighestAcceptedSequence,
    IReadOnlySet<string> FailedArtifactDigests);

internal sealed record AionReleaseReceiptV3(string KeyId, string ReleaseId, string Tag, string Version,
    ulong Sequence, string SourceCommit, string Repository, AionReleaseArtifactV3 Artifact,
    int WorkerProtocol, int ServiceProtocol, AionClientCompatibilityV3 ClientCompatibility,
    AionMigrationCompatibilityV3 MigrationCompatibility, ulong IssuedAt, ulong ExpiresAt,
    string SigningKeySpkiSha256, string PayloadSha256, string EnvelopeSha256, string ReleaseIdentitySha256)
{
    internal void VerifyArtifact(ReadOnlySpan<byte> artifact)
    {
        if ((ulong)artifact.Length != Artifact.SizeBytes)
            throw new Refusal("AION_RELEASE_ARTIFACT_SIZE_MISMATCH");
        if (!StringComparer.Ordinal.Equals(Convert.ToHexString(SHA256.HashData(artifact)).ToLowerInvariant(), Artifact.Sha256))
            throw new Refusal("AION_RELEASE_ARTIFACT_DIGEST_MISMATCH");
    }
}

internal enum AionClientMigrationDisposition { Compatible, ManualBootstrapRequired, Incompatible }
internal sealed record AionInstalledClientV3(string Version, int WorkerProtocol, int ServiceProtocol,
    int AuthorizationProtocol, int DataSchema, string? RuntimeBuildIdentity = null);
internal sealed record AionClientMigrationResult(AionClientMigrationDisposition Disposition, string Reason);

internal static class AionClientMigrationContract
{
    internal static AionClientMigrationResult Evaluate(AionInstalledClientV3 installed, AionReleaseReceiptV3 receipt)
    {
        ArgumentNullException.ThrowIfNull(installed);
        ArgumentNullException.ThrowIfNull(receipt);
        var compatibility = receipt.ClientCompatibility;
        var installedVersion = ParseInstalledClientVersion(installed.Version);
        if (installedVersion.CompareTo(AionSemVersion.Parse(compatibility.MinimumClientVersion)) < 0
            || installedVersion.CompareTo(AionSemVersion.Parse(compatibility.MaximumClientVersion)) > 0)
            return new(AionClientMigrationDisposition.Incompatible, "AION_CLIENT_VERSION_UNSUPPORTED");
        if (installed.WorkerProtocol < compatibility.MinimumWorkerProtocol || installed.WorkerProtocol > compatibility.MaximumWorkerProtocol
            || installed.ServiceProtocol < compatibility.MinimumServiceProtocol || installed.ServiceProtocol > compatibility.MaximumServiceProtocol)
            return new(AionClientMigrationDisposition.Incompatible, "AION_CLIENT_PROTOCOL_UNSUPPORTED");

        var migration = receipt.MigrationCompatibility;
        if (installed.AuthorizationProtocol == receipt.ClientCompatibility.AuthorizationProtocol
            && installed.WorkerProtocol == receipt.WorkerProtocol && installed.ServiceProtocol == receipt.ServiceProtocol
            && installed.DataSchema == migration.ToDataSchema)
            return new(AionClientMigrationDisposition.Compatible, "AION_CLIENT_COMPATIBLE");

        if (installed.AuthorizationProtocol == migration.FromAuthorizationProtocol
            && installed.WorkerProtocol == migration.FromWorkerProtocol
            && installed.ServiceProtocol == migration.FromServiceProtocol
            && installed.DataSchema == migration.FromDataSchema
            && migration.ToAuthorizationProtocol == receipt.ClientCompatibility.AuthorizationProtocol
            && migration.ToWorkerProtocol == receipt.WorkerProtocol
            && migration.ToServiceProtocol == receipt.ServiceProtocol)
        {
            return migration.Strategy == "manual-bootstrap"
                ? new(AionClientMigrationDisposition.ManualBootstrapRequired, "AION_CLIENT_MANUAL_BOOTSTRAP_REQUIRED")
                : new(AionClientMigrationDisposition.Compatible, "AION_CLIENT_DUAL_READ_MIGRATION_REQUIRED");
        }
        return new(AionClientMigrationDisposition.Incompatible, "AION_CLIENT_MIGRATION_UNSUPPORTED");
    }

    internal static AionSemVersion ParseInstalledClientVersion(string value)
    {
        var legacy = Regex.Match(value, "\\A(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.0\\z", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));
        return legacy.Success ? AionSemVersion.Parse(string.Join('.', legacy.Groups[1].Value, legacy.Groups[2].Value, legacy.Groups[3].Value))
            : AionSemVersion.Parse(value);
    }

    internal static AionSemVersion ParseInstalledStateVersion(string value, int authorizationProtocol)
    {
        if (authorizationProtocol == AionReleaseAuthorizationV3.Protocol) return AionSemVersion.Parse(value);
        if (authorizationProtocol != 2) throw new Refusal("UPDATE_INSTALLATION_INVALID");
        var legacy = Regex.Match(value, "\\A(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.0\\z",
            RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));
        var stable = legacy.Success ? string.Join('.', legacy.Groups[1].Value, legacy.Groups[2].Value, legacy.Groups[3].Value) : value;
        _ = StableVersion.Parse(stable);
        return AionSemVersion.Parse(stable);
    }
}

internal static class AionReleaseAuthorizationV3
{
    internal const int Protocol = 3;
    internal const string PayloadProtocol = "aion-mcp-gateway.release-authorization.v3";
    internal const string Repository = "https://github.com/kobv99/AION-MCP-Gateway";
    internal const string Algorithm = "ecdsa-p256-sha256-p1363";
    internal const int MaximumEnvelopeBytes = 65_536;
    internal const int MaximumPayloadBytes = 32_768;
    private static readonly byte[] Domain = Encoding.ASCII.GetBytes("aion-mcp-gateway.release-authorization.v3\0");
    private const string SchemaSha256 = "6859c76ec49f6120f8adfd0ce90d821a48835aa891c47eb743e5b324f66fe629";

    internal static AionReleaseReceiptV3 Verify(ReadOnlySpan<byte> envelopeBytes, IAionV3SigningKeyResolver trust,
        ulong now, AionReleaseBaselineV3? baseline = null)
    {
        ArgumentNullException.ThrowIfNull(trust);
        EnsureSchemaPinned();
        if (envelopeBytes.Length is < 1 or > MaximumEnvelopeBytes) throw new Refusal("AION_RELEASE_ENVELOPE_INVALID");
        using var envelopeDocument = ReleaseJson.Parse(envelopeBytes, MaximumEnvelopeBytes, 16);
        var envelope = envelopeDocument.RootElement;
        RequireFields(envelope, "protocol", "keyId", "payload", "signature");
        if (envelope.GetProperty("protocol").GetInt32() != Protocol) throw new Refusal("AION_RELEASE_AUTHORIZATION_SCHEMA_UNSUPPORTED");
        var keyId = Text(envelope, "keyId", "^[A-Za-z0-9._-]{1,64}$", "AION_RELEASE_KEY_ID_INVALID");
        var key = trust.Resolve(keyId) ?? throw new Refusal("AION_RELEASE_KEY_UNTRUSTED");
        if (key.KeyId != keyId || key.Revoked || !key.AionRepositoryAuthorized || key.Algorithm != Algorithm)
            throw new Refusal("AION_RELEASE_KEY_UNTRUSTED");

        var payloadBytes = CanonicalBase64(Text(envelope, "payload", "^[A-Za-z0-9+/]+={0,2}$", "AION_RELEASE_ENVELOPE_INVALID"));
        var signature = CanonicalBase64(Text(envelope, "signature", "^[A-Za-z0-9+/]+={0,2}$", "AION_RELEASE_ENVELOPE_INVALID"));
        if (payloadBytes.Length is < 1 or > MaximumPayloadBytes || signature.Length != 64)
            throw new Refusal("AION_RELEASE_ENVELOPE_INVALID");
        using (var verifier = ECDsa.Create())
        {
            try { verifier.ImportSubjectPublicKeyInfo(key.SubjectPublicKeyInfo, out var read); if (read != key.SubjectPublicKeyInfo.Length || verifier.KeySize != 256) throw new Refusal("AION_RELEASE_KEY_INVALID"); }
            catch (CryptographicException) { throw new Refusal("AION_RELEASE_KEY_INVALID"); }
            var signed = new byte[Domain.Length + payloadBytes.Length];
            Domain.CopyTo(signed, 0); payloadBytes.CopyTo(signed, Domain.Length);
            if (!verifier.VerifyData(signed, signature, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation))
                throw new Refusal("AION_RELEASE_SIGNATURE_INVALID");
        }

        using var payloadDocument = ReleaseJson.Parse(payloadBytes, MaximumPayloadBytes, 16);
        var payload = payloadDocument.RootElement;
        ValidatePayload(payload, key, now);
        var receipt = Decode(payload, keyId, key.SubjectPublicKeyInfo, payloadBytes, envelopeBytes);
        if (baseline is not null)
        {
            if (receipt.Sequence <= baseline.HighestAcceptedSequence) throw new Refusal("AION_RELEASE_REPLAY");
            if (AionSemVersion.Parse(receipt.Version).CompareTo(AionSemVersion.Parse(baseline.Version)) < 0)
                throw new Refusal("AION_RELEASE_DOWNGRADE");
            if (baseline.FailedArtifactDigests.Contains(receipt.Artifact.Sha256)) throw new Refusal("AION_RELEASE_CANDIDATE_QUARANTINED");
        }
        return receipt;
    }

    private static void ValidatePayload(JsonElement payload, AionV3TrustedSigningKey key, ulong now)
    {
        var keyId = key.KeyId;
        var spki = key.SubjectPublicKeyInfo;
        if (key.NotBefore >= key.ExpiresAt || now < key.NotBefore || now >= key.ExpiresAt)
            throw new Refusal("AION_RELEASE_KEY_TIME_INVALID");
        RequireFields(payload, "protocol", "repository", "release", "sourceCommit", "artifact", "workerProtocol",
            "serviceProtocol", "clientCompatibility", "migrationCompatibility", "signingKeyIdentity", "issuedAt", "expiresAt");
        if (payload.GetProperty("protocol").GetString() != PayloadProtocol) throw new Refusal("AION_RELEASE_AUTHORIZATION_SCHEMA_UNSUPPORTED");
        if (payload.GetProperty("repository").GetString() != Repository) throw new Refusal("AION_RELEASE_REPOSITORY_MISMATCH");
        var release = payload.GetProperty("release");
        RequireFields(release, "releaseId", "tag", "version", "sequence");
        _ = Text(release, "releaseId", "^[A-Za-z0-9._-]{1,128}$", "AION_RELEASE_ID_INVALID");
        _ = Text(release, "tag", "^v[0-9A-Za-z.+-]{1,96}$", "AION_RELEASE_TAG_INVALID");
        _ = AionSemVersion.Parse(Text(release, "version", "^[0-9A-Za-z.+-]{1,96}$", "AION_RELEASE_VERSION_INVALID"));
        _ = PositivePosition(Text(release, "sequence", "^[1-9][0-9]{0,19}$", "AION_RELEASE_SEQUENCE_INVALID"), "AION_RELEASE_SEQUENCE_INVALID");
        _ = Text(payload, "sourceCommit", "^[a-f0-9]{40}$", "AION_RELEASE_SOURCE_COMMIT_INVALID");

        var artifact = payload.GetProperty("artifact");
        RequireFields(artifact, "name", "sha256", "sizeBytes");
        _ = Text(artifact, "name", "^[A-Za-z0-9._-]{1,128}$", "AION_RELEASE_ARTIFACT_INVALID");
        _ = Text(artifact, "sha256", "^[a-f0-9]{64}$", "AION_RELEASE_ARTIFACT_INVALID");
        _ = PositivePosition(Text(artifact, "sizeBytes", "^[1-9][0-9]{0,19}$", "AION_RELEASE_ARTIFACT_INVALID"), "AION_RELEASE_ARTIFACT_INVALID");

        var workerProtocol = PositiveInt(payload, "workerProtocol");
        var serviceProtocol = PositiveInt(payload, "serviceProtocol");
        var client = payload.GetProperty("clientCompatibility");
        RequireFields(client, "minimumClientVersion", "maximumClientVersion", "minimumWorkerProtocol", "maximumWorkerProtocol",
            "minimumServiceProtocol", "maximumServiceProtocol", "authorizationProtocol");
        var minimumVersion = AionSemVersion.Parse(Text(client, "minimumClientVersion", "^[0-9A-Za-z.+-]{1,96}$", "AION_RELEASE_CLIENT_RANGE_INVALID"));
        var maximumVersion = AionSemVersion.Parse(Text(client, "maximumClientVersion", "^[0-9A-Za-z.+-]{1,96}$", "AION_RELEASE_CLIENT_RANGE_INVALID"));
        if (minimumVersion.CompareTo(maximumVersion) > 0) throw new Refusal("AION_RELEASE_CLIENT_RANGE_INVALID");
        var minimumWorker = PositiveInt(client, "minimumWorkerProtocol");
        var maximumWorker = PositiveInt(client, "maximumWorkerProtocol");
        var minimumService = PositiveInt(client, "minimumServiceProtocol");
        var maximumService = PositiveInt(client, "maximumServiceProtocol");
        if (minimumWorker > maximumWorker || minimumService > maximumService || workerProtocol < minimumWorker || workerProtocol > maximumWorker
            || serviceProtocol < minimumService || serviceProtocol > maximumService || PositiveInt(client, "authorizationProtocol") != Protocol)
            throw new Refusal("AION_RELEASE_PROTOCOL_MISMATCH");

        var migration = payload.GetProperty("migrationCompatibility");
        RequireFields(migration, "fromAuthorizationProtocol", "toAuthorizationProtocol", "fromWorkerProtocol", "toWorkerProtocol",
            "fromServiceProtocol", "toServiceProtocol", "fromDataSchema", "toDataSchema", "contractSha256", "strategy");
        foreach (var field in new[] { "fromAuthorizationProtocol", "toAuthorizationProtocol", "fromWorkerProtocol", "toWorkerProtocol",
            "fromServiceProtocol", "toServiceProtocol", "fromDataSchema", "toDataSchema" }) _ = PositiveInt(migration, field);
        if (PositiveInt(migration, "toAuthorizationProtocol") != Protocol || PositiveInt(migration, "toWorkerProtocol") != workerProtocol
            || PositiveInt(migration, "toServiceProtocol") != serviceProtocol
            || PositiveInt(migration, "fromDataSchema") >= PositiveInt(migration, "toDataSchema"))
            throw new Refusal("AION_RELEASE_MIGRATION_CONTRACT_INVALID");
        _ = Text(migration, "contractSha256", "^[a-f0-9]{64}$", "AION_RELEASE_MIGRATION_CONTRACT_INVALID");
        if (Text(migration, "strategy", "^(manual-bootstrap|dual-read-then-commit)$", "AION_RELEASE_MIGRATION_CONTRACT_INVALID") is not ("manual-bootstrap" or "dual-read-then-commit"))
            throw new Refusal("AION_RELEASE_MIGRATION_CONTRACT_INVALID");

        var signing = payload.GetProperty("signingKeyIdentity");
        RequireFields(signing, "keyId", "algorithm", "spkiSha256");
        if (Text(signing, "keyId", "^[A-Za-z0-9._-]{1,64}$", "AION_RELEASE_KEY_ID_INVALID") != keyId
            || Text(signing, "algorithm", "^[a-z0-9-]{1,64}$", "AION_RELEASE_KEY_ID_INVALID") != Algorithm
            || Text(signing, "spkiSha256", "^[a-f0-9]{64}$", "AION_RELEASE_KEY_ID_INVALID") != Convert.ToHexString(SHA256.HashData(spki)).ToLowerInvariant())
            throw new Refusal("AION_RELEASE_KEY_IDENTITY_MISMATCH");

        var issuedAt = Position(payload, "issuedAt");
        var expiresAt = Position(payload, "expiresAt");
        if (issuedAt > 253_402_300_799 || expiresAt > 253_402_300_799) throw new Refusal("AION_RELEASE_TIME_INVALID");
        if (expiresAt <= issuedAt || expiresAt - issuedAt > 31_536_000 || now < issuedAt || now >= expiresAt
            || issuedAt < key.NotBefore || expiresAt > key.ExpiresAt)
            throw new Refusal("AION_RELEASE_TIME_INVALID");
    }

    private static AionReleaseReceiptV3 Decode(JsonElement payload, string keyId, byte[] spki,
        byte[] payloadBytes, ReadOnlySpan<byte> envelopeBytes)
    {
        var release = payload.GetProperty("release");
        var artifact = payload.GetProperty("artifact");
        var client = payload.GetProperty("clientCompatibility");
        var migration = payload.GetProperty("migrationCompatibility");
        var releaseId = release.GetProperty("releaseId").GetString()!;
        var tag = release.GetProperty("tag").GetString()!;
        var version = release.GetProperty("version").GetString()!;
        var sequence = Position(release, "sequence");
        var sourceCommit = payload.GetProperty("sourceCommit").GetString()!;
        var artifactIdentity = new AionReleaseArtifactV3(artifact.GetProperty("name").GetString()!, artifact.GetProperty("sha256").GetString()!, Position(artifact, "sizeBytes"));
        var clientCompatibility = new AionClientCompatibilityV3(client.GetProperty("minimumClientVersion").GetString()!,
            client.GetProperty("maximumClientVersion").GetString()!, PositiveInt(client, "minimumWorkerProtocol"), PositiveInt(client, "maximumWorkerProtocol"),
            PositiveInt(client, "minimumServiceProtocol"), PositiveInt(client, "maximumServiceProtocol"), PositiveInt(client, "authorizationProtocol"));
        var migrationCompatibility = new AionMigrationCompatibilityV3(PositiveInt(migration, "fromAuthorizationProtocol"),
            PositiveInt(migration, "toAuthorizationProtocol"), PositiveInt(migration, "fromWorkerProtocol"), PositiveInt(migration, "toWorkerProtocol"),
            PositiveInt(migration, "fromServiceProtocol"), PositiveInt(migration, "toServiceProtocol"), PositiveInt(migration, "fromDataSchema"),
            PositiveInt(migration, "toDataSchema"), migration.GetProperty("contractSha256").GetString()!, migration.GetProperty("strategy").GetString()!);
        var workerProtocol = PositiveInt(payload, "workerProtocol");
        var serviceProtocol = PositiveInt(payload, "serviceProtocol");
        var identity = string.Join('\0', Repository, releaseId, tag, version, sequence.ToString(CultureInfo.InvariantCulture), sourceCommit,
            artifactIdentity.Sha256, workerProtocol.ToString(CultureInfo.InvariantCulture), serviceProtocol.ToString(CultureInfo.InvariantCulture), migrationCompatibility.ContractSha256);
        return new(keyId, releaseId, tag, version, sequence, sourceCommit, Repository, artifactIdentity, workerProtocol, serviceProtocol,
            clientCompatibility, migrationCompatibility, Position(payload, "issuedAt"), Position(payload, "expiresAt"),
            Convert.ToHexString(SHA256.HashData(spki)).ToLowerInvariant(), Convert.ToHexString(SHA256.HashData(payloadBytes)).ToLowerInvariant(),
            Convert.ToHexString(SHA256.HashData(envelopeBytes)).ToLowerInvariant(), Convert.ToHexString(SHA256.HashData(Wire.Utf8.GetBytes(identity))).ToLowerInvariant());
    }

    private static void RequireFields(JsonElement value, params string[] fields)
    {
        if (value.ValueKind != JsonValueKind.Object || value.EnumerateObject().Count() != fields.Length
            || fields.Any(field => !value.TryGetProperty(field, out _))) throw new Refusal("AION_RELEASE_SCHEMA_INVALID");
    }
    private static string Text(JsonElement value, string field, string pattern, string refusal)
    {
        if (!value.TryGetProperty(field, out var item) || item.ValueKind != JsonValueKind.String) throw new Refusal(refusal);
        var result = item.GetString()!;
        if (!Regex.IsMatch(result, pattern, RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100))) throw new Refusal(refusal);
        return result;
    }
    private static int PositiveInt(JsonElement value, string field)
    {
        if (!value.TryGetProperty(field, out var item) || item.ValueKind != JsonValueKind.Number || !item.TryGetInt32(out var number) || number < 1)
            throw new Refusal("AION_RELEASE_PROTOCOL_MISMATCH");
        return number;
    }
    private static ulong Position(JsonElement value, string field) => PositivePosition(value.GetProperty(field).GetString()!, "AION_RELEASE_POSITION_INVALID");
    private static ulong PositivePosition(string value, string reason)
    {
        try { var parsed = Wire.Decimal(value); return parsed > 0 ? parsed : throw new Refusal(reason); }
        catch (Refusal) { throw new Refusal(reason); }
    }
    private static void EnsureSchemaPinned()
    {
        var bytes = ReleaseJson.Resource("update-release-authorization-v3.schema.json");
        if (Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant() != SchemaSha256)
            throw new Refusal("AION_RELEASE_AUTHORIZATION_SCHEMA_DIGEST_MISMATCH");
    }

    internal static string? SchemaUnavailableReason()
    {
        try { EnsureSchemaPinned(); return null; }
        catch (Refusal error) { return error.Reason; }
        catch { return "AION_RELEASE_AUTHORIZATION_SCHEMA_UNAVAILABLE"; }
    }
    private static byte[] CanonicalBase64(string value)
    {
        byte[] decoded;
        try { decoded = Convert.FromBase64String(value); }
        catch (FormatException) { throw new Refusal("AION_RELEASE_ENVELOPE_INVALID"); }
        if (Convert.ToBase64String(decoded) != value) throw new Refusal("AION_RELEASE_ENVELOPE_INVALID");
        return decoded;
    }
}

internal readonly record struct AionSemVersion(ulong Major, ulong Minor, ulong Patch, string[]? Prerelease) : IComparable<AionSemVersion>
{
    private static readonly Regex Pattern = new("\\A(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9][0-9]*|[A-Za-z-][0-9A-Za-z-]*))*))?\\z", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));
    internal static AionSemVersion Parse(string value)
    {
        var match = Pattern.Match(value);
        if (!match.Success || !ulong.TryParse(match.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var major)
            || !ulong.TryParse(match.Groups[2].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var minor)
            || !ulong.TryParse(match.Groups[3].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var patch))
            throw new Refusal("AION_RELEASE_VERSION_INVALID");
        return new(major, minor, patch, match.Groups[4].Success ? match.Groups[4].Value.Split('.') : null);
    }
    public int CompareTo(AionSemVersion other)
    {
        var core = Major.CompareTo(other.Major); if (core != 0) return core;
        core = Minor.CompareTo(other.Minor); if (core != 0) return core;
        core = Patch.CompareTo(other.Patch); if (core != 0) return core;
        if (Prerelease is null || other.Prerelease is null) return Prerelease is null ? other.Prerelease is null ? 0 : 1 : -1;
        for (var index = 0; index < Math.Min(Prerelease.Length, other.Prerelease.Length); index++)
        {
            var left = Prerelease[index]; var right = other.Prerelease[index];
            var leftNumeric = left.All(char.IsAsciiDigit);
            var rightNumeric = right.All(char.IsAsciiDigit);
            var result = leftNumeric && rightNumeric
                ? left.Length != right.Length ? left.Length.CompareTo(right.Length) : StringComparer.Ordinal.Compare(left, right)
                : leftNumeric ? -1 : rightNumeric ? 1 : StringComparer.Ordinal.Compare(left, right);
            if (result != 0) return result;
        }
        return Prerelease.Length.CompareTo(other.Prerelease.Length);
    }
}
