#ifndef TACHIAI_MEMORY_FILE_H
#define TACHIAI_MEMORY_FILE_H
#include <stddef.h>
/* A private in-memory copy of one credential, size 1..8192, never on disk.
 * Returns a handle >= 0 and writes the name OpenConnect reads it by.
 *
 * Linux/Android: an owned sealed FD; the restricted GnuTLS reader borrows it
 * via pread without reopening procfs or changing its offset.
 * Elsewhere: a locked slot in this adapter's registry, read through the
 * reader registered with OpenConnect (toc_memory_reader, patch 0012).
 *
 * Keep the handle until OpenConnect has freed its session, then release it
 * with toc_memory_close, which also clears the copy. */
int toc_memory_file(const void *data, size_t size, char path[64]);
void toc_memory_close(int handle);
#if !defined(__linux__)
int toc_memory_reader(const char *name, const void **data, size_t *size);
#endif
#endif
