package net.fstab.tachiai.feature.connections

import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class ProvidersPageReadTest {
    @Test fun unreadableSavedRoutesFailTheProvidersPageRead() {
        assertEquals(listOf("abema"), readProvidersPage({ listOf("abema") }, { emptyList<String>() }))
        // ProvidersActivity shows Provider setup unreadable for either failure.
        assertThrows(IOException::class.java) { readProvidersPage({ listOf("abema") }, { throw IOException("routes") }) }
        assertThrows(IOException::class.java) { readProvidersPage<List<String>>({ throw IOException("providers") }, { emptyList<String>() }) }
    }
}
