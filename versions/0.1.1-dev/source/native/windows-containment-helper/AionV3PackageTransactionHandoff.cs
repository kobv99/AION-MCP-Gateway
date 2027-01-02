using System.Text.Json.Nodes;
using Lnwjud.UpdateWorker;

namespace Lnwjud.Containment;

/// <summary>
/// Binds a service-verified V3 package to the existing durable V3 handler.
/// It does not own transaction state or implement another execution engine.
/// </summary>
internal static class AionV3PackageTransactionHandoff
{
    internal static NativeUpdatePayload OpenVerifiedPackage(EnrollmentPackageFiles packageFiles,
        AionV3AdmittedReceipt admitted, ulong maximumArtifactBytes, WindowsBaselineLayout installedLayout)
        => NativeUpdatePayload.OpenV3(packageFiles, admitted, maximumArtifactBytes, installedLayout);

    internal static AionV3PreparedPackageTransaction Prepare(EnrollmentPackageFiles packageFiles,
        AionV3AdmittedReceipt admitted, ulong maximumArtifactBytes, WindowsBaselineLayout installedLayout,
        AionV3ServiceTransactionHandler handler, AionInstalledClientV3 installedClient, int policyRevision,
        DataGeneration candidateDataGeneration, TunnelSnapshot tunnel, string maintenanceEpoch, string operationNonce,
        AionV3ApplicationSchemaMappingV1? schemaMapping = null)
    {
        ArgumentNullException.ThrowIfNull(handler);
        ArgumentNullException.ThrowIfNull(installedClient);
        ArgumentNullException.ThrowIfNull(candidateDataGeneration);

        var migration = admitted.Receipt.MigrationCompatibility;
        if (!StringComparer.Ordinal.Equals(installedClient.RuntimeBuildIdentity,
                admitted.Binding.InstalledRuntimeBuildIdentity))
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");
        if (admitted.Migration.Disposition != AionClientMigrationDisposition.Compatible
            || AionClientMigrationContract.Evaluate(installedClient, admitted.Receipt).Disposition
                != AionClientMigrationDisposition.Compatible)
            throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH");
        var crossSchema = installedClient.DataSchema != migration.ToDataSchema;
        if (crossSchema && (schemaMapping is null || migration.Strategy != "dual-read-then-commit"))
            throw new Refusal("AION_UPDATE_MIGRATION_EXECUTOR_UNAVAILABLE");

        var payload = OpenVerifiedPackage(packageFiles, admitted, maximumArtifactBytes, installedLayout);
        try
        {
            var transaction = handler.Prepare(admitted, policyRevision, payload.Layout.Manifest.Sha256,
                candidateDataGeneration, tunnel, maintenanceEpoch, operationNonce, schemaMapping);
            return new AionV3PreparedPackageTransaction(payload, transaction, handler, admitted, schemaMapping);
        }
        catch
        {
            payload.Dispose();
            throw;
        }
    }
}

/// <summary>
/// Holds the verified ZIP handle for the prepared transaction. Candidate slot staging is derived
/// only from the already-verified manifest. Side effects are invoked by the existing shared core.
/// </summary>
internal sealed class AionV3PreparedPackageTransaction(
    NativeUpdatePayload payload,
    UpdateTransactionJournal transaction,
    AionV3ServiceTransactionHandler handler,
    AionV3AdmittedReceipt admitted,
    AionV3ApplicationSchemaMappingV1? schemaMapping) : IDisposable
{
    internal NativeUpdatePayload Payload => payload;
    internal UpdateTransactionJournal Transaction => transaction;

    internal void StageCandidateSlot(string slotsDirectory, string callerSid)
    {
        var current = handler.Status(transaction.TransactionId, transaction.RequestId, callerSid,
            transaction.V3ReceiptBindingSha256 ?? throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH"));
        var phase = Wire.Text(current, "phase");
        if (Wire.Text(current, "transactionId") != transaction.TransactionId
            || Wire.Text(current, "requestId") != transaction.RequestId
            || phase is not (nameof(UpdateTransactionPhase.CandidateReady) or nameof(UpdateTransactionPhase.TunnelStopped)))
            throw new Refusal("AION_UPDATE_PACKAGE_STAGING_STATE_INVALID");

        var destination = Path.Combine(slotsDirectory, transaction.CandidateSlot);
        if (Directory.Exists(destination))
        {
            payload.VerifySlotDirectory(destination);
            return;
        }
        if (File.Exists(destination)) throw new Refusal("UPDATE_SLOT_ALREADY_PRESENT");
        payload.ExtractNewSlot(slotsDirectory, transaction.CandidateSlot);
    }

    internal JsonObject ExecuteMigration()
        => handler.ExecuteMigration(admitted,
            schemaMapping ?? throw new Refusal("AION_UPDATE_MIGRATION_EXECUTOR_UNAVAILABLE"));

    internal JsonObject ReconcileMigration()
        => handler.ReconcileMigration(admitted,
            schemaMapping ?? throw new Refusal("AION_UPDATE_MIGRATION_EXECUTOR_UNAVAILABLE"));

    internal JsonObject Execute(string callerSid)
        => handler.Execute(transaction.TransactionId, transaction.RequestId, callerSid,
            transaction.V3ReceiptBindingSha256 ?? throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH"));

    internal JsonObject Status(string callerSid)
        => handler.Status(transaction.TransactionId, transaction.RequestId, callerSid,
            transaction.V3ReceiptBindingSha256 ?? throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH"));

    internal JsonObject Abort(string callerSid)
        => handler.Abort(transaction.TransactionId, transaction.RequestId, callerSid,
            transaction.V3ReceiptBindingSha256 ?? throw new Refusal("AION_UPDATE_TRANSACTION_BINDING_MISMATCH"));

    public void Dispose() => payload.Dispose();
}
