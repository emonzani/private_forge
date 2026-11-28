// Native Windows OS Execution Sandbox for Project Factory.
// Supports:
//   1. --mode restricted   : Win32 Restricted Token (DISABLE_MAX_PRIVILEGE) + Low Mandatory Integrity
//                            Level (S-1-16-4096, kernel-enforced NO_WRITE_UP outside --rw paths)
//                            + Win32 Job Object (KILL_ON_JOB_CLOSE, ACTIVE_PROCESS, JOB_MEMORY, UI isolation)
//   2. --mode appcontainer : Win32 AppContainer SID (S-1-15-2-...) + NTFS ACL isolation + kernel
//                            network blocking (when --allow-network is omitted) + Win32 Job Object.
//
// Compiled on demand on Windows using the built-in .NET Framework 4.x C# compiler (csc.exe).

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

namespace ProjectFactorySandbox
{
    internal static class Program
    {
        private const string APPCONTAINER_NAME = "ProjectFactory.Sandbox";
        private const uint DISABLE_MAX_PRIVILEGE = 0x1;
        private const uint TOKEN_ASSIGN_PRIMARY = 0x0001;
        private const uint TOKEN_DUPLICATE = 0x0002;
        private const uint TOKEN_QUERY = 0x0008;
        private const uint TOKEN_ADJUST_PRIVILEGES = 0x0020;
        private const uint TOKEN_ADJUST_DEFAULT = 0x0080;
        private const int TokenIntegrityLevel = 25;
        private const uint SE_GROUP_INTEGRITY = 0x00000020;
        private const uint SE_GROUP_ENABLED = 0x00000004;

        private const uint SDDL_REVISION_1 = 1;
        private const int SE_FILE_OBJECT = 1;
        private const uint LABEL_SECURITY_INFORMATION = 0x00000010;

        private const uint CREATE_SUSPENDED = 0x00000004;
        private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
        private const uint CREATE_NO_WINDOW = 0x08000000;
        private const uint STARTF_USESTDHANDLES = 0x00000100;

        private const int STD_INPUT_HANDLE = -10;
        private const int STD_OUTPUT_HANDLE = -11;
        private const int STD_ERROR_HANDLE = -12;
        private const uint INFINITE = 0xFFFFFFFF;

        private const int JobObjectBasicUIRestrictions = 4;
        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
        private const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

        private const uint JOB_OBJECT_UILIMIT_HANDLES = 0x00000001;
        private const uint JOB_OBJECT_UILIMIT_READCLIPBOARD = 0x00000002;
        private const uint JOB_OBJECT_UILIMIT_WRITECLIPBOARD = 0x00000004;
        private const uint JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS = 0x00000008;
        private const uint JOB_OBJECT_UILIMIT_DISPLAYSETTINGS = 0x00000010;
        private const uint JOB_OBJECT_UILIMIT_GLOBALATOMS = 0x00000020;
        private const uint JOB_OBJECT_UILIMIT_DESKTOP = 0x00000040;
        private const uint JOB_OBJECT_UILIMIT_EXITWINDOWS = 0x00000080;

        private static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = new IntPtr(0x00020009);

        [StructLayout(LayoutKind.Sequential)]
        private struct SID_AND_ATTRIBUTES
        {
            public IntPtr Sid;
            public uint Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct TOKEN_MANDATORY_LABEL
        {
            public SID_AND_ATTRIBUTES Label;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_CAPABILITIES
        {
            public IntPtr AppContainerSid;
            public IntPtr Capabilities;
            public uint CapabilityCount;
            public uint Reserved;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public uint dwX;
            public uint dwY;
            public uint dwXSize;
            public uint dwYSize;
            public uint dwXCountChars;
            public uint dwYCountChars;
            public uint dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFOEX
        {
            public STARTUPINFO StartupInfo;
            public IntPtr lpAttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_UI_RESTRICTIONS
        {
            public uint UIRestrictionsClass;
        }

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int nStdHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr LocalFree(IntPtr hMem);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(
            IntPtr lpAttributeList,
            uint dwFlags,
            IntPtr Attribute,
            IntPtr lpValue,
            IntPtr cbSize,
            IntPtr lpPreviousValue,
            IntPtr lpReturnSize);

        [DllImport("kernel32.dll")]
        private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFOEX lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool CreateRestrictedToken(
            IntPtr ExistingTokenHandle,
            uint Flags,
            uint DisableSidCount,
            IntPtr SidsToDisable,
            uint DeletePrivilegeCount,
            IntPtr PrivilegesToDelete,
            uint RestrictedSidCount,
            IntPtr SidsToRestrict,
            out IntPtr NewTokenHandle);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool ConvertStringSidToSidW(string StringSid, out IntPtr Sid);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool SetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, int TokenInformationLength);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern uint GetLengthSid(IntPtr pSid);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string StringSecurityDescriptor,
            uint StringSDRevision,
            out IntPtr SecurityDescriptor,
            out uint SecurityDescriptorSize);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetSecurityDescriptorSacl(
            IntPtr pSecurityDescriptor,
            out bool lpbSaclPresent,
            out IntPtr pSacl,
            out bool lpbSaclDefaulted);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint SetNamedSecurityInfoW(
            string pObjectName,
            int ObjectType,
            uint SecurityInfo,
            IntPtr psidOwner,
            IntPtr psidGroup,
            IntPtr pDacl,
            IntPtr pSacl);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessAsUserW(
            IntPtr hToken,
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        private static extern int CreateAppContainerProfile(
            string pszAppContainerName,
            string pszDisplayName,
            string pszDescription,
            IntPtr pCapabilities,
            uint dwCapabilityCount,
            out IntPtr ppSidAppContainerSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        private static extern int DeriveAppContainerSidFromAppContainerName(
            string pszAppContainerName,
            out IntPtr ppsidAppContainerSid);

        [DllImport("advapi32.dll")]
        private static extern IntPtr FreeSid(IntPtr pSid);

        private static string QuoteArg(string arg)
        {
            if (arg == null) return "\"\"";
            if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0)
                return arg;
            var sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        private static IntPtr CreateSandboxJob(long maxMemoryMb, uint maxProcesses)
        {
            IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");

            var ui = new JOBOBJECT_BASIC_UI_RESTRICTIONS
            {
                // Keep clipboard, display, system-parameter, atom, and shutdown restrictions,
                // while omitting UILIMIT_DESKTOP / UILIMIT_HANDLES so console runtimes (node.exe,
                // python.exe, git.exe) that import user32.dll do not fail with 0xC0000142.
                UIRestrictionsClass =
                    JOB_OBJECT_UILIMIT_READCLIPBOARD |
                    JOB_OBJECT_UILIMIT_WRITECLIPBOARD |
                    JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS |
                    JOB_OBJECT_UILIMIT_DISPLAYSETTINGS |
                    JOB_OBJECT_UILIMIT_GLOBALATOMS |
                    JOB_OBJECT_UILIMIT_EXITWINDOWS
            };
            IntPtr uiPtr = Marshal.AllocHGlobal(Marshal.SizeOf(ui));
            try
            {
                Marshal.StructureToPtr(ui, uiPtr, false);
                SetInformationJobObject(hJob, JobObjectBasicUIRestrictions, uiPtr, (uint)Marshal.SizeOf(ui));
            }
            finally
            {
                Marshal.FreeHGlobal(uiPtr);
            }

            var ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (maxProcesses > 0)
            {
                ext.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
                ext.BasicLimitInformation.ActiveProcessLimit = maxProcesses;
            }
            if (maxMemoryMb > 0)
            {
                ext.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
                ext.JobMemoryLimit = new UIntPtr((ulong)maxMemoryMb * 1024UL * 1024UL);
            }

            int extSize = Marshal.SizeOf(ext);
            IntPtr extPtr = Marshal.AllocHGlobal(extSize);
            try
            {
                Marshal.StructureToPtr(ext, extPtr, false);
                if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, extPtr, (uint)extSize))
                {
                    // If nested under a parent job with stricter memory/process limits, keep KILL_ON_JOB_CLOSE.
                    ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                    ext.BasicLimitInformation.ActiveProcessLimit = 0;
                    ext.JobMemoryLimit = UIntPtr.Zero;
                    Marshal.StructureToPtr(ext, extPtr, false);
                    if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, extPtr, (uint)extSize))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject failed");
                }
            }
            finally
            {
                Marshal.FreeHGlobal(extPtr);
            }

            return hJob;
        }

        private static void ApplyLowIntegrityTree(string rootPath)
        {
            if (string.IsNullOrEmpty(rootPath) || !Directory.Exists(rootPath)) return;
            IntPtr pSd = IntPtr.Zero;
            uint sdSize;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("S:(ML;OICI;NW;;;LW)", SDDL_REVISION_1, out pSd, out sdSize))
                return;

            try
            {
                bool saclPresent, saclDefaulted;
                IntPtr pSacl;
                if (!GetSecurityDescriptorSacl(pSd, out saclPresent, out pSacl, out saclDefaulted) || !saclPresent)
                    return;

                var stack = new Stack<string>();
                stack.Push(rootPath);
                int visited = 0;
                const int MAX_ENTRIES = 15000;

                while (stack.Count > 0 && visited < MAX_ENTRIES)
                {
                    string cur = stack.Pop();
                    try
                    {
                        FileAttributes attrs = File.GetAttributes(cur);
                        // Security: never follow symlinks / junction points outside the sandbox root.
                        if ((attrs & FileAttributes.ReparsePoint) != 0) continue;

                        SetNamedSecurityInfoW(cur, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, pSacl);
                        visited++;

                        if ((attrs & FileAttributes.Directory) != 0)
                        {
                            foreach (string file in Directory.GetFiles(cur))
                            {
                                if (visited >= MAX_ENTRIES) break;
                                try
                                {
                                    FileAttributes fa = File.GetAttributes(file);
                                    if ((fa & FileAttributes.ReparsePoint) != 0) continue;
                                    SetNamedSecurityInfoW(file, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, pSacl);
                                    visited++;
                                }
                                catch { }
                            }
                            foreach (string sub in Directory.GetDirectories(cur))
                            {
                                string name = Path.GetFileName(sub);
                                if (string.Equals(name, "node_modules", StringComparison.OrdinalIgnoreCase)) continue;
                                stack.Push(sub);
                            }
                        }
                    }
                    catch { }
                }
            }
            finally
            {
                if (pSd != IntPtr.Zero) LocalFree(pSd);
            }
        }

        private static void GrantAppContainerAccess(IntPtr pAcSid, string path, bool writable)
        {
            if (string.IsNullOrEmpty(path) || !Directory.Exists(path)) return;
            try
            {
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return;
                var sid = new SecurityIdentifier(pAcSid);
                var rights = writable
                    ? (FileSystemRights.Modify | FileSystemRights.Synchronize)
                    : (FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
                var rule = new FileSystemAccessRule(
                    sid,
                    rights,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None,
                    AccessControlType.Allow);
                var sec = Directory.GetAccessControl(path);
                sec.AddAccessRule(rule);
                Directory.SetAccessControl(path, sec);
            }
            catch { }
        }

        private static int RunRestricted(string cwd, List<string> rwPaths, long maxMemoryMb, uint maxProcesses, string cmdLine)
        {
            foreach (string rw in rwPaths)
                ApplyLowIntegrityTree(rw);

            IntPtr hCurToken = IntPtr.Zero;
            IntPtr hRestricted = IntPtr.Zero;
            IntPtr pLowSid = IntPtr.Zero;
            IntPtr hJob = IntPtr.Zero;
            PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

            try
            {
                uint access = TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_PRIVILEGES;
                if (!OpenProcessToken(GetCurrentProcess(), access, out hCurToken))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed");

                if (!CreateRestrictedToken(hCurToken, DISABLE_MAX_PRIVILEGE, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out hRestricted))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateRestrictedToken failed");

                if (!ConvertStringSidToSidW("S-1-16-4096", out pLowSid))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "ConvertStringSidToSidW(LowIL) failed");

                var tml = new TOKEN_MANDATORY_LABEL
                {
                    Label = new SID_AND_ATTRIBUTES { Sid = pLowSid, Attributes = SE_GROUP_INTEGRITY }
                };
                int tmlSize = Marshal.SizeOf(tml) + (int)GetLengthSid(pLowSid);
                IntPtr pTml = Marshal.AllocHGlobal(tmlSize);
                try
                {
                    for (int b = 0; b < tmlSize; b++) Marshal.WriteByte(pTml, b, 0);
                    Marshal.StructureToPtr(tml, pTml, false);
                    if (!SetTokenInformation(hRestricted, TokenIntegrityLevel, pTml, tmlSize))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "SetTokenInformation(LowIL) failed");
                }
                finally
                {
                    Marshal.FreeHGlobal(pTml);
                }

                hJob = CreateSandboxJob(maxMemoryMb, maxProcesses);

                var si = new STARTUPINFO
                {
                    cb = Marshal.SizeOf(typeof(STARTUPINFO)),
                    lpDesktop = "",
                    dwFlags = STARTF_USESTDHANDLES,
                    hStdInput = GetStdHandle(STD_INPUT_HANDLE),
                    hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE),
                    hStdError = GetStdHandle(STD_ERROR_HANDLE)
                };

                var sbCmd = new StringBuilder(cmdLine);
                uint flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
                if (!CreateProcessAsUserW(hRestricted, null, sbCmd, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, cwd, ref si, out pi))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessAsUserW failed");

                if (!AssignProcessToJobObject(hJob, pi.hProcess))
                {
                    int err = Marshal.GetLastWin32Error();
                    TerminateProcess(pi.hProcess, 1);
                    throw new Win32Exception(err, "AssignProcessToJobObject failed");
                }

                ResumeThread(pi.hThread);
                WaitForSingleObject(pi.hProcess, INFINITE);

                uint exitCode;
                if (!GetExitCodeProcess(pi.hProcess, out exitCode)) exitCode = 1;
                return unchecked((int)exitCode);
            }
            finally
            {
                if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
                if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
                if (hJob != IntPtr.Zero) CloseHandle(hJob);
                if (pLowSid != IntPtr.Zero) LocalFree(pLowSid);
                if (hRestricted != IntPtr.Zero) CloseHandle(hRestricted);
                if (hCurToken != IntPtr.Zero) CloseHandle(hCurToken);
            }
        }

        private static int RunAppContainer(string cwd, List<string> rwPaths, List<string> roPaths, bool allowNetwork, long maxMemoryMb, uint maxProcesses, string cmdLine)
        {
            IntPtr pAcSid = IntPtr.Zero;
            bool freeViaFreeSid = true;
            int hr = CreateAppContainerProfile(APPCONTAINER_NAME, "Project Factory Sandbox", "Isolated agent execution sandbox", IntPtr.Zero, 0, out pAcSid);
            if (hr != 0)
            {
                freeViaFreeSid = true;
                hr = DeriveAppContainerSidFromAppContainerName(APPCONTAINER_NAME, out pAcSid);
                if (hr != 0 || pAcSid == IntPtr.Zero)
                    throw new Win32Exception(hr, "Failed to create or derive AppContainer SID");
            }

            IntPtr hJob = IntPtr.Zero;
            IntPtr attrList = IntPtr.Zero;
            IntPtr pSecCaps = IntPtr.Zero;
            IntPtr pCapArray = IntPtr.Zero;
            var capSids = new List<IntPtr>();
            PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

            try
            {
                foreach (string ro in roPaths) GrantAppContainerAccess(pAcSid, ro, false);
                foreach (string rw in rwPaths) GrantAppContainerAccess(pAcSid, rw, true);

                var sc = new SECURITY_CAPABILITIES
                {
                    AppContainerSid = pAcSid,
                    Capabilities = IntPtr.Zero,
                    CapabilityCount = 0,
                    Reserved = 0
                };

                if (allowNetwork)
                {
                    string[] netSids = { "S-1-15-3-1", "S-1-15-3-3" }; // internetClient + privateNetworkClientServer
                    int itemSize = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
                    pCapArray = Marshal.AllocHGlobal(itemSize * netSids.Length);
                    for (int i = 0; i < netSids.Length; i++)
                    {
                        IntPtr sidPtr;
                        if (!ConvertStringSidToSidW(netSids[i], out sidPtr))
                            throw new Win32Exception(Marshal.GetLastWin32Error(), "ConvertStringSidToSidW(netCap) failed");
                        capSids.Add(sidPtr);
                        var saa = new SID_AND_ATTRIBUTES { Sid = sidPtr, Attributes = SE_GROUP_ENABLED };
                        Marshal.StructureToPtr(saa, IntPtr.Add(pCapArray, i * itemSize), false);
                    }
                    sc.Capabilities = pCapArray;
                    sc.CapabilityCount = (uint)netSids.Length;
                }

                pSecCaps = Marshal.AllocHGlobal(Marshal.SizeOf(sc));
                Marshal.StructureToPtr(sc, pSecCaps, false);

                IntPtr lpSize = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
                attrList = Marshal.AllocHGlobal(lpSize);
                if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList failed");

                if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, pSecCaps, new IntPtr(Marshal.SizeOf(sc)), IntPtr.Zero, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute(SECURITY_CAPABILITIES) failed");

                hJob = CreateSandboxJob(maxMemoryMb, maxProcesses);

                var siex = new STARTUPINFOEX
                {
                    StartupInfo = new STARTUPINFO
                    {
                        cb = Marshal.SizeOf(typeof(STARTUPINFOEX)),
                        lpDesktop = "",
                        dwFlags = STARTF_USESTDHANDLES,
                        hStdInput = GetStdHandle(STD_INPUT_HANDLE),
                        hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE),
                        hStdError = GetStdHandle(STD_ERROR_HANDLE)
                    },
                    lpAttributeList = attrList
                };

                var sbCmd = new StringBuilder(cmdLine);
                uint flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
                if (!CreateProcessW(null, sbCmd, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, cwd, ref siex, out pi))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessW(AppContainer) failed");

                if (!AssignProcessToJobObject(hJob, pi.hProcess))
                {
                    int err = Marshal.GetLastWin32Error();
                    TerminateProcess(pi.hProcess, 1);
                    throw new Win32Exception(err, "AssignProcessToJobObject failed");
                }

                ResumeThread(pi.hThread);
                WaitForSingleObject(pi.hProcess, INFINITE);

                uint exitCode;
                if (!GetExitCodeProcess(pi.hProcess, out exitCode)) exitCode = 1;
                return unchecked((int)exitCode);
            }
            finally
            {
                if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
                if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
                if (hJob != IntPtr.Zero) CloseHandle(hJob);
                if (attrList != IntPtr.Zero)
                {
                    DeleteProcThreadAttributeList(attrList);
                    Marshal.FreeHGlobal(attrList);
                }
                if (pSecCaps != IntPtr.Zero) Marshal.FreeHGlobal(pSecCaps);
                if (pCapArray != IntPtr.Zero) Marshal.FreeHGlobal(pCapArray);
                foreach (IntPtr s in capSids) LocalFree(s);
                if (pAcSid != IntPtr.Zero && freeViaFreeSid) FreeSid(pAcSid);
            }
        }

        public static int Main(string[] args)
        {
            string mode = "restricted";
            string cwd = Environment.CurrentDirectory;
            bool allowNetwork = false;
            long maxMemoryMb = 2048;
            uint maxProcesses = 64;
            var rwPaths = new List<string>();
            var roPaths = new List<string>();
            var cmdArgs = new List<string>();

            int i = 0;
            while (i < args.Length)
            {
                string a = args[i++];
                if (a == "--")
                {
                    while (i < args.Length) cmdArgs.Add(args[i++]);
                    break;
                }
                if (a == "--mode" && i < args.Length) mode = args[i++];
                else if (a == "--cwd" && i < args.Length) cwd = args[i++];
                else if (a == "--rw" && i < args.Length) rwPaths.Add(args[i++]);
                else if (a == "--ro" && i < args.Length) roPaths.Add(args[i++]);
                else if (a == "--max-mem-mb" && i < args.Length) long.TryParse(args[i++], out maxMemoryMb);
                else if (a == "--max-procs" && i < args.Length) uint.TryParse(args[i++], out maxProcesses);
                else if (a == "--allow-network") allowNetwork = true;
            }

            if (cmdArgs.Count == 0)
            {
                Console.Error.WriteLine("pf-win-sandbox: missing command after --");
                return 126;
            }

            var sb = new StringBuilder();
            for (int c = 0; c < cmdArgs.Count; c++)
            {
                if (c > 0) sb.Append(' ');
                sb.Append(QuoteArg(cmdArgs[c]));
            }
            string cmdLine = sb.ToString();

            try
            {
                if (string.Equals(mode, "appcontainer", StringComparison.OrdinalIgnoreCase))
                    return RunAppContainer(cwd, rwPaths, roPaths, allowNetwork, maxMemoryMb, maxProcesses, cmdLine);
                return RunRestricted(cwd, rwPaths, maxMemoryMb, maxProcesses, cmdLine);
            }
            catch (Win32Exception wex)
            {
                Console.Error.WriteLine("pf-win-sandbox error: " + wex.Message + " (win32=" + wex.NativeErrorCode + ")");
                return 126;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("pf-win-sandbox error: " + ex.Message);
                return 126;
            }
        }
    }
}
