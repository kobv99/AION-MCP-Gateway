using System.Text.Json.Nodes;
using Lnwjud.UpdateWorker;

internal static class AionUpdateAuthorityContractTests
{
    private static int assertions;
    private static void Check(bool value, string message)
    {
        assertions++;
        if (!value) throw new Exception(message);
    }

    internal static int Run()
    {
        assertions = 0;
        var embedded = ReleaseTrustPolicy.Embedded();
        Check(embedded.Roots.Single(root => root.KeyId == "aion-update-release-2026-12").Spki.Length > 0,
            "embedded AION release public root remains present");
        Check(!embedded.Configured && embedded.Sources.Count == 0,
            "empty production source authority list keeps release trust unavailable");
        Check(AionUpdateAuthorityContract.UnavailableReason(embedded) == "AION_RELEASE_SOURCE_AUTHORITY_UNENROLLED",
            "production capability refuses before an AION source authority is enrolled");
        var refusal = "";
        try { AionUpdateAuthorityContract.Require(embedded); }
        catch (Refusal error) { refusal = error.Reason; }
        Check(refusal == "AION_RELEASE_SOURCE_AUTHORITY_UNENROLLED",
            "transaction entry points refuse when the embedded policy has no enrolled AION source authority");
        Check(AionUpdateAuthorityContract.SourceAuthorityReason([]) == "AION_RELEASE_SOURCE_AUTHORITY_UNENROLLED",
            "empty source authority list is distinguished from a wrong source");
        Check(AionUpdateAuthorityContract.SourceAuthorityReason(["https://github.com/engasnm111/lnwjud"])
            == "AION_RELEASE_SOURCE_IDENTITY_MISMATCH", "legacy repository cannot authorize an AION transaction");
        Check(AionUpdateAuthorityContract.SourceAuthorityReason([AionUpdateAuthorityContract.Repository]) is null,
            "AION source repository identity is exact");

        using var fixture = new ReleaseMetadataTests.Fixture(authorityRepository: AionUpdateAuthorityContract.Repository);
        var aion = ReleaseTrustPolicy.Parse(Wire.Encode(fixture.Policy));
        Check(aion.Configured && aion.Sources.Single().Repository == AionUpdateAuthorityContract.Repository,
            "AION source policy can be parsed without changing the embedded trust root");
        Check(AionUpdateAuthorityContract.UnavailableReason(aion) == "AION_RELEASE_PROTOCOL_MIGRATION_REQUIRED",
            "legacy pinned V2 product/source schema cannot advertise AION transactional readiness");

        var legacyPolicyJson = (JsonObject)fixture.Policy.DeepClone();
        var legacy = legacyPolicyJson["authorities"]![0]!;
        const string legacyRepository = "https://github.com/engasnm111/lnwjud";
        legacy["repository"] = legacyRepository;
        legacy["builderWorkflowUri"] = legacyRepository + "/.github/workflows/trusted.yml@" + new string('a', 40);
        legacy["buildConfigUri"] = legacyRepository + "/.github/workflows/ci.yml@refs/heads/main";
        var legacyPolicy = ReleaseTrustPolicy.Parse(Wire.Encode(legacyPolicyJson));
        Check(AionUpdateAuthorityContract.UnavailableReason(legacyPolicy) == "AION_RELEASE_SOURCE_IDENTITY_MISMATCH",
            "legacy compatibility source remains parseable but cannot authorize AION updates");

        var v2 = ReleaseSchema.AuthorizationV2();
        Check(v2.StringConstant("release", "product") == "lnwjud"
            && v2.StringConstant("source", "repository") == legacyRepository,
            "the V2 compatibility schema remains digest-pinned and unchanged");
        Console.WriteLine($"AION_UPDATE_AUTHORITY_ASSERTIONS_PASSED={assertions}");
        return assertions;
    }
}
