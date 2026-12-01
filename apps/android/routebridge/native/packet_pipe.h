#ifndef TACHIAI_PACKET_PIPE_H
#define TACHIAI_PACKET_PIPE_H
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
/* Windows has no datagram socket pair. This makes a connected pair of
 * overlapped, message-mode named pipe ends for one native tunnel's packets,
 * matching the Go bridge's own (packetconn_windows.go): a random name, one
 * instance, no remote clients, access only for this user, both ends opened
 * here. pair[0] is the native tunnel's end, pair[1] the bridge's; both are
 * HANDLE values. Returns 0, or -1 with nothing left open. */
int tachiai_packet_pipe(intptr_t pair[2]);
#ifdef __cplusplus
}
#endif
#endif
