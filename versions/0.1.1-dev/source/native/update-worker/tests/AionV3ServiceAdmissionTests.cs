using System.Security.Cryptography;
using System.Diagnostics;
using System.Runtime.Versioning;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
#if NATIVE_CONTAINMENT_TESTS
using Lnwjud.Containment;
#endif
using Lnwjud.UpdateWorker;
#if NATIVE_CONTAINMENT_TESTS
using System.Security.AccessControl;
using System.Security.Principal;
#endif

[SupportedOSPlatform("windows")]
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

    /// <summary>Fixed, typed child-process adapter used only by the isolated Native test harness.</summary>
    private sealed class NodeStorageMigrationBoundary(string testRoot) : IAionV3StorageMigrationExecutionBoundary
    {
        private readonly string workerPath = ResolveWorkerPath();
        internal int ExecuteCalls { get; private set; }
        internal int ReconcileCalls { get; private set; }
        internal int LastWorkerProcessId { get; private set; }
        internal int WorkerProcessStartCount { get; private set; }
        internal int LastWorkerProcessStartOrdinal { get; private set; }
        internal int ExecuteWorkerProcessId { get; private set; }
        internal int ExecuteWorkerProcessStartOrdinal { get; private set; }
        internal int ReconcileWorkerProcessId { get; private set; }
        internal int ReconcileWorkerProcessStartOrdinal { get; private set; }
        internal bool LoseNextExecuteResponse { get; set; }
        internal string? LastFailureCode { get; private set; }
        internal string WorkerSha256 { get; } = HashWorker(ResolveWorkerPath());

        public AionV3StorageMigrationCapabilities Capabilities()
        {
            var response = Invoke(new JsonObject
            {
                ["protocol"] = 1, ["command"] = "describe", ["testRoot"] = testRoot,
            });
            var ids = response["applicationMigrationIds"] as JsonArray ?? throw new Refusal("AION_TEST_STORAGE_WORKER_CONTRACT_INVALID");
            return new AionV3StorageMigrationCapabilities(
                Text(response, "executorIdentity"), Text(response, "applicationMigrationRegistrySha256"),
                ids.Select(item => item?.GetValue<string>() ?? throw new Refusal("AION_TEST_STORAGE_WORKER_CONTRACT_INVALID")).ToArray());
        }

        internal void SeedSyntheticV1(string databasePath)
        {
            _ = Invoke(new JsonObject
            {
                ["protocol"] = 1, ["command"] = "seed-synthetic-v1", ["testRoot"] = testRoot,
                ["databasePath"] = databasePath,
            });
        }

        internal JsonObject InspectSyntheticDatabase(string databasePath)
            => Invoke(new JsonObject
            {
                ["protocol"] = 1, ["command"] = "inspect-test-generation", ["testRoot"] = testRoot,
                ["databasePath"] = databasePath,
            });

        internal string AcquireSyntheticWriteFence(string databasePath, string transactionId)
        {
            var response = Invoke(new JsonObject
            {
                ["protocol"] = 1, ["command"] = "acquire-synthetic-write-fence", ["testRoot"] = testRoot,
                ["databasePath"] = databasePath, ["transactionId"] = transactionId,
            });
            return Text(response, "evidenceSha256");
        }

        internal void WriteSyntheticSetting(string databasePath, string key, string value)
        {
            _ = Invoke(new JsonObject
            {
                ["protocol"] = 1, ["command"] = "write-synthetic-setting", ["testRoot"] = testRoot,
                ["databasePath"] = databasePath, ["key"] = key, ["value"] = value,
            });
        }
        internal string ProbeTestRootMismatch()
            => Probe(new JsonObject
            {
                ["protocol"] = 1, ["command"] = "describe",
                ["testRoot"] = Path.Combine(testRoot, "substituted-root"),
            });

        internal string ProbeUnauthorizedPath()
            => Probe(new JsonObject
            {
                ["protocol"] = 1, ["command"] = "inspect-test-generation", ["testRoot"] = testRoot,
                ["databasePath"] = Path.GetFullPath(Path.Combine(testRoot, "..", "outside", "data.sqlite")),
            });

        internal string ProbeUnsupportedCommand()
            => Probe(new JsonObject
            {
                ["protocol"] = 1, ["command"] = "execute-arbitrary-command", ["testRoot"] = testRoot,
            });

        internal string ProbeWorkerDigestMismatch()
        {
            var previousDigest = Environment.GetEnvironmentVariable("AION_STORAGE_MIGRATION_WORKER_SHA256");
            try
            {
                Environment.SetEnvironmentVariable("AION_STORAGE_MIGRATION_WORKER_SHA256", new string('0', 64));
                return Probe(new JsonObject
                {
                    ["protocol"] = 1, ["command"] = "describe", ["testRoot"] = testRoot,
                });
            }
            finally
            {
                Environment.SetEnvironmentVariable("AION_STORAGE_MIGRATION_WORKER_SHA256", previousDigest);
            }
        }

        private string Probe(JsonObject request)
        {
            try
            {
                _ = Invoke(request);
                return "AION_TEST_STORAGE_PROBE_UNEXPECTEDLY_ACCEPTED";
            }
            catch (Refusal error)
            {
                return error.Reason;
            }
        }

        public AionV3StorageMigrationResult Execute(AionV3StorageMigrationExecutionRequest request)
        {
            ExecuteCalls++;
            var result = ParseResult(Invoke(EncodeRequest("execute-migration", request)));
            ExecuteWorkerProcessId = LastWorkerProcessId;
            ExecuteWorkerProcessStartOrdinal = LastWorkerProcessStartOrdinal;
            if (LoseNextExecuteResponse)
            {
                LoseNextExecuteResponse = false;
                throw new Refusal("AION_TEST_MIGRATION_RESPONSE_LOST");
            }
            return result;
        }

        public AionV3StorageMigrationResult Reconcile(AionV3StorageMigrationExecutionRequest request)
        {
            ReconcileCalls++;
            var result = ParseResult(Invoke(EncodeRequest("reconcile-migration", request)));
            ReconcileWorkerProcessId = LastWorkerProcessId;
            ReconcileWorkerProcessStartOrdinal = LastWorkerProcessStartOrdinal;
            return result;
        }

        private JsonObject EncodeRequest(string command, AionV3StorageMigrationExecutionRequest request)
        {
            var mapping = request.SchemaMapping.Encode();
            var binding = new JsonObject
            {
                ["authorityIdentitySha256"] = request.AuthorityIdentitySha256,
                ["candidateDataGenerationId"] = request.CandidateDataGenerationId,
                ["callerSid"] = request.CallerSid,
                ["fromDataSchema"] = request.FromDataSchema,
                ["migrationContractSha256"] = request.MigrationContractSha256,
                ["nativeExecutionAttemptId"] = request.ExecutionAttemptId,
                ["nativeOwnerAttemptId"] = request.OwnerAttemptId,
                ["packageSha256"] = request.PackageSha256,
                ["packageSizeBytes"] = request.PackageSizeBytes,
                ["previousDataGenerationId"] = request.PreviousDataGenerationId,
                ["receiptSha256"] = request.ReceiptEnvelopeSha256,
                ["releaseIdentitySha256"] = request.ReleaseIdentitySha256,
                ["requestId"] = request.RequestId,
                ["runtimeBuildIdentitySha256"] = request.RuntimeBuildIdentitySha256,
                ["schemaMapping"] = mapping,
                ["sourceCommit"] = request.SourceCommit,
                ["strategy"] = request.SchemaMapping.Strategy,
                ["toDataSchema"] = request.ToDataSchema,
                ["transactionId"] = request.TransactionId,
            };
            return new JsonObject
            {
                ["protocol"] = 1,
                ["command"] = command,
                ["testRoot"] = testRoot,
                ["binding"] = binding,
                ["previousDatabasePath"] = Path.Combine(testRoot, "previous-data", "data.sqlite"),
                ["generationsRoot"] = Path.Combine(testRoot, "generations"),
            };
        }

        private JsonObject Invoke(JsonObject request)
        {
            if (!Path.IsPathFullyQualified(workerPath) || !File.Exists(workerPath)
                || (File.GetAttributes(workerPath) & FileAttributes.ReparsePoint) != 0)
                throw new Refusal("AION_TEST_STORAGE_WORKER_PROVENANCE_INVALID");
            var expectedWorkerDigest = Environment.GetEnvironmentVariable("AION_STORAGE_MIGRATION_WORKER_SHA256");
            var actualWorkerDigest = HashWorker(workerPath);
            if (expectedWorkerDigest != WorkerSha256 || actualWorkerDigest != WorkerSha256)
                throw new Refusal("AION_TEST_STORAGE_WORKER_PROVENANCE_INVALID");
            var start = new ProcessStartInfo("node")
            {
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
            };
            start.ArgumentList.Add(workerPath);
            start.Environment["AION_NATIVE_TEST_HARNESS"] = "1";
            start.Environment["AION_NATIVE_TEST_ROOT"] = testRoot;
            using var process = Process.Start(start) ?? throw new Refusal("AION_TEST_STORAGE_WORKER_START_FAILED");
            LastWorkerProcessId = process.Id;
            LastWorkerProcessStartOrdinal = ++WorkerProcessStartCount;
            var outputTask = process.StandardOutput.ReadToEndAsync();
            var errorTask = process.StandardError.ReadToEndAsync();
            process.StandardInput.WriteLine(request.ToJsonString());
            process.StandardInput.Close();
            if (!process.WaitForExit(60_000))
            {
                process.Kill(entireProcessTree: true);
                throw new TimeoutException("AION_UPDATE_MIGRATION_EXECUTOR_TIMEOUT");
            }
            Task.WhenAll(outputTask, errorTask).WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult();
            var output = outputTask.Result;
            if (output.Length is 0 or > 131_072) throw new Refusal("AION_TEST_STORAGE_WORKER_RESPONSE_INVALID");
            var response = JsonNode.Parse(output) as JsonObject ?? throw new Refusal("AION_TEST_STORAGE_WORKER_RESPONSE_INVALID");
            if (response["error"] is JsonValue error)
            {
                LastFailureCode = error.GetValue<string>();
                throw new Refusal(LastFailureCode);
            }
            if (response["protocol"]?.GetValue<int>() != 1) throw new Refusal("AION_TEST_STORAGE_WORKER_PROTOCOL_INVALID");
            return response;
        }

        private static AionV3StorageMigrationResult ParseResult(JsonObject response)
        {
            var value = response["result"] as JsonObject ?? throw new Refusal("AION_TEST_STORAGE_WORKER_RESPONSE_INVALID");
            return new AionV3StorageMigrationResult(
                Text(value, "executorIdentity"), Text(value, "executionAttemptId"), Text(value, "ownerAttemptId"),
                Number<int>(value, "ownerProcessId"), Text(value, "applicationMigrationRegistrySha256"),
                Text(value, "schemaMappingSha256"), Number<int>(value, "applicationFromSchema"),
                Number<int>(value, "applicationToSchema"), Text(value, "transactionId"), Text(value, "requestId"),
                Text(value, "callerSid"), Text(value, "receiptSha256"), Text(value, "authorityIdentitySha256"),
                Text(value, "releaseIdentitySha256"), Text(value, "sourceCommit"), Text(value, "packageSha256"),
                Number<ulong>(value, "packageSizeBytes"), Text(value, "runtimeBuildIdentitySha256"),
                Text(value, "migrationContractSha256"), Text(value, "previousDataGenerationId"),
                Text(value, "candidateDataGenerationId"), Number<int>(value, "fromDataSchema"),
                Number<int>(value, "toDataSchema"), Number<int>(value, "observedSourceDataSchema"),
                Text(value, "databaseFilename"), Text(value, "databaseSha256"), Number<ulong>(value, "databaseSizeBytes"),
                Text(value, "integrityCheck"), Text(value, "manifestSha256"),
                Text(value, "nativeExecutionAttemptId"), Text(value, "nativeOwnerAttemptId"));
        }

        private static string Text(JsonObject value, string name)
            => value[name]?.GetValue<string>() ?? throw new Refusal("AION_TEST_STORAGE_WORKER_RESPONSE_INVALID");

        private static T Number<T>(JsonObject value, string name) where T : struct
            => value[name]?.GetValue<T>() ?? throw new Refusal("AION_TEST_STORAGE_WORKER_RESPONSE_INVALID");

        private static string ResolveWorkerPath()
        {
            var path = Environment.GetEnvironmentVariable("AION_STORAGE_MIGRATION_WORKER");
            if (path is null || !Path.IsPathFullyQualified(path)) throw new Refusal("AION_TEST_STORAGE_WORKER_UNAVAILABLE");
            return Path.GetFullPath(path);
        }

        private static string HashWorker(string path)
            => File.Exists(path) ? Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path))).ToLowerInvariant()
                : throw new Refusal("AION_TEST_STORAGE_WORKER_UNAVAILABLE");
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

    /// <summary>Platform-boundary double. Durable state transitions and slot CAS stay in the shared production core.</summary>
    private sealed class ComponentExecutionActions(string? interruptAt = null,
        ManualResetEventSlim? entered = null, ManualResetEventSlim? release = null,
        Action<UpdateTransactionJournal>? prepareCandidate = null,
        Action<UpdateTransactionJournal>? candidateActivated = null,
        Action<UpdateTransactionJournal>? previousActivated = null) : IUpdateTransactionExecutionActions
    {
        internal List<string> Calls { get; } = [];
        internal int CandidateActivations { get; private set; }
        internal int PreviousActivations { get; private set; }
        internal int CommitCalls { get; private set; }
        internal int RollbackUnverifiedCalls { get; private set; }
        internal Func<UpdateTransactionJournal, CancellationToken, Task<UpdateDataWriteFenceEvidence?>>? Quiescence { get; set; }
        internal Func<UpdateTransactionJournal, CancellationToken, Task>? MigrationExecution { get; set; }
        internal Func<UpdateTransactionJournal, CancellationToken, Task<bool>>? TrialWriteProtection { get; set; }

        public async Task<UpdateDataWriteFenceEvidence?> QuiesceAsync(UpdateTransactionJournal transaction,
            CancellationToken cancellationToken)
        {
            Calls.Add("quiesce");
            entered?.Set();
            if (release is not null && !release.Wait(TimeSpan.FromSeconds(10)))
                throw new TimeoutException("component boundary release timed out");
            cancellationToken.ThrowIfCancellationRequested();
            return Quiescence is null
                ? null
                : await Quiescence(transaction, cancellationToken).ConfigureAwait(false);
        }
        public Task ExecuteMigrationAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken)
        {
            Calls.Add("actual-migration-executor-boundary");
            cancellationToken.ThrowIfCancellationRequested();
            return MigrationExecution is null
                ? Task.FromException(new Refusal("AION_UPDATE_MIGRATION_EXECUTOR_UNAVAILABLE"))
                : MigrationExecution(transaction, cancellationToken);
        }
        public Task<bool> EnsureTrialWriteProtectionAsync(UpdateTransactionJournal transaction,
            CancellationToken cancellationToken)
        {
            Calls.Add("trial-write-protection-boundary");
            cancellationToken.ThrowIfCancellationRequested();
            return TrialWriteProtection is null
                ? Task.FromResult(false)
                : TrialWriteProtection(transaction, cancellationToken);
        }
        public Task StopTunnelAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken)
        { Calls.Add("tunnel-stop-boundary"); return Task.CompletedTask; }
        public Task PrepareCandidateAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken)
        { Calls.Add("prepare-candidate-platform-boundary"); prepareCandidate?.Invoke(transaction); return Task.CompletedTask; }
        public Task ActivateCandidateAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken)
        { candidateActivated?.Invoke(transaction); CandidateActivations++; Calls.Add("activate-candidate-platform-boundary"); return Task.CompletedTask; }
        public Task<NativeUpdateHealthEvidence> ObserveCandidateAsync(UpdateTransactionJournal transaction,
            CancellationToken cancellationToken)
        {
            Calls.Add("candidate-health-boundary");
            return Task.FromException<NativeUpdateHealthEvidence>(new Refusal("AION_HEALTH_INDEPENDENT_RUNTIME_WITNESS_REQUIRED"));
        }
        public Task CommitCandidateAsync(UpdateTransactionJournal transaction, NativeUpdateHealthEvidence evidence,
            CancellationToken cancellationToken)
        { CommitCalls++; Calls.Add("commit-platform-boundary"); return Task.CompletedTask; }
        public Task PrepareRollbackAsync(UpdateTransactionJournal transaction, Exception failure,
            CancellationToken cancellationToken)
        { Calls.Add("prepare-rollback-platform-boundary"); return Task.CompletedTask; }
        public Task ActivatePreviousAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken)
        { previousActivated?.Invoke(transaction); PreviousActivations++; Calls.Add("activate-previous-platform-boundary"); return Task.CompletedTask; }
        public Task<NativeUpdateHealthEvidence> ObservePreviousAsync(UpdateTransactionJournal transaction,
            CancellationToken cancellationToken)
        {
            Calls.Add("previous-health-boundary");
            return Task.FromException<NativeUpdateHealthEvidence>(new Refusal("AION_HEALTH_INDEPENDENT_RUNTIME_WITNESS_REQUIRED"));
        }
        public Task CompleteCommitAsync(UpdateTransactionJournal transaction, NativeUpdateHealthEvidence evidence,
            CancellationToken cancellationToken)
        { Calls.Add("complete-commit-platform-boundary"); return Task.CompletedTask; }
        public Task CompleteRollbackAsync(UpdateTransactionJournal transaction, Exception failure,
            NativeUpdateHealthEvidence evidence, CancellationToken cancellationToken)
        { Calls.Add("complete-rollback-platform-boundary"); return Task.CompletedTask; }
        public void Boundary(string name)
        {
            Calls.Add("boundary:" + name);
            if (name == interruptAt) throw new UpdateTransactionExecutionInterruptedException(name);
        }
        public void RollbackUnverified(UpdateTransactionJournal transaction, Exception failure)
        { RollbackUnverifiedCalls++; Calls.Add("rollback-unverified"); }
    }

    /// <summary>Adapts the production transaction execution core to the service-handler contract.</summary>
    private sealed class SharedCoreComponentEngine(UpdateTransactionStore store, ProcessOwner owner,
        ComponentExecutionActions actions) : IAionV3TransactionEngine
    {
        private int invocationCount;
        internal int InvocationCount => Volatile.Read(ref invocationCount);
        internal ComponentExecutionActions Actions => actions;
        public AionV3EngineResult Execute(UpdateTransactionJournal transaction)
        {
            Interlocked.Increment(ref invocationCount);
            return new UpdateTransactionExecutionCore(store, () => owner).ExecuteAsync(transaction, actions)
                .GetAwaiter().GetResult();
        }
    }

    private static void Check(bool value, string message)
    {
        assertions++;
        if (!value) throw new Exception(message);
    }

    private static string Digest(char value) => new(value, 64);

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
        var installed = new AionInstalledClientV3("0.1.2-dev", 1, 3, 3, 2, Digest('8'));
        var replay = new AionV3ReceiptReplayGuard();

        const string callerSid = "S-1-5-21-1001-2002-3003-1001";
        var admitted = Admit(envelope, artifact, resolver, baseline, installed, "11111111-1111-4111-8111-111111111111", "request-v3-01", replay, callerSid);
        Check(admitted.Negotiation.SchemaSupported && admitted.Negotiation.ReceiptVerified
            && admitted.Negotiation.AuthorityTrusted && admitted.Negotiation.TransactionAdmitted,
            "valid V3 receipt is admitted by the existing service admission contract with an injected ephemeral authority");
        Check(!admitted.Negotiation.ExecutionAvailable && !admitted.Negotiation.OperationallyQualified
            && !AionV3ServiceAdmission.ProductionExecutionGateEnabled,
            "a valid component admission cannot open production execution or operational qualification");
        Check(admitted.Binding.TransactionId == "11111111-1111-4111-8111-111111111111"
            && admitted.Binding.RequestId == "request-v3-01" && admitted.Binding.ArtifactSha256 == admitted.Receipt.Artifact.Sha256
            && admitted.Binding.ReceiptEnvelopeSha256 == admitted.Receipt.EnvelopeSha256
            && admitted.Binding.CallerSid == callerSid && admitted.Binding.AuthorityKeyId == admitted.Receipt.KeyId
            && admitted.Binding.AuthoritySpkiSha256 == admitted.Receipt.SigningKeySpkiSha256
            && admitted.Binding.ArtifactSizeBytes == admitted.Receipt.Artifact.SizeBytes
            && admitted.Binding.InstalledRuntimeBuildIdentity == installed.RuntimeBuildIdentity
            && admitted.Binding.BindingSha256.Length == 64,
            "receipt, artifact size, runtime build, request, transaction, caller and authority identities share one binding digest");
        Refuses("AION_RELEASE_REPLAY_LEDGER_INVALID", () =>
            AionV3ReceiptReplayJournal.ValidateBinding(admitted.Binding with { ArtifactSizeBytes = admitted.Binding.ArtifactSizeBytes + 1 }));
        Refuses("AION_RELEASE_REPLAY_LEDGER_INVALID", () =>
            AionV3ReceiptReplayJournal.ValidateBinding(admitted.Binding with { InstalledRuntimeBuildIdentity = Digest('7') }));
        var changedRuntimeReplay = new AionV3ReceiptReplayGuard();
        _ = Admit(envelope, artifact, resolver, baseline, installed,
            "abababab-abab-4bab-8bab-abababababab", "request-runtime-binding", changedRuntimeReplay, callerSid);
        Refuses("AION_UPDATE_TRANSACTION_BINDING_CONFLICT", () => changedRuntimeReplay.Bind(admitted.Receipt,
            "abababab-abab-4bab-8bab-abababababab", "request-runtime-binding", callerSid, Digest('7')));
        Check(replay.FindRequest(admitted.Binding.RequestId, callerSid) == admitted.Binding
            && replay.RequireBound(admitted.Binding.TransactionId, admitted.Binding.RequestId, callerSid,
                admitted.Binding.BindingSha256) == admitted.Binding,
            "reconnected Prepare and status resolve the existing durable request binding instead of allocating another transaction");
        Refuses("AION_UPDATE_CALLER_IDENTITY_MISMATCH", () => replay.FindRequest(admitted.Binding.RequestId,
            "S-1-5-21-1001-2002-3003-1002"));
        PackageDirectoryContract(envelope, artifact, admitted.Receipt);
        JournalLifecycle(admitted, replay);
        ServiceHandlerExecution(admitted, replay);
        ServiceHandlerAbort(admitted, replay);
        ServiceHandlerConcurrency(admitted, replay);
#if NATIVE_CONTAINMENT_TESTS
        PackageToSharedExecution(signer, spki, resolver, baseline);
        NativeToStorageMigrationIntegration(signer, spki, resolver, baseline);
        NativeToStorageMigrationIntegration(signer, spki, resolver, baseline);
#endif
        ConcurrentServicePrepare(admitted, signer, spki, resolver, baseline, installed, replay);
        DurableCrashBoundaries(admitted, replay);
        var ledgerBytes = AionV3ReceiptReplayJournal.Encode(new string('9', 64), [admitted.Binding]);
        Check(JsonNode.Parse(ledgerBytes)!["schema"]!.GetValue<int>() == 3,
            "new V3 receipt bindings use the artifact-size and runtime-build-bound replay ledger schema");
        var decodedLedger = AionV3ReceiptReplayJournal.Decode(ledgerBytes, new string('9', 64));
        var restoredReplay = new AionV3ReceiptReplayGuard();
        restoredReplay.Restore(decodedLedger);
        Refuses("AION_RELEASE_RECEIPT_REPLAY", () => Admit(envelope, artifact, resolver, baseline, installed,
            "12121212-1212-4212-8212-121212121212", "request-after-restart", restoredReplay));
        Check(decodedLedger.Count == 1 && decodedLedger[0].BindingSha256 == admitted.Binding.BindingSha256
            && decodedLedger[0].CallerSid == callerSid && decodedLedger[0].AuthorityKeyId == KeyId
            && decodedLedger[0].AuthoritySpkiSha256 == admitted.Receipt.SigningKeySpkiSha256,
            "canonical durable receipt ledger restores caller, authority and replay binding across a service process restart");
        Refuses("AION_RELEASE_RECEIPT_REPLAY", () => Admit(envelope, artifact, resolver, baseline, installed,
            "11111111-1111-4111-8111-111111111111", "request-v3-01", restoredReplay, "S-1-5-21-1001-2002-3003-1002"));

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

        var oldClient = new AionInstalledClientV3("0.1.1.0", 1, 3, 2, 1, Digest('8'));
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
        var v3Baseline = baseline with { Version = "0.1.2-dev", HighestAcceptedSequence = 2 };
        Refuses("AION_RELEASE_DOWNGRADE", () => Admit(Sign(Payload(spki, artifact, "aion-0.1.1-dev", 3), signer),
            artifact, resolver, v3Baseline, installed, "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "request-v3-downgrade", new()));

        HealthEvidence();
        Console.WriteLine($"AION_V3_SERVICE_ADMISSION_ASSERTIONS_PASSED={assertions}");
        return assertions;
    }

    private static void ServiceHandlerExecution(AionV3AdmittedReceipt admitted, AionV3ReceiptReplayGuard replay)
    {
        const string installation = "abababababababababababababababababababababababababababababababab";
        const string caller = "S-1-5-21-1001-2002-3003-1001";
        var root = Path.Combine(Path.GetTempPath(), "aion-v3-service-handler-" + Guid.NewGuid().ToString("N"));
        try
        {
            var owner = TestOwner();
            var previousData = DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('1'));
            var selection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                "A", Digest('8'), previousData);
            using var store = new UpdateTransactionStore(root, installation);
            store.InitializeSelection(selection);
            var engine = new SharedCoreComponentEngine(store, owner, new ComponentExecutionActions());
            var handler = new AionV3ServiceTransactionHandler(new(store, replay), store, engine, owner);
            var prepared = handler.Prepare(admitted, 1, Digest('3'),
                DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('4')),
                new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
            Check(prepared.Phase == UpdateTransactionPhase.CandidateReady && prepared.CandidateVersion == "0.1.2-dev"
                && prepared.V3ReceiptBindingSha256 == admitted.Binding.BindingSha256
                && prepared.V3MigrationContractSha256 == admitted.Receipt.MigrationCompatibility.ContractSha256
                && prepared.CandidateDataSchema == admitted.Receipt.MigrationCompatibility.ToDataSchema,
                "service command handler journals the admitted prerelease, migration contract and target data schema");
            Check(handler.Status(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256)
                ["phase"]?.GetValue<string>() == nameof(UpdateTransactionPhase.CandidateReady),
                "service Status reads the same durable transaction and verifies the caller/receipt binding");
            var result = handler.Execute(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256);
            Check(engine.InvocationCount == 1 && result["engineInvoked"]?.GetValue<bool>() == true
                && result["phase"]?.GetValue<string>() == nameof(UpdateTransactionPhase.RollbackUnverified),
                "same-schema V3 Execute fails closed when no transaction-bound write fence is returned");
            Check(store.ReadSelection() is { } restored && restored.Slot == prepared.PreviousSlot
                && restored.DataGeneration == prepared.PreviousDataGeneration
                && store.ReadTransaction()?.Phase == UpdateTransactionPhase.RollbackUnverified,
                "missing V3 write-fence evidence preserves the previous slot/data selection and retains recovery ownership");
            Check(engine.Actions.CandidateActivations == 0 && engine.Actions.PreviousActivations == 0
                && engine.Actions.CommitCalls == 0 && engine.Actions.RollbackUnverifiedCalls == 1
                && !engine.Actions.Calls.Contains("tunnel-stop-boundary")
                && !engine.Actions.Calls.Contains("trial-write-protection-boundary"),
                "no candidate or previous runtime is reactivated and no later lifecycle boundary runs without a verified V3 write fence");
            var duplicate = handler.Execute(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256);
            Check(engine.InvocationCount == 1 && duplicate["engineInvoked"]?.GetValue<bool>() == false
                && duplicate["kind"]?.GetValue<string>() == "recovery_required",
                "duplicate Execute after shared-core handoff reconciles durable state without invoking the core again");
            var recovered = handler.Recover();
            Check(recovered.Disposition == AionV3RecoveryDisposition.RecoveryRequired && !recovered.EngineRetryAllowed,
                "restart recovery refuses an automatic retry while rollback health is unverified");
            Refuses("AION_UPDATE_CALLER_IDENTITY_MISMATCH", () => handler.Status(prepared.TransactionId,
                prepared.RequestId, "S-1-5-21-1001-2002-3003-1002", admitted.Binding.BindingSha256));
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

#if NATIVE_CONTAINMENT_TESTS
    private static void NativeToStorageMigrationIntegration(ECDsa signer, byte[] spki,
        TestOnlyResolver resolver, AionReleaseBaselineV3 baseline)
    {
        const string callerSid = "S-1-5-21-1001-2002-3003-1001";
        const string installationId = "9090909090909090909090909090909090909090909090909090909090909090";
        const string transactionId = "91919191-9191-4191-8191-919191919191";
        const string requestId = "request-native-storage-migration";
        var root = Path.Combine(Path.GetTempPath(), "aion-native-storage-migration-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            (byte[] Zip, byte[] Manifest, InstalledFile Application) BuildArchive(byte[] applicationBytes)
            {
                var application = new InstalledFile("aion-mcp-gateway.exe", (ulong)applicationBytes.Length,
                    ReleaseTrustPolicy.Hash(applicationBytes));
                var manifest = Wire.Encode(new JsonObject
                {
                    ["schemaVersion"] = 1,
                    ["files"] = new JsonArray(new JsonObject
                    {
                        ["path"] = application.Path,
                        ["sizeBytes"] = Wire.Decimal(application.SizeBytes),
                        ["sha256"] = application.Sha256,
                    }),
                });
                using var memory = new MemoryStream();
                using (var zip = new System.IO.Compression.ZipArchive(memory,
                    System.IO.Compression.ZipArchiveMode.Create, true))
                {
                    using (var entry = zip.CreateEntry("manifest.json").Open()) entry.Write(manifest);
                    using (var entry = zip.CreateEntry(application.Path).Open()) entry.Write(applicationBytes);
                }
                return (memory.ToArray(), manifest, application);
            }

            var previous = BuildArchive("baseline runtime fixture"u8.ToArray());
            var candidate = BuildArchive("V3 candidate runtime fixture"u8.ToArray());
            var installedLayout = new WindowsBaselineLayout(Digest('7'), previous.Application, previous.Application,
                previous.Application, new InstalledFile("slots/A/manifest.json", (ulong)previous.Manifest.Length,
                    ReleaseTrustPolicy.Hash(previous.Manifest)));
            var worker = new NodeStorageMigrationBoundary(root);
            Check(worker.WorkerSha256.Length == 64
                && Environment.GetEnvironmentVariable("AION_STORAGE_MIGRATION_WORKER_SHA256") == worker.WorkerSha256,
                "the actual storage worker child process is bound to the locally built worker digest");
            Check(worker.ProbeTestRootMismatch() == "AION_UPDATE_MIGRATION_TEST_ROOT_MISMATCH",
                "the test bridge rejects a substituted test root");
            Check(worker.ProbeUnauthorizedPath() == "AION_UPDATE_MIGRATION_PATH_INVALID",
                "the test bridge rejects a database path outside its exact test root");
            Check(worker.ProbeUnsupportedCommand() == "AION_UPDATE_MIGRATION_COMMAND_UNSUPPORTED",
                "the test bridge rejects commands outside its fixed protocol");
            var workerStartsBeforeSubstitution = worker.WorkerProcessStartCount;
            Check(worker.ProbeWorkerDigestMismatch() == "AION_TEST_STORAGE_WORKER_PROVENANCE_INVALID",
                "the native harness rejects substituted worker identity before invocation");
            Check(worker.WorkerProcessStartCount == workerStartsBeforeSubstitution,
                "worker identity substitution is rejected before starting another process");

            var mapping = new AionV3ApplicationSchemaMappingV1(1, 1, 2, "001_initial", "026_goal_events",
                worker.Capabilities().ApplicationMigrationRegistrySha256,
                ReleaseTrustPolicy.Hash(candidate.Manifest), "dual-read-then-commit");
            mapping.Validate();
            var payload = Payload(spki, candidate.Zip);
            payload["migrationCompatibility"]!["strategy"] = mapping.Strategy;
            payload["migrationCompatibility"]!["contractSha256"] = mapping.Digest;
            var envelope = Sign(payload, signer);
            var installed = new AionInstalledClientV3("0.1.1-dev", 1, 3, 2, 1,
                installedLayout.Manifest.Sha256);
            var replay = new AionV3ReceiptReplayGuard();
            var admitted = Admit(envelope, candidate.Zip, resolver, baseline, installed, transactionId,
                requestId, replay, callerSid);

            var packageDirectory = Path.Combine(root, "package");
            Directory.CreateDirectory(packageDirectory);
            var artifactName = "AION-MCP-Gateway-Update-0.1.2-dev-win32-x64.zip";
            File.WriteAllBytes(Path.Combine(packageDirectory, artifactName), candidate.Zip);
            File.WriteAllBytes(Path.Combine(packageDirectory, AionV3ServiceAdmission.ReceiptFileName), envelope);

            var seedDirectory = Path.Combine(root, "seed-data");
            Directory.CreateDirectory(seedDirectory);
            var seedDatabase = Path.Combine(seedDirectory, "data.sqlite");
            worker.SeedSyntheticV1(seedDatabase);
            worker.WriteSyntheticSetting(seedDatabase, "m4c-r3.pre-quiescence", "accepted");
            var previousDataPath = Path.Combine(root, "previous-data");
            var previousManifest = NativeUpdateData.CloneFixture(seedDirectory, previousDataPath);
            var previousDatabase = Path.Combine(previousDataPath, "data.sqlite");
            var previousDatabaseDigest = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(previousDatabase))).ToLowerInvariant();
            var previousData = DataGeneration.Create(Guid.NewGuid().ToString("D"), previousManifest);
            var candidateData = DataGeneration.Create(Guid.NewGuid().ToString("D"), previousManifest);
            var owner = TestOwner();
            var selection = SlotSelection.Create(installationId, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                "A", installedLayout.Manifest.Sha256, previousData);
            var journalDirectory = Path.Combine(root, "journal");
            using (var store = new UpdateTransactionStore(journalDirectory, installationId))
            {
                store.InitializeSelection(selection);
                var actions = new ComponentExecutionActions();
                var migrationCallbackCalls = 0;
                var migrationCallbackState = "not-called";
                var migrationCallbackError = "none";
                using var migrationEntered = new ManualResetEventSlim(false);
                using var allowMigration = new ManualResetEventSlim(false);
                actions.Quiescence = (transaction, cancellationToken) =>
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    var evidenceDigest = worker.AcquireSyntheticWriteFence(previousDatabase, transaction.TransactionId);
                    var writeDenied = false;
                    try { worker.WriteSyntheticSetting(previousDatabase, "m4c-r3.after-fence", "denied"); }
                    catch (Refusal refusal) when (refusal.Reason == "AION_UPDATE_MIGRATION_TEST_WRITE_FENCED")
                    { writeDenied = true; }
                    Check(writeDenied, "synthetic application writer is refused after the transaction-owned test fence");
                    return Task.FromResult<UpdateDataWriteFenceEvidence?>(new(
                        transaction.TransactionId, transaction.RequestId, transaction.PreviousDataGeneration.Id,
                        "test-fence:" + transaction.TransactionId, evidenceDigest, true));
                };
                var engine = new SharedCoreComponentEngine(store, owner, actions);
                var handler = new AionV3ServiceTransactionHandler(new(store, replay), store,
                    engine, owner, worker);
                actions.MigrationExecution = (transaction, cancellationToken) =>
                {
                    migrationCallbackCalls++;
                    migrationEntered.Set();
                    if (!allowMigration.Wait(TimeSpan.FromSeconds(10)))
                        throw new TimeoutException("component migration boundary release timed out");
                    cancellationToken.ThrowIfCancellationRequested();
                    try
                    {
                        var migrationResult = handler.ExecuteMigration(admitted, mapping);
                        migrationCallbackState = migrationResult["state"]?.GetValue<string>() ?? "missing-state";
                        Check(migrationCallbackState == "complete",
                            "shared execution core invokes the actual storage migration and reconciles its durable result");
                        return Task.CompletedTask;
                    }
                    catch (Exception error)
                    {
                        migrationCallbackError = error is Refusal refusal ? refusal.Reason : error.GetType().Name;
                        throw;
                    }
                };
                actions.TrialWriteProtection = (_, cancellationToken) =>
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    return Task.FromResult(false);
                };
                var invalidMapping = mapping with { ApplicationToMigrationId = "025_goal_contract_compatibility" };
                using (var files = new EnrollmentPackageFiles(packageDirectory))
                {
                    Refuses("AION_UPDATE_MIGRATION_SCHEMA_MAPPING_DIGEST_MISMATCH", () =>
                    {
                        using var rejected = AionV3PackageTransactionHandoff.Prepare(files, admitted, 2_147_483_648,
                            installedLayout, handler, installed, 1, candidateData,
                            new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"),
                            Guid.NewGuid().ToString("D"), invalidMapping);
                    });
                }
                Check(store.ReadTransaction() is null,
                    "a mapping that does not match the signed receipt is rejected before native journal mutation");

                using var preparedFiles = new EnrollmentPackageFiles(packageDirectory);
                using var prepared = AionV3PackageTransactionHandoff.Prepare(preparedFiles, admitted, 2_147_483_648,
                    installedLayout, handler, installed, 1, candidateData,
                    new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"),
                    Guid.NewGuid().ToString("D"), mapping);
                Check(prepared.Transaction.V3MigrationRequired
                    && prepared.Transaction.V3MigrationExecution is null
                    && prepared.Transaction.TransactionId == transactionId
                    && prepared.Transaction.RequestId == requestId,
                    "authenticated V3 admission writes the exact transaction binding before migration intent");
                worker.LoseNextExecuteResponse = true;
                var executionTask = Task.Run(() => prepared.Execute(callerSid));
                Check(migrationEntered.Wait(TimeSpan.FromSeconds(5)),
                    "shared execution core reaches the migration boundary after quiescence and tunnel preparation");
                try
                {
                    Refuses("UPDATE_EXECUTION_ALREADY_STARTED", () => prepared.Abort(callerSid));
                    Check(store.ReadTransaction()?.Phase == UpdateTransactionPhase.TunnelStopped
                        && store.ReadTransaction()?.V3MigrationExecution is null,
                        "Abort cannot replace a transaction while migration execution is pending");
                }
                finally { allowMigration.Set(); }
                var result = executionTask.GetAwaiter().GetResult();
                var migration = store.ReadTransaction()?.V3MigrationExecution;
                var resultPhase = result["phase"]?.GetValue<string>() ?? "missing";
                var resultReason = result["reason"]?.GetValue<string>() ?? "none";
                Check(worker.ExecuteCalls == 1 && worker.ReconcileCalls == 1
                    && worker.ExecuteWorkerProcessId > 0 && worker.ReconcileWorkerProcessId > 0
                    && worker.ExecuteWorkerProcessStartOrdinal > 0 && worker.ReconcileWorkerProcessStartOrdinal > 0
                    && worker.ExecuteWorkerProcessStartOrdinal != worker.ReconcileWorkerProcessStartOrdinal,
                    $"Expected one Execute and one reconciliation worker launch without retry (execute={worker.ExecuteCalls}, reconcile={worker.ReconcileCalls}, executePid={worker.ExecuteWorkerProcessId}, reconcilePid={worker.ReconcileWorkerProcessId}, executeLaunch={worker.ExecuteWorkerProcessStartOrdinal}, reconcileLaunch={worker.ReconcileWorkerProcessStartOrdinal}, sharedEngine={engine.InvocationCount}, phase={resultPhase}, reason={resultReason}, migrationCallbackCalls={migrationCallbackCalls}, migrationCallbackState={migrationCallbackState}, migrationCallbackError={migrationCallbackError}, actions={string.Join(",", actions.Calls)})");
                Check(result["engineInvoked"]?.GetValue<bool>() == true
                    && engine.InvocationCount == 1
                    && result["phase"]?.GetValue<string>() == nameof(UpdateTransactionPhase.RollbackUnverified)
                    && migration?.State == "complete"
                    && migration.TransactionId == transactionId
                    && migration.RequestId == requestId
                    && migration.ReceiptBindingSha256 == admitted.Binding.BindingSha256
                    && migration.SchemaMappingSha256 == mapping.Digest
                    && migration.ResultManifestSha256 == store.ReadTransaction()?.CandidateDataGeneration.ManifestDigest,
                    "service Execute invokes the shared core, which reconciles the real executor result before failing closed at trial-write policy");
                var candidateDatabase = Path.Combine(root, "generations", transactionId,
                    prepared.Transaction.CandidateDataGeneration.Id, "data.sqlite");
                var observed = worker.InspectSyntheticDatabase(candidateDatabase);
                Check(observed["integrity"]?.GetValue<string>() == "ok"
                    && observed["schemaRows"]?.GetValue<int>() == 26
                    && observed["workspacePreserved"]?.GetValue<bool>() == true
                    && observed["settingsPreserved"]?.GetValue<bool>() == true
                    && observed["fullBypassFixturePreserved"]?.GetValue<bool>() == true
                    && observed["preQuiescenceWritePreserved"]?.GetValue<bool>() == true,
                    "actual application migration registry reaches schema 26 and preserves pre-quiescence synthetic data");
                Check(Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(previousDatabase))).ToLowerInvariant()
                    == previousDatabaseDigest,
                    "SQLite online backup and migration leave the previous data generation byte-for-byte unchanged");
                Check(engine.InvocationCount == 1 && engine.Actions.CandidateActivations == 0
                    && engine.Actions.CommitCalls == 0
                    && engine.Actions.Calls.IndexOf("quiesce") < engine.Actions.Calls.IndexOf("tunnel-stop-boundary")
                    && engine.Actions.Calls.IndexOf("tunnel-stop-boundary") < engine.Actions.Calls.IndexOf("actual-migration-executor-boundary")
                    && engine.Actions.Calls.IndexOf("actual-migration-executor-boundary") < engine.Actions.Calls.IndexOf("trial-write-protection-boundary")
                    && store.ReadTransaction()?.Phase == UpdateTransactionPhase.RollbackUnverified
                    && !AionV3ServiceAdmission.ProductionExecutionGateEnabled,
                    "shared core orders quiescence, tunnel boundary, actual migration and trial-write refusal before candidate activation");
            }

            using var restartedStore = new UpdateTransactionStore(journalDirectory, installationId);
            var restartedEngine = new SharedCoreComponentEngine(restartedStore, owner, new ComponentExecutionActions());
            var restartedReplay = new AionV3ReceiptReplayGuard();
            restartedReplay.Restore([admitted.Binding]);
            var restartedHandler = new AionV3ServiceTransactionHandler(
                new(restartedStore, restartedReplay), restartedStore, restartedEngine, owner, worker);
            var executeCalls = worker.ExecuteCalls;
            var reconcileCalls = worker.ReconcileCalls;
            var afterRestart = restartedHandler.ReconcileMigration(admitted, mapping);
            Check(afterRestart["state"]?.GetValue<string>() == "complete"
                && worker.ExecuteCalls == executeCalls && worker.ReconcileCalls == reconcileCalls,
                "reopened native journal restores completed migration without repeating storage side effects");
            Check(restartedEngine.InvocationCount == 0, "journal restart reconciliation does not invoke the transaction engine");
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    private static void PackageToSharedExecution(ECDsa signer, byte[] spki, TestOnlyResolver resolver,
        AionReleaseBaselineV3 baseline)
    {
        static void ProtectFixtureDirectory(string path)
        {
            var current = WindowsIdentity.GetCurrent().User ?? throw new Exception("missing test user SID");
            var security = new DirectorySecurity();
            security.SetAccessRuleProtection(true, false);
            security.SetOwner(current);
            var trusted = new[]
            {
                current,
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
            };
            foreach (var sid in trusted)
                security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
            new DirectoryInfo(path).SetAccessControl(security);
        }
        const string callerSid = "S-1-5-21-1001-2002-3003-1001";
        const string transactionId = "77777777-7777-4777-8777-777777777777";
        const string requestId = "request-v3-package-handoff";
        const string installationId = "7878787878787878787878787878787878787878787878787878787878787878";
        var root = Path.Combine(Path.GetTempPath(), "aion-v3-package-handoff-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        AionV3PreparedPackageTransaction? prepared = null;
        try
        {
            (byte[] Zip, byte[] Manifest, InstalledFile Application) BuildArchive(byte[] applicationBytes)
            {
                var application = new InstalledFile("aion-mcp-gateway.exe", (ulong)applicationBytes.Length,
                    ReleaseTrustPolicy.Hash(applicationBytes));
                var manifest = Wire.Encode(new JsonObject
                {
                    ["schemaVersion"] = 1,
                    ["files"] = new JsonArray(new JsonObject
                    {
                        ["path"] = application.Path,
                        ["sizeBytes"] = Wire.Decimal(application.SizeBytes),
                        ["sha256"] = application.Sha256,
                    }),
                });
                using var memory = new MemoryStream();
                using (var zip = new System.IO.Compression.ZipArchive(memory, System.IO.Compression.ZipArchiveMode.Create, true))
                {
                    using (var entry = zip.CreateEntry("manifest.json").Open()) entry.Write(manifest);
                    using (var entry = zip.CreateEntry(application.Path).Open()) entry.Write(applicationBytes);
                }
                return (memory.ToArray(), manifest, application);
            }

            var previous = BuildArchive("baseline runtime fixture"u8.ToArray());
            var installedLayout = new WindowsBaselineLayout(Digest('7'), previous.Application, previous.Application,
                previous.Application, new InstalledFile("slots/A/manifest.json", (ulong)previous.Manifest.Length,
                    ReleaseTrustPolicy.Hash(previous.Manifest)));
            var candidate = BuildArchive("V3 candidate runtime fixture"u8.ToArray());
            var previousArchivePath = Path.Combine(root, "previous.zip");
            File.WriteAllBytes(previousArchivePath, previous.Zip);
            var slots = Path.Combine(root, "slots");
            Directory.CreateDirectory(slots);
            ProtectFixtureDirectory(slots);
            using var previousPayload = NativeUpdatePayload.OpenFixture(previousArchivePath, installedLayout);
            previousPayload.ExtractNewSlot(slots, "A");

            var packageDirectory = Path.Combine(root, "package");
            Directory.CreateDirectory(packageDirectory);
            var artifactName = "AION-MCP-Gateway-Update-0.1.2-dev-win32-x64.zip";
            File.WriteAllBytes(Path.Combine(packageDirectory, artifactName), candidate.Zip);
            var envelope = Sign(Payload(spki, candidate.Zip), signer);
            File.WriteAllBytes(Path.Combine(packageDirectory, AionV3ServiceAdmission.ReceiptFileName), envelope);

            var installed = new AionInstalledClientV3("0.1.1-dev", 1, 3, 3, 2,
                installedLayout.Manifest.Sha256);
            var replay = new AionV3ReceiptReplayGuard();
            var admitted = Admit(envelope, candidate.Zip, resolver, baseline, installed, transactionId,
                requestId, replay, callerSid);
            var owner = TestOwner();
            var dataSource = Path.Combine(root, "data-source");
            Directory.CreateDirectory(dataSource);
            File.WriteAllText(Path.Combine(dataSource, "workspace.json"), "{\"schema\":1,\"workspace\":\"synthetic\"}");
            File.WriteAllText(Path.Combine(dataSource, "memory.txt"), "synthetic memory fixture");
            var previousDataPath = Path.Combine(root, "previous-data");
            var dataManifestDigest = NativeUpdateData.CloneFixture(dataSource, previousDataPath);
            var candidateDataPath = Path.Combine(root, "candidate-data");
            var previousData = DataGeneration.Create(Guid.NewGuid().ToString("D"), dataManifestDigest);
            var candidateData = DataGeneration.Create(Guid.NewGuid().ToString("D"), dataManifestDigest);
            var selection = SlotSelection.Create(installationId, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                "A", installedLayout.Manifest.Sha256, previousData);
            using var store = new UpdateTransactionStore(Path.Combine(root, "journal"), installationId);
            store.InitializeSelection(selection);

            var actions = new ComponentExecutionActions(
                prepareCandidate: transaction =>
                {
                    var copiedDataDigest = NativeUpdateData.CloneFixture(previousDataPath, candidateDataPath);
                    Check(copiedDataDigest == transaction.CandidateDataGeneration.ManifestDigest,
                        "same-schema synthetic data generation is copied and content-verified by the existing implementation");
                    (prepared ?? throw new Exception("package handoff was not prepared"))
                        .StageCandidateSlot(slots, callerSid);
                },
                candidateActivated: transaction =>
                {
                    var selected = store.ReadSelection() ?? throw new Exception("candidate selection missing");
                    Check(selected.Slot == transaction.CandidateSlot
                        && selected.SlotDigest == transaction.CandidateSlotDigest
                        && selected.SlotDigest == ReleaseTrustPolicy.Hash(candidate.Manifest),
                        "candidate slot selection must derive from the verified package manifest");
                    prepared!.Payload.VerifySlotDirectory(Path.Combine(slots, transaction.CandidateSlot));
                },
                previousActivated: transaction =>
                {
                    var selected = store.ReadSelection() ?? throw new Exception("previous selection missing");
                    Check(selected.Slot == transaction.PreviousSlot
                        && selected.SlotDigest == transaction.PreviousSlotDigest,
                        "rollback selection returns to the durable previous runtime identity");
                    previousPayload.VerifySlotDirectory(Path.Combine(slots, transaction.PreviousSlot));
                });
            var engine = new SharedCoreComponentEngine(store, owner, actions);
            var handler = new AionV3ServiceTransactionHandler(new(store, replay), store, engine, owner);
            using (var files = new EnrollmentPackageFiles(packageDirectory))
            {
                prepared = AionV3PackageTransactionHandoff.Prepare(files, admitted, 2_147_483_648,
                    installedLayout, handler, installed, 1, candidateData, new TunnelSnapshot(false, false, null),
                    Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
            }

            var journal = prepared.Transaction;
            Check(journal.Phase == UpdateTransactionPhase.CandidateReady
                && journal.TransactionId == admitted.Binding.TransactionId
                && journal.RequestId == admitted.Binding.RequestId
                && journal.V3ReceiptBindingSha256 == admitted.Binding.BindingSha256
                && journal.CandidateSlotDigest == ReleaseTrustPolicy.Hash(candidate.Manifest)
                && journal.CandidateSlot == "B",
                "verified V3 ZIP manifest and receipt binding are durably prepared into the existing transaction journal");
            prepared.StageCandidateSlot(slots, callerSid);
            Check(File.Exists(Path.Combine(slots, "B", "aion-mcp-gateway.exe")),
                "the verified package is staged into the inactive slot using the existing bounded extractor");

            var result = prepared.Execute(callerSid);
            Check(engine.InvocationCount == 1 && result["engineInvoked"]?.GetValue<bool>() == true,
                "V3 package handoff invokes the existing shared execution core exactly once");
            Check(result["phase"]?.GetValue<string>() == nameof(UpdateTransactionPhase.RollbackUnverified)
                && result["kind"]?.GetValue<string>() == "recovery_required"
                && engine.Actions.CommitCalls == 0,
                "candidate and previous health remain unverified, so no successful commit or rollback is claimed");
            Check(store.ReadSelection() is { } restored && restored.Slot == "A"
                && restored.SlotDigest == installedLayout.Manifest.Sha256
                && restored.DataGeneration == previousData
                && store.ReadTransaction()?.Phase == UpdateTransactionPhase.RollbackUnverified,
                "missing write-fence evidence keeps the previous slot/data selection and recovery ownership");
            Check(File.ReadAllText(Path.Combine(previousDataPath, "memory.txt")) == "synthetic memory fixture"
                && !Directory.Exists(candidateDataPath)
                && engine.Actions.CandidateActivations == 0 && engine.Actions.PreviousActivations == 0
                && !engine.Actions.Calls.Contains("prepare-candidate-platform-boundary"),
                "candidate data is not cloned and neither runtime is reactivated without a V3 write fence");

            var dualReadPayload = Payload(spki, candidate.Zip);
            dualReadPayload["migrationCompatibility"]!["strategy"] = "dual-read-then-commit";
            var changedSchemaEnvelope = Sign(dualReadPayload, signer);
            var migrationSourceInstalled = new AionInstalledClientV3("0.1.1-dev", 1, 3, 2, 1,
                installedLayout.Manifest.Sha256);
            var changedSchemaAdmitted = Admit(changedSchemaEnvelope, candidate.Zip, resolver, baseline, migrationSourceInstalled,
                "88888888-8888-4888-8888-888888888888", "request-v3-migration-blocked",
                new AionV3ReceiptReplayGuard(), callerSid);
            var before = store.ReadTransaction()!.Digest;
            using (var files = new EnrollmentPackageFiles(packageDirectory))
            {
                Refuses("AION_UPDATE_MIGRATION_EXECUTOR_UNAVAILABLE", () =>
                {
                    using var blocked = AionV3PackageTransactionHandoff.Prepare(files, changedSchemaAdmitted,
                        2_147_483_648, installedLayout, handler, migrationSourceInstalled, 1,
                        NativeInstalledUpdate.PlannedData(callerSid, changedSchemaAdmitted.Binding.TransactionId,
                            previousData.Id), new TunnelSnapshot(false, false, null),
                        Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
                });
            }
            Check(store.ReadTransaction()?.Digest == before,
                "unsupported schema migration is rejected before the durable transaction journal changes");
        }
        finally
        {
            prepared?.Dispose();
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

#endif

    private static void ServiceHandlerAbort(AionV3AdmittedReceipt admitted, AionV3ReceiptReplayGuard replay)
    {
        const string installation = "dededededededededededededededededededededededededededededededede";
        const string caller = "S-1-5-21-1001-2002-3003-1001";
        var root = Path.Combine(Path.GetTempPath(), "aion-v3-service-abort-" + Guid.NewGuid().ToString("N"));
        try
        {
            var owner = TestOwner();
            var selection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                "A", Digest('8'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('2')));
            using var store = new UpdateTransactionStore(root, installation);
            store.InitializeSelection(selection);
            var handler = new AionV3ServiceTransactionHandler(new(store, replay), store,
                new SharedCoreComponentEngine(store, owner, new ComponentExecutionActions()), owner);
            var prepared = handler.Prepare(admitted, 1, Digest('3'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('4')),
                new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
            var aborted = handler.Abort(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256);
            Check(aborted["phase"]?.GetValue<string>() == nameof(UpdateTransactionPhase.Aborted)
                && aborted["safeToStart"]?.GetValue<bool>() == true,
                "service Abort durably closes an unexecuted prepare without invoking the engine");
            Refuses("UPDATE_TRANSACTION_ABORTED", () => handler.Execute(prepared.TransactionId,
                prepared.RequestId, caller, admitted.Binding.BindingSha256));
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    private static void ServiceHandlerConcurrency(AionV3AdmittedReceipt admitted, AionV3ReceiptReplayGuard replay)
    {
        const string installation = "acacacacacacacacacacacacacacacacacacacacacacacacacacacacacacacac";
        const string caller = "S-1-5-21-1001-2002-3003-1001";
        var root = Path.Combine(Path.GetTempPath(), "aion-v3-service-race-" + Guid.NewGuid().ToString("N"));
        try
        {
            var owner = TestOwner();
            var selection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                "A", Digest('8'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('6')));
            using var store = new UpdateTransactionStore(root, installation);
            store.InitializeSelection(selection);
            using var entered = new ManualResetEventSlim(false);
            using var release = new ManualResetEventSlim(false);
            var engine = new SharedCoreComponentEngine(store, owner, new ComponentExecutionActions(entered: entered, release: release));
            var handler = new AionV3ServiceTransactionHandler(new(store, replay), store, engine, owner);
            var prepared = handler.Prepare(admitted, 1, Digest('7'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('8')),
                new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
            var first = Task.Run(() => handler.Execute(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256));
            Check(entered.Wait(TimeSpan.FromSeconds(5)), "first concurrent Execute crosses durable CAS and enters shared execution core");
            var duringExecution = handler.Status(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256);
            Check(duringExecution["phase"]?.GetValue<string>() == nameof(UpdateTransactionPhase.QuiesceIntent)
                && duringExecution["engineRetryAllowed"]?.GetValue<bool>() == false,
                "Status remains available during engine execution and reports the durable no-retry boundary");
            var second = Task.Run(() => handler.Execute(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256));
            release.Set();
            Task.WaitAll(first, second);
            Check(engine.InvocationCount == 1, "concurrent duplicate Execute invokes the shared core exactly once");
            Check(store.ReadTransaction()?.Phase == UpdateTransactionPhase.RollbackUnverified,
                "shared core retains the failed-health recovery state after status reconciliation");
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    private static void ConcurrentServicePrepare(AionV3AdmittedReceipt first, ECDsa signer,
        byte[] spki, IAionV3SigningKeyResolver resolver, AionReleaseBaselineV3 baseline,
        AionInstalledClientV3 installed, AionV3ReceiptReplayGuard replay)
    {
        var secondArtifact = Encoding.UTF8.GetBytes("second independent synthetic update artifact");
        var second = Admit(Sign(Payload(spki, secondArtifact, "aion-0.1.3-dev", 3), signer), secondArtifact,
            resolver, baseline, installed, "abababab-abab-4bab-8bab-abababababab", "request-v3-concurrent", replay);
        const string installation = "efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef";
        var root = Path.Combine(Path.GetTempPath(), "aion-v3-prepare-race-" + Guid.NewGuid().ToString("N"));
        try
        {
            var owner = TestOwner();
            var selection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                "A", Digest('8'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('2')));
            using var store = new UpdateTransactionStore(root, installation);
            store.InitializeSelection(selection);
            var handler = new AionV3ServiceTransactionHandler(new(store, replay), store,
                new SharedCoreComponentEngine(store, owner, new ComponentExecutionActions()), owner);
            var firstTask = Task.Run(() =>
            {
                try { return handler.Prepare(first, 1, Digest('3'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('4')),
                    new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D")); }
                catch (Refusal) { return null; }
            });
            var secondTask = Task.Run(() =>
            {
                try { return handler.Prepare(second, 1, Digest('5'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('6')),
                    new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D")); }
                catch (Refusal) { return null; }
            });
            Task.WaitAll(firstTask, secondTask);
            var published = new[] { firstTask.Result, secondTask.Result }.Where(value => value is not null).ToArray();
            Check(published.Length == 1 && store.ReadTransaction()?.TransactionId == published[0]!.TransactionId,
                "concurrent different V3 transactions publish at most one candidate to the durable slot journal");
            Check(store.ReadSelection()?.Slot == "A", "concurrent Prepare never changes the active runtime slot");
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    private static void DurableCrashBoundaries(AionV3AdmittedReceipt admitted, AionV3ReceiptReplayGuard replay)
    {
        const string caller = "S-1-5-21-1001-2002-3003-1001";
        foreach (var point in new[] { "transaction-before-stage", "transaction-stage-flushed", "transaction-publication-readback" })
        {
            var root = Path.Combine(Path.GetTempPath(), "aion-v3-prepare-crash-" + Guid.NewGuid().ToString("N"));
            try
            {
                var owner = TestOwner(); var installation = Digest(point switch
                    { "transaction-before-stage" => '7', "transaction-stage-flushed" => '8', _ => '9' });
                var selection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                    "A", Digest('8'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('2')));
                var crashOnce = true;
                using var store = new UpdateTransactionStore(root, installation, observed =>
                {
                    if (crashOnce && observed == point)
                    {
                        crashOnce = false;
                        throw new IOException("synthetic interruption at " + point);
                    }
                });
                store.InitializeSelection(selection);
                var handler = new AionV3ServiceTransactionHandler(new(store, replay), store,
                    new SharedCoreComponentEngine(store, owner, new ComponentExecutionActions()), owner);
                var candidateData = DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('4'));
                try
                {
                    _ = handler.Prepare(admitted, 1, Digest('3'), candidateData,
                        new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
                    throw new Exception("expected synthetic journal interruption");
                }
                catch (IOException) { }
                var recovered = handler.Recover();
                Check(point == "transaction-before-stage" && recovered.Disposition == AionV3RecoveryDisposition.NoTransaction
                    || point == "transaction-stage-flushed" && recovered.Disposition == AionV3RecoveryDisposition.RecoveryRequired
                    || point == "transaction-publication-readback" && recovered.Disposition == AionV3RecoveryDisposition.Prepared
                        && recovered.EngineRetryAllowed,
                    "Prepare interruption at " + point + " is classified from durable journal state");
                if (point == "transaction-before-stage")
                {
                    var retried = handler.Prepare(admitted, 1, Digest('3'), candidateData,
                        new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
                    Check(retried.Phase == UpdateTransactionPhase.CandidateReady,
                        "Prepare retry is safe only after recovery proves no journal publication occurred");
                }
            }
            finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
        }

        foreach (var point in new[] { "transaction-before-stage", "transaction-stage-flushed", "transaction-publication-readback" })
        {
            var root = Path.Combine(Path.GetTempPath(), "aion-v3-execute-crash-" + Guid.NewGuid().ToString("N"));
            try
            {
                var owner = TestOwner(); var installation = Digest(point switch
                    { "transaction-before-stage" => 'a', "transaction-stage-flushed" => 'b', _ => 'c' });
                var selection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                    "A", Digest('8'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('4')));
                var armed = false;
                using var store = new UpdateTransactionStore(root, installation, observed =>
                {
                    if (armed && observed == point) throw new IOException("synthetic interruption at " + point);
                });
                store.InitializeSelection(selection);
                var engine = new SharedCoreComponentEngine(store, owner,
                    new ComponentExecutionActions(interruptAt: "engine-entered"));
                var handler = new AionV3ServiceTransactionHandler(new(store, replay), store, engine, owner);
                var prepared = handler.Prepare(admitted, 1, Digest('5'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('6')),
                    new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
                armed = true;
                try { _ = handler.Execute(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256); }
                catch (IOException) { }
                armed = false;
                var recovered = handler.Recover();
                Check(point == "transaction-before-stage" && recovered.Disposition == AionV3RecoveryDisposition.Prepared
                    && recovered.EngineRetryAllowed && engine.InvocationCount == 0
                    || point != "transaction-before-stage" && recovered.Disposition == AionV3RecoveryDisposition.RecoveryRequired
                    && !recovered.EngineRetryAllowed && engine.InvocationCount == 0,
                    "Execute CAS interruption at " + point + " is classified before retry policy");
                var retry = handler.Execute(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256);
                if (point == "transaction-before-stage")
                    Check(engine.InvocationCount == 1 && retry["engineInvoked"]?.GetValue<bool>() == true,
                        "reconnected Execute may start once after status proves the CAS was never published");
                else
                    Check(engine.InvocationCount == 0 && retry["engineInvoked"]?.GetValue<bool>() == false,
                        "reconnected Execute after " + point + " is status-only");
            }
            finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
        }

        var invokedRoot = Path.Combine(Path.GetTempPath(), "aion-v3-after-engine-crash-" + Guid.NewGuid().ToString("N"));
        try
        {
            var owner = TestOwner(); var installation = Digest('c');
            var selection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                "A", Digest('8'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('8')));
            using var store = new UpdateTransactionStore(invokedRoot, installation);
            store.InitializeSelection(selection);
            var engine = new SharedCoreComponentEngine(store, owner,
                new ComponentExecutionActions(interruptAt: "engine-entered"));
            var handler = new AionV3ServiceTransactionHandler(new(store, replay), store, engine, owner);
            var prepared = handler.Prepare(admitted, 1, Digest('9'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('a')),
                new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
            var result = handler.Execute(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256);
            _ = handler.Execute(prepared.TransactionId, prepared.RequestId, caller, admitted.Binding.BindingSha256);
            Check(engine.InvocationCount == 1 && result["kind"]?.GetValue<string>() == "recovery_required",
                "interruption at shared-core entry is reconciled without a second invocation");
        }
        finally { if (Directory.Exists(invokedRoot)) Directory.Delete(invokedRoot, true); }

        var sharedCoreBoundaries = new[]
        {
            ("engine-entered", UpdateTransactionPhase.QuiesceIntent, 0, false),
            ("after-quiescence", UpdateTransactionPhase.QuiesceIntent, 0, false),
            ("before-candidate-activation", UpdateTransactionPhase.CandidateLaunchIntent, 0, false),
            ("after-candidate-activation", UpdateTransactionPhase.CandidateLaunchIntent, 1, false),
            ("before-health-observation", UpdateTransactionPhase.TrialStarted, 1, false),
            ("during-rollback-before-platform-recovery", UpdateTransactionPhase.RollbackIntent, 1, true),
        };
        foreach (var (boundary, expectedPhase, activationCount, inRollback) in sharedCoreBoundaries)
        {
            var root = Path.Combine(Path.GetTempPath(), "aion-v3-shared-core-crash-" + Guid.NewGuid().ToString("N"));
            try
            {
                var owner = TestOwner(); var installation = Digest(boundary[0]);
                var selection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                    "A", Digest('8'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('2')));
                using var store = new UpdateTransactionStore(root, installation);
                store.InitializeSelection(selection);
                var actions = new ComponentExecutionActions(interruptAt: boundary)
                {
                    Quiescence = (transaction, cancellationToken) =>
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        return Task.FromResult<UpdateDataWriteFenceEvidence?>(new(
                            transaction.TransactionId, transaction.RequestId, transaction.PreviousDataGeneration.Id,
                            "component-test-fence:" + transaction.TransactionId, Digest('d'), true));
                    },
                    TrialWriteProtection = (_, cancellationToken) =>
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        return Task.FromResult(true);
                    },
                };
                var engine = new SharedCoreComponentEngine(store, owner, actions);
                var handler = new AionV3ServiceTransactionHandler(new(store, replay), store, engine, owner);
                var prepared = handler.Prepare(admitted, 1, Digest('3'),
                    DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('4')),
                    new TunnelSnapshot(false, false, null), Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
                var interrupted = handler.Execute(prepared.TransactionId, prepared.RequestId, caller,
                    admitted.Binding.BindingSha256);
                var current = store.ReadTransaction();
                Check(interrupted["kind"]?.GetValue<string>() == "recovery_required"
                    && current?.Phase == expectedPhase && handler.Recover().Disposition == AionV3RecoveryDisposition.RecoveryRequired,
                    "shared-core interruption at " + boundary + " is durable and fail-closed");
                Check(actions.CandidateActivations == activationCount
                    && (!inRollback || current?.Phase == UpdateTransactionPhase.RollbackIntent),
                    "shared-core side-effect boundary at " + boundary + " is not automatically replayed");
            }
            finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
        }
    }

    private static ProcessOwner TestOwner() => new(Environment.ProcessId, "1",
        Path.GetFullPath(Environment.ProcessPath ?? throw new Exception("test process path unavailable")));

    private static void JournalLifecycle(AionV3AdmittedReceipt admitted, AionV3ReceiptReplayGuard replay)
    {
        const string installation = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
        const string caller = "S-1-5-21-1001-2002-3003-1001";
        var staleRoot = Path.Combine(Path.GetTempPath(), "aion-v3-stale-runtime-binding-" + Guid.NewGuid().ToString("N"));
        try
        {
            var owner = TestOwner();
            var staleSelection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                "A", Digest('7'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('1')));
            using var staleStore = new UpdateTransactionStore(staleRoot, installation);
            staleStore.InitializeSelection(staleSelection);
            var staleCoordinator = new AionV3TransactionCoordinator(staleStore, replay);
            Refuses("AION_UPDATE_TRANSACTION_BINDING_MISMATCH", () => staleCoordinator.Prepare(admitted, 1, Digest('3'),
                DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('4')),
                new TunnelSnapshot(false, false, null), owner, Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D")));
            Check(staleStore.ReadTransaction() is null,
                "V3 Prepare rejects a receipt binding for a different active runtime before journal publication");
        }
        finally { if (Directory.Exists(staleRoot)) Directory.Delete(staleRoot, true); }

        var root = Path.Combine(Path.GetTempPath(), "aion-v3-journal-lifecycle-" + Guid.NewGuid().ToString("N"));
        try
        {
            var owner = new ProcessOwner(Environment.ProcessId, "1",
                Path.GetFullPath(Environment.ProcessPath ?? throw new Exception("test process path unavailable")));
            var previousData = DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('1'));
            var selection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                "A", Digest('8'), previousData);
            using var store = new UpdateTransactionStore(root, installation);
            store.InitializeSelection(selection);
            var coordinator = new AionV3TransactionCoordinator(store, replay);
            var prepared = coordinator.Prepare(admitted, 1, Digest('3'),
                DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('4')),
                new TunnelSnapshot(false, false, null), owner, Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
            Check(prepared.Phase == UpdateTransactionPhase.CandidateReady
                && prepared.TransactionId == admitted.Binding.TransactionId
                && prepared.RequestId == admitted.Binding.RequestId
                && prepared.ReleaseId == admitted.Receipt.ReleaseId
                && prepared.ReleaseEnvelopeDigest == admitted.Receipt.EnvelopeSha256
                && prepared.CandidateVersion == admitted.Receipt.Version
                && prepared.CandidateSlotDigest == Digest('3')
                && prepared.V3ReceiptBindingSha256 == admitted.Binding.BindingSha256
                && prepared.AuthenticatedCallerSid == caller,
                "V3 prepare persists signed release, candidate slot, request, caller and receipt binding into the existing journal");

            var replayProposedData = DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('a'));
            var samePrepare = coordinator.Prepare(admitted, 1, Digest('3'), replayProposedData,
                prepared.Tunnel, owner, prepared.MaintenanceEpoch, prepared.OperationNonce);
            Check(samePrepare.Digest == prepared.Digest && samePrepare.Revision == prepared.Revision
                && samePrepare.CandidateDataGeneration == prepared.CandidateDataGeneration,
                "repeated Prepare for the same V3 identity returns the first durable data generation without replacing it");
            Refuses("AION_UPDATE_DUPLICATE_REQUEST_CONFLICT", () => coordinator.Prepare(admitted, 1, Digest('9'),
                prepared.CandidateDataGeneration, prepared.Tunnel, owner, prepared.MaintenanceEpoch, prepared.OperationNonce));
            Check(store.ReadTransaction()?.Digest == prepared.Digest,
                "duplicate request with a changed package-to-slot identity cannot replace the durable candidate");

            var start = coordinator.BeginExecute(prepared.TransactionId, prepared.RequestId, caller,
                admitted.Binding.BindingSha256, owner);
            Check(start.StartEngine && start.Transaction.Phase == UpdateTransactionPhase.QuiesceIntent,
                "Execute records the durable side-effect boundary before handing control to the existing engine");
            var retry = coordinator.BeginExecute(prepared.TransactionId, prepared.RequestId, caller,
                admitted.Binding.BindingSha256, owner);
            Check(!retry.StartEngine && retry.Transaction.Digest == start.Transaction.Digest,
                "lost Execute response reconciles journal status and does not start the engine twice");
            Check(coordinator.Status(prepared.TransactionId, prepared.RequestId, caller,
                admitted.Binding.BindingSha256).Phase == UpdateTransactionPhase.QuiesceIntent,
                "status is reconciled using transaction, request, caller and receipt binding");
            Refuses("AION_UPDATE_CALLER_IDENTITY_MISMATCH", () => coordinator.Status(prepared.TransactionId,
                prepared.RequestId, "S-1-5-21-1001-2002-3003-1002", admitted.Binding.BindingSha256));
            Refuses("AION_UPDATE_TRANSACTION_BINDING_MISMATCH", () => coordinator.Status(prepared.TransactionId,
                prepared.RequestId, caller, Digest('f')));
            Refuses("UPDATE_EXECUTION_ALREADY_STARTED", () => coordinator.Abort(prepared.TransactionId,
                prepared.RequestId, caller, admitted.Binding.BindingSha256, owner));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }

        var abortRoot = Path.Combine(Path.GetTempPath(), "aion-v3-journal-abort-" + Guid.NewGuid().ToString("N"));
        try
        {
            var owner = new ProcessOwner(Environment.ProcessId, "1",
                Path.GetFullPath(Environment.ProcessPath ?? throw new Exception("test process path unavailable")));
            var selection = SlotSelection.Create(installation, 1, 1, "none", owner, Guid.NewGuid().ToString("D"),
                "A", Digest('8'), DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('6')));
            using var store = new UpdateTransactionStore(abortRoot, installation);
            store.InitializeSelection(selection);
            var coordinator = new AionV3TransactionCoordinator(store, replay);
            var prepared = coordinator.Prepare(admitted, 1, Digest('7'),
                DataGeneration.Create(Guid.NewGuid().ToString("D"), Digest('8')),
                new TunnelSnapshot(false, false, null), owner, Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D"));
            var aborted = coordinator.Abort(prepared.TransactionId, prepared.RequestId, caller,
                admitted.Binding.BindingSha256, owner);
            Check(aborted.Phase == UpdateTransactionPhase.Aborted && aborted.SafeToStart
                && store.ReadSelection() is { } selected && selected.Generation == aborted.Generation
                && selected.TransactionId == aborted.TransactionId && selected.Slot == aborted.PreviousSlot
                && selected.DataGeneration == aborted.PreviousDataGeneration,
                "Abort durably closes an unexecuted V3 prepare while retaining the exact prior slot and data generation");
            Check(coordinator.Abort(prepared.TransactionId, prepared.RequestId, caller,
                admitted.Binding.BindingSha256, owner).Digest == aborted.Digest,
                "repeated Abort is idempotent after readback");
            Refuses("UPDATE_TRANSACTION_ABORTED", () => coordinator.BeginExecute(prepared.TransactionId,
                prepared.RequestId, caller, admitted.Binding.BindingSha256, owner));
        }
        finally
        {
            if (Directory.Exists(abortRoot)) Directory.Delete(abortRoot, true);
        }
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
        AionV3ReceiptReplayGuard replay, string callerSid = "S-1-5-21-1001-2002-3003-1001")
        => AionV3ServiceAdmission.Admit(envelope, receipt => receipt.VerifyArtifact(artifact), resolver, Now,
            baseline, installed, callerSid, transactionId, requestId, replay);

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

    private static JsonObject Payload(byte[] spki, byte[] artifact, string releaseId = "aion-0.1.2-dev",
        ulong sequence = 2, int targetDataSchema = 2)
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
                ["fromDataSchema"] = 1, ["toDataSchema"] = targetDataSchema, ["contractSha256"] = new string('b', 64),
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
