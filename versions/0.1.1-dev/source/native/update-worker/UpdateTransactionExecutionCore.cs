using System.Runtime.Versioning;

namespace Lnwjud.UpdateWorker;

internal sealed record UpdateDataWriteFenceEvidence(string TransactionId, string RequestId,
    string DataGenerationId, string FenceIdentity, string EvidenceSha256, bool AllApplicationWritersBlocked)
{
    internal bool Matches(UpdateTransactionJournal transaction)
        => TransactionId == transaction.TransactionId && RequestId == transaction.RequestId
            && DataGenerationId == transaction.PreviousDataGeneration.Id
            && FenceIdentity.Length is > 0 and <= 128 && Wire.Digest(EvidenceSha256)
            && AllApplicationWritersBlocked;
}

internal interface IUpdateTransactionExecutionActions
{
    Task<UpdateDataWriteFenceEvidence?> QuiesceAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken);
    Task ExecuteMigrationAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken);
    Task<bool> EnsureTrialWriteProtectionAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken);
    Task StopTunnelAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken);
    Task PrepareCandidateAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken);
    Task ActivateCandidateAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken);
    Task<NativeUpdateHealthEvidence> ObserveCandidateAsync(UpdateTransactionJournal transaction,
        CancellationToken cancellationToken);
    Task CommitCandidateAsync(UpdateTransactionJournal transaction, NativeUpdateHealthEvidence evidence,
        CancellationToken cancellationToken);
    Task PrepareRollbackAsync(UpdateTransactionJournal transaction, Exception failure,
        CancellationToken cancellationToken);
    Task ActivatePreviousAsync(UpdateTransactionJournal transaction, CancellationToken cancellationToken);
    Task<NativeUpdateHealthEvidence> ObservePreviousAsync(UpdateTransactionJournal transaction,
        CancellationToken cancellationToken);
    Task CompleteCommitAsync(UpdateTransactionJournal transaction, NativeUpdateHealthEvidence evidence,
        CancellationToken cancellationToken);
    Task CompleteRollbackAsync(UpdateTransactionJournal transaction, Exception failure,
        NativeUpdateHealthEvidence evidence, CancellationToken cancellationToken);
    void Boundary(string name);
    void RollbackUnverified(UpdateTransactionJournal transaction, Exception failure);
}

/// <summary>
/// Signals a simulated process interruption in component tests. A production process termination
/// does not run the engine catch path, so the durable intent remains available to recovery.
/// </summary>
internal sealed class UpdateTransactionExecutionInterruptedException(string boundary) : Exception(boundary);

/// <summary>
/// Shared transaction orchestration used by the Windows service runtime and the isolated component
/// harness. Windows process, data-copy, slot-file, and health collection effects remain explicit
/// platform dependencies. Journal and slot-selection CAS operations always use the production store.
/// </summary>
[SupportedOSPlatform("windows")]
internal sealed class UpdateTransactionExecutionCore(UpdateTransactionStore store, Func<ProcessOwner> owner)
{
    internal async Task<AionV3EngineResult> ExecuteAsync(UpdateTransactionJournal admitted,
        IUpdateTransactionExecutionActions actions, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(admitted);
        ArgumentNullException.ThrowIfNull(actions);
        var current = store.ReadTransaction() ?? throw new Refusal("UPDATE_TRANSACTION_MISSING");
        if (current.TransactionId != admitted.TransactionId || current.RequestId != admitted.RequestId
            || current.Digest != admitted.Digest || current.Phase != UpdateTransactionPhase.QuiesceIntent)
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");

        var isV3Transaction = current.V3ReceiptBindingSha256 is not null;
        var writeFenceEstablished = !isV3Transaction;
        try
        {
            actions.Boundary("engine-entered");
            actions.Boundary("before-quiescence");
            var writeFence = await actions.QuiesceAsync(current, cancellationToken).ConfigureAwait(false);
            if (isV3Transaction)
            {
                if (writeFence is null || !writeFence.Matches(current))
                    throw new Refusal("AION_UPDATE_DATA_WRITE_FENCE_UNAVAILABLE");
                writeFenceEstablished = true;
            }
            actions.Boundary("after-quiescence");
            current = Advance(current, UpdateTransactionPhase.Quiesced);
            current = Advance(current, UpdateTransactionPhase.TunnelStopIntent);
            await actions.StopTunnelAsync(current, cancellationToken).ConfigureAwait(false);
            current = Advance(current, UpdateTransactionPhase.TunnelStopped);

            if (current.V3MigrationRequired)
            {
                actions.Boundary("before-migration");
                await actions.ExecuteMigrationAsync(current, cancellationToken).ConfigureAwait(false);
                current = store.ReadTransaction() ?? throw new Refusal("UPDATE_TRANSACTION_MISSING");
                if (current.TransactionId != admitted.TransactionId || current.RequestId != admitted.RequestId
                    || current.Phase != UpdateTransactionPhase.TunnelStopped
                    || current.V3MigrationExecution?.State != "complete")
                    throw new Refusal("AION_UPDATE_MIGRATION_RECOVERY_REQUIRED");
                actions.Boundary("after-migration-reconciliation");
            }

            if (isV3Transaction
                && !await actions.EnsureTrialWriteProtectionAsync(current, cancellationToken).ConfigureAwait(false))
                throw new Refusal("AION_UPDATE_TRIAL_WRITE_PROTECTION_UNAVAILABLE");

            actions.Boundary("before-candidate-preparation");
            await actions.PrepareCandidateAsync(current, cancellationToken).ConfigureAwait(false);
            current = Advance(current, UpdateTransactionPhase.CandidateSelectionIntent);
            var selection = store.ReadSelection() ?? throw new Refusal("UPDATE_SLOT_SELECTION_MISSING");
            _ = store.SelectCandidate(current, current.Digest, selection.Digest, owner());
            actions.Boundary("after-candidate-selection");
            current = Advance(current, UpdateTransactionPhase.CandidateSelected);
            current = Advance(current, UpdateTransactionPhase.CandidateLaunchIntent);
            actions.Boundary("before-candidate-activation");
            await actions.ActivateCandidateAsync(current, cancellationToken).ConfigureAwait(false);
            actions.Boundary("after-candidate-activation");
            current = Advance(current, UpdateTransactionPhase.TrialStarted);

            actions.Boundary("before-health-observation");
            var health = await actions.ObserveCandidateAsync(current, cancellationToken).ConfigureAwait(false);
            current = AdvanceHealth(current, UpdateTransactionPhase.HealthVerified, health);
            actions.Boundary("before-commit");
            current = Advance(current, UpdateTransactionPhase.CommitIntent);
            await actions.CommitCandidateAsync(current, health, cancellationToken).ConfigureAwait(false);
            current = AdvanceHealth(current, UpdateTransactionPhase.Committed, health);
            await actions.CompleteCommitAsync(current, health, cancellationToken).ConfigureAwait(false);
            return new(current, false, null);
        }
        catch (UpdateTransactionExecutionInterruptedException)
        {
            throw;
        }
        catch (Exception failure)
        {
            return await RollbackAsync(current, failure, actions, cancellationToken, writeFenceEstablished).ConfigureAwait(false);
        }
    }

    private async Task<AionV3EngineResult> RollbackAsync(UpdateTransactionJournal lastKnown,
        Exception failure,
        IUpdateTransactionExecutionActions actions, CancellationToken cancellationToken, bool mayReactivatePrevious)
    {
        var current = lastKnown;
        try
        {
            current = store.ReadTransaction() ?? throw new Refusal("UPDATE_TRANSACTION_MISSING");
            if (current.IsTerminal)
                return new(current, true, "AION_UPDATE_TERMINAL_PUBLICATION_UNCERTAIN");
            if (!mayReactivatePrevious
                || (current.V3MigrationRequired && current.V3MigrationExecution is { State: "intent" }))
            {
                if (current.Phase != UpdateTransactionPhase.RollbackIntent)
                    current = Advance(current, UpdateTransactionPhase.RollbackIntent);
                current = Advance(current, UpdateTransactionPhase.RollbackUnverified);
                actions.RollbackUnverified(current, failure);
                return new(current, true, failure is Refusal rootRefusal
                    ? rootRefusal.Reason : "AION_UPDATE_RECOVERY_REQUIRED");
            }
            if (current.Phase != UpdateTransactionPhase.RollbackIntent)
                current = Advance(current, UpdateTransactionPhase.RollbackIntent);
            actions.Boundary("during-rollback-before-platform-recovery");
            await actions.PrepareRollbackAsync(current, failure, cancellationToken).ConfigureAwait(false);

            current = Advance(current, UpdateTransactionPhase.PreviousSelectionIntent);
            var selection = store.ReadSelection() ?? throw new Refusal("UPDATE_SLOT_SELECTION_MISSING");
            _ = store.SelectPrevious(current, current.Digest, selection.Digest, owner());
            actions.Boundary("after-previous-slot-selection");
            current = Advance(current, UpdateTransactionPhase.PreviousSelected);
            current = Advance(current, UpdateTransactionPhase.PreviousLaunchIntent);
            actions.Boundary("before-previous-slot-activation");
            await actions.ActivatePreviousAsync(current, cancellationToken).ConfigureAwait(false);
            actions.Boundary("after-previous-slot-activation");
            current = Advance(current, UpdateTransactionPhase.PreviousStarted);
            actions.Boundary("before-previous-health-observation");
            var health = await actions.ObservePreviousAsync(current, cancellationToken).ConfigureAwait(false);
            current = AdvanceHealth(current, UpdateTransactionPhase.RollbackVerified, health);
            await actions.CompleteRollbackAsync(current, failure, health, cancellationToken).ConfigureAwait(false);
            return new(current, false, failure is Refusal refusal ? refusal.Reason : "AION_UPDATE_CANDIDATE_FAILED");
        }
        catch (UpdateTransactionExecutionInterruptedException)
        {
            throw;
        }
        catch (Exception rollbackFailure)
        {
            try
            {
                current = store.ReadTransaction() ?? throw new Refusal("UPDATE_TRANSACTION_MISSING");
                if (current.Phase is UpdateTransactionPhase.RollbackIntent or UpdateTransactionPhase.PreviousSelectionIntent
                    or UpdateTransactionPhase.PreviousSelected or UpdateTransactionPhase.PreviousLaunchIntent
                    or UpdateTransactionPhase.PreviousStarted)
                    current = Advance(current, UpdateTransactionPhase.RollbackUnverified);
            }
            catch { }
            try { actions.RollbackUnverified(current, rollbackFailure); } catch { }
            return new(current, true, rollbackFailure is Refusal refusal ? refusal.Reason : "UPDATE_ROLLBACK_UNVERIFIED");
        }
    }

    private UpdateTransactionJournal Advance(UpdateTransactionJournal current, UpdateTransactionPhase next)
        => store.PersistTransaction(current.Advance(next, current.Digest, owner()), current.Digest);

    private UpdateTransactionJournal AdvanceHealth(UpdateTransactionJournal current, UpdateTransactionPhase next,
        NativeUpdateHealthEvidence evidence)
        => store.PersistTransaction(current.AdvanceWithNativeHealth(next, current.Digest, owner(), evidence), current.Digest);
}
