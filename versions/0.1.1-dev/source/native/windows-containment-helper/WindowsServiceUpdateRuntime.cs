using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Lnwjud.UpdateWorker;

namespace Lnwjud.Containment;

internal sealed partial class WindowsServiceUpdateRuntime : IDisposable
{
    private readonly object gate = new();
    private readonly string stateRoot;
    private readonly string installationRoot;
    private readonly ReleaseTrustPolicy policy;
    private readonly AionV3PolicySigningKeyResolver receiptTrust;
    private readonly AionV3ReceiptReplayGuard receiptReplayGuard;
    private WindowsStoreIO? store;
    private UpdateTransactionStore? transactions;
    private NativeUpdateEligibility? eligibility;
    private NativeInstalledUpdate? installed;
    private AionV3TransactionCoordinator? v3Coordinator;
    private NativePreparation? prepared;
    private NativeDesktopSession? session;
    private string? failure;
    private readonly List<AttestationOwner> heldVerifiers = [];

    private WindowsServiceUpdateRuntime(string stateRoot, string installationRoot)
    {
        this.stateRoot = stateRoot;
        this.installationRoot = installationRoot;
        policy = ReleaseTrustPolicy.Embedded();
        receiptTrust = new AionV3PolicySigningKeyResolver(policy);
        receiptReplayGuard = new AionV3ReceiptReplayGuard(PersistReceiptBinding);
    }

    internal static WindowsServiceUpdateRuntime Installed(ServiceEndpointIdentity.ProductionServiceAuthority authority, string serviceStore)
    {
        authority.RequireActive();
        using var parent = ServiceEndpointIdentity.OpenProtected(serviceStore, true);
        var runtime = new WindowsServiceUpdateRuntime(Path.Combine(serviceStore, "update-authority"), authority.InstallationRoot);
        runtime.OpenExisting();
        return runtime;
    }

    private void OpenExisting()
    {
        try
        {
            if (!StateExists()) return;
            using var directory = ServiceEndpointIdentity.OpenProtected(stateRoot, true);
            store = new WindowsStoreIO(stateRoot);
            if (store.Read("installation.pending.json") is not null || store.Read("offer.pending.json") is not null)
                throw new Refusal("UPDATE_AUTHORITY_PUBLICATION_PENDING");
            installed = NativeInstalledUpdate.Decode((store.Read("installation.json") ?? throw new Refusal("UPDATE_ENROLLMENT_UNVERIFIED")).Bytes);
            RestoreReceiptBindings();
            eligibility = NativeUpdateEligibility.Open(store, installed.InstallationId);
            transactions = new UpdateTransactionStore(store, installed.InstallationId);
            v3Coordinator = new AionV3TransactionCoordinator(transactions, receiptReplayGuard);
            var transaction = transactions.ReadTransaction();
            if (transaction?.Phase == UpdateTransactionPhase.Committed) ReconcileCommittedInstallation(transaction);
            if (transaction is not { SafeToStart: false }
                && eligibility.Inspect(installed.OwnerSid).Reason == "UPDATE_COLD_EPOCH_REQUIRED") eligibility.StartColdEpoch(installed.OwnerSid);
        }
        catch (Refusal error) { failure = error.Reason; }
        catch { failure = "UPDATE_AUTHORITY_UNAVAILABLE"; }
    }

    internal void BeforeOpaqueDispatch(string sid)
    {
        lock (gate)
        {
            RequireExisting(sid);
            if (eligibility is null) throw new IOException("UPDATE_ENROLLMENT_UNVERIFIED");
            try { eligibility.BeforeOpaqueDispatch(sid); }
            catch (Refusal error) { throw new IOException(error.Reason, error); }
        }
    }

    internal JsonObject Inspect(string sid)
    {
        lock (gate)
        {
            try
            {
                RequireExisting(sid);
                var negotiation = AionV3ServiceAdmission.Negotiate(policy);
                if (!negotiation.SchemaSupported || !negotiation.AuthorityTrusted)
                    return UpdateUnavailable(negotiation.Reason);
                if (installed?.Accepted != true || eligibility is null || transactions is null)
                    return UpdateUnavailable("UPDATE_BASELINE_ACCEPTANCE_REQUIRED");
                var current = transactions.ReadTransaction();
                if (current is { SafeToStart: false }) return UpdateUnavailable("UPDATE_TRANSACTION_PENDING", "held");
                _ = eligibility.ClosingPosition(sid);
                return UpdateUnavailable("AION_RELEASE_RECEIPT_REQUIRED");
            }
            catch (Refusal error) { return UpdateUnavailable(error.Reason); }
            catch { return UpdateUnavailable("UPDATE_AUTHORITY_UNAVAILABLE"); }
        }
    }

    internal JsonObject Handle(string command, JsonElement arguments, AuthenticatedPipeCaller caller)
    {
        lock (gate)
        {
            if (command == "update_status")
            {
                if (installed is null || installed.OwnerSid != caller.Sid) throw new Refusal("UPDATE_OWNER_MISMATCH");
            }
            else RequireExisting(caller.Sid);
            var input = Wire.Object(JsonSerializer.SerializeToUtf8Bytes(arguments));
            return command switch
            {
                "update_enroll" => Enroll(input, caller),
                "update_prepare" => Prepare(input, caller.Sid),
                "update_abort" => AbortPreparation(input, caller.Sid),
                "update_execute" => Execute(input, caller.Sid),
                "update_status" => ReadStatus(input, caller.Sid),
                "update_boot" => Boot(input, caller.Sid),
                _ => throw new Refusal("UPDATE_COMMAND_UNSUPPORTED"),
            };
        }
    }

    private void EnsureManualBaseline(AuthenticatedPipeCaller caller)
    {
        if (installed is not null) { RequireExisting(caller.Sid); return; }
        if (StateExists()) throw new Refusal("UPDATE_ENROLLMENT_UNVERIFIED");
        var local = LocalLayout();
        var initial = NativeInstalledUpdate.PlannedData(caller.Sid, Guid.NewGuid().ToString("D"));
        var identity = ReleaseTrustPolicy.Hash(Wire.Utf8.GetBytes(Path.GetFullPath(installationRoot).ToUpperInvariant()
            + "|" + local.Launcher.Sha256 + "|" + local.Service.Sha256));
        Directory.CreateDirectory(stateRoot);
        using var root = ServiceEndpointIdentity.OpenProtected(stateRoot, true);
        store = new WindowsStoreIO(stateRoot);
        RestoreReceiptBindings();
        var profile = NativeUpdateData.DefaultProfile(caller.PrimaryToken.DangerousGetHandle());
        installed = new(identity, caller.Sid, profile, Convert.ToBase64String(EncodeLayout(local)), null, null, null,
            null, 0, 0, ReleaseAuthorizationPurpose.Baseline, new(StringComparer.Ordinal) { [initial.Id] = profile });
        NativeInstalledUpdate.Publish(store, "installation", installed.Encode());
        eligibility = NativeUpdateEligibility.Enroll(store, identity, caller.Sid);
        transactions = new UpdateTransactionStore(store, identity);
        v3Coordinator = new AionV3TransactionCoordinator(transactions, receiptReplayGuard);
        transactions.InitializeSelection(SlotSelection.Create(identity, 1, 1, "none", WindowsStoreIO.CurrentOwner(),
            Guid.NewGuid().ToString("D"), "A", local.Manifest.Sha256, initial));
    }

    private JsonObject Enroll(JsonObject input, AuthenticatedPipeCaller caller)
    {
        Wire.Fields(input, "packageDirectory");
        AionUpdateAuthorityContract.Require(policy);
        if (installed is null || store is null || transactions is null) throw new Refusal("UPDATE_MANAGED_LAUNCH_REQUIRED");
        if (installed.Accepted) return new() { ["kind"] = "enrolled", ["installationId"] = installed.InstallationId,
            ["version"] = installed.Version, ["releaseIdentity"] = installed.IdentityDigest };
        using var package = AuthenticatedBaselinePackage.Open(Wire.Text(input, "packageDirectory"), policy, Now());
        VerifyEvidence(package.Authorization, package.Files);
        var layout = package.ReadInstalledLayout();
        var selection = transactions.ReadSelection() ?? throw new Refusal("UPDATE_SLOT_SELECTION_MISSING");
        if (selection.Slot != "A" || selection.SlotDigest != layout.Manifest.Sha256) throw new Refusal("UPDATE_BASELINE_SLOT_MISMATCH");
        VerifyStable(layout);
        NativeUpdatePayload.VerifySlot(Path.Combine(installationRoot, "slots", "A"), layout.Manifest,
            layout.ReadManifest(ReadProtected(Path.Combine(installationRoot, "slots", "A", "manifest.json"), WindowsBaselineLayout.MaximumManifestBytes)));
        var signed = package.Authorization;
        var release = signed.Payload.GetProperty("release");
        var artifact = SignedRelease.Identity(release.GetProperty("artifact"));
        NativeUpdatePayload.VerifyFile(Path.Combine(installationRoot, "update-baseline", artifact.Name), new(artifact.Name, artifact.SizeBytes, artifact.Sha256));
        var now = Now().UnixSeconds;
        var acceptance = ReleaseTrustPolicy.Hash(Wire.Encode(new JsonObject { ["installationId"] = installed.InstallationId,
            ["ownerSid"] = caller.Sid, ["releaseEnvelopeSha256"] = signed.EnvelopeSha256, ["layoutSha256"] = layout.Sha256,
            ["slotSha256"] = selection.SlotDigest, ["dataGenerationId"] = selection.DataGeneration.Id, ["acceptedAt"] = Wire.Decimal(now) }));
        installed = installed with { Envelope = Convert.ToBase64String(package.Files.Read("RELEASE.json", ReleaseSchema.AuthorizationV2().EnvelopeBytes)),
            IdentityDigest = signed.IdentitySha256, AcceptanceDigest = acceptance, AcceptedAt = now,
            Version = ReleaseValues.Text(release, "version"), Sequence = ReleaseValues.Number(release, "releaseSequence"),
            Layout = Convert.ToBase64String(package.Files.Read("INSTALL-LAYOUT.json", 65536)) };
        NativeInstalledUpdate.Publish(store, "installation", installed.Encode());
        return new() { ["kind"] = "enrolled", ["installationId"] = installed.InstallationId, ["version"] = installed.Version,
            ["releaseIdentity"] = installed.IdentityDigest };
    }

    private JsonObject Prepare(JsonObject input, string sid)
    {
        Wire.Fields(input, "packageDirectory", "requestId", "tunnel");
        if (!Wire.Identifier(Wire.Text(input, "requestId"))) throw new Refusal("UPDATE_REQUEST_ID_INVALID");
        if (installed?.Accepted != true || eligibility is null || store is null || transactions is null)
            throw new Refusal("UPDATE_BASELINE_ACCEPTANCE_REQUIRED");

        var packageDirectory = Wire.Text(input, "packageDirectory");
        using var files = new EnrollmentPackageFiles(packageDirectory);
        var envelope = files.Read(AionV3ServiceAdmission.ReceiptFileName, AionReleaseAuthorizationV3.MaximumEnvelopeBytes);
        var requestId = Wire.Text(input, "requestId");
        var priorBinding = receiptReplayGuard.FindRequest(requestId, sid);
        var transactionId = priorBinding?.TransactionId ?? Guid.NewGuid().ToString("D");
        var baseline = new AionReleaseBaselineV3(installed.Version!, installed.Sequence,
            new HashSet<string>(installed.FailedCandidates, StringComparer.Ordinal));
        var selection = transactions.ReadSelection() ?? throw new Refusal("UPDATE_SLOT_SELECTION_MISSING");
        if (selection.Slot is not ("A" or "B")) throw new Refusal("UPDATE_SLOT_NAME_INVALID");
        var runtimeLayout = installed.ReadLayout();
        if (!StringComparer.Ordinal.Equals(selection.SlotDigest, runtimeLayout.Manifest.Sha256))
            throw new Refusal("AION_UPDATE_RUNTIME_BUILD_IDENTITY_INVALID");
        var activeSlotPath = Path.Combine(installationRoot, "slots", selection.Slot);
        var activeManifest = ReadProtected(Path.Combine(activeSlotPath, "manifest.json"),
            WindowsBaselineLayout.MaximumManifestBytes);
        NativeUpdatePayload.VerifySlot(activeSlotPath, runtimeLayout.Manifest, runtimeLayout.ReadManifest(activeManifest));
        var installedClient = new AionInstalledClientV3(installed.Version!, AionUpdateAuthorityContract.WorkerProtocol,
            AionUpdateAuthorityContract.ServiceProtocol, AionUpdateAuthorityContract.AuthorizationProtocolV2,
            installed.DataSchema, selection.SlotDigest);
        var admitted = AionV3ServiceAdmission.Admit(envelope,
            receipt => AionV3ServiceAdmission.VerifyTransactionalPackage(files, receipt, policy.MaximumPackage),
            receiptTrust, Now().UnixSeconds, baseline, installedClient, sid, transactionId,
            requestId, receiptReplayGuard);
        receiptReplayGuard.RequireBound(admitted.Binding);
        // The service verifies the ZIP manifest and every package entry itself before the closed
        // production execution gate is consulted. This is read-only admission work, not staging.
        using var verifiedPayload = AionV3PackageTransactionHandoff.OpenVerifiedPackage(files, admitted,
            policy.MaximumPackage, runtimeLayout);

        if (!AionV3ServiceAdmission.ProductionExecutionGateEnabled)
            throw new Refusal("AION_UPDATE_PRODUCTION_EXECUTION_GATE_CLOSED");
        throw new Refusal("AION_UPDATE_EXECUTION_UNAVAILABLE");
    }

    private JsonObject AbortPreparation(JsonObject input, string sid)
    {
        Wire.Fields(input, "transactionId", "challenge", "requestId");
        var id = Wire.Text(input, "transactionId");
        var durable = transactions?.ReadTransaction();
        if (durable is { V3ReceiptBindingSha256: not null } && durable.TransactionId == id)
        {
            WindowsServiceUpdateRequestIdentity.RequireMatch(Wire.Text(input, "requestId"), durable.RequestId);
            var aborted = (v3Coordinator ?? new AionV3TransactionCoordinator(transactions!, receiptReplayGuard))
                .Abort(id, durable.RequestId, sid, durable.V3ReceiptBindingSha256, WindowsStoreIO.CurrentOwner());
            return new() { ["kind"] = "aborted", ["transactionId"] = aborted.TransactionId,
                ["requestId"] = aborted.RequestId, ["phase"] = aborted.Phase.ToString(), ["safeToStart"] = aborted.SafeToStart };
        }
        if (transactions?.ReadTransaction()?.TransactionId == id) throw new Refusal("UPDATE_EXECUTION_ALREADY_STARTED");
        if (prepared is null || prepared.TransactionId != id || prepared.Confirmation != Wire.Text(input, "challenge"))
            throw new Refusal("UPDATE_PREPARATION_UNKNOWN");
        RequirePreparedAdmission(prepared, sid, id, Wire.Text(input, "requestId"));
        WindowsServiceUpdateRequestIdentity.RequireMatch(WindowsServiceUpdateRequestIdentity.RequiredRequestId(input), prepared.RequestId);
        prepared.Dispose(); prepared = null;
        return new() { ["kind"] = "aborted", ["transactionId"] = id };
    }

    private JsonObject Execute(JsonObject input, string sid)
    {
        Wire.Fields(input, "transactionId", "challenge", "requestId");
        var durable = transactions?.ReadTransaction();
        if (durable is { V3ReceiptBindingSha256: not null } && durable.TransactionId == Wire.Text(input, "transactionId"))
        {
            WindowsServiceUpdateRequestIdentity.RequireMatch(Wire.Text(input, "requestId"), durable.RequestId);
            if (!AionV3ServiceAdmission.ProductionExecutionGateEnabled)
                throw new Refusal("AION_UPDATE_PRODUCTION_EXECUTION_GATE_CLOSED");
            throw new Refusal("AION_UPDATE_EXECUTION_UNAVAILABLE");
        }
        var preparation = prepared ?? throw new Refusal("UPDATE_PREPARATION_MISSING");
        if (installed is null || eligibility is null || transactions is null || store is null || session is null
            || preparation.TransactionId != Wire.Text(input, "transactionId") || preparation.Confirmation != Wire.Text(input, "challenge")
            || preparation.ExpiresAt <= DateTimeOffset.UtcNow || session.Updating) throw new Refusal("UPDATE_CONFIRMATION_INVALID");
        RequirePreparedAdmission(preparation, sid, Wire.Text(input, "transactionId"), Wire.Text(input, "requestId"));
        WindowsServiceUpdateRequestIdentity.RequireMatch(WindowsServiceUpdateRequestIdentity.RequiredRequestId(input), preparation.RequestId);
        var position = eligibility.ClosingPosition(sid);
        var selection = transactions.ReadSelection() ?? throw new Refusal("UPDATE_SLOT_SELECTION_MISSING");
        preparation.Package.Files.RecheckAll();
        _ = ReleaseAuthorizationV2.Authenticate(preparation.Package.Files.Read("RELEASE.json", ReleaseSchema.AuthorizationV2().EnvelopeBytes), policy, Now(), ReleaseAuthorizationPurpose.Update);
        var candidate = preparation.Package.Metadata.Candidate;
        var release = candidate.Payload.GetProperty("release");
        var previous = transactions.ReadTransaction();
        var transaction = UpdateTransactionJournal.Create(selection, previous?.Digest ?? "none", WindowsStoreIO.CurrentOwner(),
            preparation.RequestId, ReleaseValues.Text(release, "releaseId"), policy.Revision, candidate.EnvelopeSha256,
            ReleaseValues.Text(release, "version"), preparation.Payload.Layout.Manifest.Sha256, preparation.Data,
            preparation.Tunnel, preparation.TransactionId, position.Epoch, Guid.NewGuid().ToString("D"),
            preparation.V3Binding.BindingSha256, preparation.CallerSid);
        var offer = new JsonObject { ["transactionId"] = transaction.TransactionId, ["packageDirectory"] = preparation.Directory,
            ["previousDataPath"] = installed.DataPath(selection.DataGeneration), ["snapshotDigest"] = null, ["snapshotPath"] = null,
            ["artifactSha256"] = SignedRelease.Identity(release.GetProperty("artifact")).Sha256, ["candidateInstallation"] = null };
        NativeInstalledUpdate.Publish(store, "offer", offer);
        transaction = transactions.PersistTransaction(transaction, previous?.Digest ?? "none");
        eligibility.Close(sid, position, transaction.TransactionId);
        transaction = Advance(transaction, UpdateTransactionPhase.QuiesceIntent);
        session.Updating = true;
        prepared = null;
        _ = RunTransactionAsync(session, preparation, offer);
        return new() { ["kind"] = "accepted", ["transactionId"] = transaction.TransactionId };
    }

    private async Task RunTransactionAsync(NativeDesktopSession desktop, NativePreparation preparation, JsonObject offer)
    {
        try
        {
            var start = transactions?.ReadTransaction() ?? throw new Refusal("UPDATE_TRANSACTION_MISSING");
            var core = new UpdateTransactionExecutionCore(transactions!, WindowsStoreIO.CurrentOwner);
            var actions = new RuntimeExecutionActions(this, desktop, preparation, offer);
            var result = await core.ExecuteAsync(start, actions).ConfigureAwait(false);
            if (result.RecoveryRequired)
            {
                lock (gate)
                {
                    failure = result.Reason ?? "UPDATE_TRANSACTION_RECOVERY_REQUIRED";
                    desktop.Ready.TrySetException(new IOException(failure));
                }
            }
        }
        catch { lock (gate) { failure = "UPDATE_ROLLBACK_UNVERIFIED"; desktop.Ready.TrySetException(new IOException(failure)); } }
        finally { preparation.Dispose(); }
    }

    private sealed class RuntimeExecutionActions(WindowsServiceUpdateRuntime runtime, NativeDesktopSession desktop,
        NativePreparation preparation, JsonObject offer) : IUpdateTransactionExecutionActions
    {
        private string? seal;
        private NativeInstalledUpdate? candidateInstallation;

        public async Task<UpdateDataWriteFenceEvidence?> QuiesceAsync(UpdateTransactionJournal transaction,
            CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            await WaitForOldDesktopAsync(desktop).ConfigureAwait(false);
            // Desktop process exit does not prove every application writer is fenced. V3 migration
            // remains fail-closed until the service owns and verifies that platform contract.
            return null;
        }

        public Task ExecuteMigrationAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken)
            => Task.FromException(new Refusal("AION_UPDATE_MIGRATION_EXECUTOR_UNAVAILABLE"));

        public Task<bool> EnsureTrialWriteProtectionAsync(UpdateTransactionJournal transaction,
            CancellationToken cancellationToken)
            => Task.FromResult(false);

        public Task StopTunnelAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            // No service-owned tunnel stop and observable acknowledgement contract exists. Fail closed
            // before the core can publish TunnelStopped as an observed lifecycle fact.
            throw new Refusal("AION_TUNNEL_STOP_UNAVAILABLE");
        }

        public Task PrepareCandidateAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (transaction.V3MigrationRequired)
            {
                var migration = transaction.V3MigrationExecution;
                if (migration is not { State: "complete" }
                    || migration.TransactionId != transaction.TransactionId
                    || migration.RequestId != transaction.RequestId
                    || migration.CandidateDataGenerationId != transaction.CandidateDataGeneration.Id
                    || migration.ResultManifestSha256 != transaction.CandidateDataGeneration.ManifestDigest)
                    throw new Refusal("AION_UPDATE_MIGRATION_RECOVERY_REQUIRED");

                // The storage executor's generation root is not yet bound to the installed profile path.
                // Never replace its verified result with the legacy clone pipeline.
                throw new Refusal("AION_UPDATE_MIGRATED_DATA_HANDOFF_UNAVAILABLE");
            }
            lock (runtime.gate)
            {
                seal = runtime.eligibility!.Seal(transaction.TransactionId);
                var profiles = Path.Combine(runtime.stateRoot, "profiles"); Directory.CreateDirectory(profiles);
                var backup = Path.Combine(profiles, Guid.NewGuid().ToString("D"));
                var digest = NativeUpdateData.CloneNew(Wire.Text(offer, "previousDataPath"), backup, desktop.Token);
                var candidateData = Path.Combine(profiles, preparation.Data.Id);
                if (NativeUpdateData.CloneNew(backup, candidateData) != digest) throw new Refusal("UPDATE_PROFILE_COPY_CHANGED");
                offer["snapshotDigest"] = digest; offer["snapshotPath"] = backup; NativeInstalledUpdate.Publish(runtime.store!, "offer", offer);
                runtime.installed = runtime.installed! with { DataPaths = new(runtime.installed!.DataPaths, StringComparer.Ordinal)
                    { [transaction.PreviousDataGeneration.Id] = backup, [transaction.CandidateDataGeneration.Id] = candidateData } };
                NativeInstalledUpdate.Publish(runtime.store!, "installation", runtime.installed.Encode());
                var slots = Path.Combine(runtime.installationRoot, "slots");
                var target = Path.Combine(slots, transaction.CandidateSlot);
                if (Directory.Exists(target))
                {
                    var retired = Path.Combine(slots, "retired-" + Guid.NewGuid().ToString("D"));
                    if (!Path.GetFullPath(retired).StartsWith(Path.GetFullPath(slots) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new Refusal("UPDATE_SLOT_PATH_UNSAFE");
                    Directory.Move(target, retired);
                }
                preparation.Payload.ExtractNewSlot(slots, transaction.CandidateSlot);
            }
            return Task.CompletedTask;
        }

        public Task ActivateCandidateAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (transaction.V3ReceiptBindingSha256 is not null)
                throw new Refusal("AION_UPDATE_TRIAL_WRITE_PROTECTION_UNAVAILABLE");
            lock (runtime.gate)
            {
                var candidateData = runtime.installed!.DataPath(transaction.CandidateDataGeneration);
                NativeUpdateData.MakeWritable(candidateData, runtime.installed.OwnerSid);
                runtime.StartDesktop(desktop, transaction.CandidateSlot, preparation.Payload.Layout,
                    transaction.CandidateDataGeneration, transaction.CandidateVersion, transaction, false, advanceTransaction: false);
            }
            return Task.CompletedTask;
        }

        public Task<NativeUpdateHealthEvidence> ObserveCandidateAsync(UpdateTransactionJournal transaction,
            CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return desktop.Health.Task.WaitAsync(TimeSpan.FromSeconds(120), cancellationToken);
        }

        public Task CommitCandidateAsync(UpdateTransactionJournal transaction, NativeUpdateHealthEvidence evidence,
            CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            lock (runtime.gate)
            {
                var signed = preparation.Package.Metadata.Candidate;
                candidateInstallation = runtime.installed! with
                {
                    Envelope = Convert.ToBase64String(preparation.Package.Files.Read("RELEASE.json", ReleaseSchema.AuthorizationV2().EnvelopeBytes)),
                    IdentityDigest = signed.IdentitySha256, AcceptanceDigest = ReleaseTrustPolicy.Hash(transaction.Encode()),
                    Version = transaction.CandidateVersion, AcceptedAt = Now().UnixSeconds,
                    Sequence = ReleaseValues.Number(signed.Payload.GetProperty("release"), "releaseSequence"),
                    Purpose = ReleaseAuthorizationPurpose.Update,
                    Layout = Convert.ToBase64String(preparation.Package.Files.Read("INSTALL-LAYOUT.json", 65536)),
                    DataPaths = runtime.installed.DataPaths.Where(entry => entry.Key == transaction.PreviousDataGeneration.Id
                        || entry.Key == transaction.CandidateDataGeneration.Id)
                        .ToDictionary(entry => entry.Key, entry => entry.Value, StringComparer.Ordinal),
                };
                offer["candidateInstallation"] = candidateInstallation.Encode(); NativeInstalledUpdate.Publish(runtime.store!, "offer", offer);
            }
            return Task.CompletedTask;
        }

        public async Task PrepareRollbackAsync(UpdateTransactionJournal transaction, Exception failure,
            CancellationToken cancellationToken)
        {
            desktop.Process?.Cancel();
            await WaitForOldDesktopAsync(desktop).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            lock (runtime.gate)
            {
                seal ??= runtime.eligibility!.Seal(transaction.TransactionId);
                runtime.QuarantineCandidate(transaction);
            }
        }

        public Task ActivatePreviousAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            lock (runtime.gate)
            {
                runtime.PrepareRollbackData(transaction);
                runtime.StartDesktop(desktop, transaction.PreviousSlot, runtime.installed!.ReadLayout(),
                    transaction.PreviousDataGeneration, runtime.installed.Version!, transaction, true, advanceTransaction: false);
            }
            return Task.CompletedTask;
        }

        public Task<NativeUpdateHealthEvidence> ObservePreviousAsync(UpdateTransactionJournal transaction,
            CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return desktop.Health.Task.WaitAsync(TimeSpan.FromSeconds(120), cancellationToken);
        }

        public Task CompleteCommitAsync(UpdateTransactionJournal transaction, NativeUpdateHealthEvidence evidence,
            CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            lock (runtime.gate)
            {
                var accepted = candidateInstallation ?? throw new Refusal("UPDATE_COMMIT_STATE_MISSING");
                runtime.installed = accepted with { AcceptanceDigest = ReleaseTrustPolicy.Hash(transaction.Encode()) };
                NativeInstalledUpdate.Publish(runtime.store!, "installation", runtime.installed.Encode());
                runtime.eligibility!.ReopenWithVerifiedWriter(transaction.TransactionId, seal!, desktop.Witness!);
                desktop.Registered = true; desktop.Updating = false;
                desktop.Ready.TrySetResult(new() { ["kind"] = "committed", ["safeToStart"] = true,
                    ["transactionId"] = transaction.TransactionId });
            }
            return Task.CompletedTask;
        }

        public Task CompleteRollbackAsync(UpdateTransactionJournal transaction, Exception failure,
            NativeUpdateHealthEvidence evidence, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            lock (runtime.gate)
            {
                runtime.eligibility!.ReopenWithVerifiedWriter(transaction.TransactionId, seal!, desktop.Witness!);
                desktop.Registered = true; desktop.Updating = false;
                desktop.Ready.TrySetResult(new() { ["kind"] = "rolled_back", ["safeToStart"] = true,
                    ["transactionId"] = transaction.TransactionId,
                    ["reason"] = failure is Refusal refusal ? refusal.Reason : "UPDATE_CANDIDATE_FAILED" });
            }
            return Task.CompletedTask;
        }

        public void Boundary(string name) { }

        public void RollbackUnverified(UpdateTransactionJournal transaction, Exception failure)
        {
            lock (runtime.gate)
            {
                runtime.failure = "UPDATE_ROLLBACK_UNVERIFIED";
                desktop.Ready.TrySetException(new IOException(runtime.failure));
            }
        }
    }

    private static async Task WaitForOldDesktopAsync(NativeDesktopSession desktop)
    {
        var timer = Stopwatch.StartNew();
        var cancelled = false;
        while (desktop.Process is not null)
        {
            if (!cancelled && timer.Elapsed > TimeSpan.FromSeconds(90)) { desktop.Process?.Cancel(); cancelled = true; }
            if (timer.Elapsed > TimeSpan.FromSeconds(120)) throw new Refusal("UPDATE_WRITER_DRAIN_TIMEOUT");
            await Task.Delay(20).ConfigureAwait(false);
        }
    }

    private JsonObject ReadStatus(JsonObject input, string sid)
    {
        var query = WindowsServiceUpdateStatusQuery.Parse(input);
        var current = transactions?.ReadTransaction();
        if (current is null)
            throw new Refusal(query.RequestId is null ? "UPDATE_TRANSACTION_IDENTITY_MISMATCH" : "UPDATE_REQUEST_IDENTITY_UNKNOWN");
        if (query.TransactionId is not null && current.TransactionId != query.TransactionId)
            throw new Refusal("UPDATE_TRANSACTION_IDENTITY_MISMATCH");
        if (query.RequestId is not null && current.RequestId != query.RequestId)
            throw new Refusal("UPDATE_REQUEST_IDENTITY_MISMATCH");
        if (current.V3ReceiptBindingSha256 is not null)
        {
            if (current.RequestId != query.RequestId || current.AuthenticatedCallerSid != sid)
                throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");
            current = (v3Coordinator ?? new AionV3TransactionCoordinator(transactions!, receiptReplayGuard)).Status(current.TransactionId,
                current.RequestId, sid, current.V3ReceiptBindingSha256);
        }
        return Status(current, query.RequestId is not null);
    }

    private void RequirePreparedAdmission(NativePreparation preparation, string callerSid, string transactionId, string requestId)
    {
        if (preparation.TransactionId != transactionId || preparation.RequestId != requestId
            || preparation.CallerSid != callerSid || preparation.V3Binding.TransactionId != transactionId
            || preparation.V3Binding.RequestId != requestId || preparation.V3Binding.CallerSid != callerSid)
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");
        receiptReplayGuard.RequireBound(preparation.V3Binding);
    }
    private JsonObject Status(UpdateTransactionJournal current, bool includeRequestId = false)
    {
        var result = new JsonObject
        {
            ["kind"] = "status",
            ["transactionId"] = current.TransactionId, ["version"] = current.CandidateVersion, ["phase"] = current.Phase.ToString(),
            ["generation"] = Wire.Decimal(current.Generation), ["revision"] = Wire.Decimal(current.Revision),
            ["safeToStart"] = current.SafeToStart && failure is null, ["reason"] = failure,
        };
        if (current.V3ReceiptBindingSha256 is not null)
        {
            result["recoveryRequired"] = !current.SafeToStart && current.Phase != UpdateTransactionPhase.CandidateReady;
            result["engineRetryAllowed"] = current.Phase == UpdateTransactionPhase.CandidateReady;
        }
        if (includeRequestId) result["requestId"] = current.RequestId;
        return result;
    }
    private UpdateTransactionJournal Advance(UpdateTransactionJournal current, UpdateTransactionPhase next)
        => transactions!.PersistTransaction(current.Advance(next, current.Digest, WindowsStoreIO.CurrentOwner()), current.Digest);
    private UpdateTransactionJournal AdvanceHealth(UpdateTransactionJournal current, UpdateTransactionPhase next, NativeUpdateHealthEvidence proof)
        => transactions!.PersistTransaction(current.AdvanceWithNativeHealth(next, current.Digest, WindowsStoreIO.CurrentOwner(), proof), current.Digest);
    private void VerifyStable(WindowsBaselineLayout layout)
    {
        try
        {
            NativeUpdatePayload.VerifyFile(Path.Combine(installationRoot, "aion-mcp-gateway.exe"), layout.Launcher);
            NativeUpdatePayload.VerifyFile(Path.Combine(installationRoot, "resources", "native-containment", "aion-containment.exe"), layout.Service);
        }
        catch { throw new Refusal("UPDATE_MANUAL_BASELINE_REQUIRED"); }
    }
    private void VerifyEvidence(SignedAuthorizationV2 authorization, EnrollmentPackageFiles files)
    {
        var owner = new AttestationOwner();
        try { owner.VerifyAuthorizedRelease(authorization.Payload.GetProperty("release"), files, policy, ReleaseValues.Number(authorization.Payload, "issuedAt")); }
        finally
        {
            if (!owner.TryFinishCleanup(TimeSpan.FromSeconds(10)))
            { heldVerifiers.Add(owner); failure = "UPDATE_VERIFIER_TERMINATION_UNVERIFIED"; throw new Refusal(failure); }
        }
    }
    private WindowsBaselineLayout LocalLayout()
    {
        var manifest = ReadProtected(Path.Combine(installationRoot, "slots", "A", "manifest.json"), WindowsBaselineLayout.MaximumManifestBytes);
        var layout = new WindowsBaselineLayout("", Measure("aion-mcp-gateway.exe"), Measure("resources/native-containment/aion-containment.exe"),
            Measure("slots/A/aion-mcp-gateway.exe"), new("slots/A/manifest.json", (ulong)manifest.Length, ReleaseTrustPolicy.Hash(manifest)));
        return layout with { Sha256 = ReleaseTrustPolicy.Hash(EncodeLayout(layout)) };
    }
    private InstalledFile Measure(string relative)
    {
        using var file = ServiceEndpointIdentity.OpenProtected(Path.Combine(installationRoot, relative.Replace('/', Path.DirectorySeparatorChar)), false);
        using var stream = new FileStream(file, FileAccess.Read);
        return new(relative, checked((ulong)stream.Length), Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant());
    }
    private static byte[] EncodeLayout(WindowsBaselineLayout layout)
    {
        JsonObject File(InstalledFile value) => new() { ["path"] = value.Path, ["sizeBytes"] = Wire.Decimal(value.SizeBytes), ["sha256"] = value.Sha256 };
        return Wire.Encode(new JsonObject { ["schemaVersion"] = 1, ["product"] = "aion-mcp-gateway", ["platform"] = "win32", ["architecture"] = "x64", ["slot"] = "A",
            ["roles"] = new JsonObject { ["stableLauncher"] = File(layout.Launcher), ["stableService"] = File(layout.Service),
                ["slotApplication"] = File(layout.Application), ["slotManifest"] = File(layout.Manifest) } });
    }
    private static byte[] ReadProtected(string path, int limit)
    {
        using var handle = ServiceEndpointIdentity.OpenProtected(path, false);
        var length = RandomAccess.GetLength(handle);
        if (length < 1 || length > limit) throw new Refusal("UPDATE_FILE_SIZE_INVALID");
        var bytes = new byte[checked((int)length)];
        var offset = 0;
        while (offset < bytes.Length)
        {
            var count = RandomAccess.Read(handle, bytes.AsSpan(offset), offset);
            if (count == 0) throw new Refusal("UPDATE_FILE_CHANGED");
            offset += count;
        }
        return bytes;
    }
    private void RequireExisting(string sid)
    {
        if (failure is not null) throw new Refusal(failure);
        if (installed is not null && installed.OwnerSid != sid) throw new Refusal("UPDATE_OWNER_MISMATCH");
        if (installed is null && StateExists()) throw new Refusal("UPDATE_AUTHORITY_RESTART_REQUIRED");
    }
    private bool StateExists()
    {
        try { return (File.GetAttributes(stateRoot) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == FileAttributes.Directory
            ? true : throw new Refusal("UPDATE_AUTHORITY_PATH_UNSAFE"); }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
    }
    private static string Secret() => Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
    private static ReleaseTimeObservation Now() => new(true, checked((ulong)DateTimeOffset.UtcNow.ToUnixTimeSeconds()));
    private static JsonObject Unavailable(string reason) => new() { ["kind"] = "unavailable", ["reason"] = reason };
    private JsonObject UpdateUnavailable(string reason, string kind = "unavailable")
    {
        var negotiation = AionV3ServiceAdmission.Negotiate(policy);
        var result = new JsonObject
        {
            ["kind"] = kind,
            ["reason"] = reason,
            ["workerProtocol"] = AionUpdateAuthorityContract.WorkerProtocol,
            ["serviceProtocol"] = AionUpdateAuthorityContract.ServiceProtocol,
            ["authorizationProtocol"] = AionUpdateAuthorityContract.AuthorizationProtocolV3,
        };
        foreach (var item in negotiation.Encode()) result[item.Key] = item.Value?.DeepClone();
        return result;
    }
    private void RestoreReceiptBindings()
    {
        if (store is null || installed is null) return;
        if (store.Read("v3-receipt-bindings.pending.json") is not null)
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_PUBLICATION_PENDING");
        var file = store.Read("v3-receipt-bindings.json");
        receiptReplayGuard.Restore(file is null ? [] : AionV3ReceiptReplayJournal.Decode(file.Bytes, installed.InstallationId));
    }
    private void PersistReceiptBinding(AionV3TransactionReceiptBinding binding)
    {
        var activeStore = store ?? throw new Refusal("AION_RELEASE_REPLAY_LEDGER_UNAVAILABLE");
        var installationId = installed?.InstallationId ?? throw new Refusal("AION_RELEASE_REPLAY_LEDGER_UNAVAILABLE");
        if (activeStore.Read("v3-receipt-bindings.pending.json") is not null)
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_PUBLICATION_PENDING");
        var current = activeStore.Read("v3-receipt-bindings.json");
        var bindings = current is null ? new List<AionV3TransactionReceiptBinding>()
            : AionV3ReceiptReplayJournal.Decode(current.Bytes, installationId).ToList();
        if (bindings.Count >= AionV3ReceiptReplayJournal.MaximumEntries)
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_FULL");
        bindings.Add(binding);
        var bytes = AionV3ReceiptReplayJournal.Encode(installationId, bindings);
        activeStore.Stage("v3-receipt-bindings.pending.json", bytes);
        activeStore.PublishStage("v3-receipt-bindings.pending.json", "v3-receipt-bindings.json", current?.Digest ?? "none");
        var readback = activeStore.Read("v3-receipt-bindings.json")
            ?? throw new Refusal("AION_RELEASE_REPLAY_LEDGER_READBACK_MISSING");
        if (readback.Digest != ReleaseTrustPolicy.Hash(bytes) || !readback.Bytes.AsSpan().SequenceEqual(bytes))
            throw new Refusal("AION_RELEASE_REPLAY_LEDGER_READBACK_CHANGED");
    }
    public void Dispose() { prepared?.Dispose(); session?.Process?.Cancel(); store?.Dispose(); }
    private sealed record NativePreparation(AuthenticatedUpdatePackage Package, NativeUpdatePayload Payload, string TransactionId,
        string Confirmation, string RequestId, TunnelSnapshot Tunnel, DataGeneration Data, DateTimeOffset ExpiresAt, string Directory,
        AionV3TransactionReceiptBinding V3Binding, string CallerSid) : IDisposable
    { public void Dispose() { Payload.Dispose(); Package.Dispose(); } }
}
