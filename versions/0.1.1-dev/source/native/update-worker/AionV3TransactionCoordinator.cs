using System.Runtime.Versioning;

namespace Lnwjud.UpdateWorker;

internal sealed record AionV3ExecutionAdmission(UpdateTransactionJournal Transaction, bool StartEngine);

/// <summary>
/// Binds an already verified V3 receipt to the existing CAS transaction journal. It does not
/// implement slot, migration, health, or rollback work. Those remain owned by the existing engine.
/// </summary>
[SupportedOSPlatform("windows")]
internal sealed class AionV3TransactionCoordinator(UpdateTransactionStore store, AionV3ReceiptReplayGuard replayGuard)
{
    internal UpdateTransactionJournal Prepare(AionV3AdmittedReceipt admitted, int policyRevision,
        string candidateSlotDigest, DataGeneration candidateDataGeneration, TunnelSnapshot tunnel,
        ProcessOwner owner, string maintenanceEpoch, string operationNonce)
    {
        ArgumentNullException.ThrowIfNull(admitted);
        ArgumentNullException.ThrowIfNull(candidateDataGeneration);
        ArgumentNullException.ThrowIfNull(tunnel);
        replayGuard.RequireBound(admitted.Binding);
        ValidateAdmission(admitted);

        var binding = admitted.Binding;
        var receipt = admitted.Receipt;
        var selection = store.ReadSelection() ?? throw new Refusal("UPDATE_SLOT_SELECTION_MISSING");
        var current = store.ReadTransaction();
        if (current is not null && (current.TransactionId == binding.TransactionId || current.RequestId == binding.RequestId))
        {
            // A retry may have generated a fresh candidate data id before replay lookup. The
            // first published journal is authoritative and is returned unchanged after all
            // release, package, caller, migration, slot, policy, and tunnel bindings match.
            RequireSameTransaction(current, admitted, policyRevision, candidateSlotDigest, tunnel);
            return current;
        }
        if (current is { SafeToStart: false }) throw new Refusal("UPDATE_TRANSACTION_PENDING");
        if (!StringComparer.Ordinal.Equals(binding.InstalledRuntimeBuildIdentity, selection.SlotDigest)
            || binding.ArtifactSizeBytes != receipt.Artifact.SizeBytes)
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");

        var transaction = UpdateTransactionJournal.Create(selection, current?.Digest ?? "none", owner,
            binding.RequestId, receipt.ReleaseId, policyRevision, receipt.EnvelopeSha256, receipt.Version,
            candidateSlotDigest, candidateDataGeneration, tunnel, binding.TransactionId, maintenanceEpoch,
            operationNonce, binding.BindingSha256, binding.CallerSid, binding.MigrationContractSha256,
            receipt.MigrationCompatibility.ToDataSchema,
            receipt.MigrationCompatibility.Strategy == "dual-read-then-commit"
                && receipt.MigrationCompatibility.FromDataSchema != receipt.MigrationCompatibility.ToDataSchema);
        return store.PersistTransaction(transaction, current?.Digest ?? "none");
    }

    /// <summary>
    /// Persists the side-effect boundary before returning StartEngine=true. Retries after that
    /// boundary only return journal state and must reconcile status instead of replaying Execute.
    /// </summary>
    internal AionV3ExecutionAdmission BeginExecute(string transactionId, string requestId, string callerSid,
        string bindingSha256, ProcessOwner owner)
    {
        var current = RequireTransaction(transactionId, requestId, callerSid, bindingSha256);
        if (current.Phase == UpdateTransactionPhase.CandidateReady)
        {
            // Required migration is owned by the shared engine after quiescence and tunnel preparation.
            // The durable Execute CAS happens here, before any execution side effect.
            var next = current.Advance(UpdateTransactionPhase.QuiesceIntent, current.Digest, owner);
            return new(store.PersistTransaction(next, current.Digest), true);
        }
        if (current.Phase == UpdateTransactionPhase.Aborted) throw new Refusal("UPDATE_TRANSACTION_ABORTED");
        return new(current, false);
    }

    internal UpdateTransactionJournal Abort(string transactionId, string requestId, string callerSid,
        string bindingSha256, ProcessOwner owner)
    {
        var current = RequireTransaction(transactionId, requestId, callerSid, bindingSha256);
        if (current.Phase == UpdateTransactionPhase.Aborted)
        {
            CompleteAbortSelection(current, owner);
            return store.ReadTransaction() ?? throw new Refusal("UPDATE_TRANSACTION_MISSING");
        }
        if (current.Phase != UpdateTransactionPhase.CandidateReady)
            throw new Refusal("UPDATE_EXECUTION_ALREADY_STARTED");
        var aborted = current.Advance(UpdateTransactionPhase.Aborted, current.Digest, owner);
        aborted = store.PersistTransaction(aborted, current.Digest);
        CompleteAbortSelection(aborted, owner);
        return store.ReadTransaction() ?? throw new Refusal("UPDATE_TRANSACTION_MISSING");
    }

    internal UpdateTransactionJournal Status(string transactionId, string requestId, string callerSid,
        string bindingSha256) => RequireTransaction(transactionId, requestId, callerSid, bindingSha256);

    private UpdateTransactionJournal RequireTransaction(string transactionId, string requestId, string callerSid,
        string bindingSha256)
    {
        var binding = replayGuard.RequireBound(transactionId, requestId, callerSid, bindingSha256);
        var current = store.ReadTransaction() ?? throw new Refusal("UPDATE_TRANSACTION_MISSING");
        if (current.TransactionId != binding.TransactionId || current.RequestId != binding.RequestId
            || current.V3ReceiptBindingSha256 != binding.BindingSha256
            || current.AuthenticatedCallerSid != binding.CallerSid
            || current.V3MigrationContractSha256 != binding.MigrationContractSha256 || current.ReleaseId.Length == 0
            || current.ReleaseEnvelopeDigest != binding.ReceiptEnvelopeSha256
            || current.PreviousSlotDigest != binding.InstalledRuntimeBuildIdentity
            || current.CandidateVersion.Length == 0)
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");
        return current;
    }

    private void CompleteAbortSelection(UpdateTransactionJournal transaction, ProcessOwner owner)
    {
        if (transaction.Phase != UpdateTransactionPhase.Aborted) throw new Refusal("UPDATE_PHASE_TRANSITION_INVALID");
        var selection = store.ReadSelection() ?? throw new Refusal("UPDATE_SLOT_SELECTION_MISSING");
        if (selection.Generation == transaction.Generation && selection.TransactionId == transaction.TransactionId
            && selection.Slot == transaction.PreviousSlot && selection.SlotDigest == transaction.PreviousSlotDigest
            && selection.DataGeneration == transaction.PreviousDataGeneration) return;
        if (selection.Digest != transaction.PreviousSelectionDigest || selection.Generation + 1 != transaction.Generation
            || selection.Slot != transaction.PreviousSlot || selection.SlotDigest != transaction.PreviousSlotDigest
            || selection.DataGeneration != transaction.PreviousDataGeneration)
            throw new Refusal("UPDATE_SLOT_SELECTION_CONFLICT");
        var next = SlotSelection.Create(selection.InstallationId, transaction.Generation, 1, selection.Digest,
            owner, transaction.TransactionId, transaction.PreviousSlot, transaction.PreviousSlotDigest,
            transaction.PreviousDataGeneration);
        _ = store.CompleteAbortSelection(transaction, next, selection.Digest, owner);
    }

    private static void ValidateAdmission(AionV3AdmittedReceipt admitted)
    {
        var receipt = admitted.Receipt;
        var binding = admitted.Binding;
        if (!admitted.Negotiation.SchemaSupported || !admitted.Negotiation.ReceiptVerified
            || !admitted.Negotiation.AuthorityTrusted || !admitted.Negotiation.TransactionAdmitted
            || admitted.Migration.Disposition != AionClientMigrationDisposition.Compatible
            || binding.TransactionId.Length == 0 || binding.RequestId.Length == 0
            || binding.ReleaseIdentitySha256 != receipt.ReleaseIdentitySha256
            || binding.ReceiptEnvelopeSha256 != receipt.EnvelopeSha256
            || binding.ArtifactSha256 != receipt.Artifact.Sha256 || binding.ArtifactSizeBytes != receipt.Artifact.SizeBytes
            || binding.InstalledRuntimeBuildIdentity is null || !Wire.Digest(binding.InstalledRuntimeBuildIdentity)
            || binding.SourceCommit != receipt.SourceCommit
            || binding.AuthorityKeyId != receipt.KeyId || binding.AuthoritySpkiSha256 != receipt.SigningKeySpkiSha256
            || binding.MigrationContractSha256 != receipt.MigrationCompatibility.ContractSha256)
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");
    }

    private static void RequireSameTransaction(UpdateTransactionJournal current, AionV3AdmittedReceipt admitted,
        int policyRevision, string candidateSlotDigest, TunnelSnapshot tunnel)
    {
        var binding = admitted.Binding;
        if (current.TransactionId != binding.TransactionId || current.RequestId != binding.RequestId
            || current.V3ReceiptBindingSha256 != binding.BindingSha256
            || current.AuthenticatedCallerSid != binding.CallerSid
            || current.ReleaseEnvelopeDigest != binding.ReceiptEnvelopeSha256
            || current.ReleaseId != admitted.Receipt.ReleaseId || current.CandidateVersion != admitted.Receipt.Version
            || current.PreviousSlotDigest != binding.InstalledRuntimeBuildIdentity
            || binding.ArtifactSizeBytes != admitted.Receipt.Artifact.SizeBytes
            || current.V3MigrationContractSha256 != binding.MigrationContractSha256
            || current.CandidateDataSchema != admitted.Receipt.MigrationCompatibility.ToDataSchema
            || current.PolicyRevision != policyRevision || current.CandidateSlotDigest != candidateSlotDigest
            || current.Tunnel != tunnel)
            throw new Refusal("AION_UPDATE_DUPLICATE_REQUEST_CONFLICT");
    }
}
