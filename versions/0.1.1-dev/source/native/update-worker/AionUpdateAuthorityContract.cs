namespace Lnwjud.UpdateWorker;

internal static class AionUpdateAuthorityContract
{
    internal const string Repository = "https://github.com/kobv99/AION-MCP-Gateway";
    internal const int BridgeProtocol = 1;
    internal const int WorkerProtocol = 1;
    internal const int ServiceProtocol = 3;
    internal const int AuthorizationProtocolV2 = 2;
    internal const int AuthorizationProtocolV3 = 3;
    private const string AionProduct = "aion-mcp-gateway";

    internal static string? UnavailableReason(ReleaseTrustPolicy policy)
    {
        if (policy.Sources.Count == 0) return "AION_RELEASE_SOURCE_AUTHORITY_UNENROLLED";
        if (!policy.Sources.Any(source => StringComparer.Ordinal.Equals(source.Repository, Repository)))
            return "AION_RELEASE_SOURCE_IDENTITY_MISMATCH";
        if (!policy.Configured) return "AION_RELEASE_TRUST_INCOMPLETE";

        try
        {
            var release = ReleaseSchema.AuthorizationV2();
            if (release.StringConstant("release", "product") != AionProduct
                || release.StringConstant("source", "repository") != Repository)
                return "AION_RELEASE_PROTOCOL_MIGRATION_REQUIRED";
        }
        catch (Refusal)
        {
            return "AION_RELEASE_PROTOCOL_MIGRATION_REQUIRED";
        }

        return null;
    }

    internal static void Require(ReleaseTrustPolicy policy)
    {
        if (UnavailableReason(policy) is { } reason) throw new Refusal(reason);
    }

    internal static string? SourceAuthorityReason(IEnumerable<string> repositories)
    {
        var values = repositories.ToArray();
        if (values.Length == 0) return "AION_RELEASE_SOURCE_AUTHORITY_UNENROLLED";
        if (!values.Contains(Repository, StringComparer.Ordinal)) return "AION_RELEASE_SOURCE_IDENTITY_MISMATCH";
        return null;
    }
}
