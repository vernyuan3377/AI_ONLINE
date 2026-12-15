using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace AIOnlineDesktop
{
    internal sealed class LogTail
    {
        const int Limit = 64 * 1024;
        readonly string path;
        byte[] bytes = new byte[0];
        long offset = -1, writeTime;
        ulong fileId;
        uint volume;

        [StructLayout(LayoutKind.Sequential)]
        struct FileInfo
        {
            public uint attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME created, accessed, written;
            public uint volume, sizeHigh, sizeLow, links, idHigh, idLow;
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);

        internal LogTail(string path) { this.path = path; }

        static void ReadFully(Stream stream, byte[] buffer, int start, int count)
        {
            while (count > 0)
            {
                int n = stream.Read(buffer, start, count);
                if (n == 0) throw new EndOfStreamException();
                start += n;
                count -= n;
            }
        }

        internal string ReadChanges()
        {
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                FileInfo info;
                if (!GetFileInformationByHandle(stream.SafeFileHandle, out info)) throw new IOException("Cannot identify log file");
                ulong id = ((ulong)info.idHigh << 32) | info.idLow;
                long modified = ((long)info.written.dwHighDateTime << 32) | (uint)info.written.dwLowDateTime;
                long end = stream.Length;
                bool same = offset >= 0 && id == fileId && volume == info.volume;
                if (same && end == offset && modified == writeTime) return null;
                bool append = same && end > offset && end - offset < Limit;
                if (append && bytes.Length > 0)
                {
                    // Copy-truncate rotation can grow past the old offset between polls.
                    int n = Math.Min(64, bytes.Length);
                    byte[] check = new byte[n];
                    stream.Position = offset - n;
                    ReadFully(stream, check, 0, n);
                    for (int i = 0; i < n; i++)
                        if (check[i] != bytes[bytes.Length - n + i]) { append = false; break; }
                }
                int fresh = (int)(append ? end - offset : Math.Min(end, Limit));
                int keep = append ? Math.Min(bytes.Length, Limit - fresh) : 0;
                byte[] next = new byte[keep + fresh];
                Buffer.BlockCopy(bytes, bytes.Length - keep, next, 0, keep);
                stream.Position = end - fresh;
                ReadFully(stream, next, keep, fresh);
                bytes = next; offset = end; writeTime = modified; volume = info.volume; fileId = id;

                int stop = bytes.Length;
                if (stop > 0 && bytes[stop - 1] == 10) stop--;
                int start = stop, lines = 0;
                while (start > 0)
                    if (bytes[--start] == 10 && ++lines == 35) { start++; break; }
                string text = Encoding.UTF8.GetString(bytes, start, bytes.Length - start);
                if (start == 0 && end > bytes.Length) text = "…" + text;
                return text.TrimStart('\uFEFF').Replace("\r\n", "\n").Replace("\n", Environment.NewLine);
            }
        }
    }
}
