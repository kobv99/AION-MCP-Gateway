using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace Lnwjud.Containment;

internal static class QualificationWindowsServiceHost
{
    private const string Protocol = "aion.windows-qualification.v1";
    private const uint ServiceWin32OwnProcess = 0x00000010;
    private const uint ServiceStartPending = 2;
    private const uint ServiceRunning = 4;
    private const uint ServiceStopPending = 3;
    private const uint ServiceStopped = 1;
    private const uint ServiceAcceptStop = 0x00000001;
    private const uint ServiceControlStop = 1;
    private const int TokenIsRestricted = 40;
    private const uint TokenQuery = 0x0008;

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceTableEntry
    {
        [MarshalAs(UnmanagedType.LPWStr)] internal string? ServiceName;
        [MarshalAs(UnmanagedType.FunctionPtr)] internal ServiceMainCallback? Callback;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceStatus
    {
        internal uint ServiceType;
        internal uint CurrentState;
        internal uint ControlsAccepted;
        internal uint Win32ExitCode;
        internal uint ServiceSpecificExitCode;
        internal uint CheckPoint;
        internal uint WaitHint;
    }

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate void ServiceMainCallback(uint argumentCount, nint arguments);

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate uint ControlHandler(uint control, uint eventType, nint eventData, nint context);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "StartServiceCtrlDispatcherW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool StartServiceCtrlDispatcher([In] ServiceTableEntry[] serviceTable);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "RegisterServiceCtrlHandlerExW")]
    private static extern nint RegisterServiceCtrlHandler(string serviceName, ControlHandler handler, nint context);

    [DllImport("advapi32.dll", SetLastError = true, EntryPoint = "SetServiceStatus")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetServiceStatus(nint serviceStatusHandle, ref ServiceStatus status);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern nint GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(nint process, uint desiredAccess, out SafeAccessTokenHandle token);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetTokenInformation(
        SafeAccessTokenHandle token, int informationClass, out int information, int informationLength, out int returnedLength);

    private static string serviceName = "";
    private static string qualificationServiceSid = "";
    private static string pipeName = "";
    private static string deniedPath = "";
    private static string writableProbePath = "";
    private static nint statusHandle;
    private static CancellationTokenSource? stopping;
    private static ServiceMainCallback? serviceMainRoot;
    private static ControlHandler? controlHandlerRoot;

    internal static int RunService(string[] args)
    {
        if (args.Length != 5 || !OperatingSystem.IsWindows())
            throw new ArgumentException("QUALIFICATION_SERVICE_ARGUMENTS_INVALID");
        serviceName = args[1];
        pipeName = args[2];
        deniedPath = args[3];
        writableProbePath = args[4];
        if (!serviceName.StartsWith("AIONQ-", StringComparison.Ordinal)
            || serviceName.Length is < 10 or > 64
            || serviceName.Any(character => !(char.IsAsciiLetterOrDigit(character) || character == '-'))
            || pipeName.Length is < 8 or > 80
            || pipeName.Any(character => !(char.IsAsciiLetterOrDigit(character) || character is '.' or '_' or '-'))
            || !Path.IsPathFullyQualified(deniedPath)
            || !Path.IsPathFullyQualified(writableProbePath))
            throw new ArgumentException("QUALIFICATION_SERVICE_IDENTITY_INVALID");

        qualificationServiceSid = new NTAccount("NT SERVICE\\" + serviceName)
            .Translate(typeof(SecurityIdentifier)).Value;
        if (!qualificationServiceSid.StartsWith("S-1-5-80-", StringComparison.Ordinal))
            throw new ArgumentException("QUALIFICATION_SERVICE_SID_INVALID");

        serviceMainRoot = ServiceMain;
        controlHandlerRoot = Control;
        var table = new[]
        {
            new ServiceTableEntry { ServiceName = serviceName, Callback = serviceMainRoot },
            new ServiceTableEntry { ServiceName = null, Callback = null },
        };
        if (!StartServiceCtrlDispatcher(table))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "QUALIFICATION_SERVICE_DISPATCHER_FAILED");
        return 0;
    }

    internal static int RunClient(string[] args)
    {
        if (args.Length != 4 || !OperatingSystem.IsWindows())
            throw new ArgumentException("QUALIFICATION_CLIENT_ARGUMENTS_INVALID");
        var expectedServiceName = args[2];
        var challenge = args[3];
        if (challenge.Length != 32 || challenge.Any(character => !Uri.IsHexDigit(character)))
            throw new ArgumentException("QUALIFICATION_CLIENT_CHALLENGE_INVALID");

        using var pipe = new NamedPipeClientStream(".", args[1], PipeDirection.InOut, PipeOptions.Asynchronous);
        pipe.Connect(20_000);
        var request = JsonSerializer.SerializeToUtf8Bytes(new
        {
            protocol = Protocol,
            operation = "identity-and-acl-probe",
            serviceName = expectedServiceName,
            challenge,
        });
        if (request.Length > 4096) throw new IOException("QUALIFICATION_REQUEST_TOO_LARGE");
        pipe.Write(request);
        pipe.WriteByte((byte)'\n');
        pipe.Flush();
        var responseBytes = ReadBoundedLine(pipe, 8192);
        using var document = JsonDocument.Parse(responseBytes);
        var response = document.RootElement;
        var callerSid = response.GetProperty("callerSid").GetString();
        var currentSid = WindowsIdentity.GetCurrent().User?.Value;
        var serviceSid = response.GetProperty("serviceSid").GetString();
        var serviceIdMatches = response.GetProperty("serviceName").GetString() == expectedServiceName;
        var challengeMatches = response.GetProperty("challenge").GetString() == challenge;
        var callerIdentityMatches = callerSid is not null && callerSid == currentSid;
        var serviceIdentityMatches = serviceSid == "S-1-5-19";
        var tokenRestricted = response.GetProperty("tokenRestricted").GetBoolean();
        var aclProbeRejected = response.GetProperty("aclProbeRejected").GetBoolean();
        var serviceWriteProbeCreated = response.GetProperty("serviceWriteProbeCreated").GetBoolean();
        var processId = response.GetProperty("processId").GetInt32();

        var result = new
        {
            schemaVersion = 1,
            serviceIdMatches,
            challengeMatches,
            callerIdentityMatches,
            serviceIdentityMatches,
            tokenRestricted,
            aclProbeRejected,
            serviceWriteProbeCreated,
            processId,
        };
        Console.WriteLine(JsonSerializer.Serialize(result));
        return serviceIdMatches && challengeMatches && callerIdentityMatches && serviceIdentityMatches
            && tokenRestricted && aclProbeRejected && serviceWriteProbeCreated && processId > 0 ? 0 : 1;
    }

    private static void ServiceMain(uint argumentCount, nint arguments)
    {
        _ = argumentCount;
        _ = arguments;
        if (controlHandlerRoot is null) return;
        statusHandle = RegisterServiceCtrlHandler(serviceName, controlHandlerRoot, 0);
        if (statusHandle == 0) return;
        stopping = new CancellationTokenSource();
        if (!PublishStatus(ServiceStartPending, 0, 30_000)) return;
        if (!PublishStatus(ServiceRunning, ServiceAcceptStop, 0)) return;
        try
        {
            ServePipeAsync(stopping.Token).GetAwaiter().GetResult();
            _ = PublishStatus(ServiceStopped, 0, 0);
        }
        catch
        {
            _ = PublishStatus(ServiceStopped, 0, 0, 1);
        }
        finally
        {
            stopping.Dispose();
            stopping = null;
        }
    }

    private static uint Control(uint control, uint eventType, nint eventData, nint context)
    {
        _ = eventType;
        _ = eventData;
        _ = context;
        if (control == ServiceControlStop)
        {
            _ = PublishStatus(ServiceStopPending, 0, 30_000);
            stopping?.Cancel();
        }
        return 0;
    }

    private static bool PublishStatus(uint state, uint accepted, uint waitHint, uint exitCode = 0)
    {
        var status = new ServiceStatus
        {
            ServiceType = ServiceWin32OwnProcess,
            CurrentState = state,
            ControlsAccepted = accepted,
            Win32ExitCode = exitCode,
            CheckPoint = state is ServiceStartPending or ServiceStopPending ? 1u : 0u,
            WaitHint = waitHint,
        };
        return SetServiceStatus(statusHandle, ref status);
    }

    private static async Task ServePipeAsync(CancellationToken cancellationToken)
    {
        var firstInstance = true;
        while (!cancellationToken.IsCancellationRequested)
        {
            using var pipe = ServicePipeSecurity.CreateQualificationTestServer(pipeName, firstInstance, qualificationServiceSid);
            firstInstance = false;
            try
            {
                await pipe.WaitForConnectionAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }

            using var caller = AuthenticatedPipeCaller.Capture(pipe);
            var requestBytes = await ReadBoundedLineAsync(pipe, 4096, cancellationToken).ConfigureAwait(false);
            using var requestDocument = JsonDocument.Parse(requestBytes);
            var request = requestDocument.RootElement;
            if (request.GetProperty("protocol").GetString() != Protocol
                || request.GetProperty("operation").GetString() != "identity-and-acl-probe"
                || request.GetProperty("serviceName").GetString() != serviceName)
                throw new IOException("QUALIFICATION_PROTOCOL_REJECTED");
            var challenge = request.GetProperty("challenge").GetString();
            if (challenge is null || challenge.Length != 32 || challenge.Any(character => !Uri.IsHexDigit(character)))
                throw new IOException("QUALIFICATION_CHALLENGE_INVALID");

            var response = JsonSerializer.SerializeToUtf8Bytes(new
            {
                protocol = Protocol,
                serviceName,
                challenge,
                callerSid = caller.Sid,
                serviceSid = WindowsIdentity.GetCurrent().User?.Value,
                tokenRestricted = IsCurrentProcessTokenRestricted(),
                aclProbeRejected = ProbeReadDenied(deniedPath),
                serviceWriteProbeCreated = ProbeWriteAuthorized(writableProbePath, challenge),
                processId = Environment.ProcessId,
            });
            if (response.Length > 8192) throw new IOException("QUALIFICATION_RESPONSE_TOO_LARGE");
            await pipe.WriteAsync(response, cancellationToken).ConfigureAwait(false);
            await pipe.WriteAsync(new byte[] { (byte)'\n' }, cancellationToken).ConfigureAwait(false);
            await pipe.FlushAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    private static bool ProbeReadDenied(string path)
    {
        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            return true;
        }
    }

    private static bool ProbeWriteAuthorized(string path, string challenge)
    {
        try
        {
            File.WriteAllText(path, challenge, new UTF8Encoding(false));
            return true;
        }
        catch (UnauthorizedAccessException)
        {
            return false;
        }
        catch (IOException)
        {
            return false;
        }
    }

    private static bool IsCurrentProcessTokenRestricted()
    {
        if (!OpenProcessToken(GetCurrentProcess(), TokenQuery, out var token))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "QUALIFICATION_PROCESS_TOKEN_UNAVAILABLE");
        using (token)
        {
            if (!GetTokenInformation(token, TokenIsRestricted, out var value, sizeof(int), out var returnedLength)
                || returnedLength != sizeof(int))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "QUALIFICATION_PROCESS_TOKEN_RESTRICTED_QUERY_FAILED");
            return value != 0;
        }
    }

    private static byte[] ReadBoundedLine(Stream stream, int maxBytes)
    {
        using var buffer = new MemoryStream();
        while (buffer.Length < maxBytes)
        {
            var value = stream.ReadByte();
            if (value < 0) throw new EndOfStreamException("QUALIFICATION_PIPE_FRAME_INCOMPLETE");
            if (value == '\n') return buffer.ToArray();
            if (value != '\r') buffer.WriteByte((byte)value);
        }
        throw new IOException("QUALIFICATION_PIPE_FRAME_TOO_LARGE");
    }

    private static async Task<byte[]> ReadBoundedLineAsync(Stream stream, int maxBytes, CancellationToken cancellationToken)
    {
        using var buffer = new MemoryStream();
        var one = new byte[1];
        while (buffer.Length < maxBytes)
        {
            var read = await stream.ReadAsync(one, cancellationToken).ConfigureAwait(false);
            if (read == 0) throw new EndOfStreamException("QUALIFICATION_PIPE_FRAME_INCOMPLETE");
            if (one[0] == (byte)'\n') return buffer.ToArray();
            if (one[0] != (byte)'\r') buffer.WriteByte(one[0]);
        }
        throw new IOException("QUALIFICATION_PIPE_FRAME_TOO_LARGE");
    }
}
