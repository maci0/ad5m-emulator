/*
 * mmap() of a whole file, shared with other processes, and ftruncate(), as
 * twin.c of the ad5m machine uses them. Only the Windows build sees this file.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef AD5M_PORT_MMAN_H
#define AD5M_PORT_MMAN_H

#include <errno.h>
#include <io.h>
#include <windows.h>

#define PROT_READ   1
#define PROT_WRITE  2
#define MAP_SHARED  1
#define MAP_FAILED  ((void *)-1)

static inline int ad5m_errno(void)
{
    return GetLastError() == ERROR_DISK_FULL ? ENOSPC : EACCES;
}

/* The view keeps the file open. The process never gives it back. */
static inline void *mmap(void *addr, size_t len, int prot, int flags, int fd,
                         long long offset)
{
    HANDLE map;
    void *view = NULL;

    if (addr || offset || prot != (PROT_READ | PROT_WRITE) ||
        flags != MAP_SHARED) {
        errno = EINVAL;
        return MAP_FAILED;
    }
    map = CreateFileMappingW((HANDLE)_get_osfhandle(fd), NULL, PAGE_READWRITE,
                             (unsigned long long)len >> 32, (DWORD)len, NULL);
    if (map) {
        view = MapViewOfFile(map, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, len);
        CloseHandle(map);
    }
    if (!view) {
        errno = ad5m_errno();
        return MAP_FAILED;
    }
    return view;
}

/* That of mingw-w64 asks for the volume first, which fails in Wine. */
static inline int ad5m_ftruncate(int fd, long long length)
{
    FILE_END_OF_FILE_INFO end = { .EndOfFile.QuadPart = length };

    if (!SetFileInformationByHandle((HANDLE)_get_osfhandle(fd),
                                    FileEndOfFileInfo, &end, sizeof(end))) {
        errno = ad5m_errno();
        return -1;
    }
    return 0;
}
#undef ftruncate
#define ftruncate ad5m_ftruncate

#endif
