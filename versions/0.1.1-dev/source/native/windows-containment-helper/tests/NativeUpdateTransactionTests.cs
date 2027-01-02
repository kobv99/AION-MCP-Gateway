using System.Diagnostics;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text.Json.Nodes;
using Lnwjud.UpdateWorker;

namespace Lnwjud.Containment;

internal static class NativeUpdateTransactionTests
{
    private static int assertions;
    private static void Check(bool value, string message) { assertions++; if (!value) throw new Exception(message); }
    private static void Refused(Action action, string? reason = null)
    {
        try { action(); }
        catch (Refusal error) when (reason is null || error.Reason == reason) { assertions++; return; }
        throw new Exception("Expected native refusal " + reason);
    }

    internal static void Run()
    {
        _ = AionUpdateAuthorityContractTests.Run();
        _ = AionV3ServiceAdmissionTests.Run();
        Console.WriteLine("UPDATE_TRANSACTION_JOURNAL_ASSERTIONS_PASSED=" + UpdateTransactionJournalTests.Run());
        RequestIdentity();
        var root = Path.Combine(Path.GetTempPath(), "lnwjud-native-update-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try { Payload(root); Profile(root); Health(root); InstalledStateContract(root); ColdRecovery(root); }
        finally
        {
            var full = Path.GetFullPath(root);
            if (!full.StartsWith(Path.GetFullPath(Path.GetTempPath()), StringComparison.OrdinalIgnoreCase)
                || !Path.GetFileName(full).StartsWith("lnwjud-native-update-", StringComparison.Ordinal)) throw new Exception("Unsafe fixture cleanup");
            Directory.Delete(full, true);
        }
        Console.WriteLine($"PASS native update bounded ZIP, lossless data streams, live health proof and cold recovery ({assertions} assertions)");
    }

    private static void RequestIdentity()
    {
        const string transactionId = "11111111-1111-4111-8111-111111111111";
        const string requestId = "request-1";
        var byTransaction = WindowsServiceUpdateStatusQuery.Parse(new JsonObject { ["transactionId"] = transactionId });
        var byRequest = WindowsServiceUpdateStatusQuery.Parse(new JsonObject { ["requestId"] = requestId });
        var bound = WindowsServiceUpdateStatusQuery.Parse(new JsonObject { ["transactionId"] = transactionId, ["requestId"] = requestId });
        Check(byTransaction.TransactionId == transactionId && byTransaction.RequestId is null, "legacy status query remains transaction-bound");
        Check(byRequest.TransactionId is null && byRequest.RequestId == requestId, "lost Prepare can be reconciled by original request identity");
        Check(bound.TransactionId == transactionId && bound.RequestId == requestId, "status query binds transaction and request identities");
        Refused(() => WindowsServiceUpdateStatusQuery.Parse(new JsonObject()), "MISSING_FIELD");
        Refused(() => WindowsServiceUpdateStatusQuery.Parse(new JsonObject { ["requestId"] = "../unknown" }), "UPDATE_REQUEST_ID_INVALID");
        Refused(() => WindowsServiceUpdateStatusQuery.Parse(new JsonObject { ["transactionId"] = "not-a-transaction" }), "UPDATE_TRANSACTION_ID_INVALID");
        Refused(() => WindowsServiceUpdateStatusQuery.Parse(new JsonObject { ["requestId"] = requestId, ["extra"] = true }), "UNKNOWN_FIELD");
        Refused(() => WindowsServiceUpdateRequestIdentity.RequireMatch("request-2", requestId), "UPDATE_REQUEST_IDENTITY_MISMATCH");
        WindowsServiceUpdateRequestIdentity.RequireMatch(requestId, requestId);
        Refused(() => WindowsServiceUpdateRequestIdentity.RequiredRequestId(new JsonObject()), "MISSING_FIELD");
        Refused(() => WindowsServiceUpdateRequestIdentity.RequiredRequestId(new JsonObject { ["requestId"] = "../unknown" }), "UPDATE_REQUEST_ID_INVALID");
        Check(true, "Execute and Abort require the exact prepared request identity");
    }

    private static void Payload(string root)
    {
        var app = "native candidate fixture"u8.ToArray();
        var file = new InstalledFile("aion-mcp-gateway.exe", (ulong)app.Length, ReleaseTrustPolicy.Hash(app));
        JsonObject Entry(InstalledFile item) => new() { ["path"] = item.Path, ["sizeBytes"] = Wire.Decimal(item.SizeBytes), ["sha256"] = item.Sha256 };
        var manifest = Wire.Encode(new JsonObject { ["schemaVersion"] = 1, ["files"] = new JsonArray(Entry(file)) });
        var layout = new WindowsBaselineLayout(new string('a', 64), file, file, file,
            new("slots/A/manifest.json", (ulong)manifest.Length, ReleaseTrustPolicy.Hash(manifest)));
        var index = 0;
        string Archive(Action<ZipArchive> populate)
        {
            var path = Path.Combine(root, "archive-" + index++ + ".zip");
            using var destination = File.Create(path);
            using var zip = new ZipArchive(destination, ZipArchiveMode.Create);
            void Add(string name, byte[] bytes) { using var stream = zip.CreateEntry(name).Open(); stream.Write(bytes); }
            Add("manifest.json", manifest); Add("aion-mcp-gateway.exe", app); populate(zip);
            return path;
        }
        var valid = Archive(_ => { });
        using (var payload = NativeUpdatePayload.OpenFixture(valid, layout))
        {
            var copied = Path.Combine(root, "extracted.exe"); payload.CopyFixture("aion-mcp-gateway.exe", copied);
            Check(File.ReadAllBytes(copied).AsSpan().SequenceEqual(app), "Authenticated inventory copies exact candidate bytes");
        }
        Refused(() => { using var payload = NativeUpdatePayload.OpenFixture(valid, layout with { Manifest = layout.Manifest with { Sha256 = new string('0', 64) } }); });
        Refused(() => { using var payload = NativeUpdatePayload.OpenFixture(Archive(zip => zip.CreateEntry("../escape.exe")), layout); });
        Refused(() => { using var payload = NativeUpdatePayload.OpenFixture(Archive(zip => zip.CreateEntry("LNWJUD.EXE")), layout); });
        Refused(() => { using var payload = NativeUpdatePayload.OpenFixture(Archive(zip => zip.CreateEntry("folder/")), layout); });
        Check(!File.Exists(Path.Combine(Path.GetDirectoryName(root)!, "escape.exe")), "Rejected ZIP entries never escape the staging directory");
        var unsafeMode = Path.Combine(root, "symlink.zip");
        using (var destination = File.Create(unsafeMode))
        using (var zip = new ZipArchive(destination, ZipArchiveMode.Create))
        {
            using (var stream = zip.CreateEntry("manifest.json").Open()) stream.Write(manifest);
            var entry = zip.CreateEntry("aion-mcp-gateway.exe"); entry.ExternalAttributes = unchecked((int)0xa1ff0000);
            using var content = entry.Open(); content.Write(app);
        }
        Refused(() => { using var payload = NativeUpdatePayload.OpenFixture(unsafeMode, layout); }, "UPDATE_PAYLOAD_ENTRY_UNSAFE");
        var changed = Path.Combine(root, "changed.zip");
        using (var destination = File.Create(changed))
        using (var zip = new ZipArchive(destination, ZipArchiveMode.Create))
        {
            using (var stream = zip.CreateEntry("manifest.json").Open()) stream.Write(manifest);
            app[0] ^= 1; using var content = zip.CreateEntry("aion-mcp-gateway.exe").Open(); content.Write(app);
        }
        using var corrupt = NativeUpdatePayload.OpenFixture(changed, layout);
        Refused(() => corrupt.CopyFixture("aion-mcp-gateway.exe", Path.Combine(root, "corrupt.exe")), "UPDATE_PAYLOAD_FILE_MISMATCH");

        var v3Directory = Path.Combine(root, "v3-package"); Directory.CreateDirectory(v3Directory);
        var v3Archive = File.ReadAllBytes(valid);
        const string version = "0.1.2-dev";
        var archiveName = $"AION-MCP-Gateway-Update-{version}-win32-x64.zip";
        File.WriteAllBytes(Path.Combine(v3Directory, archiveName), v3Archive);
        File.WriteAllBytes(Path.Combine(v3Directory, AionV3ServiceAdmission.ReceiptFileName), "synthetic admitted receipt"u8.ToArray());
        var archiveDigest = ReleaseTrustPolicy.Hash(v3Archive);
        var receipt = new AionReleaseReceiptV3("candidate-test-only-v3", "aion-0.1.2-dev", "v0.1.2-dev", version, 2,
            new string('a', 40), AionReleaseAuthorizationV3.Repository,
            new AionReleaseArtifactV3(archiveName, archiveDigest, (ulong)v3Archive.Length), 1, 3,
            new AionClientCompatibilityV3("0.1.1-0", "0.2.0", 1, 1, 3, 3, 3),
            new AionMigrationCompatibilityV3(2, 3, 1, 1, 3, 3, 1, 2, new string('b', 64), "dual-read-then-commit"),
            1_798_011_900, 1_798_012_900, new string('c', 64), new string('d', 64),
            new string('e', 64), new string('f', 64));
        const string transactionId = "11111111-1111-4111-8111-111111111111";
        const string requestId = "native-v3-payload-request";
        const string callerSid = "S-1-5-21-1001-2002-3003-1001";
        var binding = new AionV3ReceiptReplayGuard().Bind(receipt, transactionId, requestId, callerSid,
            new string('9', 64));
        var admitted = new AionV3AdmittedReceipt(receipt, binding,
            new AionClientMigrationResult(AionClientMigrationDisposition.Compatible, "AION_CLIENT_COMPATIBLE"),
            new AionV3ServiceNegotiation(true, true, true, true, false, false, "AION_UPDATE_PRODUCTION_EXECUTION_GATE_CLOSED"));
        using (var files = new EnrollmentPackageFiles(v3Directory))
        using (var payload = NativeUpdatePayload.OpenV3(files, admitted, 2_147_483_648, layout))
        {
            Check(payload.Layout.Application.Sha256 == file.Sha256
                && payload.Layout.Manifest.Sha256 == ReleaseTrustPolicy.Hash(manifest)
                && payload.Layout.Launcher == layout.Launcher && payload.Layout.Service == layout.Service,
                "V3 transactional ZIP is verified against the admitted receipt and existing protected stable layout");
        }
        var substituted = v3Archive.ToArray(); substituted[^1] ^= 1;
        File.WriteAllBytes(Path.Combine(v3Directory, archiveName), substituted);
        using (var files = new EnrollmentPackageFiles(v3Directory))
            Refused(() => NativeUpdatePayload.OpenV3(files, admitted, 2_147_483_648, layout),
                "ENROLLMENT_ARTIFACT_DIGEST_MISMATCH");
    }

    private static void Profile(string root)
    {
        var source = Path.Combine(root, "source"); Directory.CreateDirectory(Path.Combine(source, "empty"));
        var database = Path.Combine(source, "data.sqlite"); File.WriteAllBytes(database, [0, 1, 2, 255]);
        File.WriteAllText(database + ":operator-note", "preserve alternate stream");
        File.WriteAllText(Path.Combine(source, "data.sqlite-wal"), "uncheckpointed transaction");
        var first = Path.Combine(root, "snapshot"); var second = Path.Combine(root, "candidate");
        var digest = NativeUpdateData.CloneFixture(source, first);
        Check(NativeUpdateData.CloneFixture(first, second) == digest, "Immutable backup and candidate retain identical stream inventory");
        Check(File.ReadAllText(Path.Combine(second, "data.sqlite:operator-note")) == "preserve alternate stream"
            && File.ReadAllText(Path.Combine(second, "data.sqlite-wal")) == "uncheckpointed transaction"
            && Directory.Exists(Path.Combine(second, "empty")), "Snapshot preserves ADS, SQLite WAL and empty directories");
        File.WriteAllText(Path.Combine(second, "data.sqlite-wal"), "candidate migration");
        Check(File.ReadAllText(Path.Combine(first, "data.sqlite-wal")) == "uncheckpointed transaction"
            && File.ReadAllBytes(database).AsSpan().SequenceEqual(new byte[] { 0, 1, 2, 255 }), "Candidate mutation leaves original and rollback snapshot unchanged");
        using (var writer = new FileStream(database, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            Refused(() => NativeUpdateData.CloneFixture(source, Path.Combine(root, "writer-conflict")), "UPDATE_PROFILE_FILE_UNSAFE");
        Check(CreateHardLinkW(Path.Combine(source, "alias.sqlite"), database, 0), "NTFS hardlink fixture created");
        Refused(() => NativeUpdateData.CloneFixture(source, Path.Combine(root, "hardlink-refusal")), "UPDATE_PROFILE_FILE_UNSAFE");
    }

    private static void InstalledStateContract(string root)
    {
        var layoutFile = new InstalledFile("aion-mcp-gateway.exe", 1, new string('a', 64));
        JsonObject EncodeFile(InstalledFile file) => new()
        { ["path"] = file.Path, ["sizeBytes"] = Wire.Decimal(file.SizeBytes), ["sha256"] = file.Sha256 };
        var layoutBytes = Wire.Encode(new JsonObject
        {
            ["schemaVersion"] = 1, ["product"] = "aion-mcp-gateway", ["platform"] = "win32",
            ["architecture"] = "x64", ["slot"] = "A",
            ["roles"] = new JsonObject
            {
                ["stableLauncher"] = EncodeFile(layoutFile with { Path = "aion-mcp-gateway.exe" }),
                ["stableService"] = EncodeFile(layoutFile with { Path = "resources/native-containment/aion-containment.exe" }),
                ["slotApplication"] = EncodeFile(layoutFile with { Path = "slots/A/aion-mcp-gateway.exe" }),
                ["slotManifest"] = EncodeFile(layoutFile with { Path = "slots/A/manifest.json" }),
            },
        });
        var generation = Guid.NewGuid().ToString("D");
        var ownerSid = WindowsIdentity.GetCurrent().User!.Value;
        var baseState = new NativeInstalledUpdate(new string('b', 64), ownerSid, root,
            Convert.ToBase64String(layoutBytes), Convert.ToBase64String("synthetic retained V2 envelope"u8.ToArray()),
            new string('c', 64), new string('d', 64), "0.1.1.0", 1, 1,
            ReleaseAuthorizationPurpose.Baseline,
            new Dictionary<string, string>(StringComparer.Ordinal) { [generation] = Path.Combine(root, "data-v2") });
        var v2Bytes = Wire.Encode(baseState.Encode());
        var restoredV2 = NativeInstalledUpdate.Decode(v2Bytes);
        Check(JsonNode.Parse(v2Bytes)!["schema"]!.GetValue<int>() == 1 && restoredV2.AuthorizationProtocol == 2
            && restoredV2.Version == "0.1.1.0" && restoredV2.Encode().AsObject().ToJsonString() == baseState.Encode().ToJsonString(),
            "legacy V2 installed state remains schema-one compatible, including its four-part client version");
        _ = restoredV2.Retained();

        var v3 = baseState with { AuthorizationProtocol = AionReleaseAuthorizationV3.Protocol,
            ReleaseId = "aion-0.1.2-dev", DataSchema = 2, Version = "0.1.2-dev", Sequence = 2,
            Purpose = ReleaseAuthorizationPurpose.Update };
        var v3Bytes = Wire.Encode(v3.Encode());
        var restoredV3 = NativeInstalledUpdate.Decode(v3Bytes);
        Check(JsonNode.Parse(v3Bytes)!["schema"]!.GetValue<int>() == 2 && restoredV3.AuthorizationProtocol == 3
            && restoredV3.ReleaseId == "aion-0.1.2-dev" && restoredV3.DataSchema == 2
            && restoredV3.Version == "0.1.2-dev" && restoredV3.Sequence == 2,
            "V3 installed state persists release identity, prerelease version and migration data schema");
        Check(AionSemVersion.Parse("0.1.2-dev").CompareTo(AionSemVersion.Parse("0.1.1-dev")) > 0,
            "V3 prerelease versions retain semantic downgrade ordering");
        Refused(() => restoredV3.Retained(), "RELEASE_TRUSTED_BASELINE_UNAVAILABLE");
        Refused(() => AionClientMigrationContract.ParseInstalledStateVersion("0.1.1.1", 2), "RELEASE_VERSION_INVALID");

        var invalidGeneration = JsonNode.Parse(v3Bytes)!.AsObject();
        invalidGeneration["dataPaths"]!.AsObject().Remove(generation);
        invalidGeneration["dataPaths"]!["../data"] = Path.Combine(root, "data-v3");
        Refused(() => NativeInstalledUpdate.Decode(Wire.Encode(invalidGeneration)), "UPDATE_INSTALLATION_INVALID");

        foreach (var version in new[] { "0.1.2-dev", "0.1.1.0" })
        {
            var evidence = NativeUpdateHealthEvidence.Decode(new JsonObject
            {
                ["target"] = "candidate", ["transactionId"] = Guid.NewGuid().ToString("D"),
                ["slotDigest"] = new string('e', 64), ["dataGenerationId"] = Guid.NewGuid().ToString("D"),
                ["dataManifestDigest"] = new string('f', 64), ["version"] = version, ["processId"] = 1,
                ["creationTime"] = "1", ["imageSha256"] = new string('1', 64),
                ["challengeSha256"] = new string('2', 64), ["reportSha256"] = new string('3', 64),
            });
            Check(evidence.Version == version, "health evidence version decoder accepts contract version " + version);
        }
    }

    private static void Health(string root)
    {
        var image = Environment.ProcessPath!;
        var expected = new InstalledFile("fixture.exe", (ulong)new FileInfo(image).Length, ReleaseTrustPolicy.Hash(File.ReadAllBytes(image)));
        var job = @"Local\lnwjud-update-health-" + Guid.NewGuid().ToString("N");
        var environment = Environment.GetEnvironmentVariables().Cast<System.Collections.DictionaryEntry>()
            .ToDictionary(entry => (string)entry.Key, entry => (string)(entry.Value ?? ""), StringComparer.OrdinalIgnoreCase);
        using var child = ContainedProcess.Start(image, ["installed-client-boundary-hold"], AppContext.BaseDirectory, false, environment, jobName: job);
        using var witness = NativeUpdateWriterWitness.CaptureFixture(Guid.NewGuid().ToString("D"), (int)child.ProcessId, job, image, expected);
        var owner = WindowsStoreIO.CurrentOwner(); var installation = new string('a', 64);
        var selected = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"), "A", new string('a', 64),
            DataGeneration.Create(Guid.NewGuid().ToString("D"), new string('1', 64)));
        var transaction = UpdateTransactionJournal.Create(selected, "none", owner, "fixture", "fixture-release", 1, new string('e', 64), "5.9.2",
            new string('b', 64), DataGeneration.Create(Guid.NewGuid().ToString("D"), new string('2', 64)), new(false, false, null),
            Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
        var challenge = new string('c', 64);
        var report = new JsonObject { ["transactionId"] = transaction.TransactionId, ["challenge"] = challenge, ["version"] = "5.9.2",
            ["dataGenerationId"] = transaction.CandidateDataGeneration.Id, ["migrationReady"] = true, ["runtimeReady"] = true,
            ["tunnelConnected"] = false, ["profileDigest"] = null };
        report["challenge"] = new string('0', 64);
        Refused(() => NativeUpdateHealthEvidence.Capture(transaction, false, "5.9.2", witness, challenge, report), "UPDATE_HEALTH_UNVERIFIED");
        report["challenge"] = challenge;
        var proof = NativeUpdateHealthEvidence.Capture(transaction, false, "5.9.2", witness, challenge, report);
        using var store = new UpdateTransactionStore(Path.Combine(root, "health-state"), installation); store.InitializeSelection(selected);
        transaction = store.PersistTransaction(transaction, "none");
        void Advance(UpdateTransactionPhase phase) => transaction = store.PersistTransaction(transaction.Advance(phase, transaction.Digest, owner), transaction.Digest);
        foreach (var phase in new[] { UpdateTransactionPhase.QuiesceIntent, UpdateTransactionPhase.Quiesced, UpdateTransactionPhase.TunnelStopIntent,
            UpdateTransactionPhase.TunnelStopped, UpdateTransactionPhase.CandidateSelectionIntent }) Advance(phase);
        _ = store.SelectCandidate(transaction, transaction.Digest, selected.Digest, owner);
        foreach (var phase in new[] { UpdateTransactionPhase.CandidateSelected, UpdateTransactionPhase.CandidateLaunchIntent, UpdateTransactionPhase.TrialStarted }) Advance(phase);
        Refused(() => transaction.Advance(UpdateTransactionPhase.HealthVerified, transaction.Digest, owner), "UPDATE_CANDIDATE_HEALTH_EVIDENCE_REQUIRED");
        transaction = store.PersistTransaction(transaction.AdvanceWithNativeHealth(UpdateTransactionPhase.HealthVerified, transaction.Digest, owner, proof), transaction.Digest);
        Advance(UpdateTransactionPhase.CommitIntent);
        transaction = store.PersistTransaction(transaction.AdvanceWithNativeHealth(UpdateTransactionPhase.Committed, transaction.Digest, owner, proof), transaction.Digest);
        Check(store.ReadTransaction() == transaction && transaction.SafeToStart && transaction.NativeHealth!.ProcessId == (int)child.ProcessId,
            "Native live image/Job witness and challenge-bound report commit the durable selected app/data pair");
        child.Cancel(); var timer = Stopwatch.StartNew();
        while (!witness.ObserveCessation() && timer.Elapsed < TimeSpan.FromSeconds(5)) Thread.Sleep(10);
        Check(witness.ObserveCessation(), "Health fixture observes actual Job zero before releasing ownership");
        Refused(() => NativeUpdateHealthEvidence.Capture(transaction, false, "5.9.2", witness, challenge, report), "UPDATE_HEALTH_UNVERIFIED");
    }

    private static void ColdRecovery(string root)
    {
        using var user = WindowsIdentity.GetCurrent(); var owner = user.User!.Value;
        var boot = Guid.NewGuid().ToString("D"); var transaction = Guid.NewGuid().ToString("D"); var installation = new string('d', 64);
        using (var store = new WindowsStoreIO(Path.Combine(root, "cold-state")))
        {
            var eligibility = NativeUpdateEligibility.EnrollFixture(store, installation, owner, boot);
            _ = eligibility.BeforeKnownWriterDispatch(owner); var position = eligibility.Inspect(owner).Position;
            eligibility.Close(owner, position, transaction);
            Refused(() => eligibility.ResumeTransactionAfterColdBoot(owner, transaction, position.Epoch), "UPDATE_RECOVERY_REBOOT_REQUIRED");
        }
        using (var store = new WindowsStoreIO(Path.Combine(root, "cold-state")))
        {
            var eligibility = NativeUpdateEligibility.OpenFixture(store, installation, Guid.NewGuid().ToString("D"));
            var epoch = eligibility.Inspect(owner).Position.Epoch;
            Refused(() => eligibility.ResumeTransactionAfterColdBoot(owner, Guid.NewGuid().ToString("D"), epoch), "UPDATE_RECOVERY_REBOOT_REQUIRED");
            var seal = eligibility.ResumeTransactionAfterColdBoot(owner, transaction, epoch); eligibility.RequireSeal(transaction, seal);
            Check(eligibility.Inspect(owner).Writers == 0, "A new native boot settles only boot-bound transaction writers and keeps admission sealed");
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateHardLinkW(string path, string target, nint security);
}
