using System.Text.Json.Nodes;
using Lnwjud.UpdateWorker;

namespace Lnwjud.Containment;

internal sealed record WindowsServiceUpdateStatusQuery(string? TransactionId, string? RequestId)
{
    internal static WindowsServiceUpdateStatusQuery Parse(JsonObject input)
    {
        var hasTransactionId = input.ContainsKey("transactionId");
        var hasRequestId = input.ContainsKey("requestId");
        if (!hasTransactionId && !hasRequestId) throw new Refusal("MISSING_FIELD");
        if (hasTransactionId && hasRequestId) Wire.Fields(input, "transactionId", "requestId");
        else if (hasTransactionId) Wire.Fields(input, "transactionId");
        else Wire.Fields(input, "requestId");

        string? transactionId = null;
        if (hasTransactionId)
        {
            transactionId = Wire.Text(input, "transactionId");
            if (!Guid.TryParseExact(transactionId, "D", out var parsed) || parsed.ToString("D") != transactionId)
                throw new Refusal("UPDATE_TRANSACTION_ID_INVALID");
        }

        string? requestId = null;
        if (hasRequestId)
        {
            requestId = Wire.Text(input, "requestId");
            if (!Wire.Identifier(requestId)) throw new Refusal("UPDATE_REQUEST_ID_INVALID");
        }

        return new(transactionId, requestId);
    }
}

internal static class WindowsServiceUpdateRequestIdentity
{
    internal static string RequiredRequestId(JsonObject input)
    {
        if (!input.ContainsKey("requestId")) throw new Refusal("MISSING_FIELD");
        var requestId = Wire.Text(input, "requestId");
        if (!Wire.Identifier(requestId)) throw new Refusal("UPDATE_REQUEST_ID_INVALID");
        return requestId;
    }

    internal static void RequireMatch(string supplied, string expected)
    {
        if (!StringComparer.Ordinal.Equals(supplied, expected))
            throw new Refusal("UPDATE_REQUEST_IDENTITY_MISMATCH");
    }
}
