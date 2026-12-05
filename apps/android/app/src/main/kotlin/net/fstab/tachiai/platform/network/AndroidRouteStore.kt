package net.fstab.tachiai.platform.network

import android.content.Context
import java.io.File
import net.fstab.tachiai.platform.storage.AndroidPrivateSecretStore
import net.fstab.tachiai.platform.storage.PrivateAuthorizationSlot

internal fun connectionProfileStore(context: Context, reuseReadKey: Boolean = false) = ConnectionProfileStore(
    AndroidPrivateSecretStore(context, PrivateAuthorizationSlot.MODEL_ROUTE_INVENTORY, reuseReadKey),
    File(context.noBackupFilesDir, "connection-profiles.lock"),
    mutated = { net.fstab.tachiai.provider.abema.account.AndroidAbemaRenewalJobs.changed(context.applicationContext) },
    legacyRecord = AndroidPrivateSecretStore(context, PrivateAuthorizationSlot.CONNECTION_PROFILES),
)
