using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Acc.Windows {
    public static class LifecycleHost {
        public static string PipeName(int port) {
            return "acc-control-" + WindowsIdentity.GetCurrent().User.Value + "-" + port;
        }
        static string BoundPipeName(int port, string binding) {
            if (!System.Text.RegularExpressions.Regex.IsMatch(binding ?? "", "^[a-f0-9]{64}$")) throw new ArgumentException("invalid_deployment_binding");
            return PipeName(port) + "-" + binding;
        }
        static NamedPipeServerStream PrivatePipe(string name) {
            var acl = new PipeSecurity(); acl.SetAccessRuleProtection(true, false);
            acl.SetOwner(WindowsIdentity.GetCurrent().User);
            // Remote SMB clients are explicitly denied even if they have the owner's credentials.
            acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier("S-1-5-2"),
                PipeAccessRights.FullControl, AccessControlType.Deny));
            acl.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User,
                PipeAccessRights.FullControl, AccessControlType.Allow));
            return new NamedPipeServerStream(name, PipeDirection.InOut, 1,
                PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 256, 256, acl);
        }
        static string Exchange(PipeStream pipe, string request, bool acknowledge = false, int timeout = 2000) {
            byte[] bytes = Encoding.ASCII.GetBytes(request + "\n");
            var write = pipe.WriteAsync(bytes, 0, bytes.Length);
            if (!write.Wait(1500)) throw new IOException("control_write_timeout");
            var result = new StringBuilder(); var one = new byte[1];
            var deadline = Stopwatch.StartNew();
            while (result.Length < 128 && deadline.ElapsedMilliseconds < timeout) {
                var read = pipe.ReadAsync(one, 0, 1);
                if (!read.Wait(Math.Max(1, timeout - (int)deadline.ElapsedMilliseconds)) || read.Result == 0) throw new IOException("control_read_timeout");
                if (one[0] == 10) {
                    if (acknowledge) {
                        byte[] ack = new byte[] { 33 };
                        if (!pipe.WriteAsync(ack, 0, 1).Wait(1000)) throw new IOException("ack_timeout");
                    }
                    return result.ToString();
                }
                if (one[0] < 32 || one[0] > 126) throw new IOException("invalid_control_response");
                result.Append((char)one[0]);
            }
            throw new IOException("control_response_limit");
        }
        static void VerifyServer(NamedPipeClientStream pipe) {
            // Authenticate the retained pipe object, not ALL_ACCESS to an S4U process object.
            var acl = pipe.GetAccessControl(); string owner = WindowsIdentity.GetCurrent().User.Value;
            if (!acl.AreAccessRulesProtected || acl.GetOwner(typeof(SecurityIdentifier)).Value != owner)
                throw new IOException("server_identity_mismatch");
            var rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier));
            bool allowOwner = false, denyNetwork = false;
            if (rules.Count != 2) throw new IOException("server_acl_mismatch");
            foreach (PipeAccessRule rule in rules) {
                if (rule.IsInherited || rule.PipeAccessRights != PipeAccessRights.FullControl)
                    throw new IOException("server_acl_mismatch");
                if (rule.IdentityReference.Value == owner && rule.AccessControlType == AccessControlType.Allow) allowOwner = true;
                else if (rule.IdentityReference.Value == "S-1-5-2" && rule.AccessControlType == AccessControlType.Deny) denyNetwork = true;
                else throw new IOException("server_acl_mismatch");
            }
            if (!allowOwner || !denyNetwork) throw new IOException("server_acl_mismatch");
        }
        public static string Request(int port, string command) {
            return RequestPipe(PipeName(port), command);
        }
        public static string RequestBound(int port, string command, string binding) {
            return RequestPipe(BoundPipeName(port, binding), command);
        }
        static string RequestPipe(string name, string command) {
            if (command != "status" && command != "stop") throw new ArgumentException("invalid_command");
            using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous)) {
                pipe.Connect(750); VerifyServer(pipe); return Exchange(pipe, command, true, 5000);
            }
        }
        static string BackendRequest(OwnedBackend owned, NamedPipeServerStream pipe, Task connected, string token, string command) {
            if (owned.Exited) throw new IOException("backend_exited");
            if (!connected.Wait(300)) throw new IOException("backend_not_ready");
            uint pid;
            if (!OwnedBackend.GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out pid) || pid != owned.Pid)
                throw new IOException("backend_identity_mismatch");
            try { return Exchange(pipe, token + " " + command); }
            catch { pipe.Dispose(); throw; } // Never reuse an ambiguous stream/read after timeout.
        }
        static bool Ready(OwnedBackend owned, NamedPipeServerStream pipe, Task connected, string token, int port) {
            try {
                if (BackendRequest(owned, pipe, connected, token, "status") != "ready" || !owned.OwnsListener(port)) return false;
                var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/health");
                request.Proxy = null; request.AllowAutoRedirect = false; request.Timeout = 750;
                using (var response = (HttpWebResponse)request.GetResponse()) {
                    return response.StatusCode == HttpStatusCode.OK && owned.OwnsListener(port);
                }
            } catch { return false; }
        }
        static string ReadCommand(NamedPipeServerStream pipe) {
            var bytes = new byte[1]; var command = new StringBuilder(); var watch = Stopwatch.StartNew();
            while (command.Length < 8 && watch.ElapsedMilliseconds < 1000) {
                var read = pipe.ReadAsync(bytes, 0, 1);
                if (!read.Wait(Math.Max(1, 1000 - (int)watch.ElapsedMilliseconds)) || read.Result != 1)
                    throw new IOException("client_timeout");
                if (bytes[0] == 10) {
                    string result = command.ToString();
                    if (result == "status" || result == "stop") return result;
                    break;
                }
                command.Append((char)bytes[0]);
            }
            throw new IOException("invalid_command");
        }
        static string InstancePipeName(string directory) {
            string canonical = Path.GetFullPath(directory).TrimEnd('\\').ToUpperInvariant();
            using (var sha = SHA256.Create()) {
                string hash = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(canonical))).Replace("-", "");
                return "acc-instance-" + WindowsIdentity.GetCurrent().User.Value + "-" + hash;
            }
        }
        public static int Run(string image, string[] args, string cwd, string environment,
            int port, string backendPipe, string token, string instanceDirectory, Action<string> audit) {
            return RunCore(image, args, cwd, environment, port, backendPipe, token, instanceDirectory, audit, PipeName(port));
        }
        public static int RunBound(string image, string[] args, string cwd, string environment,
            int port, string backendPipe, string token, string instanceDirectory, Action<string> audit, string binding) {
            return RunCore(image, args, cwd, environment, port, backendPipe, token, instanceDirectory, audit, BoundPipeName(port, binding));
        }
        static int RunCore(string image, string[] args, string cwd, string environment,
            int port, string backendPipe, string token, string instanceDirectory, Action<string> audit, string controlName) {
            // A cross-session, SID/port-bound pipe is also the singleton. Acquire it BEFORE creation.
            using (var control = PrivatePipe(controlName))
            using (var instance = PrivatePipe(InstancePipeName(instanceDirectory)))
            using (var backendControl = PrivatePipe(backendPipe))
            using (var owned = OwnedBackend.Launch(image, args, cwd, environment)) {
                audit("backend_owned"); var startup = Stopwatch.StartNew(); bool wasReady = false;
                long nextProbe = 0;
                Task backendConnected = backendControl.WaitForConnectionAsync();
                Task accept = control.WaitForConnectionAsync();
                while (!owned.Exited) {
                    if (!accept.Wait(250)) {
                        if (!wasReady && startup.ElapsedMilliseconds >= nextProbe) {
                            wasReady = Ready(owned, backendControl, backendConnected, token, port);
                            nextProbe = startup.ElapsedMilliseconds + 2000;
                        }
                        if (startup.Elapsed.TotalSeconds > 120 && !wasReady) {
                            audit("startup_timeout"); owned.Terminate(); owned.Wait(5000); return 1;
                        }
                        continue;
                    }
                    bool stopping = false;
                    try {
                        string command = ReadCommand(control);
                        bool ready = command == "status" && Ready(owned, backendControl, backendConnected, token, port);
                        wasReady |= ready;
                        string state = ready ? "Running local-ready" : wasReady ? "Failed health_unavailable" : "Starting not-ready";
                        if (command == "stop") { state = "Stopping requested"; stopping = true; }
                        byte[] response = Encoding.ASCII.GetBytes(state + "\n");
                        var write = control.WriteAsync(response, 0, response.Length);
                        if (!write.Wait(1000)) throw new IOException("client_write_timeout");
                        // Disconnect discards unread pipe data. Wait boundedly for receipt, not an unbounded drain.
                        var ack = new byte[1]; var readAck = control.ReadAsync(ack, 0, 1);
                        if (!readAck.Wait(1000) || readAck.Result != 1 || ack[0] != 33)
                            throw new IOException("client_ack_timeout");
                    } catch { audit("control_request_failed"); }
                    finally { control.Disconnect(); }
                    if (stopping) {
                        audit("stop_requested");
                        try { BackendRequest(owned, backendControl, backendConnected, token, "stop"); } catch { audit("graceful_unavailable"); }
                        if (!owned.WaitTree(10000)) { audit("stop_escalated"); owned.Terminate(); }
                        if (!owned.WaitTree(5000)) { audit("stop_unverifiable"); return 1; }
                        audit("backend_stopped"); return 0;
                    }
                    accept = control.WaitForConnectionAsync();
                }
                audit("backend_unexpected_exit"); return 1;
            }
        }
    }
}
