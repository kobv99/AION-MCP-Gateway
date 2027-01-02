using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Lnwjud.UpdateWorker;

internal enum AionV3RecoveryDisposition
{
    NoTransaction,
    Prepared,
    Terminal,
    RecoveryRequired,
}

internal sealed record AionV3RecoveryResult(AionV3RecoveryDisposition Disposition,
    UpdateTransactionJournal? Transaction, bool EngineRetryAllowed, string? Reason);

internal sealed record AionV3EngineResult(UpdateTransactionJournal Transaction, bool RecoveryRequired,
    string? Reason);

internal interface IAionV3TransactionEngine
{
    AionV3EngineResult Execute(UpdateTransactionJournal transaction);
}

/// <summary>
/// Typed service command boundary for an admitted V3 transaction. All state changes go through
/// the existing CAS journal and slot store. Execute is handed to the engine only after the
/// durable QuiesceIntent boundary has been published.
/// </summary>
[SupportedOSPlatform("windows")]
internal sealed class AionV3ServiceTransactionHandler(AionV3TransactionCoordinator coordinator,
    UpdateTransactionStore store, IAionV3TransactionEngine engine, ProcessOwner owner,
    IAionV3StorageMigrationExecutionBoundary? migrationBoundary = null)
{
    private readonly object gate = new();
    private readonly IAionV3StorageMigrationExecutionBoundary storageMigrationBoundary =
        migrationBoundary ?? AionV3UnavailableStorageMigrationBoundary.Instance;

    internal UpdateTransactionJournal Prepare(AionV3AdmittedReceipt admitted, int policyRevision,
        string candidateSlotDigest, DataGeneration candidateDataGeneration, TunnelSnapshot tunnel,
        string maintenanceEpoch, string operationNonce,
        AionV3ApplicationSchemaMappingV1? schemaMapping = null)
    {
        if (RequiresSchemaMigration(admitted.Receipt))
        {
            if (schemaMapping is null) throw new Refusal("AION_UPDATE_MIGRATION_EXECUTOR_UNAVAILABLE");
            ValidateSchemaMapping(admitted, schemaMapping, candidateSlotDigest);
        }
        lock (gate)
            return coordinator.Prepare(admitted, policyRevision, candidateSlotDigest, candidateDataGeneration,
                tunnel, owner, maintenanceEpoch, operationNonce);
    }

    internal JsonObject ExecuteMigration(AionV3AdmittedReceipt admitted, AionV3ApplicationSchemaMappingV1 schemaMapping)
    {
        AionV3StorageMigrationExecutionRequest request;
        bool executeFirst;
        lock (gate)
        {
            var transaction = coordinator.Status(admitted.Binding.TransactionId, admitted.Binding.RequestId,
                admitted.Binding.CallerSid ?? throw new Refusal("AION_UPDATE_CALLER_IDENTITY_MISMATCH"),
                admitted.Binding.BindingSha256);
            ValidateSchemaMapping(admitted, schemaMapping, transaction.CandidateSlotDigest);
            if (!transaction.V3MigrationRequired || transaction.Phase != UpdateTransactionPhase.TunnelStopped)
                throw new Refusal("AION_UPDATE_MIGRATION_STATE_INVALID");
            var migration = transaction.V3MigrationExecution;
            executeFirst = migration is null;
            if (migration is null)
            {
                var attempt = Guid.NewGuid().ToString("D");
                var ownerAttempt = Guid.NewGuid().ToString("D");
                var executorIdentity = "aion-storage.sqlite-application-migrations/v1/"
                    + schemaMapping.ApplicationMigrationRegistrySha256;
                migration = AionV3MigrationJournalState.Intent(new AionV3StorageMigrationExecutionRequest(
                    transaction.TransactionId, transaction.RequestId, admitted.Binding.CallerSid!,
                    admitted.Binding.BindingSha256, admitted.Binding.ReceiptEnvelopeSha256,
                    admitted.Binding.AuthoritySpkiSha256 ?? throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH"),
                    admitted.Receipt.ReleaseIdentitySha256, admitted.Receipt.SourceCommit, admitted.Receipt.Artifact.Sha256,
                    admitted.Receipt.Artifact.SizeBytes, transaction.CandidateSlotDigest, schemaMapping.Digest,
                    schemaMapping, admitted.Receipt.MigrationCompatibility.FromDataSchema,
                    admitted.Receipt.MigrationCompatibility.ToDataSchema, transaction.PreviousDataGeneration.Id,
                    transaction.PreviousDataGeneration.ManifestDigest, transaction.CandidateDataGeneration.Id,
                    transaction.CandidateDataGeneration.ManifestDigest, attempt, ownerAttempt), executorIdentity);
                var next = transaction.WithV3Migration(migration, transaction.Digest, owner);
                transaction = store.PersistTransaction(next, transaction.Digest);
            }
            else if (migration.State == "complete")
                return EncodeMigration(migration, false, false);
            else if (migration.State != "intent") throw new Refusal("AION_UPDATE_MIGRATION_RECOVERY_REQUIRED");
            request = BuildMigrationRequest(admitted, schemaMapping, transaction, migration);
        }

        if (executeFirst)
        {
            try { _ = storageMigrationBoundary.Execute(request); }
            catch (Exception) { }
        }
        return ReconcileMigrationResult(admitted, schemaMapping, request, executeFirst);
    }

    internal JsonObject ReconcileMigration(AionV3AdmittedReceipt admitted, AionV3ApplicationSchemaMappingV1 schemaMapping)
    {
        AionV3StorageMigrationExecutionRequest request;
        lock (gate)
        {
            var transaction = coordinator.Status(admitted.Binding.TransactionId, admitted.Binding.RequestId,
                admitted.Binding.CallerSid ?? throw new Refusal("AION_UPDATE_CALLER_IDENTITY_MISMATCH"),
                admitted.Binding.BindingSha256);
            ValidateSchemaMapping(admitted, schemaMapping, transaction.CandidateSlotDigest);
            var migration = transaction.V3MigrationExecution ?? throw new Refusal("AION_UPDATE_MIGRATION_RECOVERY_REQUIRED");
            if (migration.State == "complete") return EncodeMigration(migration, false, false);
            if (migration.State != "intent") throw new Refusal("AION_UPDATE_MIGRATION_RECOVERY_REQUIRED");
            request = BuildMigrationRequest(admitted, schemaMapping, transaction, migration);
        }
        return ReconcileMigrationResult(admitted, schemaMapping, request, false);
    }

    private JsonObject ReconcileMigrationResult(AionV3AdmittedReceipt admitted,
        AionV3ApplicationSchemaMappingV1 schemaMapping, AionV3StorageMigrationExecutionRequest request,
        bool executeInvoked)
    {
        AionV3StorageMigrationResult result;
        try { result = storageMigrationBoundary.Reconcile(request); }
        catch (Refusal) { throw new Refusal("AION_UPDATE_MIGRATION_RECOVERY_REQUIRED"); }
        catch (TimeoutException) { throw new Refusal("AION_UPDATE_MIGRATION_RECOVERY_REQUIRED"); }
        catch (System.ComponentModel.Win32Exception) { throw new Refusal("AION_UPDATE_MIGRATION_RECOVERY_REQUIRED"); }
        ValidateMigrationResult(admitted, schemaMapping, request, result);
        lock (gate)
        {
            var current = coordinator.Status(request.TransactionId, request.RequestId, request.CallerSid,
                request.ReceiptBindingSha256);
            var migration = current.V3MigrationExecution ?? throw new Refusal("AION_UPDATE_MIGRATION_RECOVERY_REQUIRED");
            if (migration.State == "complete") return EncodeMigration(migration, false, false);
            if (migration.ExecutionAttemptId != request.ExecutionAttemptId || migration.OwnerAttemptId != request.OwnerAttemptId)
                throw new Refusal("AION_UPDATE_MIGRATION_TRANSACTION_BINDING_MISMATCH");
            var completed = migration.Complete(result);
            var next = current.WithV3Migration(completed, current.Digest, owner);
            var published = store.PersistTransaction(next, current.Digest);
            return EncodeMigration(published.V3MigrationExecution ?? throw new Refusal("AION_UPDATE_MIGRATION_RESULT_INVALID"),
                executeInvoked, false);
        }
    }

    private static AionV3StorageMigrationExecutionRequest BuildMigrationRequest(AionV3AdmittedReceipt admitted,
        AionV3ApplicationSchemaMappingV1 mapping, UpdateTransactionJournal transaction, AionV3MigrationJournalState state)
        => new(transaction.TransactionId, transaction.RequestId,
            admitted.Binding.CallerSid ?? throw new Refusal("AION_UPDATE_CALLER_IDENTITY_MISMATCH"),
            admitted.Binding.BindingSha256, admitted.Binding.ReceiptEnvelopeSha256,
            admitted.Binding.AuthoritySpkiSha256 ?? throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH"),
            admitted.Receipt.ReleaseIdentitySha256, admitted.Receipt.SourceCommit, admitted.Receipt.Artifact.Sha256,
            admitted.Receipt.Artifact.SizeBytes, transaction.CandidateSlotDigest, mapping.Digest, mapping,
            admitted.Receipt.MigrationCompatibility.FromDataSchema, admitted.Receipt.MigrationCompatibility.ToDataSchema,
            transaction.PreviousDataGeneration.Id, transaction.PreviousDataGeneration.ManifestDigest,
            transaction.CandidateDataGeneration.Id, state.InitialCandidateDataGenerationManifestSha256,
            state.ExecutionAttemptId, state.OwnerAttemptId);

    private static void ValidateMigrationResult(AionV3AdmittedReceipt admitted,
        AionV3ApplicationSchemaMappingV1 mapping, AionV3StorageMigrationExecutionRequest request,
        AionV3StorageMigrationResult result)
    {
        var expectedExecutor = "aion-storage.sqlite-application-migrations/v1/" + mapping.ApplicationMigrationRegistrySha256;
        if (result.ExecutorIdentity != expectedExecutor || result.ApplicationMigrationRegistrySha256 != mapping.ApplicationMigrationRegistrySha256
            || result.SchemaMappingSha256 != mapping.Digest || result.ExecutionAttemptId.Length == 0
            || result.OwnerAttemptId.Length == 0 || result.OwnerProcessId <= 0
            || result.ApplicationFromSchema != mapping.ApplicationFromSchema || result.ApplicationToSchema != mapping.ApplicationToSchema
            || result.TransactionId != request.TransactionId || result.RequestId != request.RequestId
            || result.CallerSid != request.CallerSid || result.ReceiptSha256 != request.ReceiptEnvelopeSha256
            || result.AuthorityIdentitySha256 != request.AuthorityIdentitySha256
            || result.ReleaseIdentitySha256 != request.ReleaseIdentitySha256 || result.SourceCommit != request.SourceCommit
            || result.PackageSha256 != request.PackageSha256 || result.PackageSizeBytes != request.PackageSizeBytes
            || result.RuntimeBuildIdentitySha256 != request.RuntimeBuildIdentitySha256
            || result.MigrationContractSha256 != request.MigrationContractSha256
            || result.PreviousDataGenerationId != request.PreviousDataGenerationId
            || result.CandidateDataGenerationId != request.CandidateDataGenerationId
            || result.FromDataSchema != request.FromDataSchema || result.ToDataSchema != request.ToDataSchema
            || result.ObservedSourceDataSchema != mapping.ApplicationFromSchema || result.DatabaseFilename != "data.sqlite"
            || result.IntegrityCheck != "ok" || !Wire.Digest(result.DatabaseSha256) || result.DatabaseSizeBytes == 0
            || !Wire.Digest(result.ManifestSha256) || result.NativeExecutionAttemptId != request.ExecutionAttemptId
            || result.NativeOwnerAttemptId != request.OwnerAttemptId
            || result.SchemaMappingSha256 != admitted.Binding.MigrationContractSha256
            || mapping.Digest != admitted.Receipt.MigrationCompatibility.ContractSha256)
            throw new Refusal("AION_UPDATE_MIGRATION_RESULT_BINDING_MISMATCH");
    }

    private void ValidateSchemaMapping(AionV3AdmittedReceipt admitted,
        AionV3ApplicationSchemaMappingV1 mapping, string candidateRuntimeIdentity)
    {
        mapping.Validate();
        var capabilities = storageMigrationBoundary.Capabilities();
        if (capabilities.ApplicationMigrationRegistrySha256 != mapping.ApplicationMigrationRegistrySha256
            || capabilities.ExecutorIdentity != "aion-storage.sqlite-application-migrations/v1/" + mapping.ApplicationMigrationRegistrySha256
            || !capabilities.ApplicationMigrationIds.Contains(mapping.ApplicationFromMigrationId, StringComparer.Ordinal)
            || !capabilities.ApplicationMigrationIds.Contains(mapping.ApplicationToMigrationId, StringComparer.Ordinal))
            throw new Refusal("AION_UPDATE_MIGRATION_SCHEMA_MAPPING_UNSUPPORTED");
        var receipt = admitted.Receipt.MigrationCompatibility;
        if (mapping.V3FromDataSchema != receipt.FromDataSchema || mapping.V3ToDataSchema != receipt.ToDataSchema
            || mapping.Strategy != receipt.Strategy || mapping.RuntimeBuildIdentitySha256 != candidateRuntimeIdentity
            || mapping.Digest != receipt.ContractSha256 || mapping.Digest != admitted.Binding.MigrationContractSha256)
            throw new Refusal("AION_UPDATE_MIGRATION_SCHEMA_MAPPING_DIGEST_MISMATCH");
    }

    private static bool RequiresSchemaMigration(AionReleaseReceiptV3 receipt)
        => receipt.MigrationCompatibility.Strategy == "dual-read-then-commit"
            && receipt.MigrationCompatibility.FromDataSchema != receipt.MigrationCompatibility.ToDataSchema;

    private static JsonObject EncodeMigration(AionV3MigrationJournalState migration, bool invoked, bool recoveryRequired)
        => new()
        {
            ["kind"] = recoveryRequired ? "recovery_required" : "migration",
            ["state"] = migration.State,
            ["executionAttemptId"] = migration.ExecutionAttemptId,
            ["ownerAttemptId"] = migration.OwnerAttemptId,
            ["schemaMappingSha256"] = migration.SchemaMappingSha256,
            ["resultManifestSha256"] = migration.ResultManifestSha256,
            ["executorInvoked"] = invoked,
            ["reconcileOnly"] = !invoked,
        };

    internal JsonObject Execute(string transactionId, string requestId, string callerSid, string bindingSha256)
    {
        AionV3ExecutionAdmission admission;
        lock (gate)
        {
            try { admission = coordinator.BeginExecute(transactionId, requestId, callerSid, bindingSha256, owner); }
            catch (Refusal error) when (error.Reason == "UPDATE_TRANSACTION_CAS_CONFLICT")
            {
                var reconciled = coordinator.Status(transactionId, requestId, callerSid, bindingSha256);
                return Encode(reconciled, false, true, "AION_UPDATE_EXECUTE_STATE_RECONCILED");
            }
            catch (Refusal error) when (error.Reason is "JOURNAL_FILE_UNAVAILABLE"
                or "UPDATE_TRANSACTION_PUBLICATION_PENDING" or "UPDATE_PUBLICATION_PENDING"
                or "UPDATE_SLOT_PUBLICATION_PENDING")
            {
                return new JsonObject
                {
                    ["kind"] = "recovery_required",
                    ["transactionId"] = transactionId,
                    ["requestId"] = requestId,
                    ["engineInvoked"] = false,
                    ["engineRetryAllowed"] = false,
                    ["reason"] = error.Reason,
                };
            }
        }

        if (!admission.StartEngine)
            return Encode(admission.Transaction, false, admission.Transaction.Phase is not (UpdateTransactionPhase.Committed
                or UpdateTransactionPhase.RollbackVerified or UpdateTransactionPhase.Aborted),
                admission.Transaction.Phase is UpdateTransactionPhase.QuiesceIntent or UpdateTransactionPhase.RollbackUnverified
                    ? "AION_UPDATE_RECOVERY_REQUIRED" : null);

        try
        {
            var result = engine.Execute(admission.Transaction);
            return Encode(result.Transaction, true, result.RecoveryRequired, result.Reason);
        }
        catch
        {
            // The durable CAS already crossed. A lost result must be reconciled by Status.
            try
            {
                var current = coordinator.Status(transactionId, requestId, callerSid, bindingSha256);
                return Encode(current, true, true, "AION_UPDATE_EXECUTE_RESULT_UNCERTAIN");
            }
            catch (Refusal error)
            {
                return new JsonObject
                {
                    ["kind"] = "recovery_required", ["transactionId"] = transactionId,
                    ["requestId"] = requestId, ["engineInvoked"] = true,
                    ["engineRetryAllowed"] = false, ["reason"] = error.Reason,
                };
            }
        }
    }

    internal JsonObject Status(string transactionId, string requestId, string callerSid, string bindingSha256)
    {
        lock (gate)
        {
            try { return Encode(coordinator.Status(transactionId, requestId, callerSid, bindingSha256), false, false, null); }
            catch (Refusal error) when (error.Reason is "JOURNAL_FILE_UNAVAILABLE"
                or "UPDATE_TRANSACTION_PUBLICATION_PENDING" or "UPDATE_PUBLICATION_PENDING"
                or "UPDATE_SLOT_PUBLICATION_PENDING")
            {
                return new JsonObject
                {
                    ["kind"] = "recovery_required", ["transactionId"] = transactionId,
                    ["requestId"] = requestId, ["engineInvoked"] = false,
                    ["engineRetryAllowed"] = false, ["reason"] = error.Reason,
                };
            }
        }
    }

    internal JsonObject Abort(string transactionId, string requestId, string callerSid, string bindingSha256)
    {
        lock (gate)
            return Encode(coordinator.Abort(transactionId, requestId, callerSid, bindingSha256, owner), false, false, null);
    }

    /// <summary>
    /// Restart reconciliation never repeats an execution side effect. CandidateReady is the only
    /// phase where a caller may still issue the first Execute. Any later nonterminal phase needs
    /// engine-specific observation and is therefore held for recovery.
    /// </summary>
    internal AionV3RecoveryResult Recover()
    {
        lock (gate)
        {
            try
            {
                var transaction = store.ReadTransaction();
                if (transaction is null) return new(AionV3RecoveryDisposition.NoTransaction, null, false, null);
                if (transaction.Phase == UpdateTransactionPhase.CandidateReady)
                    return new(AionV3RecoveryDisposition.Prepared, transaction, true, null);
                if (transaction.SafeToStart)
                    return new(AionV3RecoveryDisposition.Terminal, transaction, false, null);
                return new(AionV3RecoveryDisposition.RecoveryRequired, transaction, false,
                    "AION_UPDATE_EXECUTE_STATE_UNCERTAIN");
            }
            catch (Refusal error)
            {
                return new(AionV3RecoveryDisposition.RecoveryRequired, null, false, error.Reason);
            }
        }
    }

    private static JsonObject Encode(UpdateTransactionJournal transaction, bool engineInvoked,
        bool recoveryRequired, string? reason)
    {
        var value = new JsonObject
        {
            ["kind"] = recoveryRequired ? "recovery_required" : "status",
            ["transactionId"] = transaction.TransactionId,
            ["requestId"] = transaction.RequestId,
            ["phase"] = transaction.Phase.ToString(),
            ["generation"] = Wire.Decimal(transaction.Generation),
            ["revision"] = Wire.Decimal(transaction.Revision),
            ["safeToStart"] = transaction.SafeToStart,
            ["engineInvoked"] = engineInvoked,
            ["engineRetryAllowed"] = transaction.Phase == UpdateTransactionPhase.CandidateReady,
        };
        if (reason is not null) value["reason"] = reason;
        return value;
    }
}
