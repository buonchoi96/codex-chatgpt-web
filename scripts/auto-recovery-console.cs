using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class RecoveryConsole
{
  [StructLayout(LayoutKind.Sequential)]
  public struct KeyEvent {
    [MarshalAs(UnmanagedType.Bool)] public bool Down;
    public ushort Repeat;
    public ushort VirtualKey;
    public ushort Scan;
    public char UnicodeChar;
    public uint ControlKeys;
  }
  [StructLayout(LayoutKind.Explicit, Size=20)]
  public struct InputRecord {
    [FieldOffset(0)] public ushort EventType;
    [FieldOffset(4)] public KeyEvent Key;
  }
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern uint GetConsoleProcessList([Out] uint[] list, uint size);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint type, uint groupId);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security,
    uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true, EntryPoint="WriteConsoleInputW")]
  public static extern bool WriteConsoleInput(IntPtr handle,
    [In] InputRecord[] records, uint length, out uint written);

  public static uint[] Members() {
    var ids = new uint[256];
    var count = GetConsoleProcessList(ids, (uint)ids.Length);
    if (count == 0 || count > ids.Length) throw new Exception("Console ownership could not be bounded");
    var answer = new uint[count]; Array.Copy(ids, answer, count); return answer;
  }
  // Buffered input requires actual key-down and key-up records. This operates
  // on the already attached console, not the foreground window's clipboard.
  public static void QueueCommand(string command) {
    if (command.Length == 0 || command.Length > 256 || command.IndexOf('\n') >= 0)
      throw new Exception("Unsafe console command length");
    IntPtr handle=CreateFile("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if(handle.ToInt64()==-1) throw new Exception("Console input handle not available");
    try {
      var records=new List<InputRecord>();
      foreach(char c in command+"\r") {
        ushort vk = c=='\r' ? (ushort)13 : (ushort)0;
        records.Add(new InputRecord{EventType=1,Key=new KeyEvent{
          Down=true,Repeat=1,VirtualKey=vk,UnicodeChar=c
        }});
        records.Add(new InputRecord{EventType=1,Key=new KeyEvent{
          Down=false,Repeat=1,VirtualKey=vk,UnicodeChar=c
        }});
      }
      uint written;
      if(!WriteConsoleInput(handle, records.ToArray(),(uint)records.Count,out written)
           || written!=records.Count)
        throw new Exception("WriteConsoleInput did not queue entire command");
    } finally { CloseHandle(handle); }
  }
}

