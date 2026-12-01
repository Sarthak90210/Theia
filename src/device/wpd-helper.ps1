# Theia's iPhone deletion helper, over Windows Portable Devices.
#
# One long-lived process per clean-up. Requests arrive on stdin, one JSON
# object per line; each reply is one JSON header line on stdout (the same
# framing as mtp-helper.ps1, read by src/device/mtp-bridge.ts). Requests run
# one at a time, in order.
#
#   open       find exactly the phone with this UDID and connect to it
#   inventory  the phone's files with one of the given names or sizes
#   hash       SHA-256 of one phone object, as Windows hands it over
#   delete     one item's files: lock and hash each vault copy, hash the phone
#              object, delete only when both match the saved checksum
#   confirm    which deleted objects are gone, from fresh folder listings
#   self-test  load the pinned library and hashing code, touch no phone
#
# Kept from the one-shot helper this replaces: identity is proven from the
# Windows device tree, never a name; a file is deleted by its verified WPD
# object ID; nothing is retried. What changed is cost: one connection and one
# identity check per clean-up instead of per item, the device tree read with
# cfgmgr32 (1 ms) instead of Get-PnpDeviceProperty (750 ms a call), and the
# objects from the inventory held, so a check is a 9 ms refresh, not a 240 ms
# walk down the path from the root.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$dll = Join-Path $PSScriptRoot 'MediaDevices.dll'
Add-Type -Path $dll
Add-Type -ReferencedAssemblies @($dll, 'System.Web.Extensions') -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using MediaDevices;

public sealed class TheiaWpdError : Exception {
  public readonly string Code;
  public TheiaWpdError(string code, string message) : base(message) { Code = code; }
}

/** DownloadFile writes the WPD resource into this; nothing reaches a temporary file. */
public sealed class TheiaHashSink : Stream {
  private readonly SHA256 hash = SHA256.Create();
  private long count;
  public long Count { get { return count; } }
  public override bool CanRead { get { return false; } }
  public override bool CanSeek { get { return false; } }
  public override bool CanWrite { get { return true; } }
  public override long Length { get { return count; } }
  public override long Position { get { return count; } set { throw new NotSupportedException(); } }
  public override void Flush() {}
  public override int Read(byte[] b, int o, int n) { throw new NotSupportedException(); }
  public override long Seek(long n, SeekOrigin o) { throw new NotSupportedException(); }
  public override void SetLength(long n) { throw new NotSupportedException(); }
  public override void Write(byte[] b, int o, int n) { hash.TransformBlock(b, o, n, null, 0); count = checked(count + n); }
  public string Finish() { hash.TransformFinalBlock(new byte[0], 0, 0); return Hex(hash.Hash); }
  protected override void Dispose(bool disposing) { if (disposing) hash.Dispose(); base.Dispose(disposing); }
  public static string Hex(byte[] bytes) { return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant(); }
  public static string HashRead(Stream input) {
    input.Position = 0;
    using (SHA256 h = SHA256.Create()) { return Hex(h.ComputeHash(input)); }
  }
}

public static class TheiaWpd {
  const int Version = 2;
  static Stream output;
  static JavaScriptSerializer json;
  static MediaDevice device;
  static List<MediaDevice> opened = new List<MediaDevice>();
  static string identity = "";
  static bool deleteSupported;
  // The inventory's objects, by WPD object ID: checking one again is a refresh, not a path walk.
  static readonly Dictionary<string, MediaFileInfo> held = new Dictionary<string, MediaFileInfo>(StringComparer.Ordinal);

  public static void Run() {
    output = Console.OpenStandardOutput();
    json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 64 };
    var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    string line;
    try {
      while ((line = input.ReadLine()) != null) {
        if (line.Length == 0) continue;
        object id = null;
        try {
          var req = json.Deserialize<Dictionary<string, object>>(line);
          id = req.ContainsKey("id") ? req["id"] : null;
          string op = Str(req, "op");
          if (op == "exit") { Reply(id, true, null, null, null); break; }
          Reply(id, true, Dispatch(op, req), null, null);
        } catch (Exception e) {
          Exception ex = e;
          while ((ex is TargetInvocationException || ex is AggregateException) && ex.InnerException != null) ex = ex.InnerException;
          Reply(id, false, null, ex.Message, CodeOf(ex));
        }
      }
    } finally { Shutdown(); }
  }

  static object Dispatch(string op, Dictionary<string, object> req) {
    switch (op) {
      case "ping": return new Dictionary<string, object> { { "version", Version } };
      case "self-test": return SelfTest();
      case "open": return Open(Str(req, "udid"));
    }
    if (device == null) throw new TheiaWpdError("closed", "The iPhone isn't open on this connection.");
    switch (op) {
      case "inventory": return Inventory(Strings(req, "names"), Longs(req, "sizes"));
      case "hash": return HashObject(Dict(req, "object"));
      case "delete": return Delete(List(req, "files"));
      case "confirm": return Confirm(List(req, "objects"));
    }
    throw new TheiaWpdError("bad-request", "Unknown iPhone operation: " + op);
  }

  /* ------------------------------------------------------------ identity */

  static string NormalizeId(string value) {
    if (string.IsNullOrEmpty(value)) return "";
    string clean = value.Trim().ToLowerInvariant().Replace("-", "");
    return Regex.IsMatch(clean, "^(?:[a-f0-9]{24}|[a-f0-9]{40})$") ? clean : "";
  }

  static bool HasInstanceId(string value, string wanted) {
    if (string.IsNullOrEmpty(value)) return false;
    foreach (var part in value.Split('\\', '#')) if (string.Equals(NormalizeId(part), wanted, StringComparison.Ordinal)) return true;
    return false;
  }

  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)] static extern int CM_Locate_DevNodeW(out uint devInst, string deviceId, int flags);
  [DllImport("cfgmgr32.dll")] static extern int CM_Get_Parent(out uint parent, uint devInst, int flags);
  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)] static extern int CM_Get_Device_IDW(uint devInst, StringBuilder buffer, int length, int flags);

  /**
   * The Windows device tree above a portable device. On Windows 11 an iPhone's
   * photos come through a child interface (USB\VID_05AC&PID_xxxx&MI_00\6&...)
   * whose own ID and serial don't carry the UDID; its parent, the composite USB
   * device, is USB\VID_05AC&PID_xxxx\<UDID>. The structure Windows keeps proves
   * which phone it is, never a name.
   */
  static List<string> ParentInstanceIds(string deviceId) {
    var parents = new List<string>();
    // \\?\usb#vid_05ac&pid_12a8&mi_00#6&2d787346&2&0000#{guid}  ->  USB\VID_05AC&PID_12A8&MI_00\6&2D787346&2&0000
    var m = Regex.Match(deviceId ?? "", @"^\\\\\?\\([^#]+)#([^#]+)#([^#]+)#\{");
    if (!m.Success) return parents;
    string instance = (m.Groups[1].Value + "\\" + m.Groups[2].Value + "\\" + m.Groups[3].Value).ToUpperInvariant();
    uint node;
    if (CM_Locate_DevNodeW(out node, instance, 0) != 0) return parents;
    for (int i = 0; i < 3; i++) {
      uint parent;
      if (CM_Get_Parent(out parent, node, 0) != 0) break;
      var id = new StringBuilder(1024);
      if (CM_Get_Device_IDW(parent, id, id.Capacity, 0) != 0) break;
      parents.Add(id.ToString());
      node = parent;
    }
    return parents;
  }

  static string Safe(Func<string> read) { try { return read() ?? ""; } catch { return ""; } }

  static bool IsPhone(MediaDevice d, string wanted) {
    if (string.Equals(NormalizeId(Safe(() => d.SerialNumber)), wanted, StringComparison.Ordinal)) return true;
    if (HasInstanceId(Safe(() => d.PnPDeviceID), wanted) || HasInstanceId(d.DeviceId, wanted)) return true;
    foreach (var parent in ParentInstanceIds(d.DeviceId)) if (HasInstanceId(parent, wanted)) return true;
    return false;
  }

  static object Open(string udid) {
    string wanted = NormalizeId(udid);
    if (wanted.Length == 0) throw new TheiaWpdError("bad-request", "The AFC iPhone identifier is not a valid UDID.");
    Shutdown();
    var found = new List<MediaDevice>();
    foreach (var candidate in MediaDevice.GetDevices()) {
      opened.Add(candidate);
      // Names never establish identity. They only avoid opening devices that aren't Apple's.
      if (!HasInstanceId(candidate.DeviceId, wanted) && !Regex.IsMatch(Safe(() => candidate.Manufacturer), @"^Apple(?:\b|$)")) continue;
      try {
        candidate.Connect(MediaDeviceAccess.Default, MediaDeviceShare.Default, false);
        if (IsPhone(candidate, wanted)) found.Add(candidate);
        else candidate.Disconnect();
      } catch { try { candidate.Disconnect(); } catch { } }
    }
    if (found.Count != 1) throw new TheiaWpdError("error", "Windows could not identify exactly the selected iPhone by its UDID. No phone files were deleted.");
    device = found[0];
    identity = wanted;
    deleteSupported = false;
    foreach (var command in device.SupportedCommands()) if (command == Commands.ObjectManagementDeleteObjects) deleteSupported = true;
    return new Dictionary<string, object> { { "deviceId", device.DeviceId ?? "" }, { "serial", identity }, { "deleteSupported", deleteSupported } };
  }

  /* ------------------------------------------------------------- objects */

  static Dictionary<string, object> Describe(MediaFileInfo file) {
    if (file.Attributes.HasFlag(MediaFileAttributes.Directory) || file.Attributes.HasFlag(MediaFileAttributes.Object)) {
      throw new TheiaWpdError("error", "The Windows object is not a regular photo file.");
    }
    long length = (long)file.Length;
    if (string.IsNullOrEmpty(file.Id) || string.IsNullOrEmpty(file.PersistentUniqueId) || length <= 0 || length > 9007199254740991L) {
      throw new TheiaWpdError("error", "Windows did not provide a persistent file identity and exact size.");
    }
    return new Dictionary<string, object> {
      { "objectId", file.Id }, { "persistentId", file.PersistentUniqueId }, { "name", file.Name ?? "" },
      { "bytes", length }, { "path", file.FullName ?? "" },
      // Advisory only: Apple's driver never reports it, which reads as false.
      { "canDelete", file.Attributes.HasFlag(MediaFileAttributes.CanDelete) },
    };
  }

  static object Inventory(List<string> wantedNames, List<long> wantedSizes) {
    var names = new HashSet<string>(wantedNames, StringComparer.OrdinalIgnoreCase);
    if (names.Count == 0) throw new TheiaWpdError("bad-request", "Specific photo filenames are required.");
    // The driver renames some files (QASB6955.JPEG for IMG_3609.JPEG), so a
    // file of a wanted size is a candidate too. Bytes decide at deletion.
    var sizes = new HashSet<long>(wantedSizes);
    held.Clear();
    var objects = new List<object>();
    long seen = 0;
    // Folder by folder, each file arriving with its size and IDs: 1,800 files in 2 s.
    foreach (var info in device.GetRootDirectory().EnumerateFiles("*", SearchOption.AllDirectories)) {
      seen++;
      bool named = names.Contains(info.Name ?? "");
      if (!named && !sizes.Contains((long)info.Length)) continue;
      Dictionary<string, object> described;
      // A same-size object Windows can't identify is skipped; a named one stops the inventory.
      try { described = Describe(info); } catch { if (named) throw; continue; }
      held[info.Id] = info;
      objects.Add(described);
    }
    // files: everything Windows listed. None means a locked iPhone, which shares nothing.
    return new Dictionary<string, object> {
      { "deviceId", device.DeviceId ?? "" }, { "serial", identity }, { "deleteSupported", deleteSupported },
      { "files", seen }, { "objects", objects },
    };
  }

  /** The object as Windows sees it now, which must still be the one the inventory found. */
  static MediaFileInfo Current(Dictionary<string, object> expected) {
    string objectId = Str(expected, "objectId");
    MediaFileInfo file;
    if (!held.TryGetValue(objectId, out file)) {
      file = device.GetFileInfo(Str(expected, "path"));
      held[objectId] = file;
    }
    file.Refresh();
    var now = Describe(file);
    if ((string)now["objectId"] != objectId || (string)now["persistentId"] != Str(expected, "persistentId") ||
        (string)now["path"] != Str(expected, "path") || (string)now["name"] != Str(expected, "name") || (long)now["bytes"] != Long(expected, "bytes")) {
      throw new TheiaWpdError("error", "The Windows photo identity changed: " + Str(expected, "name"));
    }
    return file;
  }

  static Dictionary<string, object> Hash(Dictionary<string, object> expected) {
    var file = Current(expected);
    string digest;
    long count;
    using (var sink = new TheiaHashSink()) {
      device.DownloadFileFromPersistentUniqueId(file.PersistentUniqueId, sink);
      digest = sink.Finish();
      count = sink.Count;
    }
    file = Current(expected);
    if (count != (long)file.Length) throw new TheiaWpdError("error", "Windows returned different-length photo bytes: " + Str(expected, "name"));
    return new Dictionary<string, object> { { "object", Describe(file) }, { "bytes", count }, { "sha256", digest } };
  }

  static object HashObject(Dictionary<string, object> expected) { return Hash(expected); }

  /* ------------------------------------------------------------ deleting */

  static string CheckBackupPath(string file) {
    if (!Path.IsPathRooted(file)) throw new TheiaWpdError("error", "The backup path is not absolute.");
    string full = Path.GetFullPath(file);
    FileSystemInfo entry = new FileInfo(full);
    while (entry != null) {
      if (entry.Exists && entry.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new TheiaWpdError("error", "The backup path contains a symbolic link or junction.");
      entry = entry is FileInfo ? (FileSystemInfo)((FileInfo)entry).Directory : ((DirectoryInfo)entry).Parent;
    }
    return full;
  }

  static void DeletePinned(Dictionary<string, object> expected) {
    // MediaDevice.DeleteFile resolves a path again. The held object's own Item
    // deletes by the verified WPD object ID, without recursion.
    var info = Current(expected);
    var field = typeof(MediaFileInfo).GetField("item", BindingFlags.Instance | BindingFlags.NonPublic);
    if (field == null) throw new TheiaWpdError("error", "The pinned Windows SDK object interface is unavailable.");
    object item = field.GetValue(info);
    var idProperty = item.GetType().GetProperty("Id", BindingFlags.Instance | BindingFlags.Public);
    if (idProperty == null || (string)idProperty.GetValue(item, null) != Str(expected, "objectId")) throw new TheiaWpdError("error", "The Windows SDK object ID is inconsistent.");
    var method = item.GetType().GetMethod("Delete", BindingFlags.Instance | BindingFlags.Public, null, new[] { typeof(bool) }, null);
    if (method == null) throw new TheiaWpdError("error", "The pinned nonrecursive deletion method is unavailable.");
    method.Invoke(item, new object[] { false });
    held.Remove(Str(expected, "objectId"));
  }

  /**
   * One item's files. Every file is checked before any is deleted, and each
   * vault copy stays locked until the end: FileShare.Read rejects writers,
   * replacement, rename and removal. The vault copy and the phone object are
   * read at the same time. A refused delete stops the item; nothing is retried.
   */
  static object Delete(List<Dictionary<string, object>> files) {
    if (!deleteSupported) throw new TheiaWpdError("error", "The iPhone driver does not advertise photo deletion support.");
    if (files.Count == 0) throw new TheiaWpdError("bad-request", "There are no verified iPhone files to delete.");
    var locks = new List<FileStream>();
    var requested = new List<object>();
    var failed = new List<object>();
    try {
      var seen = new HashSet<string>(StringComparer.Ordinal);
      var prepared = new List<Dictionary<string, object>>();
      foreach (var file in files) {
        var obj = Dict(file, "object");
        string sha = Str(file, "sha256");
        long bytes = Long(file, "bytes");
        if (!seen.Add(Str(obj, "objectId")) || !Regex.IsMatch(sha, "^[a-f0-9]{64}$") || bytes <= 0 || bytes != Long(obj, "bytes")) {
          throw new TheiaWpdError("bad-request", "The verified file request is incomplete or ambiguous.");
        }
        // Not canDelete: Apple's driver never reports WPD_OBJECT_CAN_DELETE. The
        // device advertises deletion (checked above); a refusal fails this item.
        Current(obj);
        var backup = new FileStream(CheckBackupPath(Str(file, "destination")), FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20, FileOptions.SequentialScan);
        locks.Add(backup);
        if (backup.Length != bytes) throw new TheiaWpdError("error", "The backup changed before deletion: " + Str(obj, "name"));
        // WPD stays on this thread; the vault copy is read on another meanwhile.
        var vaultHash = Task.Run(() => TheiaHashSink.HashRead(backup));
        Dictionary<string, object> phone;
        try { phone = Hash(obj); }
        finally { try { vaultHash.Wait(); } catch { } }
        if (vaultHash.Result != sha) throw new TheiaWpdError("error", "The backup changed before deletion: " + Str(obj, "name"));
        if ((string)phone["sha256"] != sha || (long)phone["bytes"] != bytes) {
          throw new TheiaWpdError("error", "Windows is exposing different or transcoded bytes for " + Str(obj, "name") + ". The original stays on the iPhone.");
        }
        prepared.Add(obj);
      }
      // All of the item's files passed and their copies are still locked.
      foreach (var obj in prepared) {
        try {
          DeletePinned(obj);
          requested.Add(Str(obj, "objectId"));
        } catch (Exception e) {
          Exception ex = e;
          while (ex is TargetInvocationException && ex.InnerException != null) ex = ex.InnerException;
          failed.Add(new Dictionary<string, object> { { "objectId", Str(obj, "objectId") }, { "reason", ex.Message } });
          // A disconnected or refused request stops this item; never continue blindly.
          break;
        }
      }
    } finally {
      foreach (var l in locks) { try { l.Dispose(); } catch { } }
    }
    return new Dictionary<string, object> { { "requested", requested }, { "failed", failed } };
  }

  /**
   * Which objects are gone, from fresh listings of the folders they were in
   * (not the whole phone, which takes minutes on a big library). One listing a
   * folder for a whole batch: 0.4 s for 900 files. An object counts as gone
   * only when neither its object ID nor its persistent ID is listed, and the
   * device is still the same phone.
   */
  static object Confirm(List<Dictionary<string, object>> objects) {
    var folders = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (var obj in objects) folders.Add(Path.GetDirectoryName(Str(obj, "path")));
    var ids = new HashSet<string>(StringComparer.Ordinal);
    var persistent = new HashSet<string>(StringComparer.Ordinal);
    foreach (var folder in folders) {
      // The phone may remove a folder along with its last photo.
      if (!device.DirectoryExists(folder)) continue;
      foreach (var info in device.GetDirectoryInfo(folder).EnumerateFiles("*", SearchOption.TopDirectoryOnly)) {
        ids.Add(info.Id ?? "");
        persistent.Add(info.PersistentUniqueId ?? "");
      }
    }
    if (!IsPhone(device, identity)) throw new TheiaWpdError("error", "The device identity changed after deletion.");
    var gone = new List<object>();
    foreach (var obj in objects) {
      if (!ids.Contains(Str(obj, "objectId")) && !persistent.Contains(Str(obj, "persistentId"))) gone.Add(Str(obj, "objectId"));
    }
    return new Dictionary<string, object> { { "gone", gone } };
  }

  /* ------------------------------------------------------------ plumbing */

  static object SelfTest() {
    string digest;
    using (var sink = new TheiaHashSink()) { var abc = Encoding.UTF8.GetBytes("abc"); sink.Write(abc, 0, abc.Length); digest = sink.Finish(); }
    var itemType = typeof(MediaDevice).Assembly.GetType("MediaDevices.Internal.Item");
    var deleteMethod = itemType == null ? null : itemType.GetMethod("Delete", BindingFlags.Instance | BindingFlags.Public, null, new[] { typeof(bool) }, null);
    if (deleteMethod == null || typeof(MediaFileInfo).GetField("item", BindingFlags.Instance | BindingFlags.NonPublic) == null) {
      throw new TheiaWpdError("error", "The pinned Windows SDK object interface is unavailable.");
    }
    return new Dictionary<string, object> {
      { "ok", true }, { "version", typeof(MediaDevice).Assembly.GetName().Version.ToString() }, { "sha256", digest }, { "deleteByObjectId", true },
    };
  }

  static string CodeOf(Exception e) {
    var mine = e as TheiaWpdError;
    if (mine != null) return mine.Code;
    uint hr = (uint)e.HResult;
    switch (hr) {
      // Not connected, gone, not ready, general failure, I/O device error, timeout, no such device.
      case 0x8007048F: case 0x80070037: case 0x80070015: case 0x8007001F: case 0x8007045D: case 0x80070079: case 0x800701B1:
      case 0x80070006: case 0x800704C7: case 0x80042009: return "detached";
    }
    return "error";
  }

  static void Reply(object id, bool ok, object result, string error, string code) {
    var header = new Dictionary<string, object> { { "id", id }, { "ok", ok }, { "bytes", 0 } };
    if (ok) header["result"] = result;
    else { header["error"] = error ?? "Windows did not answer."; header["code"] = code ?? "error"; }
    var bytes = new UTF8Encoding(false).GetBytes(json.Serialize(header) + "\n");
    output.Write(bytes, 0, bytes.Length);
    output.Flush();
  }

  static void Shutdown() {
    held.Clear();
    foreach (var d in opened) { try { d.Disconnect(); } catch { } try { d.Dispose(); } catch { } }
    opened.Clear();
    device = null;
  }

  static string Str(Dictionary<string, object> req, string key) {
    object value;
    if (!req.TryGetValue(key, out value) || !(value is string)) throw new TheiaWpdError("bad-request", "Missing " + key + ".");
    return (string)value;
  }
  static long Long(Dictionary<string, object> req, string key) {
    object value;
    if (!req.TryGetValue(key, out value) || value == null || value is string || value is bool) throw new TheiaWpdError("bad-request", "Missing " + key + ".");
    return Convert.ToInt64(value);
  }
  static Dictionary<string, object> Dict(Dictionary<string, object> req, string key) {
    object value;
    if (!req.TryGetValue(key, out value) || !(value is Dictionary<string, object>)) throw new TheiaWpdError("bad-request", "Missing " + key + ".");
    return (Dictionary<string, object>)value;
  }
  static List<Dictionary<string, object>> List(Dictionary<string, object> req, string key) {
    var list = new List<Dictionary<string, object>>();
    object value;
    if (!req.TryGetValue(key, out value) || !(value is System.Collections.IEnumerable) || value is string) throw new TheiaWpdError("bad-request", "Missing " + key + ".");
    foreach (var item in (System.Collections.IEnumerable)value) {
      var d = item as Dictionary<string, object>;
      if (d == null) throw new TheiaWpdError("bad-request", "Malformed " + key + ".");
      list.Add(d);
    }
    return list;
  }
  static List<string> Strings(Dictionary<string, object> req, string key) {
    var list = new List<string>();
    object value;
    if (req.TryGetValue(key, out value) && value is System.Collections.IEnumerable && !(value is string)) {
      foreach (var item in (System.Collections.IEnumerable)value) if (item is string) list.Add((string)item);
    }
    return list;
  }
  static List<long> Longs(Dictionary<string, object> req, string key) {
    var list = new List<long>();
    object value;
    if (req.TryGetValue(key, out value) && value is System.Collections.IEnumerable && !(value is string)) {
      foreach (var item in (System.Collections.IEnumerable)value) if (item != null && !(item is string) && !(item is bool)) list.Add(Convert.ToInt64(item));
    }
    return list;
  }
}
'@
[TheiaWpd]::Run()
