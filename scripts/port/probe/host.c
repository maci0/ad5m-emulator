/*
 * Stands in for QEMU in scripts/port/probe/probe.ts: maps the file argv[1] and
 * counts in its first word, and serves a unix socket at argv[2] and a named
 * pipe argv[3], as QEMU 11.2 does on Windows. Echoes one line on each. Ends
 * after 30 s, or when it reads "quit".
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include <winsock2.h>
#include <afunix.h>
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define MAP_SIZE (8 * 1024 * 1024)

/* Words of the map: a block under a sequence number, and a command ring. */
enum { SEQ = 1024, BLOCK = 1025, BLOCK_LEN = 1000, HEAD = 4096, TAIL = 4097,
       BAD = 4098, RING = 8192, RING_LEN = 256 };

static DWORD WINAPI publish(void *arg)
{
    uint32_t *w = arg;

    for (uint32_t n = 1;; n++) {
        __atomic_store_n(&w[SEQ], 2 * n - 1, __ATOMIC_RELAXED);
        __atomic_thread_fence(__ATOMIC_RELEASE);
        for (int i = 0; i < BLOCK_LEN; i++) {
            __atomic_store_n(&w[BLOCK + i], n, __ATOMIC_RELAXED);
        }
        __atomic_store_n(&w[SEQ], 2 * n, __ATOMIC_RELEASE);
        if (n % 64 == 0) {
            Sleep(1);
        }
    }
    return 0;
}

/* Each command is its own number. BAD counts those that were not. */
static DWORD WINAPI consume(void *arg)
{
    uint32_t *w = arg, tail = 0;

    for (;;) {
        uint32_t head = __atomic_load_n(&w[HEAD], __ATOMIC_ACQUIRE);

        for (; tail != head; tail++) {
            if (w[RING + tail % RING_LEN] != tail + 1) {
                w[BAD]++;
            }
        }
        __atomic_store_n(&w[TAIL], tail, __ATOMIC_RELEASE);
        Sleep(1);
    }
    return 0;
}

static DWORD WINAPI serve_socket(void *arg)
{
    struct sockaddr_un a = { .sun_family = AF_UNIX };
    SOCKET s, c;
    char buf[256];
    int n;

    snprintf(a.sun_path, sizeof(a.sun_path), "%s", (const char *)arg);
    s = socket(AF_UNIX, SOCK_STREAM, 0);
    if (s == INVALID_SOCKET || bind(s, (void *)&a, sizeof(a)) ||
        listen(s, 1)) {
        printf("host: unix socket error %d\n", WSAGetLastError());
        fflush(stdout);
        return 1;
    }
    printf("host: unix socket listens\n");
    fflush(stdout);
    while ((c = accept(s, NULL, NULL)) != INVALID_SOCKET) {
        while ((n = recv(c, buf, sizeof(buf), 0)) > 0) {
            send(c, buf, n, 0);
        }
        closesocket(c);
    }
    return 0;
}

static DWORD WINAPI serve_pipe(void *arg)
{
    char buf[256];
    DWORD n, done;

    for (;;) {
        HANDLE p = CreateNamedPipeA(arg, PIPE_ACCESS_DUPLEX,
                                    PIPE_TYPE_BYTE | PIPE_WAIT |
                                    PIPE_REJECT_REMOTE_CLIENTS,
                                    1, 4096, 4096, 0, NULL);

        if (p == INVALID_HANDLE_VALUE) {
            printf("host: pipe error %lu\n", GetLastError());
            fflush(stdout);
            return 1;
        }
        printf("host: pipe listens\n");
        fflush(stdout);
        if (ConnectNamedPipe(p, NULL) ||
            GetLastError() == ERROR_PIPE_CONNECTED) {
            while (ReadFile(p, buf, sizeof(buf), &n, NULL) && n) {
                WriteFile(p, buf, n, &done, NULL);
                if (n >= 4 && !memcmp(buf, "quit", 4)) {
                    FlushFileBuffers(p);
                    ExitProcess(7);
                }
            }
        }
        CloseHandle(p);
    }
}

int main(int argc, char **argv)
{
    volatile uint32_t *map;
    WSADATA wsa;
    HANDLE f, m;

    if (argc != 4) {
        return 2;
    }
    f = CreateFileA(argv[1], GENERIC_READ | GENERIC_WRITE,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    NULL, OPEN_ALWAYS, 0, NULL);
    m = CreateFileMappingA(f, NULL, PAGE_READWRITE, 0, MAP_SIZE, NULL);
    map = MapViewOfFile(m, FILE_MAP_ALL_ACCESS, 0, 0, MAP_SIZE);
    if (!map) {
        printf("host: map error %lu\n", GetLastError());
        return 1;
    }
    CloseHandle(m);
    CloseHandle(f);
    map[1] = 0x41443554;
    WSAStartup(MAKEWORD(2, 2), &wsa);
    CreateThread(NULL, 0, publish, (void *)map, 0, NULL);
    CreateThread(NULL, 0, consume, (void *)map, 0, NULL);
    CreateThread(NULL, 0, serve_socket, argv[2], 0, NULL);
    CreateThread(NULL, 0, serve_pipe, argv[3], 0, NULL);
    for (int i = 0; i < 3000; i++) {
        map[0]++;
        map[3] = map[2];        /* what the other side wrote comes back */
        Sleep(10);
    }
    return 0;
}
