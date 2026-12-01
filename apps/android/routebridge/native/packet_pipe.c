/* Windows packet transport for the native VPN adapters (OpenConnect and
 * OpenVPN): see packet_pipe.h. */
#define _WIN32_WINNT 0x0A00
#include "packet_pipe.h"
#include <windows.h>
#include <sddl.h>
#include <bcrypt.h>
#include <wchar.h>

/* A connected pair of message-mode pipe ends, as the Go bridge's own
 * (packetconn_windows.go): a random name, one instance, no remote clients,
 * access only for this user, both ends opened here. Overlapped, as
 * OpenConnect's Windows tun I/O and the Go bridge expect. */
int tachiai_packet_pipe(intptr_t pair[2]) {
    unsigned char token[16];
    if (!BCRYPT_SUCCESS(BCryptGenRandom(NULL, token, sizeof(token), BCRYPT_USE_SYSTEM_PREFERRED_RNG))) return -1;
    wchar_t name[96];
    int length = swprintf(name, 96, L"\\\\.\\pipe\\tachiai-packets-");
    for (size_t i = 0; i < sizeof(token); i++) length += swprintf(name + length, 96 - (size_t)length, L"%02x", token[i]);
    HANDLE token_handle = NULL;
    union { TOKEN_USER user; unsigned char bytes[256]; } user;
    DWORD size = 0;
    wchar_t *sid = NULL, sddl[192];
    PSECURITY_DESCRIPTOR descriptor = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token_handle)) return -1;
    BOOL ok = GetTokenInformation(token_handle, TokenUser, &user, sizeof(user), &size) &&
        ConvertSidToStringSidW(user.user.User.Sid, &sid);
    CloseHandle(token_handle);
    if (!ok) return -1;
    ok = swprintf(sddl, 192, L"D:P(A;;GA;;;%ls)", sid) > 0 &&
        ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &descriptor, NULL);
    LocalFree(sid);
    if (!ok) return -1;
    SECURITY_ATTRIBUTES attributes = { sizeof(attributes), descriptor, FALSE };
    HANDLE server = CreateNamedPipeW(name, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 65536, 65536, 0, &attributes);
    LocalFree(descriptor);
    if (server == INVALID_HANDLE_VALUE) return -1;
    HANDLE client = CreateFileW(name, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING,
        FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS, NULL);
    DWORD mode = PIPE_READMODE_MESSAGE;
    OVERLAPPED connect = {0};
    if (client == INVALID_HANDLE_VALUE || !SetNamedPipeHandleState(client, &mode, NULL, NULL) ||
        (connect.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL)) == NULL) goto fail;
    /* The client is already connected; this confirms it. */
    BOOL connected = ConnectNamedPipe(server, &connect) || GetLastError() == ERROR_PIPE_CONNECTED;
    CloseHandle(connect.hEvent);
    if (!connected) goto fail;
    pair[0] = (intptr_t)server; pair[1] = (intptr_t)client;
    return 0;
fail:
    if (client != INVALID_HANDLE_VALUE) CloseHandle(client);
    CloseHandle(server);
    return -1;
}
