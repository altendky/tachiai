#define _GNU_SOURCE 1
#include "memory_file.h"
#include <errno.h>
#if defined(__linux__)
#include <fcntl.h>
#include <linux/memfd.h>
#include <stdio.h>
#include <sys/syscall.h>
#include <sys/stat.h>
#include <unistd.h>

int toc_memory_file(const void *data, size_t size, char path[64]) {
    /* bionic's named memfd_create symbol requires API 30. The syscall is
     * available on supported Android kernels independently of that symbol.
     * ENOSYS, sealing or direct-read failure is a hard resource failure. */
    if (!data || !size || size > 8192 || !path) { errno = EINVAL; return -1; }
    int fd = (int)syscall(__NR_memfd_create, "tachiai-route", MFD_CLOEXEC | MFD_ALLOW_SEALING);
    if (fd < 0) return -1;
    const unsigned char *bytes = data;
    size_t used = 0;
    while (used < size) {
        ssize_t count = write(fd, bytes + used, size - used);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) goto fail;
        used += (size_t)count;
    }
    if (fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL)) goto fail;
    struct stat info;
    if (fstat(fd, &info) || !S_ISREG(info.st_mode) || info.st_size != (off_t)size) goto fail;
    int seals = fcntl(fd, F_GET_SEALS);
    int required = F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL;
    if (seals < 0 || (seals & required) != required) goto fail;
    unsigned char probe;
    ssize_t count;
    do { count = pread(fd, &probe, 1, 0); } while (count < 0 && errno == EINTR);
    if (count != 1) goto fail;
    probe = 0;
    int length = snprintf(path, 64, "tachiai-sealed-fd:%d", fd);
    if (length < 0 || length >= 64) goto fail;
    return fd;
fail:
    close(fd);
    return -1;
}

void toc_memory_close(int handle) {
    if (handle >= 0) close(handle);
}

#else
/* Platforms without sealed memfds: copies in this adapter's own memory,
 * locked against paging where the OS allows, named by a random token and
 * read through the reader registered with OpenConnect. */
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#if defined(_WIN32)
#include <windows.h>
#include <bcrypt.h>
#else
#include <sys/mman.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <sys/random.h>
#endif
#endif

#define TOC_MEMORY_SLOTS 48
#define TOC_MEMORY_PREFIX "tachiai-memory:"
static struct { bool used; char name[64]; unsigned char *data; size_t size; } slots[TOC_MEMORY_SLOTS];
static pthread_mutex_t slots_lock = PTHREAD_MUTEX_INITIALIZER;

static void clear(void *data, size_t size) {
    volatile unsigned char *bytes = data;
    while (size--) *bytes++ = 0;
}

static bool random_bytes(unsigned char *out, size_t size) {
#if defined(_WIN32)
    return BCRYPT_SUCCESS(BCryptGenRandom(NULL, out, (ULONG)size, BCRYPT_USE_SYSTEM_PREFERRED_RNG));
#else
    return getentropy(out, size) == 0;
#endif
}

static void lock_pages(void *data, size_t size) {
#if defined(_WIN32)
    VirtualLock(data, size);
#else
    mlock(data, size);
#endif
}

static void unlock_pages(void *data, size_t size) {
#if defined(_WIN32)
    VirtualUnlock(data, size);
#else
    munlock(data, size);
#endif
}

int toc_memory_file(const void *data, size_t size, char path[64]) {
    if (!data || !size || size > 8192 || !path) { errno = EINVAL; return -1; }
    unsigned char token[16];
    if (!random_bytes(token, sizeof(token))) { errno = EIO; return -1; }
    char name[64];
    int length = snprintf(name, sizeof(name), TOC_MEMORY_PREFIX);
    for (size_t i = 0; i < sizeof(token); i++) length += snprintf(name + length, sizeof(name) - (size_t)length, "%02x", token[i]);
    clear(token, sizeof(token));
    unsigned char *copy = malloc(size);
    if (!copy) { errno = ENOMEM; return -1; }
    memcpy(copy, data, size);
    lock_pages(copy, size);
    pthread_mutex_lock(&slots_lock);
    int handle = -1;
    for (int i = 0; i < TOC_MEMORY_SLOTS; i++) if (!slots[i].used) { handle = i; break; }
    if (handle >= 0) {
        slots[handle].used = true; slots[handle].data = copy; slots[handle].size = size;
        memcpy(slots[handle].name, name, sizeof(name));
    }
    pthread_mutex_unlock(&slots_lock);
    if (handle < 0) { clear(copy, size); unlock_pages(copy, size); free(copy); errno = EMFILE; return -1; }
    memcpy(path, name, sizeof(name));
    return handle;
}

void toc_memory_close(int handle) {
    if (handle < 0 || handle >= TOC_MEMORY_SLOTS) return;
    pthread_mutex_lock(&slots_lock);
    if (slots[handle].used) {
        clear(slots[handle].data, slots[handle].size);
        unlock_pages(slots[handle].data, slots[handle].size);
        free(slots[handle].data);
        clear(slots[handle].name, sizeof(slots[handle].name));
        slots[handle].used = false; slots[handle].data = NULL; slots[handle].size = 0;
    }
    pthread_mutex_unlock(&slots_lock);
}

/* Lends the bytes; they stay valid until their handle is closed, which the
 * adapter does only after OpenConnect has freed the session reading them. */
int toc_memory_reader(const char *name, const void **data, size_t *size) {
    if (!name || !data || !size || strncmp(name, TOC_MEMORY_PREFIX, sizeof(TOC_MEMORY_PREFIX) - 1)) return -1;
    int result = -1;
    pthread_mutex_lock(&slots_lock);
    for (int i = 0; i < TOC_MEMORY_SLOTS; i++)
        if (slots[i].used && !strcmp(slots[i].name, name)) { *data = slots[i].data; *size = slots[i].size; result = 0; break; }
    pthread_mutex_unlock(&slots_lock);
    return result;
}
#endif
